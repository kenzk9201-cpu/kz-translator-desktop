/**
 * selectionWatcher.js - 跨平台全域選取文字監聽與安全無損取字服務
 * Windows：啟動常駐低耗能 PowerShell Win32 Mouse Hook + UI Automation + 安全 Ctrl+C 剪貼簿還原
 * macOS  ：支援全域快捷鍵觸發 AppleScript Cmd+C 與剪貼簿無損還原
 */

'use strict';

const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { clipboard, screen } = require('electron');

function resolveUnpackedPs1Path() {
  const rawPath = path.join(__dirname, 'win-selection-watcher.ps1');
  if (rawPath.includes('app.asar')) {
    const unpacked = rawPath.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return rawPath;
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
    if (process.platform !== 'win32') return;
    if (this.child) {
      this.setAutoWatch(this.enabled);
      return;
    }

    const scriptPath = resolveUnpackedPs1Path();
    if (!fs.existsSync(scriptPath)) return;

    this.child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );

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
      try {
        this.child.stdin.write('EXIT\n');
      } catch (_) {}
      setTimeout(() => {
        if (this.child) {
          try { this.child.kill(); } catch (_) {}
          this.child = null;
        }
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
      this.setAutoWatch(this.enabled);
      return;
    }

    if (msg.type === 'uia_result' || msg.type === 'copy_done') {
      const pending = this.pendingReqs.get(String(msg.id));
      if (pending) {
        this.pendingReqs.delete(String(msg.id));
        pending.resolve(msg);
      }
      return;
    }

    if (msg.type === 'click_outside') {
      if (this.handlers.isOwnPid && this.handlers.isOwnPid(msg.pid)) return;
      this.handlers.onClickOutside?.({ x: msg.x, y: msg.y, pid: msg.pid });
      return;
    }

    if (msg.type === 'selection_gesture') {
      if (!this.enabled) return;
      if (this.handlers.isOwnPid && this.handlers.isOwnPid(msg.pid)) return;
      // 使用 Electron DPI 獨立座標（screen.getCursorScreenPoint）確保多螢幕與縮放精準定位
      // 略等 55ms 讓 Chrome / Word / PDF / LINE 等視窗完成滑鼠反白選取提交後再取字
      const dipPt = screen.getCursorScreenPoint();
      setTimeout(() => {
        this.captureSelectedTextAt(dipPt.x, dipPt.y, false);
      }, 55);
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
        // 1. 先嘗試 Windows UI Automation（0 干擾剪貼簿，適用記事本/Word/Edge/Chrome/VS Code）
        const uiaRes = await this._sendHelperRequest('READ_UIA', 320);
        if (uiaRes && uiaRes.text && uiaRes.text.trim()) {
          text = uiaRes.text.trim();
        }

        // 2. 若目標軟體未支援 UIA TextPattern（如 PDF/LINE/Notes），安全暫借剪貼簿執行 Ctrl+C 後立即還原
        if (!text) {
          const snap = snapshotClipboard();
          const copyRes = await this._sendHelperRequest('SEND_COPY', 700);
          if (copyRes && copyRes.changed) {
            const copied = (clipboard.readText() || '').trim();
            if (copied) text = copied;
          }
          restoreClipboard(snap);
        }
      } else if (process.platform === 'darwin') {
        const snap = snapshotClipboard();
        const prevText = snap.text || '';
        await new Promise((resolve) => {
          execFile('osascript', ['-e', 'tell application "System Events" to keystroke "c" using command down'], { timeout: 1000 }, () => resolve());
        });
        await new Promise((r) => setTimeout(r, 140));
        const copied = (clipboard.readText() || '').trim();
        if (copied && (fromHotkey || copied !== prevText)) {
          text = copied;
        }
        restoreClipboard(snap);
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
