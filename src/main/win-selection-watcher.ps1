# win-selection-watcher.ps1 - Windows 全域滑鼠選字監聽與 64 位元精準 SendInput 取字引擎
# 修正重點：
#   1. InputUnion 補齊 MOUSEINPUT (32 bytes) 使 64 位元 Marshal.SizeOf(typeof(INPUT)) 精確等於 40 bytes，
#      徹底解決 Chrome / Word / PDF / LINE / VS Code 等非記事本軟體 SendInput(Ctrl+C) 靜默失敗問題。
#   2. 滑鼠拖曳門檻調整為 6px 並於取字前給予 55ms 穩定等待，確保所有視窗完成反白選取後才讀取。

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$csharp = @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Windows.Automation;

public class KzSelectionHost {
    private const int WH_MOUSE_LL = 14;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_RBUTTONDOWN = 0x0204;

    private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
    private static LowLevelMouseProc _proc = HookCallback;
    private static IntPtr _hookID = IntPtr.Zero;

    private static bool _mouseDown = false;
    private static int _downX = 0;
    private static int _downY = 0;
    private static long _lastUpTick = 0;
    private static int _lastUpX = 0;
    private static int _lastUpY = 0;
    private static bool _autoWatchEnabled = true;
    private static readonly object _outLock = new object();

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT {
        public int x;
        public int y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    // 完整定義 Win32 MOUSEINPUT / KEYBDINPUT / HARDWAREINPUT，確保 x64 下 sizeof(INPUT) === 40 bytes
    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT {
        public uint type;
        public InputUnion u;
    }

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const ushort VK_CONTROL = 0x11;
    private const ushort VK_MENU = 0x12;
    private const ushort VK_SHIFT = 0x10;
    private const ushort VK_C = 0x43;

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr GetModuleHandle(string lpModuleName);

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT pt);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern uint GetClipboardSequenceNumber();

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    private static string EscapeJson(string s) {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder(s.Length + 16);
        foreach (char c in s) {
            switch (c) {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 32) sb.AppendFormat("\\u{0:X4}", (int)c);
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    private static void Emit(string json) {
        lock (_outLock) {
            Console.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private static uint GetPidAtPoint(POINT pt, out string className) {
        className = "";
        IntPtr hwnd = WindowFromPoint(pt);
        if (hwnd == IntPtr.Zero) return 0;
        StringBuilder cls = new StringBuilder(64);
        GetClassName(hwnd, cls, cls.Capacity);
        className = cls.ToString();
        uint pid = 0;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam) {
        if (nCode >= 0) {
            int msg = wParam.ToInt32();
            MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));

            if (msg == WM_LBUTTONDOWN) {
                _mouseDown = true;
                _downX = info.pt.x;
                _downY = info.pt.y;
            } else if (msg == WM_LBUTTONUP && _mouseDown) {
                _mouseDown = false;
                long now = Environment.TickCount;
                int dx = Math.Abs(info.pt.x - _downX);
                int dy = Math.Abs(info.pt.y - _downY);
                double dist = Math.Sqrt(dx * dx + dy * dy);
                string cls;
                uint pid = GetPidAtPoint(info.pt, out cls);

                // 忽略工作列與桌面背景點擊，保留其他所有視窗（Chrome / Word / PDF / LINE / VS Code / Notes 等）
                bool isShellChrome = cls == "Shell_TrayWnd" || cls == "Progman" || cls == "WorkerW";

                bool isDrag = dist >= 6.0;
                bool isDblClick = (now - _lastUpTick) <= 450 && Math.Abs(info.pt.x - _lastUpX) <= 8 && Math.Abs(info.pt.y - _lastUpY) <= 8;

                _lastUpTick = now;
                _lastUpX = info.pt.x;
                _lastUpY = info.pt.y;

                if (!isShellChrome && _autoWatchEnabled && (isDrag || isDblClick)) {
                    string kind = isDrag ? "drag" : "dblclick";
                    Emit("{\"type\":\"selection_gesture\",\"kind\":\"" + kind + "\",\"x\":" + info.pt.x + ",\"y\":" + info.pt.y + ",\"pid\":" + pid + "}");
                } else {
                    Emit("{\"type\":\"click_outside\",\"x\":" + info.pt.x + ",\"y\":" + info.pt.y + ",\"pid\":" + pid + "}");
                }
            } else if (msg == WM_RBUTTONDOWN) {
                string cls;
                uint pid = GetPidAtPoint(info.pt, out cls);
                Emit("{\"type\":\"click_outside\",\"x\":" + info.pt.x + ",\"y\":" + info.pt.y + ",\"pid\":" + pid + "}");
            }
        }
        return CallNextHookEx(_hookID, nCode, wParam, lParam);
    }

    private static string TryReadUiaSelection() {
        try {
            AutomationElement focused = AutomationElement.FocusedElement;
            if (focused == null) return "";
            object patternObj;
            if (focused.TryGetCurrentPattern(TextPattern.Pattern, out patternObj)) {
                TextPattern tp = patternObj as TextPattern;
                if (tp != null) {
                    var ranges = tp.GetSelection();
                    if (ranges != null && ranges.Length > 0) {
                        string txt = ranges[0].GetText(4000);
                        if (!string.IsNullOrWhiteSpace(txt)) {
                            return txt.Trim();
                        }
                    }
                }
            }
        } catch {
            // 非 UIA TextPattern 軟體（Chrome / PDF / LINE / Word 部分視圖）改由下方精準 SendInput(Ctrl+C) 讀取
        }
        return "";
    }

    private static uint SendCtrlC() {
        // 等待使用者放開 Alt/Shift（例如從全域快捷鍵 Alt+Q 觸發時）
        for (int i = 0; i < 14; i++) {
            bool altDown = (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
            bool shiftDown = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
            if (!altDown && !shiftDown) break;
            Thread.Sleep(25);
        }

        INPUT[] inputs = new INPUT[4];
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].u.ki = new KEYBDINPUT { wVk = VK_CONTROL, dwFlags = 0 };
        inputs[1].type = INPUT_KEYBOARD;
        inputs[1].u.ki = new KEYBDINPUT { wVk = VK_C, dwFlags = 0 };
        inputs[2].type = INPUT_KEYBOARD;
        inputs[2].u.ki = new KEYBDINPUT { wVk = VK_C, dwFlags = KEYEVENTF_KEYUP };
        inputs[3].type = INPUT_KEYBOARD;
        inputs[3].u.ki = new KEYBDINPUT { wVk = VK_CONTROL, dwFlags = KEYEVENTF_KEYUP };

        return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void Run() {
        using (Process curProcess = Process.GetCurrentProcess())
        using (ProcessModule curModule = curProcess.MainModule) {
            _hookID = SetWindowsHookEx(WH_MOUSE_LL, _proc, GetModuleHandle(curModule.ModuleName), 0);
        }

        int inputSize = Marshal.SizeOf(typeof(INPUT));

        Thread stdinThread = new Thread(() => {
            try {
                string line;
                while ((line = Console.ReadLine()) != null) {
                    string cmd = line.Trim();
                    if (cmd == "EXIT") {
                        Application.Exit();
                        break;
                    } else if (cmd == "WATCH_ON") {
                        _autoWatchEnabled = true;
                    } else if (cmd == "WATCH_OFF") {
                        _autoWatchEnabled = false;
                    } else if (cmd.StartsWith("READ_UIA:")) {
                        string reqId = cmd.Substring(9);
                        string txt = TryReadUiaSelection();
                        uint seq = GetClipboardSequenceNumber();
                        Emit("{\"type\":\"uia_result\",\"id\":\"" + EscapeJson(reqId) + "\",\"text\":\"" + EscapeJson(txt) + "\",\"clipSeq\":" + seq + ",\"inputSize\":" + inputSize + "}");
                    } else if (cmd.StartsWith("SEND_COPY:")) {
                        string reqId = cmd.Substring(10);
                        uint beforeSeq = GetClipboardSequenceNumber();
                        uint sentCount = SendCtrlC();
                        uint afterSeq = beforeSeq;
                        for (int i = 0; i < 16; i++) {
                            Thread.Sleep(15);
                            afterSeq = GetClipboardSequenceNumber();
                            if (afterSeq != beforeSeq) break;
                        }
                        POINT curPt;
                        GetCursorPos(out curPt);
                        Emit("{\"type\":\"copy_done\",\"id\":\"" + EscapeJson(reqId) + "\",\"sent\":" + sentCount + ",\"changed\":" + (afterSeq != beforeSeq ? "true" : "false") + ",\"x\":" + curPt.x + ",\"y\":" + curPt.y + "}");
                    }
                }
            } catch {
                Application.Exit();
            }
        });
        stdinThread.IsBackground = true;
        stdinThread.Start();

        Emit("{\"type\":\"ready\",\"inputSize\":" + inputSize + "}");
        Application.Run();
        if (_hookID != IntPtr.Zero) {
            UnhookWindowsHookEx(_hookID);
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Windows.Forms, UIAutomationClient, UIAutomationTypes
[KzSelectionHost]::Run()
