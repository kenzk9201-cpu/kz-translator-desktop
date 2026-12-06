/**
 * youtubeWindow.js - KZ翻譯 桌面版內建多頁籤「雙語網頁 ＆ YouTube 雙語字幕播放器」視窗管理
 * 支援：
 *   1. 多分頁瀏覽（Electron 35 BrowserWindow + WebContentsView），開啟時預設建立 2 個分頁：
 *      - 分頁 1：YouTube 主頁（0ms 雙語字幕）
 *      - 分頁 2：空白搜尋與網址頁（可搜尋 Google 或自行貼上網址並雙語翻譯）
 *   2. 支援 + 新增分頁、切換分頁、關閉分頁、網址／搜尋列、Cmd/Ctrl+T/W/L/R 與中鍵／新視窗開新分頁
 *   3. 注入全頁雙語翻譯樣式（4 種顯示樣式＋右側「譯／原」懸浮球）與 YouTube 0ms 雙語字幕樣式
 *   4. 右鍵選單快速切換雙語翻譯、白名單、顯示樣式、在新分頁開啟連結與網頁導覽
 */

'use strict';

const path = require('path');
const { BrowserWindow, WebContentsView, Menu, shell } = require('electron');
const {
  normalizeBrowserInput,
  parseDomainWhitelist,
  isHostInDomainWhitelist
} = require('../shared/youtubeSubtitleParser');

const TOP_BAR_HEIGHT = 82;
const YOUTUBE_HOME_URL = 'https://www.youtube.com/';

const YT_OVERLAY_CSS = `
/* =========================================
   1. 網頁全頁雙語對照翻譯與 4 種顯示樣式
   ========================================= */
.imt-bilingual-block {
  display: block !important;
  margin-top: 6px !important;
  margin-bottom: 4px !important;
  padding: 4px 10px !important;
  font-size: 0.96em !important;
  line-height: 1.65 !important;
  color: inherit !important;
  opacity: 0.92 !important;
  border-left: 3px solid #6366f1 !important;
  background-color: rgba(99, 102, 241, 0.06) !important;
  border-radius: 0 6px 6px 0 !important;
  font-family: system-ui, -apple-system, "Microsoft JhengHei", "PingFang TC", sans-serif !important;
  text-align: start !important;
  word-break: break-word !important;
  transition: opacity 0.2s ease, filter 0.2s ease, background-color 0.2s ease !important;
}

body[data-imt-style="dashed"] .imt-bilingual-block {
  background-color: transparent !important;
  border-left: none !important;
  padding: 2px 0 !important;
  text-decoration: underline dashed rgba(99, 102, 241, 0.5) !important;
  text-underline-offset: 4px !important;
}

body[data-imt-style="mask"] .imt-bilingual-block {
  filter: blur(5px) !important;
  cursor: pointer !important;
}
body[data-imt-style="mask"] .imt-bilingual-block:hover {
  filter: blur(0) !important;
}

body[data-imt-style="highlight"] .imt-bilingual-block {
  background-color: rgba(250, 204, 21, 0.18) !important;
  border-left: 3px solid #eab308 !important;
}

.imt-bilingual-loading {
  display: inline-flex !important;
  align-items: center !important;
  gap: 6px !important;
  font-size: 0.85em !important;
  color: #6366f1 !important;
  opacity: 0.78 !important;
}

.imt-spinner {
  width: 12px !important;
  height: 12px !important;
  border: 2px solid rgba(99, 102, 241, 0.3) !important;
  border-top-color: #6366f1 !important;
  border-radius: 50% !important;
  animation: imt-spin 0.7s linear infinite !important;
}

@keyframes imt-spin {
  to { transform: rotate(360deg); }
}

.imt-bilingual-error {
  color: #ef4444 !important;
  border-left-color: #ef4444 !important;
  background-color: rgba(239, 68, 68, 0.06) !important;
  font-size: 0.85em !important;
}

.imt-retry-btn {
  margin-left: 8px !important;
  padding: 1px 8px !important;
  font-size: 12px !important;
  color: #ffffff !important;
  background-color: #ef4444 !important;
  border: none !important;
  border-radius: 4px !important;
  cursor: pointer !important;
}

/* 右側懸浮快捷球（紫色「譯」／翻譯中綠色「原」） */
#imt-floating-ball {
  position: fixed !important;
  right: 16px !important;
  bottom: 90px !important;
  z-index: 2147483645 !important;
  width: 42px !important;
  height: 42px !important;
  border-radius: 50% !important;
  background: linear-gradient(135deg, #6366f1, #4f46e5) !important;
  color: #ffffff !important;
  box-shadow: 0 4px 14px rgba(79, 70, 229, 0.4) !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  cursor: pointer !important;
  user-select: none !important;
  font-family: system-ui, -apple-system, "PingFang TC", "Microsoft JhengHei", sans-serif !important;
  font-size: 15px !important;
  font-weight: 700 !important;
  transition: transform 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease !important;
  opacity: 0.88 !important;
}

#imt-floating-ball:hover {
  transform: scale(1.08) !important;
  opacity: 1 !important;
  box-shadow: 0 6px 18px rgba(79, 70, 229, 0.55) !important;
}

#imt-floating-ball.imt-active {
  background: linear-gradient(135deg, #10b981, #059669) !important;
  box-shadow: 0 4px 14px rgba(16, 185, 129, 0.45) !important;
}

#imt-floating-ball[data-hidden="true"] {
  display: none !important;
}

/* =========================================
   2. YouTube 雙語字幕疊加面板樣式
   ========================================= */
#imt-yt-bilingual-box {
  position: absolute !important;
  left: 50% !important;
  bottom: 64px !important;
  transform: translateX(-50%) !important;
  z-index: 50 !important;
  max-width: 86% !important;
  width: max-content !important;
  box-sizing: border-box !important;
  white-space: normal !important;
  word-break: break-word !important;
  pointer-events: none !important;
  text-align: center !important;
  display: none;
  flex-direction: column !important;
  align-items: center !important;
  gap: 2px !important;
  background: rgba(8, 12, 20, 0.78) !important;
  backdrop-filter: blur(4px) !important;
  padding: 6px 14px !important;
  border-radius: 8px !important;
  border: 1px solid rgba(255, 255, 255, 0.12) !important;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5) !important;
  transition: bottom 0.15s ease !important;
}

.ytp-autohide #imt-yt-bilingual-box {
  bottom: 24px !important;
}

#imt-yt-bilingual-box .imt-yt-orig {
  font-size: clamp(13px, 1.45vw, 18px) !important;
  color: #cbd5e1 !important;
  line-height: 1.35 !important;
  font-family: system-ui, -apple-system, sans-serif !important;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9) !important;
}

#imt-yt-bilingual-box .imt-yt-trans {
  font-size: clamp(15px, 1.85vw, 23px) !important;
  font-weight: 600 !important;
  color: #fde047 !important;
  line-height: 1.4 !important;
  font-family: system-ui, -apple-system, "Microsoft JhengHei", "PingFang TC", sans-serif !important;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.95) !important;
}

#imt-yt-bilingual-box .imt-yt-trans:empty {
  display: none !important;
}

.html5-video-player.imt-yt-sub-active .ytp-caption-window-container,
#movie_player.imt-yt-sub-active .ytp-caption-window-container {
  opacity: 0 !important;
  pointer-events: none !important;
}

.kz-yt-toggle-btn {
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
  width: auto !important;
  min-width: 40px !important;
  padding: 0 8px !important;
  font-size: 12px !important;
  font-weight: 700 !important;
  letter-spacing: 0.04em !important;
  color: rgba(255, 255, 255, 0.65) !important;
  vertical-align: top !important;
}

.kz-yt-toggle-btn.is-active {
  color: #fde047 !important;
  text-shadow: 0 0 8px rgba(253, 224, 71, 0.45) !important;
}
`;

function createYoutubeWindowManager({
  getSettings,
  updateSettings,
  toggleDomainWhitelist,
  loadAppIcon,
  preloadDir,
  rendererDir
}) {
  let browserWindow = null;
  let tabs = [];
  let activeTabId = null;
  let nextTabId = 1;
  let isHtmlFullscreen = false;

  const resolvedRendererDir = rendererDir || path.join(__dirname, '..', 'renderer');
  const shellHtmlPath = path.join(resolvedRendererDir, 'browser-shell.html');
  const newTabHtmlPath = path.join(resolvedRendererDir, 'newtab.html');
  const shellPreloadPath = path.join(preloadDir, 'browserShellPreload.js');
  const tabPreloadPath = path.join(preloadDir, 'youtubePreload.js');

  function buildCleanUserAgent(wc) {
    const raw = (wc && typeof wc.getUserAgent === 'function') ? (wc.getUserAgent() || '') : '';
    return raw
      .replace(/\s*Electron\/[^\s]+/g, '')
      .replace(/\s*KZ-Translator-Desktop\/[^\s]+/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function isNewTabFileUrl(rawUrl) {
    const str = String(rawUrl || '');
    if (!str.startsWith('file://')) return false;
    try {
      const p = new URL(str).pathname.replace(/\\/g, '/');
      return p.endsWith('/newtab.html');
    } catch (_) {
      return str.replace(/\\/g, '/').endsWith('/newtab.html');
    }
  }

  function isHttpUrl(rawUrl) {
    return /^https?:\/\//i.test(String(rawUrl || ''));
  }

  function extractHost(rawUrl) {
    if (!isHttpUrl(rawUrl)) return '';
    try {
      return new URL(rawUrl).hostname.toLowerCase();
    } catch (_) {
      return '';
    }
  }

  function canWebContentsGoBack(wc) {
    if (!wc || wc.isDestroyed()) return false;
    return wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack();
  }

  function canWebContentsGoForward(wc) {
    if (!wc || wc.isDestroyed()) return false;
    return wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
  }

  function getActiveTab() {
    return tabs.find((t) => t.id === activeTabId) || null;
  }

  function injectOverlayCss(wc) {
    if (!wc || wc.isDestroyed()) return;
    if (!isHttpUrl(wc.getURL())) return;
    wc.insertCSS(YT_OVERLAY_CSS).catch(() => {});
  }

  function layoutActiveTab() {
    if (!browserWindow || browserWindow.isDestroyed()) return;
    const active = getActiveTab();
    if (!active || !active.view) return;
    const bounds = browserWindow.getContentBounds();
    const topOffset = isHtmlFullscreen ? 0 : TOP_BAR_HEIGHT;
    active.view.setBounds({
      x: 0,
      y: topOffset,
      width: Math.max(200, bounds.width),
      height: Math.max(100, bounds.height - topOffset)
    });
  }

  function getState() {
    const s = typeof getSettings === 'function' ? getSettings() : {};
    const whitelistStr = s.autoTranslateDomains || '';
    const whitelistDomains = parseDomainWhitelist(whitelistStr);

    const serializedTabs = tabs.map((tab) => {
      const wc = tab.view?.webContents;
      const liveUrl = (wc && !wc.isDestroyed()) ? (wc.getURL() || tab.url || '') : (tab.url || '');
      const isNew = tab.isNewTab || isNewTabFileUrl(liveUrl) || !liveUrl;
      const displayUrl = isNew ? '' : liveUrl;
      const host = isNew ? '' : extractHost(displayUrl);
      return {
        id: tab.id,
        title: tab.title || (isNew ? '搜尋網頁或輸入網址' : (host || '載入中...')),
        url: displayUrl,
        host,
        isNewTab: isNew,
        isWhitelisted: Boolean(host && isHostInDomainWhitelist(host, whitelistStr)),
        canGoBack: canWebContentsGoBack(wc),
        canGoForward: canWebContentsGoForward(wc)
      };
    });

    return {
      tabs: serializedTabs,
      activeTabId,
      pageDisplayStyle: s.pageDisplayStyle || 'normal',
      enableYoutubeSubtitles: s.enableYoutubeSubtitles !== false,
      showFloatBall: s.showFloatBall !== false,
      whitelistDomains
    };
  }

  function broadcastState() {
    if (!browserWindow || browserWindow.isDestroyed()) return;
    const state = getState();
    try {
      browserWindow.webContents.send('kz:browser-state-updated', state);
    } catch (_) {}
    for (const tab of tabs) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed() && (tab.isNewTab || isNewTabFileUrl(wc.getURL()))) {
        try {
          wc.send('kz:browser-state-updated', state);
        } catch (_) {}
      }
    }
  }

  function handleShortcutInput(event, input) {
    if (input.type !== 'keyDown') return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    if (!mod || input.alt) return;
    const key = String(input.key || '').toLowerCase();
    if (key === 't') {
      event.preventDefault();
      createTab('', true);
    } else if (key === 'w') {
      event.preventDefault();
      if (activeTabId !== null) closeTab(activeTabId);
    } else if (key === 'l') {
      event.preventDefault();
      if (browserWindow && !browserWindow.isDestroyed()) {
        browserWindow.webContents.focus();
        browserWindow.webContents.send('kz:browser-focus-address');
      }
    } else if (key === 'r') {
      event.preventDefault();
      reloadActiveTab();
    }
  }

  function destroyTabView(tab) {
    if (!tab || !tab.view) return;
    if (browserWindow && !browserWindow.isDestroyed()) {
      try {
        browserWindow.contentView.removeChildView(tab.view);
      } catch (_) {}
    }
    const wc = tab.view.webContents;
    if (wc && !wc.isDestroyed()) {
      try {
        wc.close({ waitForBeforeUnload: false });
      } catch (_) {
        try {
          if (typeof wc.destroy === 'function') wc.destroy();
        } catch (__) {}
      }
    }
  }

  function loadUrlIntoTab(tab, rawInput) {
    if (!tab || !tab.view || !tab.view.webContents || tab.view.webContents.isDestroyed()) return;
    const wc = tab.view.webContents;
    const normalized = normalizeBrowserInput(rawInput);
    if (!normalized) {
      tab.isNewTab = true;
      tab.url = '';
      tab.title = '搜尋網頁或輸入網址';
      wc.loadFile(newTabHtmlPath).catch(() => {});
    } else {
      tab.isNewTab = false;
      tab.url = normalized;
      tab.title = extractHost(normalized) || '載入中...';
      wc.loadURL(normalized, { userAgent: buildCleanUserAgent(wc) }).catch(() => {});
    }
    broadcastState();
  }

  function attachTabContextMenu(tab) {
    const wc = tab.view.webContents;
    wc.on('context-menu', (_event, params) => {
      if (!browserWindow || browserWindow.isDestroyed()) return;
      const currentSettings = typeof getSettings === 'function' ? getSettings() : {};
      const curUrl = wc.getURL() || '';
      const isWeb = isHttpUrl(curUrl);
      const host = isWeb ? extractHost(curUrl) : '';
      const whitelisted = host && isHostInDomainWhitelist(host, currentSettings.autoTranslateDomains || '');
      const style = currentSettings.pageDisplayStyle || 'normal';

      const menuTemplate = [
        ...(params.linkURL && isHttpUrl(params.linkURL) ? [
          { label: '➕ 在新分頁開啟此連結', click: () => createTab(params.linkURL, true) },
          { label: '在系統預設瀏覽器開啟此連結', click: () => shell.openExternal(params.linkURL).catch(() => {}) },
          { type: 'separator' }
        ] : []),
        ...(isWeb ? [
          {
            label: '切換雙語翻譯／還原原文 (Alt+A)',
            click: () => wc.send('kz:web-toggle-translate')
          },
          ...(host ? [{
            label: whitelisted ? `✅ 已在白名單：${host}（點擊移除）` : `➕ 將 ${host} 加入自動翻譯白名單`,
            click: () => {
              if (typeof toggleDomainWhitelist === 'function') {
                toggleDomainWhitelist(host);
              }
            }
          }] : []),
          {
            label: '網頁雙語顯示樣式',
            submenu: [
              { label: '經典紫色側邊線（預設）', type: 'radio', checked: style === 'normal', click: () => updateSettings && updateSettings({ pageDisplayStyle: 'normal' }) },
              { label: '虛線底線模式', type: 'radio', checked: style === 'dashed', click: () => updateSettings && updateSettings({ pageDisplayStyle: 'dashed' }) },
              { label: '暖黃螢光筆高亮', type: 'radio', checked: style === 'highlight', click: () => updateSettings && updateSettings({ pageDisplayStyle: 'highlight' }) },
              { label: '模糊遮罩（滑鼠移過顯示）', type: 'radio', checked: style === 'mask', click: () => updateSettings && updateSettings({ pageDisplayStyle: 'mask' }) }
            ]
          },
          {
            label: '顯示右側「譯」懸浮快捷球',
            type: 'checkbox',
            checked: currentSettings.showFloatBall !== false,
            click: () => updateSettings && updateSettings({ showFloatBall: !(currentSettings.showFloatBall !== false) })
          },
          { type: 'separator' }
        ] : []),
        {
          label: '← 上一頁',
          enabled: canWebContentsGoBack(wc),
          click: () => (wc.navigationHistory ? wc.navigationHistory.goBack() : wc.goBack())
        },
        {
          label: '→ 下一頁',
          enabled: canWebContentsGoForward(wc),
          click: () => (wc.navigationHistory ? wc.navigationHistory.goForward() : wc.goForward())
        },
        { label: '🔄 重新整理', click: () => wc.reload() },
        { label: '➕ 新增空白搜尋分頁', click: () => createTab('', true) },
        { label: '🎬 在新分頁開啟 YouTube', click: () => createTab(YOUTUBE_HOME_URL, true) }
      ];

      Menu.buildFromTemplate(menuTemplate).popup({ window: browserWindow });
    });
  }

  function createTab(rawUrl = '', activate = true) {
    if (!browserWindow || browserWindow.isDestroyed()) return null;

    const view = new WebContentsView({
      webPreferences: {
        partition: 'persist:kz-youtube',
        preload: tabPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });

    const wc = view.webContents;
    const cleanUa = buildCleanUserAgent(wc);
    wc.setUserAgent(cleanUa);

    const normalized = normalizeBrowserInput(rawUrl);
    const tab = {
      id: nextTabId++,
      view,
      title: normalized ? (extractHost(normalized) || '載入中...') : '搜尋網頁或輸入網址',
      url: normalized,
      isNewTab: !normalized
    };

    wc.on('did-finish-load', () => {
      const cur = wc.getURL() || '';
      tab.isNewTab = isNewTabFileUrl(cur);
      tab.url = tab.isNewTab ? '' : cur;
      const pageTitle = (wc.getTitle() || '').trim();
      if (pageTitle) tab.title = pageTitle;
      injectOverlayCss(wc);
      broadcastState();
    });

    wc.on('did-navigate', (_e, url) => {
      tab.isNewTab = isNewTabFileUrl(url);
      tab.url = tab.isNewTab ? '' : url;
      if (tab.isNewTab) tab.title = '搜尋網頁或輸入網址';
      broadcastState();
    });

    wc.on('did-navigate-in-page', (_e, url) => {
      tab.isNewTab = isNewTabFileUrl(url);
      tab.url = tab.isNewTab ? '' : url;
      injectOverlayCss(wc);
      broadcastState();
    });

    wc.on('page-title-updated', (_e, title) => {
      if (title && String(title).trim()) {
        tab.title = String(title).trim();
        broadcastState();
      }
    });

    wc.on('enter-html-full-screen', () => {
      if (activeTabId === tab.id) {
        isHtmlFullscreen = true;
        layoutActiveTab();
      }
    });

    wc.on('leave-html-full-screen', () => {
      if (isHtmlFullscreen) {
        isHtmlFullscreen = false;
        layoutActiveTab();
      }
    });

    wc.on('before-input-event', handleShortcutInput);

    wc.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        if (host === 'accounts.google.com' || host.endsWith('.accounts.google.com')) {
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              width: 520,
              height: 680,
              autoHideMenuBar: true,
              webPreferences: {
                partition: 'persist:kz-youtube',
                contextIsolation: true,
                nodeIntegration: false
              }
            }
          };
        }
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          createTab(url, true);
          return { action: 'deny' };
        }
      } catch (_) {}

      if (isHttpUrl(url)) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });

    attachTabContextMenu(tab);
    tabs.push(tab);
    loadUrlIntoTab(tab, rawUrl);

    if (activate || activeTabId === null) {
      switchTab(tab.id);
    } else {
      broadcastState();
    }
    return tab.id;
  }

  function switchTab(tabId) {
    if (!browserWindow || browserWindow.isDestroyed()) return false;
    const target = tabs.find((t) => t.id === tabId);
    if (!target) return false;

    const prev = getActiveTab();
    if (prev && prev.id !== target.id && prev.view) {
      try {
        browserWindow.contentView.removeChildView(prev.view);
      } catch (_) {}
    }

    activeTabId = target.id;
    isHtmlFullscreen = false;
    try {
      browserWindow.contentView.addChildView(target.view);
    } catch (_) {}
    layoutActiveTab();
    broadcastState();
    return true;
  }

  function closeTab(tabId) {
    if (!browserWindow || browserWindow.isDestroyed()) return false;
    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return false;

    const [removed] = tabs.splice(idx, 1);
    const wasActive = activeTabId === removed.id;
    destroyTabView(removed);

    if (tabs.length === 0) {
      activeTabId = null;
      isHtmlFullscreen = false;
      createTab('', true);
      return true;
    }

    if (wasActive) {
      const nextIdx = Math.min(idx, tabs.length - 1);
      switchTab(tabs[nextIdx].id);
    } else {
      broadcastState();
    }
    return true;
  }

  function navigateActiveTab(input) {
    if (!browserWindow || browserWindow.isDestroyed()) return false;
    const active = getActiveTab();
    if (!active) {
      createTab(input, true);
      return true;
    }
    loadUrlIntoTab(active, input);
    return true;
  }

  function goBack() {
    const wc = getActiveTab()?.view?.webContents;
    if (!canWebContentsGoBack(wc)) return false;
    if (wc.navigationHistory) wc.navigationHistory.goBack();
    else wc.goBack();
    return true;
  }

  function goForward() {
    const wc = getActiveTab()?.view?.webContents;
    if (!canWebContentsGoForward(wc)) return false;
    if (wc.navigationHistory) wc.navigationHistory.goForward();
    else wc.goForward();
    return true;
  }

  function reloadActiveTab() {
    const wc = getActiveTab()?.view?.webContents;
    if (!wc || wc.isDestroyed()) return false;
    wc.reload();
    return true;
  }

  function toggleActiveTabTranslate() {
    const wc = getActiveTab()?.view?.webContents;
    if (!wc || wc.isDestroyed() || !isHttpUrl(wc.getURL())) return false;
    wc.send('kz:web-toggle-translate');
    return true;
  }

  function toggleActiveTabWhitelist() {
    const wc = getActiveTab()?.view?.webContents;
    if (!wc || wc.isDestroyed()) return false;
    const host = extractHost(wc.getURL());
    if (!host || typeof toggleDomainWhitelist !== 'function') return false;
    toggleDomainWhitelist(host);
    broadcastState();
    return true;
  }

  function open(rawUrl = '') {
    const trimmed = String(rawUrl || '').trim();
    const isYtHome =
      trimmed === 'https://www.youtube.com/' ||
      trimmed === 'https://www.youtube.com' ||
      trimmed === 'youtube.com';

    if (browserWindow && !browserWindow.isDestroyed()) {
      if (browserWindow.isMinimized()) browserWindow.restore();
      if (trimmed) {
        if (isYtHome) {
          const existingYt = tabs.find((t) => extractHost(t.url).includes('youtube.com'));
          if (existingYt) {
            switchTab(existingYt.id);
          } else {
            createTab(YOUTUBE_HOME_URL, true);
          }
        } else {
          createTab(trimmed, true);
        }
      }
      browserWindow.show();
      browserWindow.focus();
      return browserWindow;
    }

    browserWindow = new BrowserWindow({
      width: 1320,
      height: 840,
      minWidth: 800,
      minHeight: 540,
      title: 'KZ翻譯 — 雙語網頁 ＆ YouTube 播放器',
      icon: typeof loadAppIcon === 'function' ? loadAppIcon('icon.png') : undefined,
      backgroundColor: '#0f172a',
      autoHideMenuBar: true,
      webPreferences: {
        preload: shellPreloadPath,
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    browserWindow.loadFile(shellHtmlPath);
    browserWindow.webContents.on('did-finish-load', () => {
      broadcastState();
    });
    browserWindow.webContents.on('before-input-event', handleShortcutInput);

    browserWindow.on('resize', layoutActiveTab);
    browserWindow.on('maximize', layoutActiveTab);
    browserWindow.on('unmaximize', layoutActiveTab);
    browserWindow.on('enter-full-screen', layoutActiveTab);
    browserWindow.on('leave-full-screen', layoutActiveTab);

    browserWindow.on('closed', () => {
      const toClose = tabs.slice();
      tabs = [];
      activeTabId = null;
      isHtmlFullscreen = false;
      browserWindow = null;
      for (const tab of toClose) {
        destroyTabView(tab);
      }
    });

    // 預設一次開啟 2 個分頁：分頁 1 為 YouTube 主頁，分頁 2 為空白搜尋頁（或指定目標網址）
    const ytTabId = createTab(YOUTUBE_HOME_URL, false);
    const secondTabUrl = (trimmed && !isYtHome) ? trimmed : '';
    const secondTabId = createTab(secondTabUrl, false);
    switchTab(isYtHome ? ytTabId : secondTabId);

    return browserWindow;
  }

  function notifySettingsUpdated(nextSettings) {
    if (!browserWindow || browserWindow.isDestroyed()) return;
    const s = nextSettings || (typeof getSettings === 'function' ? getSettings() : {});
    const payload = {
      enableYoutubeSubtitles: s.enableYoutubeSubtitles !== false,
      showFloatBall: s.showFloatBall !== false,
      pageDisplayStyle: s.pageDisplayStyle || 'normal',
      autoTranslateDomains: s.autoTranslateDomains || '',
      userLang: s.userLang || 'zh-TW',
      engine: s.engine || 'google'
    };

    for (const tab of tabs) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed() && isHttpUrl(wc.getURL())) {
        try {
          wc.send('kz:yt-settings-updated', payload);
        } catch (_) {}
      }
    }
    broadcastState();
  }

  function getWindow() {
    return browserWindow && !browserWindow.isDestroyed() ? browserWindow : null;
  }

  return {
    open,
    createTab,
    switchTab,
    closeTab,
    navigateActiveTab,
    goBack,
    goForward,
    reloadActiveTab,
    toggleActiveTabTranslate,
    toggleActiveTabWhitelist,
    getState,
    notifySettingsUpdated,
    getWindow
  };
}

module.exports = {
  YT_OVERLAY_CSS,
  TOP_BAR_HEIGHT,
  createYoutubeWindowManager
};
