/**
 * selectionWatcher.js - 跨平台全域選取文字監聽與安全無損取字服務
 * Windows：啟動常駐低耗能 PowerShell Win32 Mouse Hook + UI Automation + 安全 Ctrl+C 剪貼簿還原
 * macOS  ：啟動常駐原生 JXA Cocoa NSEvent 全域滑鼠監聽 + Accessibility AXSelectedText + CGEvent Cmd+C 無損還原
 */

'use strict';

const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { app, clipboard, screen } = require('electron');

function appendWatcherLog(line) {
  try {
    const dir = app && typeof app.getPath === 'function' ? app.getPath('userData') : '';
    if (!dir) return;
    const logPath = path.join(dir, 'watcher-status.log');
    const entry = `${new Date().toISOString()} ${line}\n`;
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 32768) {
      fs.writeFileSync(logPath, entry, 'utf8');
    } else {
      fs.appendFileSync(logPath, entry, 'utf8');
    }
  } catch (_) {}
}

function resolveUnpackedScriptPath(filename) {
  const rawPath = path.join(__dirname, filename);
  if (rawPath.includes('app.asar')) {
    const unpacked = rawPath.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return rawPath;
}

function hasClipboardImage() {
  try {
    const formats = clipboard.availableFormats();
    if (!formats.some((f) => f.startsWith('image/'))) return false;
    const img = clipboard.readImage();
    return Boolean(img && !img.isEmpty());
  } catch (_) {
    return false;
  }
}

/**
 * 建立剪貼簿完整快照（文字、HTML、RTF、圖片），以便暫借 Ctrl+C 取字後立刻無損還原
 */
function snapshotClipboard() {
  try {
    const formats = clipboard.availableFormats();
    const snap = {
      text: clipboard.readText(),
      html: formats.includes('text/html') ? clipboard.readHTML() : '',
      rtf: formats.includes('text/rtf') ? clipboard.readRTF() : '',
      image: formats.some((f) => f.startsWith('image/')) ? clipboard.readImage() : null
    };
    return snap;
  } catch (_) {
    return { text: '', html: '', rtf: '', image: null };
  }
}

/**
 * 還原先前備份的剪貼簿內容
 */
function restoreClipboard(snap) {
  if (!snap) return;
  try {
    const payload = {};
    if (snap.text) payload.text = snap.text;
    if (snap.html) payload.html = snap.html;
    if (snap.rtf) payload.rtf = snap.rtf;
    if (snap.image && !snap.image.isEmpty()) payload.image = snap.image;
    if (Object.keys(payload).length > 0) {
      clipboard.write(payload);
    } else {
      clipboard.clear();
    }
  } catch (_) {}
}

class SelectionWatcher {
  /**
   * @param {{ onSelection: (info: {text: string, x: number, y: number}) => void, onClickOutside: (pt: {x: number, y: number, pid: number}) => void, isOwnPid: (pid: number) => boolean }} handlers
   */
  constructor(handlers) {
    this.handlers = handlers;
    this.child = null;
    this.ready = false;
    this.enabled = true;
    this.pendingReqs = new Map();
    this.reqSeq = 0;
    this.isReading = false;
    this.stdoutBuffer = '';
  }

  start(autoWatchEnabled = true) {
    this.enabled = Boolean(autoWatchEnabled);
    if (process.platform !== 'win32' && process.platform !== 'darwin') return;
    if (this.child) {
      this.setAutoWatch(this.enabled);
      return;
    }

    if (process.platform === 'win32') {
      const scriptPath = resolveUnpackedScriptPath('win-selection-watcher.ps1');
      if (!fs.existsSync(scriptPath)) return;

      this.child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
    } else if (process.platform === 'darwin') {
      const scriptPath = resolveUnpackedScriptPath('mac-selection-watcher.js');
      if (!fs.existsSync(scriptPath)) return;

      this.child = spawn(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', scriptPath],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
    }

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.stdoutBuffer += chunk;
      let nlIdx;
      while ((nlIdx = this.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = this.stdoutBuffer.slice(0, nlIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nlIdx + 1);
        if (line) this._handleMessage(line);
      }
    });

    this.child.on('exit', () => {
      this.child = null;
      this.ready = false;
      for (const [, pending] of this.pendingReqs) {
        pending.resolve(null);
      }
      this.pendingReqs.clear();
    });
  }

  setAutoWatch(enabled) {
    this.enabled = Boolean(enabled);
    if (this.child && this.child.stdin && !this.child.stdin.destroyed) {
      try {
        this.child.stdin.write(this.enabled ? 'WATCH_ON\n' : 'WATCH_OFF\n');
      } catch (_) {}
    }
  }

  stop() {
    if (this.child) {
      const proc = this.child;
      try {
        proc.stdin.write('EXIT\n');
        proc.stdin.end();
      } catch (_) {}
      setTimeout(() => {
        try { proc.kill(); } catch (_) {}
        if (this.child === proc) this.child = null;
      }, 250);
    }
  }

  _sendHelperRequest(commandPrefix, timeoutMs = 600) {
    return new Promise((resolve) => {
      if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
        resolve(null);
        return;
      }
      const id = String(++this.reqSeq);
      const timer = setTimeout(() => {
        this.pendingReqs.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pendingReqs.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        }
      });
      try {
        this.child.stdin.write(`${commandPrefix}:${id}\n`);
      } catch (_) {
        clearTimeout(timer);
        this.pendingReqs.delete(id);
        resolve(null);
      }
    });
  }

  _handleMessage(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      return;
    }

    if (msg.type === 'ready') {
      this.ready = true;
      appendWatcherLog(`ready platform=${msg.platform || process.platform} trusted=${msg.trusted}`);
      this.setAutoWatch(this.enabled);
      return;
    }

    if (msg.type === 'uia_result' || msg.type === 'copy_done' || msg.type === 'resp') {
      const pending = this.pendingReqs.get(String(msg.id));
      if (pending) {
        this.pendingReqs.delete(String(msg.id));
        pending.resolve(msg);
      }
      return;
    }

    if (msg.type === 'click_outside') {
      const isOwn = Boolean(this.handlers.isOwnPid && this.handlers.isOwnPid(msg.pid));
      this.handlers.onClickOutside?.({ x: msg.x, y: msg.y, pid: msg.pid, isOwn });
      return;
    }

    if (msg.type === 'selection_gesture') {
      if (!this.enabled) return;
      if (this.handlers.isOwnPid && this.handlers.isOwnPid(msg.pid)) return;
      appendWatcherLog(`gesture kind=${msg.kind} owner=${msg.owner || ''} pid=${msg.pid}`);
      // 使用 Electron DPI 獨立座標（screen.getCursorScreenPoint）確保多螢幕與縮放精準定位
      // 略等 55~80ms 讓 Chrome / Edge / Word / PDF / LINE 及觸控板三指拖移完成反白選取提交後再取字
      const dipPt = screen.getCursorScreenPoint();
      const settleMs = process.platform === 'darwin' ? 80 : 55;
      setTimeout(async () => {
        const captured = await this.captureSelectedTextAt(dipPt.x, dipPt.y, false);
        if (!captured) {
          this.handlers.onClickOutside?.({ x: dipPt.x, y: dipPt.y, pid: msg.pid, isOwn: false });
        }
      }, settleMs);
    }
  }

  /**
   * 擷取目前前景視窗被反白選取的文字（優先 UIA 無干擾，失敗再無損備份剪貼簿發送 Ctrl+C）
   * @param {number} dipX Electron DIP X 座標
   * @param {number} dipY Electron DIP Y 座標
   * @param {boolean} fromHotkey 是否由全域快捷鍵觸發
   */
  async captureSelectedTextAt(dipX, dipY, fromHotkey = false) {
    if (this.isReading) return null;
    this.isReading = true;
    try {
      let text = '';

      if (process.platform === 'win32') {
        if (!this.child) this.start(this.enabled);
        // 1. 先嘗試 Windows UI Automation（0 干擾剪貼簿，同時自動檢查捲軸、清單與 HCL Notes 視界防護）
        const uiaCmd = fromHotkey ? 'READ_UIA_HOTKEY' : 'READ_UIA';
        const uiaRes = await this._sendHelperRequest(uiaCmd, 380);
        if (uiaRes && uiaRes.text && uiaRes.text.trim()) {
          text = uiaRes.text.trim();
        }

        // 若自動監聽判定為捲軸／非文字控制項／HCL Notes 視界或 UIA 明確為空選區，絕不自動發送 Ctrl+C，避免誤跳按鈕或誤複製文件
        const shouldSkipAutoCopy = !fromHotkey && Boolean(uiaRes && (uiaRes.skipCopy || uiaRes.hasZeroSelection));

        // 2. 若目標軟體未支援 UIA TextPattern（如 Chrome / PDF / LINE / Notes 已開啟文件），安全暫借剪貼簿執行 Ctrl+C 後立即還原
        let copyRes = null;
        if (!text && !shouldSkipAutoCopy) {
          const snap = snapshotClipboard();
          copyRes = await this._sendHelperRequest('SEND_COPY', 700);
          if (copyRes && copyRes.changed) {
            const copied = (clipboard.readText() || '').trim();
            if (copied) {
              text = copied;
              restoreClipboard(snap);
            } else if (!hasClipboardImage()) {
              restoreClipboard(snap);
            }
          }
        }
        appendWatcherLog(`win capture fromHotkey=${fromHotkey} skipCopy=${Boolean(uiaRes?.skipCopy)} zeroSel=${Boolean(uiaRes?.hasZeroSelection)} reason=${uiaRes?.reason || ''} copyChanged=${Boolean(copyRes?.changed)} textLen=${text.length}`);
      } else if (process.platform === 'darwin') {
        if (!this.child) this.start(this.enabled);

        // 1. 先嘗試 macOS Accessibility API (AXSelectedText / AXTextMarkerRange / AXStringForRange)，0 干擾剪貼簿且支援停用複製的電子書頁面
        const axRes = await this._sendHelperRequest('READ_AX', 650);
        if (axRes && axRes.text && axRes.text.trim()) {
          text = axRes.text.trim();
        }

        // 2. 若目標軟體未暴露 AXSelectedText（如 Chrome / PDF / LINE / Word / Electron），
        //    透過 CoreGraphics CGEventPost 發送 Cmd+C 並以 NSPasteboard.changeCount 驗證後無損還原剪貼簿
        let copyRes = null;
        if (!text && !(axRes && axRes.hasZeroSelection && !fromHotkey)) {
          const snap = snapshotClipboard();
          const prevText = snap.text || '';
          copyRes = await this._sendHelperRequest('SEND_COPY', 950);
          if (copyRes && copyRes.changed) {
            const copied = (clipboard.readText() || '').trim();
            if (copied) {
              text = copied;
              restoreClipboard(snap);
            } else if (!hasClipboardImage()) {
              // 若剪貼簿變更但內容為圖片（例如 Smart Screen OCR 或系統截圖工具剛存入截圖），絕不覆寫清除
              restoreClipboard(snap);
            }
          } else if (copyRes === null && fromHotkey) {
            // 若輔助進程尚未就緒，快捷鍵模式改以 AppleScript 作為備援
            await new Promise((resolve) => {
              execFile('osascript', ['-e', 'tell application "System Events" to keystroke "c" using command down'], { timeout: 1000 }, () => resolve());
            });
            await new Promise((r) => setTimeout(r, 140));
            const copied = (clipboard.readText() || '').trim();
            if (copied && (fromHotkey || copied !== prevText)) {
              text = copied;
              restoreClipboard(snap);
            } else if (!hasClipboardImage()) {
              restoreClipboard(snap);
            }
          }
        }
        appendWatcherLog(`capture fromHotkey=${fromHotkey} axTrusted=${axRes?.trusted} axMethod=${axRes?.method || ''} axLen=${axRes?.text?.length || 0} axRole=${axRes?.role || ''} copyChanged=${copyRes?.changed} copyUntrusted=${copyRes?.untrusted} textLen=${text.length}`);
      }

      if (text && text.length <= 2000) {
        this.handlers.onSelection?.({ text, x: dipX, y: dipY, fromHotkey });
        return text;
      }
      return null;
    } finally {
      this.isReading = false;
    }
  }
}

module.exports = { SelectionWatcher };
