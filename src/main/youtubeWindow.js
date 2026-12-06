/**
 * youtubeWindow.js - KZ翻譯 桌面版內建 YouTube 雙語字幕播放器視窗管理
 * 提供獨立、持續登入的 Chromium 播放器視窗，並注入雙語字幕疊加與原生控制列「雙語」切換鈕樣式。
 */

'use strict';

const path = require('path');
const { BrowserWindow, shell } = require('electron');
const { normalizeYoutubeUrl } = require('../shared/youtubeSubtitleParser');

const YT_OVERLAY_CSS = `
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

function createYoutubeWindowManager({ getSettings, loadAppIcon, preloadDir }) {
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
    const targetUrl = normalizeYoutubeUrl(rawUrl);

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
      title: 'KZ翻譯 — YouTube 雙語字幕播放器',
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
        if (
          host === 'youtube.com' ||
          host.endsWith('.youtube.com') ||
          host === 'youtu.be' ||
          host.endsWith('.youtu.be')
        ) {
          if (youtubeWindow && !youtubeWindow.isDestroyed()) {
            youtubeWindow.loadURL(normalizeYoutubeUrl(url), { userAgent: cleanUa });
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
