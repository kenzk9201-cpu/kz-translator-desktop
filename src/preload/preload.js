/**
 * preload.js - KZ翻譯 桌面常駐版安全 IPC 橋接層
 * 透過 contextBridge 僅暴露白名單 API 給渲染程序（trigger / popover / settings / tts-worker）。
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kzDesktop', {
  // 設定與單字本
  getBootstrap: () => ipcRenderer.invoke('kz:get-bootstrap'),
  saveSettings: (nextSettings) => ipcRenderer.invoke('kz:save-settings', nextSettings),
  getWordbook: () => ipcRenderer.invoke('kz:get-wordbook'),
  toggleWordbook: (card) => ipcRenderer.invoke('kz:toggle-wordbook', card),
  deleteWordbookItem: (word) => ipcRenderer.invoke('kz:delete-wordbook-item', word),
  exportWordbook: (format) => ipcRenderer.invoke('kz:export-wordbook', format),

  // 翻譯、發音與 Google Docs 單字卡同步
  lookupText: (text) => ipcRenderer.invoke('kz:lookup-text', text),
  speakText: (payload) => ipcRenderer.invoke('kz:speak-text', payload),
  stopSpeak: () => ipcRenderer.invoke('kz:stop-speak'),
  syncGoogleDocs: (card, options) => ipcRenderer.invoke('kz:sync-google-docs', card, options),
  syncGmail: (card, options) => ipcRenderer.invoke('kz:sync-google-docs', card, options),
  getGoogleDocsGasCode: () => ipcRenderer.invoke('kz:get-google-docs-gas-code'),
  copyText: (text) => ipcRenderer.invoke('kz:copy-text', text),

  // 浮動 [譯][讀] 觸發鈕操作
  triggerTranslate: () => ipcRenderer.send('kz:trigger-translate'),
  triggerSpeak: (lang) => ipcRenderer.send('kz:trigger-speak', lang || ''),
  dismissTrigger: () => ipcRenderer.send('kz:trigger-dismiss'),

  // 翻譯氣泡視窗控制
  closePopover: () => ipcRenderer.send('kz:popover-close'),
  setPopoverPinned: (pinned) => ipcRenderer.send('kz:popover-pin', pinned),
  resizePopover: (height) => ipcRenderer.send('kz:popover-resize', height),
  openSettingsWindow: () => ipcRenderer.send('kz:open-settings'),
  openYoutubePlayer: (url) => ipcRenderer.invoke('kz:open-youtube-player', url),

  // 事件訂閱
  onTriggerPayload: (cb) => ipcRenderer.on('kz:trigger-payload', (_e, data) => cb(data)),
  onPopoverState: (cb) => ipcRenderer.on('kz:popover-state', (_e, data) => cb(data)),
  onTtsCommand: (cb) => ipcRenderer.on('kz:tts-command', (_e, data) => cb(data)),
  onSettingsUpdated: (cb) => ipcRenderer.on('kz:settings-updated', (_e, data) => cb(data)),
  onWordbookUpdated: (cb) => ipcRenderer.on('kz:wordbook-updated', (_e, data) => cb(data))
});
