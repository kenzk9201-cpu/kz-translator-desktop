/**
 * browserShellPreload.js - 內建多頁籤雙語瀏覽器頂部工具列與空白新分頁 Preload 橋接
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kzBrowser', {
  getState: () => ipcRenderer.invoke('kz:browser-get-state'),
  createTab: (url) => ipcRenderer.invoke('kz:browser-create-tab', url || ''),
  switchTab: (tabId) => ipcRenderer.invoke('kz:browser-switch-tab', tabId),
  closeTab: (tabId) => ipcRenderer.invoke('kz:browser-close-tab', tabId),
  navigate: (input) => ipcRenderer.invoke('kz:browser-navigate', input || ''),
  goBack: () => ipcRenderer.invoke('kz:browser-go-back'),
  goForward: () => ipcRenderer.invoke('kz:browser-go-forward'),
  reload: () => ipcRenderer.invoke('kz:browser-reload'),
  toggleTranslate: () => ipcRenderer.invoke('kz:browser-toggle-translate'),
  toggleWhitelist: () => ipcRenderer.invoke('kz:browser-toggle-whitelist'),
  setDisplayStyle: (style) => ipcRenderer.invoke('kz:browser-set-style', style),
  toggleYoutubeSubtitles: () => ipcRenderer.invoke('kz:browser-toggle-yt-sub'),
  onStateUpdated: (cb) => ipcRenderer.on('kz:browser-state-updated', (_e, data) => cb(data)),
  onFocusAddressBar: (cb) => ipcRenderer.on('kz:browser-focus-address', () => cb())
});
