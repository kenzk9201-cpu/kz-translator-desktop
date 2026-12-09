# win-selection-watcher.ps1 - Windows 全域滑鼠選字監聽與 64 位元精準 SendInput 取字引擎
# 修正重點：
#   1. InputUnion 補齊 MOUSEINPUT (32 bytes) 使 64 位元 Marshal.SizeOf(typeof(INPUT)) 精確等於 40 bytes，
#      徹底解決 Chrome / Word / PDF / LINE / VS Code 等非記事本軟體 SendInput(Ctrl+C) 靜默失敗問題。
#   2. 啟用 Per-Monitor DPI V2 感知，確保多螢幕／縮放環境下 Hook 座標、視窗邊界、捲軸區域與 UIA FromPoint 完全對齊。
#   3. 全面防誤觸機制（Hook 層快速過濾 + 背景執行緒深層驗證）：
#      - 捲軸（Win32 ScrollBar、WM_NCHITTEST HTVSCROLL/HTHSCROLL、GetScrollBarInfo、瀏覽器右側／底部捲軸區、UIA ScrollBar/Thumb）
#      - 視窗移動／縮放、調整大小游標、標題列／工具列／按鈕／核取方塊／清單與樹狀檢視
#      - HCL Notes Client 視界（nlnotes/notes2 的 IRIS.view / NotesLineView / 核取方塊 / 視界捲軸），
#        避免在 Notes 視界勾選文件或拉捲軸時誤送 Ctrl+C 導致自動複製文件，同時完整保留「開啟文件內選字翻譯」。

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$csharp = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Forms;
using System.Windows.Automation;

public class KzSelectionHost {
    private const int WH_MOUSE_LL = 14;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_RBUTTONDOWN = 0x0204;
    private const uint WM_NCHITTEST = 0x0084;
    private const uint SMTO_ABORTIFHUNG = 0x0002;
    private const uint GA_ROOT = 2;

    private const int HTNOWHERE = 0;
    private const int HTCLIENT = 1;
    private const int HTTRANSPARENT = -1;

    private const uint OBJID_HSCROLL = 0xFFFFFFFA;
    private const uint OBJID_VSCROLL = 0xFFFFFFFB;
    private const int STATE_SYSTEM_INVISIBLE = 0x00008000;

    private const int IDC_SIZENWSE = 32642;
    private const int IDC_SIZENESW = 32643;
    private const int IDC_SIZEWE = 32644;
    private const int IDC_SIZENS = 32645;
    private const int IDC_SIZEALL = 32646;

    private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
    private static LowLevelMouseProc _proc = HookCallback;
    private static IntPtr _hookID = IntPtr.Zero;

    private static bool _mouseDown = false;
    private static int _downX = 0;
    private static int _downY = 0;
    private static IntPtr _downHwnd = IntPtr.Zero;
    private static IntPtr _downRootHwnd = IntPtr.Zero;
    private static string _downCls = "";
    private static RECT _downRootRect;
    private static bool _downHasRootRect = false;
    private static bool _downBlocked = false;

    // 記錄最近一次有效手勢的起點與目標視窗，供背景執行緒進行 WM_NCHITTEST / UIA / 行程安全檢查
    private static readonly object _gestureLock = new object();
    private static int _lastGestureDownX = 0;
    private static int _lastGestureDownY = 0;
    private static IntPtr _lastGestureDownHwnd = IntPtr.Zero;
    private static IntPtr _lastGestureDownRootHwnd = IntPtr.Zero;
    private static string _lastGestureDownCls = "";
    private static uint _lastGesturePid = 0;

    private static long _lastUpTick = 0;
    private static int _lastUpX = 0;
    private static int _lastUpY = 0;
    private static bool _autoWatchEnabled = true;
    private static readonly object _outLock = new object();
    private static HashSet<IntPtr> _resizeCursors = new HashSet<IntPtr>();

    // 非文字選取類別：捲軸、按鈕、工具列、清單／樹狀檢視、HCL Notes 視界等（絕不可對其送出 Ctrl+C）
    private static readonly HashSet<string> BLOCKED_WINDOW_CLASSES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "Progman",
        "WorkerW",
        "NotifyIconOverflowWindow",
        "TaskListThumbnailWnd",
        "ScrollBar",
        "NotesScrollBar",
        "NetUIScrollBar",
        "msctls_trackbar32",
        "msctls_statusbar32",
        "SysHeader32",
        "ToolbarWindow32",
        "ReBarWindow32",
        "SysTabControl32",
        "Button",
        "ComboBox",
        "ComboLBox",
        "SysListView32",
        "SysTreeView32",
        "IRIS.view",
        "NotesLineView",
        "IRIS.odlistList",
        "IRIS.nav",
        "IRIS.outline",
        "IRIS.workspace",
        "NotesWorkspace",
        "IRIS.bmpbutton",
        "IRIS.button"
    };

    // 非文字選取的 UI Automation 控制項類型（捲軸、核取方塊、按鈕、清單、樹狀、表格列等）
    private static readonly HashSet<string> BLOCKED_UIA_CONTROL_TYPES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "ControlType.ScrollBar",
        "ControlType.Thumb",
        "ControlType.TitleBar",
        "ControlType.MenuBar",
        "ControlType.Menu",
        "ControlType.MenuItem",
        "ControlType.ToolBar",
        "ControlType.Slider",
        "ControlType.Header",
        "ControlType.HeaderItem",
        "ControlType.Tab",
        "ControlType.TabItem",
        "ControlType.Button",
        "ControlType.SplitButton",
        "ControlType.CheckBox",
        "ControlType.RadioButton",
        "ControlType.ComboBox",
        "ControlType.List",
        "ControlType.ListItem",
        "ControlType.Tree",
        "ControlType.TreeItem",
        "ControlType.DataGrid",
        "ControlType.DataItem",
        "ControlType.Table"
    };

    // 若 UIA 父節點屬於這些容器，代表點到捲軸箭頭／工具列／標題列／分頁列等非內文元件
    private static readonly HashSet<string> BLOCKED_UIA_PARENT_TYPES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "ControlType.ScrollBar",
        "ControlType.TitleBar",
        "ControlType.MenuBar",
        "ControlType.Menu",
        "ControlType.ToolBar",
        "ControlType.Header",
        "ControlType.Tab"
    };

    // HCL Notes Client 相關行程名稱
    private static readonly HashSet<string> NOTES_PROCESS_NAMES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "nlnotes",
        "notes2",
        "notes"
    };

    // 截圖／OCR 框選工具：拖曳為截圖操作，自動監聽時略過以免干擾圖片剪貼簿
    private static readonly HashSet<string> SCREENSHOT_PROCESS_NAMES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "smart screen ocr",
        "snippingtool",
        "screenclippinghost",
        "sharex",
        "snagit32",
        "greenshot"
    };

    // 瀏覽器行程：Google Docs / Sheets / Figma / PDF.js 等 Canvas 網頁會將焦點放在隱藏輸入代理，
    // 其 UIA TextPattern.GetSelection() 永遠回報空選區，因此瀏覽器內不可用 hasZeroSelection 阻擋 Ctrl+C 備援
    private static readonly HashSet<string> BROWSER_PROCESS_NAMES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "chrome",
        "msedge",
        "firefox",
        "brave",
        "vivaldi",
        "opera",
        "arc"
    };

    public static bool IsBrowserProcessName(string procName) {
        return !string.IsNullOrEmpty(procName) && BROWSER_PROCESS_NAMES.Contains(procName);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT {
        public int x;
        public int y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SCROLLBARINFO {
        public int cbSize;
        public RECT rcScrollBar;
        public int dxyLineButton;
        public int xyThumbTop;
        public int xyThumbBottom;
        public int reserved;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)]
        public int[] rgstate;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO {
        public int cbSize;
        public int flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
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
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetParent(IntPtr hWnd);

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

    [DllImport("user32.dll")]
    private static extern bool GetCursorInfo(ref CURSORINFO pci);

    [DllImport("user32.dll")]
    private static extern IntPtr LoadCursor(IntPtr hInstance, int lpCursorName);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern bool GetScrollBarInfo(IntPtr hwnd, uint idObject, ref SCROLLBARINFO psbi);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    private static void EnableDpiAwareness() {
        try {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        } catch {}
        try {
            SetProcessDPIAware();
        } catch {}
    }

    private static void InitResizeCursors() {
        try {
            int[] ids = new int[] { IDC_SIZENWSE, IDC_SIZENESW, IDC_SIZEWE, IDC_SIZENS, IDC_SIZEALL };
            foreach (int id in ids) {
                IntPtr h = LoadCursor(IntPtr.Zero, id);
                if (h != IntPtr.Zero) _resizeCursors.Add(h);
            }
        } catch {}
    }

    private static bool IsResizeCursor() {
        try {
            if (_resizeCursors.Count == 0) return false;
            CURSORINFO ci = new CURSORINFO();
            ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
            if (GetCursorInfo(ref ci) && ci.hCursor != IntPtr.Zero) {
                return _resizeCursors.Contains(ci.hCursor);
            }
        } catch {}
        return false;
    }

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

    private static string SafeGetClassName(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return "";
        try {
            StringBuilder cls = new StringBuilder(96);
            GetClassName(hwnd, cls, cls.Capacity);
            return cls.ToString();
        } catch {
            return "";
        }
    }

    public static bool IsBlockedClassName(string className) {
        if (string.IsNullOrEmpty(className)) return false;
        if (BLOCKED_WINDOW_CLASSES.Contains(className)) return true;
        if (className.IndexOf("scrollbar", StringComparison.OrdinalIgnoreCase) >= 0) return true;
        return false;
    }

    public static bool IsBlockedControlTypeName(string programmaticName) {
        if (string.IsNullOrEmpty(programmaticName)) return false;
        return BLOCKED_UIA_CONTROL_TYPES.Contains(programmaticName);
    }

    // 判斷是否為 HCL Notes 已開啟文件／郵件之可選字編輯或瀏覽器區域（非視界列表）
    public static bool IsNotesDocumentSurface(string className, string uiaControlType) {
        if (!string.IsNullOrEmpty(className)) {
            if (className.IndexOf("tedit", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (className.IndexOf("richtext", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (className.IndexOf("richedit", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (className.Equals("Edit", StringComparison.OrdinalIgnoreCase)) return true;
            if (className.IndexOf("Chrome_RenderWidgetHost", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (className.IndexOf("Internet Explorer_Server", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (className.IndexOf("Mozilla", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (className.IndexOf("WebView", StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        if (!string.IsNullOrEmpty(uiaControlType)) {
            if (uiaControlType.Equals("ControlType.Document", StringComparison.OrdinalIgnoreCase)) return true;
            if (uiaControlType.Equals("ControlType.Edit", StringComparison.OrdinalIgnoreCase)) return true;
            if (uiaControlType.Equals("ControlType.Text", StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    // 判斷座標是否落在視窗／捲動容器右側直捲軸或底部橫捲軸帶內（處理瀏覽器與 Electron 自繪捲軸）
    public static bool IsPointOnEdgeScrollbarStrip(int left, int top, int right, int bottom, int x, int y, int stripPx) {
        int w = right - left;
        int h = bottom - top;
        if (w < 120 || h < 80) return false;
        bool onRightVScroll = (y >= top && y <= bottom && x >= right - stripPx && x <= right + 2);
        bool onBottomHScroll = (x >= left && x <= right && y >= bottom - stripPx && y <= bottom + 2);
        return onRightVScroll || onBottomHScroll;
    }

    private static int GetScrollBarStripPx(IntPtr hwnd) {
        uint dpi = 96;
        try {
            if (hwnd != IntPtr.Zero) {
                uint d = GetDpiForWindow(hwnd);
                if (d >= 72 && d <= 480) dpi = d;
            }
        } catch {}
        // Windows 標準捲軸寬度為 17px @ 96 DPI，額外保留 3px 容錯邊界以涵蓋自繪／覆蓋式捲軸
        int scaled = (int)Math.Ceiling(17.0 * dpi / 96.0) + 3;
        return Math.Max(20, scaled);
    }

    private static bool TryGetClientScreenRect(IntPtr hwnd, out RECT screenRect) {
        screenRect = new RECT();
        if (hwnd == IntPtr.Zero) return false;
        RECT cr;
        if (!GetClientRect(hwnd, out cr)) return false;
        POINT tl = new POINT { x = cr.Left, y = cr.Top };
        POINT br = new POINT { x = cr.Right, y = cr.Bottom };
        if (!ClientToScreen(hwnd, ref tl) || !ClientToScreen(hwnd, ref br)) return false;
        screenRect.Left = tl.x;
        screenRect.Top = tl.y;
        screenRect.Right = br.x;
        screenRect.Bottom = br.y;
        return true;
    }

    private static bool IsPointOnWindowScrollbarStrip(IntPtr hwnd, IntPtr rootHwnd, int x, int y) {
        int strip = GetScrollBarStripPx(hwnd != IntPtr.Zero ? hwnd : rootHwnd);
        RECT r;
        if (hwnd != IntPtr.Zero && TryGetClientScreenRect(hwnd, out r)) {
            if (IsPointOnEdgeScrollbarStrip(r.Left, r.Top, r.Right, r.Bottom, x, y, strip)) return true;
        }
        if (rootHwnd != IntPtr.Zero && rootHwnd != hwnd && TryGetClientScreenRect(rootHwnd, out r)) {
            if (IsPointOnEdgeScrollbarStrip(r.Left, r.Top, r.Right, r.Bottom, x, y, strip)) return true;
        }
        return false;
    }

    private static bool DidRectChange(RECT before, RECT after) {
        return Math.Abs(before.Left - after.Left) > 2 ||
               Math.Abs(before.Top - after.Top) > 2 ||
               Math.Abs(before.Right - after.Right) > 2 ||
               Math.Abs(before.Bottom - after.Bottom) > 2;
    }

    private static uint GetPidAtPoint(POINT pt, out IntPtr hwnd, out string className) {
        className = "";
        hwnd = WindowFromPoint(pt);
        if (hwnd == IntPtr.Zero) return 0;
        className = SafeGetClassName(hwnd);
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
                _downHwnd = WindowFromPoint(info.pt);
                _downCls = SafeGetClassName(_downHwnd);
                _downRootHwnd = _downHwnd != IntPtr.Zero ? GetAncestor(_downHwnd, GA_ROOT) : IntPtr.Zero;
                _downHasRootRect = _downRootHwnd != IntPtr.Zero && GetWindowRect(_downRootHwnd, out _downRootRect);
                // 在滑鼠按下當下即判定是否位於捲軸區、非文字控制項或調整大小游標（拉動捲軸到頁頂／頁底放開時亦能精準攔截）
                _downBlocked = IsBlockedClassName(_downCls) ||
                               IsResizeCursor() ||
                               IsPointOnWindowScrollbarStrip(_downHwnd, _downRootHwnd, _downX, _downY);
            } else if (msg == WM_LBUTTONUP && _mouseDown) {
                _mouseDown = false;
                long now = Environment.TickCount;
                int dx = Math.Abs(info.pt.x - _downX);
                int dy = Math.Abs(info.pt.y - _downY);
                double dist = Math.Sqrt(dx * dx + dy * dy);
                IntPtr upHwnd;
                string upCls;
                uint pid = GetPidAtPoint(info.pt, out upHwnd, out upCls);

                bool winMovedOrResized = false;
                if (_downHasRootRect && _downRootHwnd != IntPtr.Zero) {
                    RECT afterRect;
                    if (GetWindowRect(_downRootHwnd, out afterRect) && DidRectChange(_downRootRect, afterRect)) {
                        winMovedOrResized = true;
                    }
                }

                bool blockedGesture = _downBlocked || IsBlockedClassName(upCls) || winMovedOrResized;
                bool isDrag = dist >= 6.0;
                bool isDblClick = (now - _lastUpTick) <= 450 && Math.Abs(info.pt.x - _lastUpX) <= 8 && Math.Abs(info.pt.y - _lastUpY) <= 8;

                _lastUpTick = now;
                _lastUpX = info.pt.x;
                _lastUpY = info.pt.y;

                if (!blockedGesture && _autoWatchEnabled && (isDrag || isDblClick)) {
                    string kind = isDrag ? "drag" : "dblclick";
                    lock (_gestureLock) {
                        _lastGestureDownX = _downX;
                        _lastGestureDownY = _downY;
                        _lastGestureDownHwnd = _downHwnd;
                        _lastGestureDownRootHwnd = _downRootHwnd;
                        _lastGestureDownCls = _downCls;
                        _lastGesturePid = pid;
                    }
                    Emit("{\"type\":\"selection_gesture\",\"kind\":\"" + kind + "\",\"x\":" + info.pt.x + ",\"y\":" + info.pt.y + ",\"pid\":" + pid + "}");
                } else {
                    Emit("{\"type\":\"click_outside\",\"x\":" + info.pt.x + ",\"y\":" + info.pt.y + ",\"pid\":" + pid + "}");
                }
            } else if (msg == WM_RBUTTONDOWN) {
                IntPtr rHwnd;
                string cls;
                uint pid = GetPidAtPoint(info.pt, out rHwnd, out cls);
                Emit("{\"type\":\"click_outside\",\"x\":" + info.pt.x + ",\"y\":" + info.pt.y + ",\"pid\":" + pid + "}");
            }
        }
        return CallNextHookEx(_hookID, nCode, wParam, lParam);
    }

    private static bool IsNonClientHitAtPoint(IntPtr hwnd, int x, int y, out int hitCode) {
        hitCode = HTCLIENT;
        if (hwnd == IntPtr.Zero) return false;
        try {
            IntPtr lParam = new IntPtr(((y & 0xFFFF) << 16) | (x & 0xFFFF));
            IntPtr res;
            if (SendMessageTimeout(hwnd, WM_NCHITTEST, UIntPtr.Zero, lParam, SMTO_ABORTIFHUNG, 60, out res) != IntPtr.Zero) {
                hitCode = unchecked((int)res.ToInt64());
                return hitCode != HTCLIENT && hitCode != HTTRANSPARENT && hitCode != HTNOWHERE;
            }
        } catch {}
        return false;
    }

    private static bool IsPointInWin32ScrollBar(IntPtr hwnd, int x, int y) {
        if (hwnd == IntPtr.Zero) return false;
        uint[] objIds = new uint[] { OBJID_VSCROLL, OBJID_HSCROLL };
        foreach (uint objId in objIds) {
            try {
                SCROLLBARINFO sbi = new SCROLLBARINFO();
                sbi.cbSize = Marshal.SizeOf(typeof(SCROLLBARINFO));
                sbi.rgstate = new int[6];
                if (GetScrollBarInfo(hwnd, objId, ref sbi)) {
                    if ((sbi.rgstate[0] & STATE_SYSTEM_INVISIBLE) == 0) {
                        RECT r = sbi.rcScrollBar;
                        if (r.Right > r.Left && r.Bottom > r.Top &&
                            x >= r.Left - 2 && x <= r.Right + 2 &&
                            y >= r.Top - 2 && y <= r.Bottom + 2) {
                            return true;
                        }
                    }
                }
            } catch {}
        }
        return false;
    }

    private static string SafeGetProcessName(uint pid) {
        if (pid == 0) return "";
        try {
            using (Process p = Process.GetProcessById((int)pid)) {
                return p.ProcessName ?? "";
            }
        } catch {
            return "";
        }
    }

    // 在背景執行緒對自動選字手勢執行深層安全檢核（不阻塞低階滑鼠 Hook），攔截捲軸、清單與 HCL Notes 視界誤觸
    private static bool EvaluateAutoCaptureSafety(out string skipReason, out string pointUiaType, out string procName) {
        skipReason = "";
        pointUiaType = "";
        procName = "";

        int downX, downY;
        IntPtr downHwnd, downRootHwnd;
        string downCls;
        uint pid;
        lock (_gestureLock) {
            downX = _lastGestureDownX;
            downY = _lastGestureDownY;
            downHwnd = _lastGestureDownHwnd;
            downRootHwnd = _lastGestureDownRootHwnd;
            downCls = _lastGestureDownCls;
            pid = _lastGesturePid;
        }

        // 1. 檢查自身及上層父視窗類別（最多往回 4 層，攔截包在 IRIS.view / NotesLineView / ListView / ScrollBar 內的子元件）
        IntPtr cur = downHwnd;
        for (int depth = 0; depth < 4 && cur != IntPtr.Zero; depth++) {
            string cls = (depth == 0 && !string.IsNullOrEmpty(downCls)) ? downCls : SafeGetClassName(cur);
            if (IsBlockedClassName(cls)) {
                skipReason = "blocked_class:" + cls;
                return false;
            }
            if (IsPointInWin32ScrollBar(cur, downX, downY)) {
                skipReason = "win32_scrollbar_info";
                return false;
            }
            cur = GetParent(cur);
        }

        // 2. WM_NCHITTEST 檢查（攔截原生直/橫捲軸 HTVSCROLL/HTHSCROLL、標題列、視窗邊框、按鈕）
        int ht;
        if (IsNonClientHitAtPoint(downHwnd, downX, downY, out ht)) {
            skipReason = "non_client_hit:" + ht;
            return false;
        }
        if (downRootHwnd != IntPtr.Zero && downRootHwnd != downHwnd && IsNonClientHitAtPoint(downRootHwnd, downX, downY, out ht)) {
            skipReason = "root_non_client_hit:" + ht;
            return false;
        }

        // 3. UIA FromPoint 檢查滑鼠起點元件與其直接父容器
        try {
            AutomationElement ptEl = AutomationElement.FromPoint(new System.Windows.Point(downX, downY));
            if (ptEl != null) {
                ControlType ct = ptEl.Current.ControlType;
                pointUiaType = ct != null ? ct.ProgrammaticName : "";
                if (IsBlockedControlTypeName(pointUiaType)) {
                    skipReason = "uia_point:" + pointUiaType;
                    return false;
                }
                AutomationElement parent = TreeWalker.RawViewWalker.GetParent(ptEl);
                if (parent != null) {
                    ControlType pct = parent.Current.ControlType;
                    string pName = pct != null ? pct.ProgrammaticName : "";
                    if (BLOCKED_UIA_PARENT_TYPES.Contains(pName)) {
                        skipReason = "uia_parent:" + pName;
                        return false;
                    }
                }
            }
        } catch {}

        // 4. 針對特定應用程式做額外安全防護（HCL Notes 視界 / 檔案總管檔案清單 / 截圖軟體）
        procName = SafeGetProcessName(pid);
        if (!string.IsNullOrEmpty(procName)) {
            if (SCREENSHOT_PROCESS_NAMES.Contains(procName)) {
                skipReason = "screenshot_app:" + procName;
                return false;
            }
            if (procName.Equals("explorer", StringComparison.OrdinalIgnoreCase) &&
                downCls.Equals("DirectUIHWND", StringComparison.OrdinalIgnoreCase) &&
                !pointUiaType.Equals("ControlType.Edit", StringComparison.OrdinalIgnoreCase)) {
                skipReason = "explorer_list";
                return false;
            }
            if (NOTES_PROCESS_NAMES.Contains(procName)) {
                // 在 HCL Notes 內僅允許已開啟文件／郵件之文字區域（IRIS.tedit / 內嵌瀏覽器 / Edit / UIA Document|Edit|Text），
                // 視界（View）清單、勾選文件或拖拉視界捲軸一律攔截，絕不自動發送 Ctrl+C 複製文件！
                bool isDocSurface = IsNotesDocumentSurface(downCls, pointUiaType);
                if (!isDocSurface) {
                    string focusType = "";
                    try {
                        AutomationElement f = AutomationElement.FocusedElement;
                        if (f != null && f.Current.ControlType != null) {
                            focusType = f.Current.ControlType.ProgrammaticName;
                        }
                    } catch {}
                    if (!IsNotesDocumentSurface("", focusType)) {
                        skipReason = "notes_non_document:" + downCls + "|" + pointUiaType + "|" + focusType;
                        return false;
                    }
                }
            }
        }

        return true;
    }

    private static string TryReadUiaSelection(out bool hasZeroSelection, out bool focusedNonText, out string focusReason) {
        hasZeroSelection = false;
        focusedNonText = false;
        focusReason = "";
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
                        // 控制項明確回傳長度為 0 的折疊游標選區，代表目前沒有反白選字，不應誤送 Ctrl+C
                        hasZeroSelection = true;
                        return "";
                    }
                }
            }

            ControlType fct = focused.Current.ControlType;
            string fName = fct != null ? fct.ProgrammaticName : "";
            if (IsBlockedControlTypeName(fName)) {
                focusedNonText = true;
                focusReason = "uia_focused:" + fName;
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
        EnableDpiAwareness();
        InitResizeCursors();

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
                    } else if (cmd.StartsWith("READ_UIA:") || cmd.StartsWith("READ_UIA_HOTKEY:")) {
                        bool isHotkey = cmd.StartsWith("READ_UIA_HOTKEY:");
                        string reqId = isHotkey ? cmd.Substring(16) : cmd.Substring(9);
                        uint seq = GetClipboardSequenceNumber();

                        string detectedProcName = "";
                        if (!isHotkey) {
                            string skipReason;
                            string pointUiaType;
                            if (!EvaluateAutoCaptureSafety(out skipReason, out pointUiaType, out detectedProcName)) {
                                Emit("{\"type\":\"uia_result\",\"id\":\"" + EscapeJson(reqId) + "\",\"text\":\"\",\"skipCopy\":true,\"hasZeroSelection\":false,\"reason\":\"" + EscapeJson(skipReason) + "\",\"clipSeq\":" + seq + ",\"inputSize\":" + inputSize + "}");
                                continue;
                            }
                        }

                        bool hasZeroSelection;
                        bool focusedNonText;
                        string focusReason;
                        string txt = TryReadUiaSelection(out hasZeroSelection, out focusedNonText, out focusReason);
                        // 瀏覽器內的 Canvas 應用（如 Google Docs）焦點位於隱藏代理 iframe，UIA 會誤報空選區；改允許安全 Ctrl+C 取字
                        if (hasZeroSelection && IsBrowserProcessName(detectedProcName)) {
                            hasZeroSelection = false;
                        }
                        bool skipCopy = !isHotkey && focusedNonText;
                        Emit("{\"type\":\"uia_result\",\"id\":\"" + EscapeJson(reqId) + "\",\"text\":\"" + EscapeJson(txt) + "\",\"skipCopy\":" + (skipCopy ? "true" : "false") + ",\"hasZeroSelection\":" + (hasZeroSelection ? "true" : "false") + ",\"reason\":\"" + EscapeJson(focusReason) + "\",\"clipSeq\":" + seq + ",\"inputSize\":" + inputSize + "}");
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

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Windows.Forms, WindowsBase, UIAutomationClient, UIAutomationTypes
[KzSelectionHost]::Run()
