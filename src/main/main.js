/**
 * main.js - KZ翻譯 桌面常駐版 Electron 主程序
 * 負責：
 *   1. 全域任意視窗滑鼠劃詞監聽（模式 1）與全域快捷鍵取字（模式 2 / 輔助快捷鍵）
 *   2. 游標旁不搶焦點之浮動 [譯][讀] 按鈕列（triggerWindow）
 *   3. 英文單字三色詞素記憶卡／其他語言一般翻譯氣泡（popoverWindow）
 *   4. 隱藏背景 Google 地端自然語音合成視窗（ttsWindow）
 *   5. 系統匣常駐選單、開機自啟、設定與本機單字本視窗（settingsWindow）
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  globalShortcut,
  screen,
  ipcMain,
  clipboard,
  dialog,
  nativeImage,
  shell,
  systemPreferences
} = require('electron');

const {
  USER_LANGUAGES,
  LEARNING_LANGUAGES,
  GEMINI_MODELS,
  OPENAI_MODELS,
  DEFAULT_SETTINGS,
  createStore
} = require('./settingsStore');
const { SelectionWatcher } = require('./selectionWatcher');
const { lookupText, translateSubtitleBatch, syncCardToGoogleDocs } = require('./translatorService');
const { DEFAULT_GOOGLE_DOC_NAME, GOOGLE_DOCS_GAS_CODE } = require('../shared/googleDocsGasTemplate');
const { createYoutubeWindowManager } = require('./youtubeWindow');
const {
  TTS_ENGINES,
  EDGE_VOICES_BY_LANG,
  GEMINI_TTS_VOICES,
  synthesizeNaturalSpeech
} = require('./ttsService');
const Morpheme = require('../shared/morphemeEngine');
const {
  buildTriggerReadButtons,
  computeTriggerWindowWidth
} = require('../shared/accentButtons');
const { parseDomainWhitelist } = require('../shared/youtubeSubtitleParser');

app.setName('KZ翻譯 桌面版');
if (process.platform === 'win32') {
  app.setAppUserModelId('com.kztranslator.desktop');
}

const isSmokeTest = process.argv.includes('--smoke-test');
const isSilentStart = process.argv.includes('--silent');

const ROOT_DIR = path.join(__dirname, '..', '..');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');
const PRELOAD_PATH = path.join(__dirname, '..', 'preload', 'preload.js');
const RENDERER_DIR = path.join(__dirname, '..', 'renderer');

let store = null;
let settings = { ...DEFAULT_SETTINGS };
let wordbook = [];
let tray = null;
let settingsWindow = null;
let triggerWindow = null;
let popoverWindow = null;
let ttsWindow = null;
let youtubeManager = null;
let watcher = null;
let isQuitting = false;
let isPopoverPinned = false;
let registeredHotkey = '';
let hotkeyError = '';

// 暫存最近一次偵測到的選取文字與游標位置
let pendingSelection = { text: '', x: 200, y: 200 };

// Google Docs 單字卡背景同步佇列（點擊即 0.05 秒瞬間回應，背景排隊順序寫入 GAS 不卡介面）
let gmailQueueState = { queue: [], countMap: {} };
let isGmailQueueRunning = false;

async function processGmailSyncQueue() {
  if (isGmailQueueRunning || gmailQueueState.queue.length === 0) return;
  isGmailQueueRunning = true;
  while (gmailQueueState.queue.length > 0) {
    const job = gmailQueueState.queue[0];
    const targetDocName = String(job.docName || job.subject || DEFAULT_GOOGLE_DOC_NAME).trim() || DEFAULT_GOOGLE_DOC_NAME;
    try {
      const res = await syncCardToGoogleDocs(job.card, {
        ...settings,
        googleDocName: targetDocName,
        googleDocsWebAppUrl: job.url
      });
      if (res && typeof res.totalCount === 'number') {
        gmailQueueState.countMap[targetDocName] = res.totalCount;
      }
      gmailQueueState.queue.shift();
      store.saveGmailQueueState(gmailQueueState);
    } catch (err) {
      job.retries = (job.retries || 0) + 1;
      if (job.retries <= 1) {
        // 遇到短暫網路波動自動重試一次
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      console.warn('Google Docs 背景同步失敗，已移出佇列:', err?.message || err);
      gmailQueueState.queue.shift();
      store.saveGmailQueueState(gmailQueueState);
    }
  }
  isGmailQueueRunning = false;
}

// 單一實例鎖定
const gotLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    openSettingsWindow();
  });
}

function loadAppIcon(filename, resizePx = null) {
  const full = path.join(ASSETS_DIR, filename);
  if (fs.existsSync(full)) {
    let img = nativeImage.createFromPath(full);
    if (!img.isEmpty()) {
      if (resizePx) img = img.resize({ width: resizePx, height: resizePx });
      return img;
    }
  }
  return nativeImage.createEmpty();
}

/**
 * 計算視窗在目前所在螢幕工作區內的安全座標（避免多螢幕與邊界裁切）
 */
function clampWindowPos(x, y, winW, winH, offsetX = 10, offsetY = 14) {
  const display = screen.getDisplayNearestPoint({ x, y });
  const area = display.workArea;
  let left = Math.round(x + offsetX);
  let top = Math.round(y + offsetY);

  if (left + winW > area.x + area.width - 8) {
    left = Math.round(x - winW - 8);
  }
  if (top + winH > area.y + area.height - 8) {
    top = Math.round(y - winH - 12);
  }
  left = Math.max(area.x + 8, Math.min(left, area.x + area.width - winW - 8));
  top = Math.max(area.y + 8, Math.min(top, area.y + area.height - winH - 8));
  return { x: left, y: top };
}

/**
 * 建立隱藏的 Google 地端自然語音合成視窗（讓 [讀] 按鈕不開任何可見視窗也能即時朗讀）
 */
function ensureTtsWindow() {
  if (ttsWindow && !ttsWindow.isDestroyed()) return ttsWindow;
  ttsWindow = new BrowserWindow({
    width: 240,
    height: 120,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  ttsWindow.loadFile(path.join(RENDERER_DIR, 'tts-worker.html'));
  ttsWindow.on('closed', () => { ttsWindow = null; });
  return ttsWindow;
}

/**
 * 建立游標旁浮動 [譯][讀] 迷你觸發列（focusable: false，絕不搶走原軟體選取反白！）
 */
function ensureTriggerWindow() {
  if (triggerWindow && !triggerWindow.isDestroyed()) return triggerWindow;
  triggerWindow = new BrowserWindow({
    width: 98,
    height: 42,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    acceptFirstMouse: true,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  triggerWindow.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') {
    triggerWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  triggerWindow.loadFile(path.join(RENDERER_DIR, 'trigger.html'));
  triggerWindow.on('closed', () => { triggerWindow = null; });
  return triggerWindow;
}

/**
 * 建立浮動翻譯／三色詞素記憶卡氣泡視窗
 */
function ensurePopoverWindow() {
  if (popoverWindow && !popoverWindow.isDestroyed()) return popoverWindow;
  popoverWindow = new BrowserWindow({
    width: 540,
    height: 280,
    show: false,
    frame: false,
    transparent: false,
    backgroundColor: '#FFFFFF',
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  popoverWindow.setAlwaysOnTop(true, 'floating');
  if (process.platform === 'darwin') {
    popoverWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  popoverWindow.loadFile(path.join(RENDERER_DIR, 'popover.html'));
  popoverWindow.on('blur', () => {
    if (!isPopoverPinned && popoverWindow && !popoverWindow.isDestroyed() && popoverWindow.isVisible()) {
      popoverWindow.hide();
    }
  });
  popoverWindow.on('closed', () => { popoverWindow = null; });
  return popoverWindow;
}

/**
 * 開啟主控制視窗（觸發設定、即時查詢、單字本、AI 模型、地端語音、Gmail 同步）
 */
function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }
  settingsWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 780,
    minHeight: 580,
    title: 'KZ翻譯 桌面常駐版',
    icon: loadAppIcon('icon.png'),
    backgroundColor: '#F6F5F1',
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  settingsWindow.loadFile(path.join(RENDERER_DIR, 'settings.html'));
  settingsWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      settingsWindow.hide();
    }
  });
  settingsWindow.on('closed', () => { settingsWindow = null; });
  return settingsWindow;
}

function hideTriggerWindow() {
  if (triggerWindow && !triggerWindow.isDestroyed() && triggerWindow.isVisible()) {
    triggerWindow.hide();
  }
}

function showTriggerNearCursor(selectionInfo) {
  pendingSelection = {
    text: selectionInfo.text,
    x: selectionInfo.x,
    y: selectionInfo.y
  };
  const win = ensureTriggerWindow();
  const readButtons = buildTriggerReadButtons(
    selectionInfo.text,
    settings.multiEnglishAccents,
    settings.learningLang
  );
  const winW = computeTriggerWindowWidth(readButtons.length);
  const pos = clampWindowPos(selectionInfo.x, selectionInfo.y, winW, 42, 10, 14);
  win.setResizable(true);
  win.setBounds({ x: pos.x, y: pos.y, width: winW, height: 42 });
  win.setResizable(false);
  win.webContents.send('kz:trigger-payload', {
    text: selectionInfo.text,
    readButtons
  });
  win.showInactive();
}

/**
 * 按下 [譯]：開啟翻譯氣泡並即時呼叫翻譯／三色詞素拆解服務
 */
async function handleOpenTranslationPopover(text, anchorX, anchorY) {
  hideTriggerWindow();
  const clean = String(text || '').trim();
  if (!clean) return;

  const pop = ensurePopoverWindow();
  const pos = clampWindowPos(anchorX, anchorY, 540, 320, 8, 16);
  pop.setBounds({ x: pos.x, y: pos.y, width: 540, height: 220 });
  pop.webContents.send('kz:popover-state', {
    status: 'loading',
    text: clean,
    isPinned: isPopoverPinned
  });
  pop.show();
  pop.focus();

  try {
    const card = await lookupText(clean, settings);
    const isSaved = wordbook.some((w) => w.text.toLowerCase() === card.text.toLowerCase());
    if (popoverWindow && !popoverWindow.isDestroyed()) {
      popoverWindow.webContents.send('kz:popover-state', {
        status: 'ready',
        card,
        isSaved,
        isPinned: isPopoverPinned,
        multiEnglishAccents: settings.multiEnglishAccents || ['en-US']
      });
    }
  } catch (err) {
    if (popoverWindow && !popoverWindow.isDestroyed()) {
      popoverWindow.webContents.send('kz:popover-state', {
        status: 'error',
        text: clean,
        error: err.message || String(err),
        isPinned: isPopoverPinned
      });
    }
  }
}

/**
 * 透過自然人聲引擎（Edge 自然神經人聲 / Gemini 自然人聲，離線自動降級地端語音）進行發音
 */
async function dispatchLocalSpeak(payload) {
  const clean = String(payload?.text || '').trim();
  if (!clean) return;

  const baseRate = Number(payload?.rate || settings.ttsRate || 0.95);
  const playRate = payload?.isSlow ? Math.max(0.65, Math.min(0.76, baseRate * 0.75)) : baseRate;
  const accents = Array.isArray(payload?.multiAccents) && payload.multiAccents.length > 1
    ? payload.multiAccents
    : [payload?.lang || settings.learningLang || 'en-US'];

  const items = [];
  for (const acc of accents) {
    const res = await synthesizeNaturalSpeech(
      clean,
      {
        lang: acc,
        ttsEngine: payload?.ttsEngine || settings.ttsEngine || 'edge-neural',
        edgeVoice: payload?.edgeVoice || ''
      },
      settings
    );
    if (res && res.audioDataUrl) {
      items.push({ audioDataUrl: res.audioDataUrl, rate: playRate });
    } else {
      items.push({ fallbackText: clean, lang: res?.lang || acc, rate: playRate });
    }
  }

  const win = ensureTtsWindow();
  const send = () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('kz:tts-command', { action: 'play_queue', items });
    }
  };
  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', send);
  } else {
    send();
  }
}

function dispatchStopSpeak() {
  if (ttsWindow && !ttsWindow.isDestroyed()) {
    ttsWindow.webContents.send('kz:tts-command', { action: 'stop' });
  }
}

/**
 * 註冊／更新全域觸發快捷鍵（模式 1 作為輔助、模式 2 作為主要觸發方式）
 */
function registerGlobalHotkey(hotkeyStr) {
  globalShortcut.unregisterAll();
  registeredHotkey = '';
  hotkeyError = '';

  const accel = String(hotkeyStr || 'Alt+Q').trim() || 'Alt+Q';
  try {
    const ok = globalShortcut.register(accel, async () => {
      if (settings.paused) return;
      const pt = screen.getCursorScreenPoint();
      await watcher.captureSelectedTextAt(pt.x, pt.y, true);
    });
    if (ok) {
      registeredHotkey = accel;
    } else {
      hotkeyError = `快捷鍵 ${accel} 可能已被其他軟體佔用，請更換其他組合。`;
    }
  } catch (err) {
    hotkeyError = `快捷鍵格式無效：${accel}`;
  }
}

/**
 * 同步觸發模式、暫停狀態與系統匣選單
 */
function applyWatcherState() {
  const shouldAutoWatch = settings.triggerMode === 'auto' && !settings.paused;
  if (watcher) {
    if (shouldAutoWatch) {
      watcher.start(true);
    } else if (process.platform === 'win32' || process.platform === 'darwin') {
      // 保持輕量輔助進程以便快捷鍵模式也能安全取字，但關閉滑鼠自動監聽
      watcher.start(false);
    }
  }
  updateTrayMenu();
}

/**
 * 同步開機自動啟動設定
 * 未打包模式（直接以 electron.exe 執行）必須補傳專案根目錄 ROOT_DIR，
 * 否則開機僅會啟動空殼 electron.exe 並顯示 Electron 預設歡迎畫面。
 */
function applyAutoStartSetting(enabled) {
  if (isSmokeTest) return;
  try {
    const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    const isDevElectron = !app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE;
    const loginArgs = isDevElectron ? [ROOT_DIR, '--silent'] : ['--silent'];
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      path: exePath,
      args: loginArgs
    });
  } catch (_) {}
}

function toggleDomainWhitelistInSettings(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;
  const list = parseDomainWhitelist(settings.autoTranslateDomains || '');
  const existsIdx = list.findIndex((d) => host === d || host.endsWith(`.${d}`));
  let added = false;
  if (existsIdx !== -1) {
    list.splice(existsIdx, 1);
    added = false;
  } else {
    list.push(host);
    added = true;
  }
  updateAndBroadcastSettings({ autoTranslateDomains: list.join('\n') });
  return added;
}

function updateTrayMenu() {
  if (!tray) return;
  const modeLabel = settings.triggerMode === 'auto'
    ? '目前模式：自動滑鼠選字＋快捷鍵'
    : `目前模式：僅快捷鍵 (${settings.hotkey || 'Alt+Q'})`;
  const curStyle = settings.pageDisplayStyle || 'normal';

  const macPermItems = process.platform === 'darwin'
    ? (() => {
        const trusted = systemPreferences.isTrustedAccessibilityClient(false);
        return [
          trusted
            ? { label: '✅ 輔助使用權限：已啟用', enabled: false }
            : {
                label: '⚠️ 輔助使用權限：尚未生效（點擊開啟設定）',
                click: () => {
                  systemPreferences.isTrustedAccessibilityClient(true);
                  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
                }
              },
          { type: 'separator' }
        ];
      })()
    : [];

  const menu = Menu.buildFromTemplate([
    { label: '開啟 KZ翻譯 主視窗／單字本', click: () => openSettingsWindow() },
    { label: '🌐 開啟雙語網頁／YouTube 播放器', click: () => youtubeManager && youtubeManager.open() },
    {
      label: 'YouTube 雙語字幕疊加',
      type: 'checkbox',
      checked: settings.enableYoutubeSubtitles !== false,
      click: () => updateAndBroadcastSettings({ enableYoutubeSubtitles: !(settings.enableYoutubeSubtitles !== false) })
    },
    {
      label: '網頁右側顯示「譯」懸浮球',
      type: 'checkbox',
      checked: settings.showFloatBall !== false,
      click: () => updateAndBroadcastSettings({ showFloatBall: !(settings.showFloatBall !== false) })
    },
    {
      label: '網頁雙語顯示樣式',
      submenu: [
        { label: '經典紫色側邊線（預設）', type: 'radio', checked: curStyle === 'normal', click: () => updateAndBroadcastSettings({ pageDisplayStyle: 'normal' }) },
        { label: '虛線底線模式', type: 'radio', checked: curStyle === 'dashed', click: () => updateAndBroadcastSettings({ pageDisplayStyle: 'dashed' }) },
        { label: '暖黃螢光筆高亮', type: 'radio', checked: curStyle === 'highlight', click: () => updateAndBroadcastSettings({ pageDisplayStyle: 'highlight' }) },
        { label: '模糊遮罩（滑鼠移過顯示）', type: 'radio', checked: curStyle === 'mask', click: () => updateAndBroadcastSettings({ pageDisplayStyle: 'mask' }) }
      ]
    },
    { type: 'separator' },
    ...macPermItems,
    { label: modeLabel, enabled: false },
    {
      label: '模式 1：滑鼠拖曳／雙擊選字自動顯示 [譯][讀]',
      type: 'radio',
      checked: settings.triggerMode === 'auto',
      click: () => updateAndBroadcastSettings({ triggerMode: 'auto' })
    },
    {
      label: `模式 2：僅按全域快捷鍵 (${settings.hotkey || 'Alt+Q'}) 顯示 [譯][讀]`,
      type: 'radio',
      checked: settings.triggerMode === 'hotkey',
      click: () => updateAndBroadcastSettings({ triggerMode: 'hotkey' })
    },
    { type: 'separator' },
    {
      label: settings.paused ? '恢復全域選字監聽' : '暫停全域選字監聽',
      click: () => updateAndBroadcastSettings({ paused: !settings.paused })
    },
    { type: 'separator' },
    {
      label: '結束 KZ翻譯 桌面版',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setToolTip(`KZ翻譯 桌面版（${settings.paused ? '已暫停' : settings.triggerMode === 'auto' ? '自動劃詞中' : `快捷鍵 ${settings.hotkey}`}）`);
  tray.setContextMenu(menu);
}

function updateAndBroadcastSettings(patch) {
  const prevHotkey = settings.hotkey;
  const prevAutoStart = settings.autoStart;
  settings = store.saveSettings({ ...settings, ...patch });
  if (settings.hotkey !== prevHotkey) {
    registerGlobalHotkey(settings.hotkey);
  }
  if (settings.autoStart !== prevAutoStart) {
    applyAutoStartSetting(settings.autoStart);
  }
  applyWatcherState();
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('kz:settings-updated', {
      settings,
      registeredHotkey,
      hotkeyError
    });
  }
  if (youtubeManager) {
    youtubeManager.notifySettingsUpdated(settings);
  }
  return settings;
}

function broadcastWordbook() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('kz:wordbook-updated', wordbook);
  }
}

function seedWordbookIfEmpty() {
  if (wordbook.length > 0) return;
  ['incredible', 'indifferent'].forEach((w) => {
    const m = Morpheme.analyzeWord(w);
    if (m) {
      wordbook.push({
        text: m.word,
        displayMode: 'english_morpheme',
        phonetic: m.phonetic,
        pos: m.pos,
        translation: m.zh,
        morpheme: m,
        examples: [],
        savedAt: new Date().toISOString()
      });
    }
  });
  store.saveWordbook(wordbook);
}

function setupIpcHandlers() {
  ipcMain.handle('kz:get-bootstrap', () => ({
    settings,
    wordbook,
    registeredHotkey,
    hotkeyError,
    dataDir: store.dataDir,
    platform: process.platform,
    constants: {
      USER_LANGUAGES,
      LEARNING_LANGUAGES,
      GEMINI_MODELS,
      OPENAI_MODELS,
      TTS_ENGINES,
      EDGE_VOICES_BY_LANG,
      GEMINI_TTS_VOICES
    }
  }));

  ipcMain.handle('kz:save-settings', (_e, next) => {
    const saved = updateAndBroadcastSettings(next || {});
    return { ok: true, settings: saved, registeredHotkey, hotkeyError };
  });

  ipcMain.handle('kz:get-wordbook', () => wordbook);

  ipcMain.handle('kz:toggle-wordbook', (_e, card) => {
    if (!card || !card.text) return { saved: false, wordbook };
    const idx = wordbook.findIndex((w) => w.text.toLowerCase() === String(card.text).toLowerCase());
    let saved = false;
    if (idx >= 0) {
      wordbook.splice(idx, 1);
      saved = false;
    } else {
      wordbook.unshift({
        text: card.text,
        displayMode: card.displayMode || 'normal',
        phonetic: card.phonetic || '',
        pos: card.pos || '',
        translation: card.translation || '',
        sourceLangName: card.sourceLangName || '',
        morpheme: card.morpheme || null,
        examples: Array.isArray(card.examples) ? card.examples : [],
        savedAt: new Date().toISOString()
      });
      saved = true;
    }
    store.saveWordbook(wordbook);
    broadcastWordbook();
    return { saved, wordbook };
  });

  ipcMain.handle('kz:delete-wordbook-item', (_e, word) => {
    wordbook = wordbook.filter((w) => w.text.toLowerCase() !== String(word || '').toLowerCase());
    store.saveWordbook(wordbook);
    broadcastWordbook();
    return { ok: true, wordbook };
  });

  ipcMain.handle('kz:export-wordbook', async (_e, format) => {
    const isCsv = format === 'csv';
    const res = await dialog.showSaveDialog(settingsWindow || undefined, {
      title: isCsv ? '匯出單字本為 CSV' : '匯出單字本為 JSON',
      defaultPath: isCsv ? 'kz-wordbook.csv' : 'kz-wordbook.json',
      filters: [{ name: isCsv ? 'CSV 試算表' : 'JSON 檔案', extensions: [isCsv ? 'csv' : 'json'] }]
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    if (isCsv) {
      const header = 'Text,Mode,Phonetic,POS,Translation,Morphemes,MemoryTip\n';
      const rows = wordbook.map((w) => {
        const segStr = (w.morpheme?.segments || []).map((s) => `${s.text}(${s.role})`).join('-');
        const tip = w.morpheme ? `${w.morpheme.tipHighlight?.text || ''}${w.morpheme.tipBody || ''}` : '';
        return [w.text, w.displayMode, w.phonetic, w.pos, w.translation, segStr, tip]
          .map((v) => `"${String(v || '').replace(/"/g, '""')}"`)
          .join(',');
      }).join('\n');
      fs.writeFileSync(res.filePath, '\uFEFF' + header + rows, 'utf8');
    } else {
      fs.writeFileSync(res.filePath, JSON.stringify(wordbook, null, 2), 'utf8');
    }
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.handle('kz:lookup-text', async (_e, text) => {
    const card = await lookupText(text, settings);
    const isSaved = wordbook.some((w) => w.text.toLowerCase() === card.text.toLowerCase());
    return { ok: true, card, isSaved };
  });

  ipcMain.handle('kz:speak-text', (_e, payload) => {
    dispatchLocalSpeak(payload || {});
    return { ok: true };
  });

  ipcMain.handle('kz:stop-speak', () => {
    dispatchStopSpeak();
    return { ok: true };
  });

  const handleSyncGoogleDocs = async (_e, card, options = {}) => {
    try {
      const isDirectTest = Boolean(options.immediate || options.overrideSettings);
      const targetSettings = options.overrideSettings
        ? { ...settings, ...options.overrideSettings }
        : settings;
      const url = String(targetSettings.googleDocsWebAppUrl || targetSettings.gmailWebAppUrl || '').trim();
      const docName = String(targetSettings.googleDocName || DEFAULT_GOOGLE_DOC_NAME).trim() || DEFAULT_GOOGLE_DOC_NAME;
      if (!url.startsWith('https://script.google.com/macros/s/')) {
        return { ok: false, error: '請先至設定頁填寫有效的 Google Apps Script Web App URL（結尾為 /exec）' };
      }

      // 設定頁點擊「測試寫入 Google Docs」時同步等待實際回應，以便即時檢查權限設定
      if (isDirectTest) {
        const res = await syncCardToGoogleDocs(card, {
          ...targetSettings,
          googleDocName: docName,
          googleDocsWebAppUrl: url
        });
        if (res && typeof res.totalCount === 'number') {
          gmailQueueState.countMap[docName] = res.totalCount;
          store.saveGmailQueueState(gmailQueueState);
        }
        return { ok: true, data: res, docName, subject: docName, status: 'synced' };
      }

      // 氣泡視窗點擊「存 Docs」：樂觀即時回應 (< 0.05s) + 持久化背景佇列寫入 Google Docs
      const nextCount = (Number(gmailQueueState.countMap[docName]) || 0) + 1;
      gmailQueueState.countMap[docName] = nextCount;
      gmailQueueState.queue.push({ card, docName, url, retries: 0, queuedAt: Date.now() });
      store.saveGmailQueueState(gmailQueueState);
      processGmailSyncQueue();

      return {
        ok: true,
        status: 'queued_instant',
        docName,
        subject: docName,
        data: { totalCount: nextCount }
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  ipcMain.handle('kz:sync-google-docs', handleSyncGoogleDocs);
  ipcMain.handle('kz:sync-gmail', handleSyncGoogleDocs);
  ipcMain.handle('kz:get-google-docs-gas-code', () => GOOGLE_DOCS_GAS_CODE);

  ipcMain.handle('kz:copy-text', (_e, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  ipcMain.on('kz:trigger-translate', () => {
    handleOpenTranslationPopover(pendingSelection.text, pendingSelection.x, pendingSelection.y);
  });

  ipcMain.on('kz:trigger-speak', (_e, accentLang) => {
    // 按下 [讀] 先不隱藏觸發列，方便使用者連續點擊不同口音 [讀] 比較發音；
    // 直到按下 [譯] 或點擊其他非 [讀] 的位置才隱藏。
    if (pendingSelection.text) {
      dispatchLocalSpeak({
        text: pendingSelection.text,
        isSlow: false,
        lang: accentLang || ''
      });
    }
  });

  ipcMain.on('kz:trigger-dismiss', () => {
    hideTriggerWindow();
  });

  ipcMain.on('kz:web-dismiss-trigger', () => {
    hideTriggerWindow();
  });

  ipcMain.on('kz:popover-close', () => {
    if (popoverWindow && !popoverWindow.isDestroyed()) popoverWindow.hide();
  });

  ipcMain.on('kz:popover-pin', (_e, pinned) => {
    isPopoverPinned = Boolean(pinned);
  });

  ipcMain.on('kz:popover-resize', (_e, desiredHeight) => {
    if (!popoverWindow || popoverWindow.isDestroyed()) return;
    const h = Math.max(160, Math.min(620, Math.ceil(Number(desiredHeight) || 260)));
    const bounds = popoverWindow.getBounds();
    const display = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y });
    const maxY = display.workArea.y + display.workArea.height - h - 8;
    const nextY = Math.max(display.workArea.y + 8, Math.min(bounds.y, maxY));
    popoverWindow.setBounds({ x: bounds.x, y: nextY, width: bounds.width, height: h });
  });

  ipcMain.on('kz:open-settings', () => openSettingsWindow());

  ipcMain.handle('kz:open-youtube-player', (_e, url) => {
    if (!youtubeManager) return { ok: false, error: 'YouTube 播放器尚未初始化' };
    youtubeManager.open(url || '');
    return { ok: true };
  });

  ipcMain.handle('kz:browser-get-state', () => {
    if (!youtubeManager) return null;
    return youtubeManager.getState();
  });

  ipcMain.handle('kz:browser-create-tab', (_e, url) => {
    hideTriggerWindow();
    if (!youtubeManager) return { ok: false };
    const tabId = youtubeManager.createTab(url || '', true);
    return { ok: true, tabId };
  });

  ipcMain.handle('kz:browser-switch-tab', (_e, tabId) => {
    hideTriggerWindow();
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.switchTab(Number(tabId)) };
  });

  ipcMain.handle('kz:browser-close-tab', (_e, tabId) => {
    hideTriggerWindow();
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.closeTab(Number(tabId)) };
  });

  ipcMain.handle('kz:browser-navigate', (_e, input) => {
    hideTriggerWindow();
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.navigateActiveTab(input || '') };
  });

  ipcMain.handle('kz:browser-go-back', () => {
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.goBack() };
  });

  ipcMain.handle('kz:browser-go-forward', () => {
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.goForward() };
  });

  ipcMain.handle('kz:browser-reload', () => {
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.reloadActiveTab() };
  });

  ipcMain.handle('kz:browser-toggle-translate', () => {
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.toggleActiveTabTranslate() };
  });

  ipcMain.handle('kz:browser-toggle-whitelist', () => {
    if (!youtubeManager) return { ok: false };
    return { ok: youtubeManager.toggleActiveTabWhitelist() };
  });

  ipcMain.handle('kz:browser-set-style', (_e, style) => {
    const valid = ['normal', 'dashed', 'highlight', 'mask'];
    const nextStyle = valid.includes(style) ? style : 'normal';
    const saved = updateAndBroadcastSettings({ pageDisplayStyle: nextStyle });
    return { ok: true, pageDisplayStyle: saved.pageDisplayStyle };
  });

  ipcMain.handle('kz:browser-toggle-yt-sub', () => {
    const saved = updateAndBroadcastSettings({
      enableYoutubeSubtitles: !(settings.enableYoutubeSubtitles !== false)
    });
    return { ok: true, enableYoutubeSubtitles: saved.enableYoutubeSubtitles !== false };
  });

  ipcMain.handle('kz:yt-get-config', () => ({
    enableYoutubeSubtitles: settings.enableYoutubeSubtitles !== false,
    showFloatBall: settings.showFloatBall !== false,
    pageDisplayStyle: settings.pageDisplayStyle || 'normal',
    autoTranslateDomains: settings.autoTranslateDomains || '',
    userLang: settings.userLang || 'zh-TW',
    engine: settings.engine || 'google'
  }));

  ipcMain.handle('kz:yt-toggle-enabled', (_e, enabled) => {
    const saved = updateAndBroadcastSettings({ enableYoutubeSubtitles: Boolean(enabled) });
    return { ok: true, enableYoutubeSubtitles: saved.enableYoutubeSubtitles !== false };
  });

  ipcMain.handle('kz:translate-subtitles', async (_e, payload) => {
    try {
      const texts = Array.isArray(payload?.texts) ? payload.texts : [];
      const translations = await translateSubtitleBatch(texts, settings, {
        preferFastGoogle: Boolean(payload?.preferFastGoogle)
      });
      return { ok: true, translations };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('kz:translate-page-batch', async (_e, payload) => {
    try {
      const texts = Array.isArray(payload?.texts) ? payload.texts : [];
      const translations = await translateSubtitleBatch(texts, settings, {
        preferFastGoogle: false
      });
      return { ok: true, translations };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.on('kz:web-selection', (_e, info) => {
    if (settings.paused || settings.triggerMode !== 'auto') return;
    const text = String(info?.text || '').trim();
    if (!text) return;
    showTriggerNearCursor({
      text,
      x: Number(info?.x) || 200,
      y: Number(info?.y) || 200
    });
  });
}

app.whenReady().then(() => {
  store = createStore(app.getPath('userData'));
  settings = store.loadSettings();
  wordbook = store.loadWordbook();
  gmailQueueState = store.loadGmailQueueState();
  seedWordbookIfEmpty();
  // 若前次尚有未完成之 Gmail 草稿同步項目，啟動時自動接續完成
  if (gmailQueueState.queue.length > 0 && !isSmokeTest) {
    processGmailSyncQueue();
  }

  youtubeManager = createYoutubeWindowManager({
    getSettings: () => settings,
    updateSettings: updateAndBroadcastSettings,
    toggleDomainWhitelist: toggleDomainWhitelistInSettings,
    loadAppIcon,
    preloadDir: path.join(__dirname, '..', 'preload'),
    rendererDir: RENDERER_DIR
  });

  setupIpcHandlers();
  ensureTtsWindow();
  ensureTriggerWindow();
  ensurePopoverWindow();

  watcher = new SelectionWatcher({
    isOwnPid: (pid) => {
      if (!pid) return false;
      if (pid === process.pid) return true;
      try {
        return app.getAppMetrics().some((m) => m.pid === pid);
      } catch (_) {
        return false;
      }
    },
    onSelection: (info) => showTriggerNearCursor(info),
    onClickOutside: (info) => {
      const pt = screen.getCursorScreenPoint();
      const isInsideWin = (win) => {
        if (!win || win.isDestroyed() || !win.isVisible()) return false;
        const b = win.getBounds();
        return pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height;
      };
      // 點擊非觸發列（非 [讀]／[譯] 區塊）的任何位置，立即隱藏 [譯][讀][讀][讀]
      if (!isInsideWin(triggerWindow)) {
        hideTriggerWindow();
      }
      if (info?.isOwn) return;
      const insideOwnWin = [triggerWindow, popoverWindow, settingsWindow, youtubeManager?.getWindow()].some(isInsideWin);
      if (insideOwnWin) return;
      if (!isPopoverPinned && popoverWindow && !popoverWindow.isDestroyed() && popoverWindow.isVisible()) {
        popoverWindow.hide();
      }
    }
  });

  registerGlobalHotkey(settings.hotkey);
  applyWatcherState();

  tray = new Tray(loadAppIcon('tray.png', 16));
  tray.on('double-click', () => openSettingsWindow());
  updateTrayMenu();

  if (process.platform === 'darwin' && !isSmokeTest && !systemPreferences.isTrustedAccessibilityClient(false)) {
    const permTimer = setInterval(() => {
      if (systemPreferences.isTrustedAccessibilityClient(false)) {
        clearInterval(permTimer);
        updateTrayMenu();
      }
    }, 3000);
  }

  if (isSmokeTest) {
    console.log('KZ_DESKTOP_SMOKE_OK');
    setTimeout(() => {
      isQuitting = true;
      app.quit();
    }, 800);
    return;
  }

  if (settings.autoStart) {
    // 若使用者已啟用開機自啟，每次啟動同步校正機碼參數（避免舊版缺少專案路徑或搬移資料夾後失效）
    applyAutoStartSetting(true);
  }

  if (!isSilentStart) {
    openSettingsWindow();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('activate', () => {
  if (!isSmokeTest) {
    openSettingsWindow();
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (watcher) watcher.stop();
});

app.on('window-all-closed', (e) => {
  if (!isQuitting) {
    e.preventDefault();
  }
});
