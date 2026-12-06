/**
 * youtubeWindow.js - KZ翻譯 桌面版內建「雙語網頁 ＆ YouTube 雙語字幕播放器」視窗管理
 * 支援：
 *   1. 開啟任意網頁或 YouTube 影片，持久化保留登入狀態 (persist:kz-youtube)
 *   2. 注入全頁雙語翻譯樣式（4 種顯示樣式＋右側「譯／原」懸浮球）與 YouTube 0ms 雙語字幕樣式
 *   3. 右鍵選單快速切換雙語翻譯、白名單、顯示樣式與網頁導覽
 */

'use strict';

const path = require('path');
const { BrowserWindow, Menu, shell } = require('electron');
const {
  normalizeBrowserUrl,
  isHostInDomainWhitelist
} = require('../shared/youtubeSubtitleParser');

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

function createYoutubeWindowManager({ getSettings, updateSettings, toggleDomainWhitelist, loadAppIcon, preloadDir }) {
  let youtubeWindow = null;

  function buildCleanUserAgent(win) {
    const raw = win.webContents.getUserAgent() || '';
    return raw
      .replace(/\s*Electron\/[^\s]+/g, '')
      .replace(/\s*KZ-Translator-Desktop\/[^\s]+/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function injectOverlayCss(win) {
    if (!win || win.isDestroyed()) return;
    win.webContents.insertCSS(YT_OVERLAY_CSS).catch(() => {});
  }

  function open(rawUrl = '') {
    const targetUrl = normalizeBrowserUrl(rawUrl);

    if (youtubeWindow && !youtubeWindow.isDestroyed()) {
      if (youtubeWindow.isMinimized()) youtubeWindow.restore();
      if (String(rawUrl || '').trim()) {
        youtubeWindow.loadURL(targetUrl, { userAgent: buildCleanUserAgent(youtubeWindow) });
      }
      youtubeWindow.show();
      youtubeWindow.focus();
      return youtubeWindow;
    }

    const ytPreloadPath = path.join(preloadDir, 'youtubePreload.js');
    youtubeWindow = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 760,
      minHeight: 500,
      title: 'KZ翻譯 — 雙語網頁 ＆ YouTube 播放器',
      icon: typeof loadAppIcon === 'function' ? loadAppIcon('icon.png') : undefined,
      backgroundColor: '#0f0f0f',
      autoHideMenuBar: true,
      webPreferences: {
        partition: 'persist:kz-youtube',
        preload: ytPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });

    const cleanUa = buildCleanUserAgent(youtubeWindow);
    youtubeWindow.webContents.setUserAgent(cleanUa);

    youtubeWindow.webContents.on('did-finish-load', () => {
      injectOverlayCss(youtubeWindow);
    });
    youtubeWindow.webContents.on('did-navigate-in-page', () => {
      injectOverlayCss(youtubeWindow);
    });

    youtubeWindow.webContents.on('context-menu', (_event, params) => {
      if (!youtubeWindow || youtubeWindow.isDestroyed()) return;
      const currentSettings = typeof getSettings === 'function' ? getSettings() : {};
      let host = '';
      try {
        host = new URL(youtubeWindow.webContents.getURL()).hostname.toLowerCase();
      } catch (_) {}
      const whitelisted = host && isHostInDomainWhitelist(host, currentSettings.autoTranslateDomains || '');
      const style = currentSettings.pageDisplayStyle || 'normal';

      const menuTemplate = [
        {
          label: '切換雙語翻譯／還原原文 (Alt+A)',
          click: () => youtubeWindow.webContents.send('kz:web-toggle-translate')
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
        { type: 'separator' },
        {
          label: '← 上一頁',
          enabled: youtubeWindow.webContents.navigationHistory
            ? youtubeWindow.webContents.navigationHistory.canGoBack()
            : youtubeWindow.webContents.canGoBack(),
          click: () => youtubeWindow.webContents.goBack()
        },
        {
          label: '→ 下一頁',
          enabled: youtubeWindow.webContents.navigationHistory
            ? youtubeWindow.webContents.navigationHistory.canGoForward()
            : youtubeWindow.webContents.canGoForward(),
          click: () => youtubeWindow.webContents.goForward()
        },
        { label: '🔄 重新整理', click: () => youtubeWindow.webContents.reload() },
        { label: '🎬 前往 YouTube 首頁', click: () => youtubeWindow.loadURL('https://www.youtube.com/', { userAgent: cleanUa }) },
        ...(params.linkURL ? [
          { type: 'separator' },
          { label: '在系統預設瀏覽器開啟此連結', click: () => shell.openExternal(params.linkURL).catch(() => {}) }
        ] : [])
      ];

      Menu.buildFromTemplate(menuTemplate).popup({ window: youtubeWindow });
    });

    youtubeWindow.webContents.setWindowOpenHandler(({ url }) => {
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
          if (youtubeWindow && !youtubeWindow.isDestroyed()) {
            youtubeWindow.loadURL(normalizeBrowserUrl(url), { userAgent: cleanUa });
          }
          return { action: 'deny' };
        }
      } catch (_) {}

      if (/^https?:\/\//i.test(String(url || ''))) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });

    youtubeWindow.on('closed', () => {
      youtubeWindow = null;
    });

    youtubeWindow.loadURL(targetUrl, { userAgent: cleanUa });
    return youtubeWindow;
  }

  function notifySettingsUpdated(nextSettings) {
    if (!youtubeWindow || youtubeWindow.isDestroyed()) return;
    const s = nextSettings || (typeof getSettings === 'function' ? getSettings() : {});
    youtubeWindow.webContents.send('kz:yt-settings-updated', {
      enableYoutubeSubtitles: s.enableYoutubeSubtitles !== false,
      showFloatBall: s.showFloatBall !== false,
      pageDisplayStyle: s.pageDisplayStyle || 'normal',
      autoTranslateDomains: s.autoTranslateDomains || '',
      userLang: s.userLang || 'zh-TW',
      engine: s.engine || 'google'
    });
  }

  function getWindow() {
    return youtubeWindow && !youtubeWindow.isDestroyed() ? youtubeWindow : null;
  }

  return {
    open,
    notifySettingsUpdated,
    getWindow
  };
}

module.exports = {
  YT_OVERLAY_CSS,
  createYoutubeWindowManager
};
