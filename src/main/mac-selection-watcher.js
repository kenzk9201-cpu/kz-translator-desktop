// mac-selection-watcher.js - macOS 原生全域滑鼠／觸控板選字監聽與無損取字輔助程式 (JXA / Cocoa / CoreGraphics)
// 完整支援：
//   - 滑鼠拖曳反白、雙擊／三擊選字、Shift+點擊選取
//   - 觸控板三指拖移 (Three-Finger Drag)、輕點兩下／三下 (Tap-to-Click)、按壓拖曳、Shift+輕點
// 運作流程：
//   1. 透過 Cocoa NSEvent 全域監聽 LeftMouseDown / LeftMouseDragged / LeftMouseUp / RightMouseDown
//   2. 自動過濾系統透明覆蓋層（Dock 全螢幕層、Window Server 選單列、通知中心）與視窗搬移／縮放手勢
//   3. 優先透過 macOS Accessibility API (AXFocusedUIElement -> AXSelectedText) 零干擾讀字
//   4. 若目標軟體未暴露 AXSelectedText（如 Chrome / Edge / PDF / LINE / Word / Electron），則透過
//      CoreGraphics CGEventPost 發送 Cmd+C 並監測 NSPasteboard.changeCount 供主程式無損還原剪貼簿

'use strict';

ObjC.import('Cocoa');
ObjC.import('ApplicationServices');
ObjC.import('CoreGraphics');
ObjC.import('Foundation');

// 重新以 Objective-C `id` / `id*` 綁定 AXUIElement 系列函式：
// 避免 JXA 預設 BridgeSupport 將 CFTypeRef* 回傳為 void* Ref，導致傳入下一層 AXUIElementCopyAttributeValue 時拋出 "Ref has incompatible type"
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
ObjC.bindFunction('AXUIElementCreateSystemWide', ['id', []]);
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);
ObjC.bindFunction('AXUIElementCopyParameterizedAttributeValue', ['int', ['id', 'id', 'id', 'id*']]);
ObjC.bindFunction('AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]);
ObjC.bindFunction('AXUIElementCopyElementAtPosition', ['int', ['id', 'float', 'float', 'id*']]);

const MASK_LEFT_DOWN = Number($.NSEventMaskLeftMouseDown);
const MASK_LEFT_UP = Number($.NSEventMaskLeftMouseUp);
const MASK_LEFT_DRAGGED = Number($.NSEventMaskLeftMouseDragged);
const MASK_RIGHT_DOWN = Number($.NSEventMaskRightMouseDown);

const TYPE_LEFT_DOWN = Number($.NSEventTypeLeftMouseDown);
const TYPE_LEFT_UP = Number($.NSEventTypeLeftMouseUp);
const TYPE_LEFT_DRAGGED = Number($.NSEventTypeLeftMouseDragged);
const TYPE_RIGHT_DOWN = Number($.NSEventTypeRightMouseDown);

const FLAG_CMD = Number($.kCGEventFlagMaskCommand);
const FLAG_ALT = Number($.kCGEventFlagMaskAlternate);
const FLAG_CTRL = Number($.kCGEventFlagMaskControl);
const FLAG_SHIFT = Number($.kCGEventFlagMaskShift);
const MOD_SHIFT = Number($.NSEventModifierFlagShift);
const NON_CMD_MODS = FLAG_ALT | FLAG_CTRL | FLAG_SHIFT;

// macOS 系統覆蓋視窗（例如 Dock 在 layer 20 有一個覆蓋全螢幕的透明視窗，必須跳過以免遮蔽底層 App）
const IGNORED_OVERLAY_OWNERS = {
  'Window Server': true,
  'Dock': true,
  'Control Center': true,
  '控制中心': true,
  'Notification Center': true,
  '通知中心': true,
  'SystemUIServer': true,
  'Wallpaper': true,
  '桌布': true
};

// 截圖／畫面圈選類應用程式：拖曳手勢通常為框選截圖並寫入圖片剪貼簿，自動拖曳時略過以免干擾
const SKIP_AUTO_DRAG_OWNERS = {
  'Smart Screen OCR': true,
  'screencaptureui': true,
  'Screenshot': true,
  '截圖': true
};

const NON_TEXT_AX_ROLES = {
  AXButton: true,
  AXScrollBar: true,
  AXSplitter: true,
  AXToolbar: true,
  AXMenuBar: true,
  AXMenuBarItem: true,
  AXMenuItem: true,
  AXTabGroup: true,
  AXSlider: true,
  AXGrowArea: true,
  AXWindow: true,
  AXIcon: true,
  AXImage: true
};

let autoWatchEnabled = true;
let mouseDown = false;
let downX = 0;
let downY = 0;
let maxDragDist = 0;
let downWinBounds = null;
let lastUpTime = 0;
let lastUpX = 0;
let lastUpY = 0;
let stdinBuffer = '';

function emit(obj) {
  try {
    const str = JSON.stringify(obj) + '\n';
    const data = $(str).dataUsingEncoding($.NSUTF8StringEncoding);
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
  } catch (_) {}
}

function getMainScreenHeight() {
  try {
    const screens = $.NSScreen.screens;
    if (screens && screens.count > 0) {
      return Number(screens.objectAtIndex(0).frame.size.height);
    }
  } catch (_) {}
  return 900;
}

function getCursorTopLeft() {
  const loc = $.NSEvent.mouseLocation;
  const h = getMainScreenHeight();
  return {
    x: Math.round(Number(loc.x)),
    y: Math.round(h - Number(loc.y))
  };
}

function getWindowList() {
  try {
    const cfList = $.CGWindowListCopyWindowInfo(
      $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
      $.kCGNullWindowID
    );
    if (!cfList) return [];
    const nsList = ObjC.castRefToObject(cfList);
    return ObjC.deepUnwrap(nsList) || [];
  } catch (_) {
    return [];
  }
}

function getFrontmostPid() {
  try {
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    return front ? Number(front.processIdentifier) : 0;
  } catch (_) {
    return 0;
  }
}

function getWindowInfoAtPoint(cgX, cgY) {
  const list = getWindowList();
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (!w || !w.kCGWindowBounds) continue;
    const owner = String(w.kCGWindowOwnerName || '');
    const layer = Number(w.kCGWindowLayer || 0);
    const alpha = w.kCGWindowAlpha === undefined ? 1 : Number(w.kCGWindowAlpha);
    if (alpha <= 0 || layer < 0) continue;
    if (IGNORED_OVERLAY_OWNERS[owner]) continue;
    const b = w.kCGWindowBounds;
    const wx = Number(b.X || 0);
    const wy = Number(b.Y || 0);
    const ww = Number(b.Width || 0);
    const wh = Number(b.Height || 0);
    if (ww <= 1 || wh <= 1) continue;
    if (cgX >= wx && cgX <= wx + ww && cgY >= wy && cgY <= wy + wh) {
      return {
        pid: Number(w.kCGWindowOwnerPID || 0),
        owner,
        layer,
        bounds: { x: wx, y: wy, w: ww, h: wh }
      };
    }
  }
  return { pid: getFrontmostPid(), owner: '', layer: 0, bounds: null };
}

function getFrontWindowBounds() {
  const frontPid = getFrontmostPid();
  if (!frontPid) return null;
  const list = getWindowList();
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (!w || Number(w.kCGWindowOwnerPID || 0) !== frontPid) continue;
    if (Number(w.kCGWindowLayer || 0) !== 0) continue;
    const b = w.kCGWindowBounds;
    if (!b || Number(b.Width || 0) <= 1 || Number(b.Height || 0) <= 1) continue;
    return {
      pid: frontPid,
      x: Number(b.X || 0),
      y: Number(b.Y || 0),
      w: Number(b.Width || 0),
      h: Number(b.Height || 0)
    };
  }
  return null;
}

function didWindowMoveOrResize(before, after) {
  if (!before || !after) return false;
  if (before.pid !== after.pid) return false;
  return (
    Math.abs(before.x - after.x) > 2 ||
    Math.abs(before.y - after.y) > 2 ||
    Math.abs(before.w - after.w) > 2 ||
    Math.abs(before.h - after.h) > 2
  );
}

let axEnabledPids = {};

function axUnwrapString(val) {
  if (!val) return '';
  try {
    const s = ObjC.unwrap(val);
    return typeof s === 'string' ? s.trim() : '';
  } catch (_) {
    try {
      const s = ObjC.unwrap(ObjC.castRefToObject(val));
      return typeof s === 'string' ? s.trim() : '';
    } catch (__) {
      return '';
    }
  }
}

function getAxRole(el) {
  if (!el) return '';
  try {
    const roleRef = Ref();
    if ($.AXUIElementCopyAttributeValue(el, $('AXRole'), roleRef) === 0 && roleRef[0]) {
      return axUnwrapString(roleRef[0]);
    }
  } catch (_) {}
  return '';
}

function readSelectedTextFromElement(el) {
  if (!el) return null;

  // 1. 直接讀取 AXSelectedText（適用原生 Cocoa / 部分網頁元素）
  try {
    const selRef = Ref();
    if ($.AXUIElementCopyAttributeValue(el, $('AXSelectedText'), selRef) === 0 && selRef[0]) {
      const txt = axUnwrapString(selRef[0]);
      if (txt) return { text: txt, method: 'AXSelectedText' };
    }
  } catch (_) {}

  // 2. 透過 AXSelectedTextMarkerRange -> AXStringForTextMarkerRange（Chrome / Edge / Safari / Google 圖書 AXWebArea 標準讀字）
  try {
    const markerRef = Ref();
    if ($.AXUIElementCopyAttributeValue(el, $('AXSelectedTextMarkerRange'), markerRef) === 0 && markerRef[0]) {
      const strRef = Ref();
      if ($.AXUIElementCopyParameterizedAttributeValue(el, $('AXStringForTextMarkerRange'), markerRef[0], strRef) === 0 && strRef[0]) {
        const txt = axUnwrapString(strRef[0]);
        if (txt) return { text: txt, method: 'AXTextMarkerRange' };
      }
    }
  } catch (_) {}

  // 3. 透過 AXSelectedTextRange -> AXStringForRange（適用文字編輯器與原生欄位）
  try {
    const rangeRef = Ref();
    if ($.AXUIElementCopyAttributeValue(el, $('AXSelectedTextRange'), rangeRef) === 0 && rangeRef[0]) {
      const strRef = Ref();
      if ($.AXUIElementCopyParameterizedAttributeValue(el, $('AXStringForRange'), rangeRef[0], strRef) === 0 && strRef[0]) {
        const txt = axUnwrapString(strRef[0]);
        if (txt) return { text: txt, method: 'AXStringForRange' };
      }
    }
  } catch (_) {}

  return null;
}

function readSelectedTextWalkingUp(startEl, maxDepth) {
  let cur = startEl;
  for (let depth = 0; depth <= maxDepth && cur; depth++) {
    const found = readSelectedTextFromElement(cur);
    if (found && found.text) return found;
    try {
      const parentRef = Ref();
      if ($.AXUIElementCopyAttributeValue(cur, $('AXParent'), parentRef) === 0 && parentRef[0]) {
        cur = parentRef[0];
      } else {
        break;
      }
    } catch (_) {
      break;
    }
  }
  return null;
}

function ensureAxEnabledForPid(pid) {
  if (!pid || axEnabledPids[pid]) return false;
  if (!$.AXIsProcessTrusted()) return false;
  try {
    const appEl = $.AXUIElementCreateApplication(pid);
    if (appEl) {
      $.AXUIElementSetAttributeValue(appEl, $('AXManualAccessibility'), $(true));
      axEnabledPids[pid] = true;
      return true;
    }
  } catch (_) {}
  return false;
}

function tryReadAxSelection() {
  const trusted = Boolean($.AXIsProcessTrusted());
  if (!trusted) {
    return { text: '', role: '', method: '', hasZeroSelection: false, trusted: false };
  }
  try {
    const frontPid = getFrontmostPid();
    const appEl = frontPid ? $.AXUIElementCreateApplication(frontPid) : null;

    // Chromium 瀏覽器（Edge / Chrome / Electron）需先啟用 AXManualAccessibility 才會建立 AXWebArea 無障礙樹
    const justEnabled = ensureAxEnabledForPid(frontPid);

    const pt = getCursorTopLeft();

    const attempt = () => {
      let focused = null;
      if (appEl) {
        try {
          const fRef = Ref();
          if ($.AXUIElementCopyAttributeValue(appEl, $('AXFocusedUIElement'), fRef) === 0 && fRef[0]) {
            focused = fRef[0];
          }
        } catch (_) {}
      }
      if (!focused) {
        try {
          const sys = $.AXUIElementCreateSystemWide();
          const fRef = Ref();
          if ($.AXUIElementCopyAttributeValue(sys, $('AXFocusedUIElement'), fRef) === 0 && fRef[0]) {
            focused = fRef[0];
          }
        } catch (_) {}
      }

      const role = getAxRole(focused);
      if (focused) {
        const hit = readSelectedTextWalkingUp(focused, 5);
        if (hit && hit.text) {
          return { text: hit.text, role, method: hit.method, hasZeroSelection: false, trusted: true };
        }
      }

      // 若焦點元素未回傳選取文字（例如 Google 圖書的巢狀 iframe），改直接查詢游標座標底下的無障礙元素並向上找 AXWebArea
      if (appEl) {
        try {
          const posRef = Ref();
          if ($.AXUIElementCopyElementAtPosition(appEl, pt.x, pt.y, posRef) === 0 && posRef[0]) {
            const posRole = getAxRole(posRef[0]);
            const hit = readSelectedTextWalkingUp(posRef[0], 6);
            if (hit && hit.text) {
              return { text: hit.text, role: posRole || role, method: hit.method + '@pos', hasZeroSelection: false, trusted: true };
            }
          }
        } catch (_) {}
      }

      const hasZeroSelection = Boolean(NON_TEXT_AX_ROLES[role]);
      return { text: '', role, method: '', hasZeroSelection, trusted: true, hadFocus: Boolean(focused) };
    };

    let res = attempt();
    if (!res.text && appEl && (justEnabled || !res.hadFocus)) {
      if (!res.hadFocus) {
        try {
          $.AXUIElementSetAttributeValue(appEl, $('AXEnhancedUserInterface'), $(true));
        } catch (_) {}
      }
      $.NSThread.sleepForTimeInterval(0.05);
      res = attempt();
    }

    return {
      text: res.text || '',
      role: res.role || '',
      method: res.method || '',
      hasZeroSelection: Boolean(res.hasZeroSelection),
      trusted: true
    };
  } catch (err) {
    return { text: '', role: '', method: 'err:' + String(err), hasZeroSelection: false, trusted: true };
  }
}

function sendCmdC() {
  const trusted = Boolean($.AXIsProcessTrusted());
  if (!trusted) {
    return { changed: false, untrusted: true };
  }
  try {
    // 等待使用者放開 Option / Control / Shift（避免全域快捷鍵或 Shift+點擊干擾 Cmd+C）
    for (let i = 0; i < 16; i++) {
      const flags = Number($.CGEventSourceFlagsState($.kCGEventSourceStateHIDSystemState));
      if ((flags & NON_CMD_MODS) === 0) break;
      $.NSThread.sleepForTimeInterval(0.025);
    }

    const pb = $.NSPasteboard.generalPasteboard;
    const beforeCount = Number(pb.changeCount);

    const src = $.CGEventSourceCreate($.kCGEventSourceStateCombinedSessionState);
    const keyDown = $.CGEventCreateKeyboardEvent(src, 8, true); // 8 = kVK_ANSI_C
    const keyUp = $.CGEventCreateKeyboardEvent(src, 8, false);
    if (!keyDown || !keyUp) {
      return { changed: false, untrusted: false };
    }
    $.CGEventSetFlags(keyDown, FLAG_CMD);
    $.CGEventSetFlags(keyUp, FLAG_CMD);
    $.CGEventPost($.kCGHIDEventTap, keyDown);
    $.NSThread.sleepForTimeInterval(0.014);
    $.CGEventPost($.kCGHIDEventTap, keyUp);

    let afterCount = beforeCount;
    for (let i = 0; i < 18; i++) {
      $.NSThread.sleepForTimeInterval(0.015);
      afterCount = Number(pb.changeCount);
      if (afterCount !== beforeCount) break;
    }
    return { changed: afterCount !== beforeCount, untrusted: false };
  } catch (_) {
    return { changed: false, untrusted: false };
  }
}

const app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyProhibited);

const eventMask = MASK_LEFT_DOWN | MASK_LEFT_DRAGGED | MASK_LEFT_UP | MASK_RIGHT_DOWN;
$.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler(eventMask, (ev) => {
  try {
    const evType = Number(ev.type);
    const pt = getCursorTopLeft();

    if (evType === TYPE_LEFT_DOWN) {
      mouseDown = true;
      downX = pt.x;
      downY = pt.y;
      maxDragDist = 0;
      downWinBounds = getFrontWindowBounds();
      ensureAxEnabledForPid(getFrontmostPid());
      return;
    }

    if (evType === TYPE_LEFT_DRAGGED) {
      // 觸控板三指拖移 (Three-Finger Drag) 或快速拖曳時，確保起點與最大拖曳距離都被完整記錄
      if (!mouseDown) {
        mouseDown = true;
        downX = pt.x;
        downY = pt.y;
        maxDragDist = 0;
        downWinBounds = getFrontWindowBounds();
      } else {
        const d = Math.hypot(pt.x - downX, pt.y - downY);
        if (d > maxDragDist) maxDragDist = d;
      }
      return;
    }

    if (evType === TYPE_LEFT_UP && mouseDown) {
      mouseDown = false;
      const now = Date.now();
      const dx = Math.abs(pt.x - downX);
      const dy = Math.abs(pt.y - downY);
      const dist = Math.hypot(dx, dy);
      const peakDist = Math.max(dist, maxDragDist);
      maxDragDist = 0;

      const clickCount = Number(ev.clickCount || 1);
      const modFlags = Number(ev.modifierFlags || 0);
      const isShiftClick = (modFlags & MOD_SHIFT) !== 0;

      const hit = getWindowInfoAtPoint(pt.x, pt.y);
      const upWinBounds = getFrontWindowBounds();
      const movedWindow = didWindowMoveOrResize(downWinBounds, upWinBounds);
      downWinBounds = null;

      const isMenuBarOrAuth = pt.y <= 28 || hit.owner === 'universalAccessAuthWarn';
      const isDrag = peakDist >= 6.0 && !movedWindow && !SKIP_AUTO_DRAG_OWNERS[hit.owner];
      const isMultiClick =
        clickCount >= 2 ||
        (now - lastUpTime <= 450 && Math.abs(pt.x - lastUpX) <= 10 && Math.abs(pt.y - lastUpY) <= 10);

      lastUpTime = now;
      lastUpX = pt.x;
      lastUpY = pt.y;

      if (!isMenuBarOrAuth && autoWatchEnabled && (isDrag || isMultiClick || isShiftClick)) {
        const kind = isDrag ? 'drag' : isMultiClick ? 'dblclick' : 'shift_click';
        emit({
          type: 'selection_gesture',
          kind,
          x: pt.x,
          y: pt.y,
          pid: hit.pid,
          owner: hit.owner
        });
      } else {
        emit({
          type: 'click_outside',
          x: pt.x,
          y: pt.y,
          pid: hit.pid
        });
      }
      return;
    }

    if (evType === TYPE_RIGHT_DOWN) {
      const hit = getWindowInfoAtPoint(pt.x, pt.y);
      emit({
        type: 'click_outside',
        x: pt.x,
        y: pt.y,
        pid: hit.pid
      });
    }
  } catch (_) {}
});

function handleCommand(line) {
  if (line === 'EXIT') {
    app.terminate(null);
    return;
  }
  if (line === 'WATCH_ON') {
    autoWatchEnabled = true;
    return;
  }
  if (line === 'WATCH_OFF') {
    autoWatchEnabled = false;
    return;
  }
  if (line.indexOf('READ_AX:') === 0) {
    const id = line.slice(8);
    const res = tryReadAxSelection();
    emit({
      type: 'resp',
      id,
      text: res.text,
      role: res.role,
      method: res.method || '',
      hasZeroSelection: res.hasZeroSelection,
      trusted: res.trusted
    });
    return;
  }
  if (line.indexOf('SEND_COPY:') === 0) {
    const id = line.slice(10);
    const res = sendCmdC();
    emit({
      type: 'resp',
      id,
      changed: res.changed,
      untrusted: res.untrusted
    });
  }
}

ObjC.registerSubclass({
  name: 'KzMacStdinHandler',
  methods: {
    'onStdinData:': {
      types: ['void', ['id']],
      implementation: function (note) {
        const data = note.userInfo.objectForKey($.NSFileHandleNotificationDataItem);
        if (!data || Number(data.length) === 0) {
          app.terminate(null);
          return;
        }
        const chunk = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
        stdinBuffer += String(chunk || '');
        let nlIdx;
        while ((nlIdx = stdinBuffer.indexOf('\n')) !== -1) {
          const line = stdinBuffer.slice(0, nlIdx).trim();
          stdinBuffer = stdinBuffer.slice(nlIdx + 1);
          if (line) handleCommand(line);
        }
        $.NSFileHandle.fileHandleWithStandardInput.readInBackgroundAndNotify;
      }
    }
  }
});

const stdinHandler = $.KzMacStdinHandler.alloc.init;
$.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
  stdinHandler,
  'onStdinData:',
  $.NSFileHandleReadCompletionNotification,
  $.NSFileHandle.fileHandleWithStandardInput
);
$.NSFileHandle.fileHandleWithStandardInput.readInBackgroundAndNotify;

emit({ type: 'ready', platform: 'darwin', trusted: Boolean($.AXIsProcessTrusted()) });
app.run;
