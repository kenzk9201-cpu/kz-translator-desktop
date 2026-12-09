/**
 * youtubePreload.js - 內建雙語瀏覽器 ＆ YouTube 雙語字幕播放器 Preload
 * 功能：
 *   1. YouTube 頁面：MAIN world 被動攔截 /api/timedtext + 0ms 時間軸預先批次翻譯 + 播放器內「雙語」開關
 *   2. 任意網頁：白名單網域自動雙語翻譯 + 右側「譯／原」懸浮快捷球（點擊切換還原原文）+ 4 種顯示樣式 + Alt+A
 *   3. 頁面選字：反白文字自動呼叫桌面版多口音彩色 [譯][讀][讀][讀] 快捷列
 */

'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');
const {
  isLangMatchingTarget,
  isTextAlreadyTargetLang,
  parseYoutubeTimedtext,
  findActiveCueIndex,
  findNextCueIndex,
  isRollingContinuation,
  isHostInDomainWhitelist
} = require('../shared/youtubeSubtitleParser');

// 若目前載入的是內建空白搜尋分頁 (newtab.html)，僅暴露瀏覽器導覽橋接，不注入懸浮球與網頁翻譯
const IS_INTERNAL_NEW_TAB =
  window.location.protocol === 'file:' &&
  String(window.location.pathname || '').replace(/\\/g, '/').endsWith('/newtab.html');

if (IS_INTERNAL_NEW_TAB) {
  contextBridge.exposeInMainWorld('kzBrowser', {
    getState: () => ipcRenderer.invoke('kz:browser-get-state'),
    createTab: (url) => ipcRenderer.invoke('kz:browser-create-tab', url || ''),
    switchTab: (tabId) => ipcRenderer.invoke('kz:browser-switch-tab', tabId),
    closeTab: (tabId) => ipcRenderer.invoke('kz:browser-close-tab', tabId),
    navigate: (input) => ipcRenderer.invoke('kz:browser-navigate', input || ''),
    onStateUpdated: (cb) => ipcRenderer.on('kz:browser-state-updated', (_e, data) => cb(data))
  });
}

// =========================================================
// 1. MAIN world 被動攔截 YouTube /api/timedtext（僅在 youtube.com 注入）
// =========================================================
const MAIN_HOOK_SOURCE = `(() => {
  if (window.__KZ_YT_HOOK_INSTALLED__) return;
  window.__KZ_YT_HOOK_INSTALLED__ = true;

  const MAX_BUFFERED = 5;
  const bufferedTracks = [];

  function emitTimedtext(url, body) {
    if (typeof body !== 'string' || !body.trim()) return;
    const cleanUrl = String(url || '');
    const idx = bufferedTracks.findIndex((item) => item.url === cleanUrl);
    if (idx !== -1) bufferedTracks.splice(idx, 1);
    bufferedTracks.push({ url: cleanUrl, body, ts: Date.now() });
    if (bufferedTracks.length > MAX_BUFFERED) bufferedTracks.shift();
    try {
      window.postMessage({ source: 'KZ_YT_MAIN', type: 'TIMEDTEXT_CAPTURED', url: cleanUrl, body }, '*');
    } catch (_) {}
  }

  window.addEventListener('message', (event) => {
    if (
      event.source === window &&
      event.data &&
      event.data.source === 'KZ_YT_ISOLATED' &&
      event.data.type === 'REQUEST_BUFFERED_TIMEDTEXT'
    ) {
      for (const item of bufferedTracks) {
        try {
          window.postMessage({ source: 'KZ_YT_MAIN', type: 'TIMEDTEXT_CAPTURED', url: item.url, body: item.body }, '*');
        } catch (_) {}
      }
    }
  });

  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      let url = '';
      try {
        const input = args[0];
        url = typeof input === 'string' ? input : (input && input.url ? String(input.url) : '');
      } catch (_) {}
      const fetchPromise = origFetch.apply(this, args);
      if (!url || !url.includes('/api/timedtext')) return fetchPromise;
      return fetchPromise.then((res) => {
        try {
          if (res && res.ok && typeof res.clone === 'function') {
            res.clone().text().then((body) => emitTimedtext(url, body)).catch(() => {});
          }
        } catch (_) {}
        return res;
      });
    };
  }

  if (typeof window.XMLHttpRequest === 'function' && window.XMLHttpRequest.prototype) {
    const origOpen = window.XMLHttpRequest.prototype.open;
    const origSend = window.XMLHttpRequest.prototype.send;
    window.XMLHttpRequest.prototype.open = function (_method, url) {
      try {
        this.__kzYtUrl = typeof url === 'string' ? url : String(url || '');
      } catch (_) {
        this.__kzYtUrl = '';
      }
      return origOpen.apply(this, arguments);
    };
    window.XMLHttpRequest.prototype.send = function () {
      try {
        const url = this.__kzYtUrl;
        if (url && url.includes('/api/timedtext')) {
          this.addEventListener('load', () => {
            try {
              if ((!this.responseType || this.responseType === 'text') && this.responseText) {
                emitTimedtext(url, this.responseText);
              }
            } catch (_) {}
          });
        }
      } catch (_) {}
      return origSend.apply(this, arguments);
    };
  }
})();`;

if ((window.location.hostname || '').includes('youtube.com')) {
  try {
    webFrame.executeJavaScript(MAIN_HOOK_SOURCE, true).catch(() => {});
  } catch (_) {}
}

// =========================================================
// 2. 共用設定狀態
// =========================================================
let config = {
  enableYoutubeSubtitles: true,
  showFloatBall: true,
  pageDisplayStyle: 'normal',
  autoTranslateDomains: 'news.ycombinator.com\nreddit.com\ngithub.com',
  userLang: 'zh-TW',
  engine: 'google'
};

// =========================================================
// 3. 全頁雙語翻譯＋右側懸浮球（「譯」／「原」）＋ 4 種顯示樣式
// =========================================================
const BLOCK_SELECTORS = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, dd, dt, figcaption, caption, td, th';
const EXCLUDE_SELECTORS = 'code, pre, script, style, noscript, svg, canvas, textarea, input, select, nav, footer, .imt-bilingual-block, #imt-floating-ball, #imt-yt-bilingual-box, #movie_player, .html5-video-player, .ytp-caption-window-container, [contenteditable="true"], [translate="no"], .notranslate';

let isPageTranslating = false;
let pageIntersectionObserver = null;
let pageMutationObserver = null;
let pagePendingElements = [];
let pageFlushTimer = null;
let pageActiveRequests = 0;
let pageRequestQueue = [];

function applyPageDisplayStyle(style) {
  if (document.body) {
    document.body.setAttribute('data-imt-style', style || 'normal');
  }
}

function createFloatingBall() {
  if (window !== window.top || !document.body) return;
  if (document.getElementById('imt-floating-ball')) {
    updateFloatingBallState();
    return;
  }
  const ball = document.createElement('div');
  ball.id = 'imt-floating-ball';
  ball.className = 'notranslate';
  ball.setAttribute('translate', 'no');
  ball.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    togglePageTranslation();
  });
  document.body.appendChild(ball);
  updateFloatingBallState();
}

function updateFloatingBallState() {
  const ball = document.getElementById('imt-floating-ball');
  if (!ball) return;
  ball.setAttribute('data-hidden', config.showFloatBall ? 'false' : 'true');
  if (isPageTranslating) {
    ball.classList.add('imt-active');
    ball.textContent = '原';
    ball.title = 'KZ翻譯 雙語開啟中（點擊還原為翻譯前原文）';
  } else {
    ball.classList.remove('imt-active');
    ball.textContent = '譯';
    ball.title = '點擊切換 KZ翻譯 網頁雙語對照 (Alt+A)';
  }
}

function extractCleanBlockText(el) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll('.imt-bilingual-block, script, style, svg, code, pre').forEach((n) => n.remove());
  return (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
}

function shouldTranslateBlockElement(el) {
  if (!el || el.hasAttribute('data-imt-state')) return false;
  if (el.closest(EXCLUDE_SELECTORS)) return false;

  const nestedBlocks = el.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote');
  if (nestedBlocks.length > 0) return false;

  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;

  const text = extractCleanBlockText(el);
  if (text.length < 3) return false;
  if (/^[\d\s\W_]+$/.test(text)) return false;
  if (/^https?:\/\/\S+$/i.test(text)) return false;
  if (isTextAlreadyTargetLang(text, config.userLang)) return false;

  return true;
}

function scanAndObservePageElements(root) {
  if (!root || !pageIntersectionObserver) return;
  const candidates = [];
  if (root.matches && root.matches(BLOCK_SELECTORS)) candidates.push(root);
  if (root.querySelectorAll) candidates.push(...root.querySelectorAll(BLOCK_SELECTORS));

  for (const el of candidates) {
    if (shouldTranslateBlockElement(el)) {
      el.setAttribute('data-imt-state', 'observed');
      pageIntersectionObserver.observe(el);
    }
  }
}

function enqueuePageElement(el) {
  if (!isPageTranslating) return;
  const text = extractCleanBlockText(el);
  if (!text) return;

  el.setAttribute('data-imt-state', 'queued');

  const block = document.createElement('span');
  block.className = 'imt-bilingual-block imt-bilingual-loading notranslate';
  block.setAttribute('translate', 'no');
  const spinner = document.createElement('span');
  spinner.className = 'imt-spinner';
  const label = document.createElement('span');
  label.textContent = '翻譯中...';
  block.appendChild(spinner);
  block.appendChild(label);
  el.appendChild(block);

  pagePendingElements.push({ el, text, block });
  if (pagePendingElements.length >= 8) {
    flushPagePendingBatch();
  } else if (!pageFlushTimer) {
    pageFlushTimer = setTimeout(flushPagePendingBatch, 120);
  }
}

function flushPagePendingBatch() {
  if (pageFlushTimer) {
    clearTimeout(pageFlushTimer);
    pageFlushTimer = null;
  }
  if (pagePendingElements.length === 0) return;

  const batch = pagePendingElements.splice(0, 8);
  pageRequestQueue.push(batch);
  processPageQueue();

  if (pagePendingElements.length > 0) {
    pageFlushTimer = setTimeout(flushPagePendingBatch, 80);
  }
}

function processPageQueue() {
  while (pageActiveRequests < 2 && pageRequestQueue.length > 0) {
    const batch = pageRequestQueue.shift();
    pageActiveRequests++;
    executePageBatchTranslation(batch).finally(() => {
      pageActiveRequests--;
      processPageQueue();
    });
  }
}

async function executePageBatchTranslation(batch) {
  if (!isPageTranslating) return;
  const texts = batch.map((item) => item.text);

  try {
    const res = await ipcRenderer.invoke('kz:translate-page-batch', { texts });
    if (!isPageTranslating) return;
    if (!res || !res.ok || !Array.isArray(res.translations)) {
      throw new Error(res?.error || '翻譯請求失敗');
    }

    batch.forEach((item, index) => {
      const translatedText = String(res.translations[index] || '').trim();
      if (!item.block.isConnected) return;

      if (translatedText && translatedText.toLowerCase() !== item.text.toLowerCase()) {
        item.block.className = 'imt-bilingual-block notranslate';
        item.block.textContent = translatedText;
        item.el.setAttribute('data-imt-state', 'done');
      } else {
        item.block.remove();
        item.el.setAttribute('data-imt-state', 'skipped');
      }
    });
  } catch (err) {
    batch.forEach((item) => {
      if (!item.block.isConnected) return;
      item.block.className = 'imt-bilingual-block imt-bilingual-error notranslate';
      item.block.textContent = `翻譯失敗：${err?.message || err}`;

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'imt-retry-btn';
      retryBtn.textContent = '重試';
      retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        item.block.className = 'imt-bilingual-block imt-bilingual-loading notranslate';
        item.block.textContent = '重新翻譯中...';
        executePageBatchTranslation([item]);
      });
      item.block.appendChild(retryBtn);
    });
  }
}

function startPageTranslation() {
  if (isPageTranslating || !document.body) return;
  isPageTranslating = true;
  applyPageDisplayStyle(config.pageDisplayStyle);

  pageIntersectionObserver = new IntersectionObserver((entries) => {
    if (!isPageTranslating) return;
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        const el = entry.target;
        pageIntersectionObserver.unobserve(el);
        enqueuePageElement(el);
      }
    });
  }, { rootMargin: '250px 0px 250px 0px', threshold: 0.01 });

  scanAndObservePageElements(document.body);

  pageMutationObserver = new MutationObserver((mutations) => {
    if (!isPageTranslating) return;
    for (const mutation of mutations) {
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType === 1) {
          if (
            node.classList?.contains('imt-bilingual-block') ||
            node.id === 'imt-floating-ball' ||
            node.id === 'imt-yt-bilingual-box'
          ) {
            return;
          }
          scanAndObservePageElements(node);
        }
      });
    }
  });
  pageMutationObserver.observe(document.body, { childList: true, subtree: true });
  updateFloatingBallState();
}

function stopAndRestorePageTranslation() {
  isPageTranslating = false;
  if (pageIntersectionObserver) {
    pageIntersectionObserver.disconnect();
    pageIntersectionObserver = null;
  }
  if (pageMutationObserver) {
    pageMutationObserver.disconnect();
    pageMutationObserver = null;
  }
  if (pageFlushTimer) {
    clearTimeout(pageFlushTimer);
    pageFlushTimer = null;
  }
  pagePendingElements = [];
  pageRequestQueue = [];

  document.querySelectorAll('.imt-bilingual-block').forEach((el) => el.remove());
  document.querySelectorAll('[data-imt-state]').forEach((el) => el.removeAttribute('data-imt-state'));
  updateFloatingBallState();
}

function togglePageTranslation() {
  if (isPageTranslating) {
    stopAndRestorePageTranslation();
  } else {
    startPageTranslation();
  }
}

function checkAutoTranslateWhitelist() {
  if (window !== window.top) return;
  if (isYouTubeVideoPage()) return;
  if (isHostInDomainWhitelist(window.location.hostname, config.autoTranslateDomains)) {
    if (!isPageTranslating) {
      startPageTranslation();
    }
  }
}

// =========================================================
// 4. YouTube 雙模式 0ms 雙語字幕引擎
// =========================================================
let ytObserver = null;
let ytObservedContainer = null;
let ytActivePlayer = null;
let ytSubBox = null;
let ytOrigEl = null;
let ytTransEl = null;
let ytToggleBtn = null;

let lastYtRawText = '';
let ytLastTranslatedSource = '';
let ytPendingText = '';
const ytLocalCache = new Map();
let ytCheckInterval = null;
let ytTranslateTimer = null;
let ytRafId = null;
let ytActiveDomRequests = 0;
let ytLastRequestAt = 0;
let ytRequestSeq = 0;
let ytLastRenderedSeq = 0;
let ytCooldownUntil = 0;
let ytLastVideoKey = '';

let ytTrack = null;
let ytTrackEpoch = 0;
let ytTrackBatchInFlight = 0;
let ytTrackSyncInterval = null;
let ytBoundVideo = null;
let ytVideoEventHandler = null;

function isYouTubeHost() {
  return (window.location.hostname || '').includes('youtube.com');
}

function isYouTubeVideoPage() {
  if (!isYouTubeHost()) return false;
  const path = window.location.pathname || '';
  if (path.startsWith('/embed/')) return true;
  if (window !== window.top) return false;
  return path.startsWith('/watch') || path.startsWith('/live/');
}

function getActiveYouTubePlayer() {
  const mainPlayer = document.getElementById('movie_player');
  if (mainPlayer && mainPlayer.isConnected) return mainPlayer;
  const fallback = document.querySelector('ytd-player #movie_player, .html5-video-player:not(#inline-preview-player)');
  return (fallback && fallback.isConnected) ? fallback : null;
}

function getYoutubeVideoKey() {
  const params = new URLSearchParams(window.location.search || '');
  return `${window.location.pathname || ''}|${params.get('v') || ''}`;
}

function getCurrentYoutubeVideoId() {
  const params = new URLSearchParams(window.location.search || '');
  const vParam = params.get('v');
  if (vParam) return vParam;
  const path = window.location.pathname || '';
  const liveMatch = path.match(/^\/live\/([^/?#]+)/);
  if (liveMatch) return liveMatch[1];
  const embedMatch = path.match(/^\/embed\/([^/?#]+)/);
  if (embedMatch) return embedMatch[1];
  return '';
}

function setYoutubeLocalCache(key, value) {
  if (ytLocalCache.size >= 500) {
    const oldestKey = ytLocalCache.keys().next().value;
    if (oldestKey !== undefined) ytLocalCache.delete(oldestKey);
  }
  ytLocalCache.set(key, value);
}

function clearYoutubeTranslationCache() {
  ytLocalCache.clear();
  lastYtRawText = '';
  ytLastTranslatedSource = '';
  ytPendingText = '';
  ytCooldownUntil = 0;
  ytRequestSeq++;
  ytTrackEpoch++;
  if (ytTrack && Array.isArray(ytTrack.cues)) {
    const sample = ytTrack.cues.slice(0, 5).map((c) => c.text).join(' ');
    ytTrack.isSameAsUserLang =
      isLangMatchingTarget(ytTrack.lang, config.userLang) ||
      isTextAlreadyTargetLang(sample, config.userLang);
    ytTrack.cues.forEach((c) => {
      c.trans = null;
      c.status = 'idle';
    });
  }
}

function extractYoutubeCaptionLines(captionContainer) {
  if (!captionContainer) return [];
  const visualLines = captionContainer.querySelectorAll('.caption-visual-line');
  if (visualLines && visualLines.length > 0) {
    const lines = [];
    for (const line of visualLines) {
      const segs = line.querySelectorAll('.ytp-caption-segment');
      const lineText = (segs && segs.length > 0)
        ? Array.from(segs).map((s) => (s.textContent || '').trim()).filter(Boolean).join(' ')
        : (line.textContent || '');
      const cleaned = lineText.replace(/\s+/g, ' ').trim();
      if (cleaned) lines.push(cleaned);
    }
    return lines;
  }
  return [];
}

function extractYoutubeCaptionText(captionContainer) {
  if (!captionContainer) return '';
  const lines = extractYoutubeCaptionLines(captionContainer);
  if (lines.length > 0) return lines.join(' ').replace(/\s+/g, ' ').trim();

  const segments = captionContainer.querySelectorAll('.ytp-caption-segment');
  if (segments && segments.length > 0) {
    const segText = Array.from(segments)
      .map((s) => (s.textContent || '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (segText) return segText;
  }

  const fallback = captionContainer.querySelectorAll('.captions-text, .caption-window');
  if (fallback && fallback.length > 0) {
    return Array.from(fallback)
      .map((n) => (n.textContent || '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}

function isYoutubeCaptionsEnabled(player) {
  if (!player) return false;
  const subBtn = player.querySelector('.ytp-subtitles-button');
  if (subBtn && typeof subBtn.getAttribute === 'function') {
    const pressed = subBtn.getAttribute('aria-pressed');
    if (pressed === 'false') return false;
    if (pressed === 'true') return true;
  }
  return Boolean(extractYoutubeCaptionText(player.querySelector('.ytp-caption-window-container')));
}

function ensureYoutubeSubtitleBox(player) {
  if (!player) return;
  if (ytSubBox && ytSubBox.parentElement === player && ytSubBox.isConnected) return;
  player.querySelectorAll('#imt-yt-bilingual-box').forEach((el) => el.remove());
  if (ytSubBox && ytSubBox.isConnected) ytSubBox.remove();

  ytSubBox = document.createElement('div');
  ytSubBox.id = 'imt-yt-bilingual-box';
  ytSubBox.className = 'notranslate';
  ytSubBox.setAttribute('translate', 'no');
  ytSubBox.style.display = 'none';

  ytOrigEl = document.createElement('div');
  ytOrigEl.className = 'imt-yt-orig';

  ytTransEl = document.createElement('div');
  ytTransEl.className = 'imt-yt-trans';

  ytSubBox.appendChild(ytOrigEl);
  ytSubBox.appendChild(ytTransEl);
  player.appendChild(ytSubBox);
}

function updatePlayerToggleButtonState() {
  if (!ytToggleBtn) return;
  const enabled = Boolean(config.enableYoutubeSubtitles);
  ytToggleBtn.classList.toggle('is-active', enabled);
  ytToggleBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  ytToggleBtn.title = enabled ? 'KZ 雙語字幕：已開啟（點擊關閉）' : 'KZ 雙語字幕：已關閉（點擊開啟）';
}

function ensurePlayerToggleButton(player) {
  if (!player) return;
  const rightControls = player.querySelector('.ytp-right-controls');
  if (!rightControls) return;
  if (ytToggleBtn && ytToggleBtn.isConnected && rightControls.contains(ytToggleBtn)) {
    updatePlayerToggleButtonState();
    return;
  }
  rightControls.querySelectorAll('.kz-yt-toggle-btn').forEach((el) => el.remove());

  ytToggleBtn = document.createElement('button');
  ytToggleBtn.type = 'button';
  ytToggleBtn.className = 'ytp-button kz-yt-toggle-btn';
  ytToggleBtn.textContent = '雙語';
  ytToggleBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const nextEnabled = !config.enableYoutubeSubtitles;
    config.enableYoutubeSubtitles = nextEnabled;
    updatePlayerToggleButtonState();
    try {
      await ipcRenderer.invoke('kz:yt-toggle-enabled', nextEnabled);
    } catch (_) {}
    if (!nextEnabled) {
      teardownYoutubeSubtitles(true);
    } else {
      setupYoutubeSubtitleBoxAndObserver();
    }
  });
  updatePlayerToggleButtonState();
  rightControls.insertBefore(ytToggleBtn, rightControls.firstChild);
}

function hideYoutubeSubtitleBox() {
  if (ytSubBox && ytSubBox.style.display !== 'none') ytSubBox.style.display = 'none';
  if (ytActivePlayer) ytActivePlayer.classList.remove('imt-yt-sub-active');
  if (ytTranslateTimer) {
    clearTimeout(ytTranslateTimer);
    ytTranslateTimer = null;
  }
  lastYtRawText = '';
  ytPendingText = '';
  ytLastTranslatedSource = '';
}

function unbindYoutubeVideoEvents() {
  if (ytBoundVideo && ytVideoEventHandler) {
    ['timeupdate', 'seeked', 'playing', 'pause'].forEach((evt) => {
      ytBoundVideo.removeEventListener(evt, ytVideoEventHandler);
    });
  }
  ytBoundVideo = null;
  ytVideoEventHandler = null;
  if (ytTrackSyncInterval) {
    clearInterval(ytTrackSyncInterval);
    ytTrackSyncInterval = null;
  }
}

function bindYoutubeVideoEvents(player) {
  if (!player) return;
  const video = player.querySelector('video');
  if (!video) return;
  if (ytBoundVideo === video && ytTrackSyncInterval) return;

  unbindYoutubeVideoEvents();
  ytBoundVideo = video;
  ytVideoEventHandler = () => {
    if (ytTrack) syncYoutubeTrackDisplay();
  };
  ['timeupdate', 'seeked', 'playing', 'pause'].forEach((evt) => {
    video.addEventListener(evt, ytVideoEventHandler);
  });
  ytTrackSyncInterval = setInterval(() => {
    if (ytTrack && ytBoundVideo && !ytBoundVideo.paused) {
      syncYoutubeTrackDisplay();
    }
  }, 100);
}

async function ensureTrackPrefetch(startIdx) {
  if (!ytTrack || ytTrack.isSameAsUserLang || !config.enableYoutubeSubtitles) return;
  if (Date.now() < ytCooldownUntil || ytTrackBatchInFlight >= 2) return;

  const cues = ytTrack.cues;
  if (!cues || startIdx >= cues.length) return;

  const safeStart = Math.max(0, startIdx);
  const lookaheadLimit = Math.min(cues.length, safeStart + 12);
  let firstIdleIdx = -1;
  for (let i = safeStart; i < lookaheadLimit; i++) {
    if (cues[i].status === 'idle') {
      firstIdleIdx = i;
      break;
    }
  }
  if (firstIdleIdx === -1) return;

  const isBootstrap = firstIdleIdx <= safeStart + 1;
  const maxCues = isBootstrap ? 6 : 20;
  const maxChars = isBootstrap ? 500 : 1400;

  const batchCues = [];
  let charSum = 0;
  for (let i = firstIdleIdx; i < cues.length && batchCues.length < maxCues; i++) {
    const cue = cues[i];
    if (cue.status !== 'idle') break;
    if (batchCues.length > 0 && charSum + cue.text.length > maxChars) break;
    batchCues.push(cue);
    charSum += cue.text.length + 1;
  }
  if (batchCues.length === 0) return;

  batchCues.forEach((c) => { c.status = 'pending'; });
  ytTrackBatchInFlight++;
  const epoch = ytTrackEpoch;
  const texts = batchCues.map((c) => c.text);

  try {
    const res = await ipcRenderer.invoke('kz:translate-subtitles', { texts, preferFastGoogle: false });
    if (res && res.ok && Array.isArray(res.translations)) {
      batchCues.forEach((cue, idx) => {
        const rawTrans = String(res.translations[idx] || '').trim();
        const displayTrans = (rawTrans && rawTrans.toLowerCase() !== cue.text.toLowerCase()) ? rawTrans : '';
        setYoutubeLocalCache(cue.text, displayTrans);
        if (epoch === ytTrackEpoch) {
          cue.trans = displayTrans;
          cue.status = 'done';
        }
      });
    } else {
      batchCues.forEach((c) => { if (epoch === ytTrackEpoch && c.status === 'pending') c.status = 'idle'; });
      ytCooldownUntil = Date.now() + 2500;
    }
  } catch (_) {
    batchCues.forEach((c) => { if (epoch === ytTrackEpoch && c.status === 'pending') c.status = 'idle'; });
    ytCooldownUntil = Date.now() + 2500;
  } finally {
    ytTrackBatchInFlight = Math.max(0, ytTrackBatchInFlight - 1);
    if (epoch === ytTrackEpoch && ytTrack && config.enableYoutubeSubtitles) {
      syncYoutubeTrackDisplay();
    }
  }
}

function syncYoutubeTrackDisplay() {
  if (!ytTrack || !ytActivePlayer || !ytActivePlayer.isConnected || !config.enableYoutubeSubtitles) return false;
  const currentVid = getCurrentYoutubeVideoId();
  if (ytTrack.videoId && currentVid && ytTrack.videoId !== currentVid) {
    ytTrack = null;
    ytTrackEpoch++;
    return false;
  }
  if (ytActivePlayer.classList.contains('ad-showing') || ytActivePlayer.classList.contains('ad-interrupting')) {
    hideYoutubeSubtitleBox();
    return true;
  }
  if (!isYoutubeCaptionsEnabled(ytActivePlayer) || ytTrack.isSameAsUserLang) {
    hideYoutubeSubtitleBox();
    return true;
  }

  const video = (ytBoundVideo && ytBoundVideo.isConnected) ? ytBoundVideo : ytActivePlayer.querySelector('video');
  if (!video) return false;

  const timeMs = (Number(video.currentTime) || 0) * 1000;
  const activeIdx = findActiveCueIndex(ytTrack.cues, timeMs);
  const prefetchIdx = activeIdx >= 0 ? activeIdx : findNextCueIndex(ytTrack.cues, timeMs);
  ensureTrackPrefetch(prefetchIdx);

  if (activeIdx < 0) {
    if (ytSubBox && ytSubBox.style.display !== 'none') ytSubBox.style.display = 'none';
    ytActivePlayer.classList.remove('imt-yt-sub-active');
    return true;
  }

  const cue = ytTrack.cues[activeIdx];
  if (cue.trans === null && ytLocalCache.has(cue.text)) {
    cue.trans = ytLocalCache.get(cue.text);
    cue.status = 'done';
  }

  if (ytSubBox && ytSubBox.style.display !== 'flex') ytSubBox.style.display = 'flex';
  ytActivePlayer.classList.add('imt-yt-sub-active');
  if (ytOrigEl && ytOrigEl.textContent !== cue.text) ytOrigEl.textContent = cue.text;
  const transText = cue.trans || '';
  if (ytTransEl && ytTransEl.textContent !== transText) ytTransEl.textContent = transText;
  return true;
}

function scheduleYoutubeCaptionSync() {
  if (ytRafId) return;
  ytRafId = requestAnimationFrame(() => {
    ytRafId = null;
    syncYoutubeCaption();
  });
}

function syncYoutubeCaption() {
  if (!config.enableYoutubeSubtitles || !ytSubBox || !ytActivePlayer || !ytActivePlayer.isConnected) {
    hideYoutubeSubtitleBox();
    return;
  }

  const currentVid = getCurrentYoutubeVideoId();
  if (ytTrack && (!ytTrack.videoId || !currentVid || ytTrack.videoId === currentVid)) {
    if (syncYoutubeTrackDisplay()) return;
  }

  if (ytActivePlayer.classList.contains('ad-showing') || ytActivePlayer.classList.contains('ad-interrupting')) {
    hideYoutubeSubtitleBox();
    return;
  }

  const captionContainer = (ytObservedContainer && ytObservedContainer.isConnected)
    ? ytObservedContainer
    : ytActivePlayer.querySelector('.ytp-caption-window-container');

  const visualLines = extractYoutubeCaptionLines(captionContainer);
  const rawText = visualLines.length > 0
    ? visualLines.join(' ').replace(/\s+/g, ' ').trim()
    : extractYoutubeCaptionText(captionContainer);
  if (!rawText || isTextAlreadyTargetLang(rawText, config.userLang)) {
    hideYoutubeSubtitleBox();
    return;
  }

  if (ytSubBox.style.display !== 'flex') ytSubBox.style.display = 'flex';
  ytActivePlayer.classList.add('imt-yt-sub-active');
  if (ytOrigEl && ytOrigEl.textContent !== rawText) ytOrigEl.textContent = rawText;

  if (rawText === lastYtRawText) return;
  lastYtRawText = rawText;

  if (!/[\p{L}\p{N}]/u.test(rawText)) {
    if (ytTransEl && ytTransEl.textContent !== '') ytTransEl.textContent = '';
    return;
  }

  if (ytLocalCache.has(rawText)) {
    ytPendingText = '';
    if (ytTranslateTimer) { clearTimeout(ytTranslateTimer); ytTranslateTimer = null; }
    const cached = ytLocalCache.get(rawText);
    ytLastTranslatedSource = rawText;
    if (ytTransEl && ytTransEl.textContent !== cached) ytTransEl.textContent = cached;
    return;
  }

  if (visualLines.length >= 2 && visualLines.every((line) => ytLocalCache.has(line))) {
    const combinedCached = visualLines.map((line) => ytLocalCache.get(line)).filter(Boolean).join(' ');
    setYoutubeLocalCache(rawText, combinedCached);
    ytPendingText = '';
    if (ytTranslateTimer) { clearTimeout(ytTranslateTimer); ytTranslateTimer = null; }
    ytLastTranslatedSource = rawText;
    if (ytTransEl && ytTransEl.textContent !== combinedCached) ytTransEl.textContent = combinedCached;
    return;
  }

  const isExtending = isRollingContinuation(ytLastTranslatedSource, rawText);
  if (!isExtending && ytTransEl && ytTransEl.textContent !== '') {
    const partial = visualLines.map((line) => ytLocalCache.get(line)).filter(Boolean);
    ytTransEl.textContent = partial.length > 0 ? partial.join(' ') : '';
  }

  scheduleYoutubeTranslation(rawText, isExtending, visualLines);
}

function scheduleYoutubeTranslation(text, isExtending, visualLines = []) {
  ytPendingText = text;
  if (ytTranslateTimer) { clearTimeout(ytTranslateTimer); ytTranslateTimer = null; }
  if (ytActiveDomRequests >= 2) return;

  const now = Date.now();
  const baseDelay = isExtending ? 100 : 0;
  const waitMs = Math.max(baseDelay, ytLastRequestAt + 120 - now, ytCooldownUntil - now);
  if (waitMs === 0) {
    runYoutubeTranslationWorker(visualLines);
  } else {
    ytTranslateTimer = setTimeout(() => {
      ytTranslateTimer = null;
      runYoutubeTranslationWorker();
    }, waitMs);
  }
}

async function runYoutubeTranslationWorker(linesHint = []) {
  if (ytActiveDomRequests >= 2 || !ytPendingText || !config.enableYoutubeSubtitles) return;

  const now = Date.now();
  if (now < ytCooldownUntil) {
    if (!ytTranslateTimer) {
      ytTranslateTimer = setTimeout(() => { ytTranslateTimer = null; runYoutubeTranslationWorker(); }, ytCooldownUntil - now);
    }
    return;
  }

  const targetText = ytPendingText;
  ytPendingText = '';

  if (ytLocalCache.has(targetText)) {
    const cached = ytLocalCache.get(targetText);
    const isRelevant = lastYtRawText === targetText || isRollingContinuation(targetText, lastYtRawText);
    if (isRelevant && ytTransEl && ytSubBox && ytSubBox.isConnected) {
      ytLastTranslatedSource = targetText;
      if (ytTransEl.textContent !== cached) ytTransEl.textContent = cached;
    }
    if (ytPendingText && ytPendingText !== targetText && !ytTranslateTimer) {
      const nextWait = Math.max(40, ytLastRequestAt + 120 - Date.now(), ytCooldownUntil - Date.now());
      ytTranslateTimer = setTimeout(() => { ytTranslateTimer = null; runYoutubeTranslationWorker(); }, nextWait);
    }
    return;
  }

  ytActiveDomRequests++;
  ytLastRequestAt = Date.now();
  const reqSeq = ++ytRequestSeq;

  try {
    const cleanLines = (Array.isArray(linesHint) && linesHint.length >= 2 && linesHint.join(' ') === targetText)
      ? linesHint
      : [];
    const payloadTexts = cleanLines.length >= 2 ? [...cleanLines, targetText] : [targetText];
    const res = await ipcRenderer.invoke('kz:translate-subtitles', { texts: payloadTexts, preferFastGoogle: true });

    if (res && res.ok && Array.isArray(res.translations)) {
      if (cleanLines.length >= 2) {
        cleanLines.forEach((line, idx) => {
          const lineTrans = String(res.translations[idx] || '').trim();
          if (lineTrans && lineTrans.toLowerCase() !== line.toLowerCase()) setYoutubeLocalCache(line, lineTrans);
        });
      }
      const rawTrans = String(res.translations[res.translations.length - 1] || '').trim();
      const displayTrans = (rawTrans && rawTrans.toLowerCase() !== targetText.toLowerCase()) ? rawTrans : '';
      setYoutubeLocalCache(targetText, displayTrans);

      const isRelevant = lastYtRawText === targetText || isRollingContinuation(targetText, lastYtRawText);
      if (isRelevant && reqSeq >= ytLastRenderedSeq && ytTransEl && ytSubBox && ytSubBox.isConnected) {
        ytLastRenderedSeq = reqSeq;
        ytLastTranslatedSource = targetText;
        if (ytTransEl.textContent !== displayTrans) ytTransEl.textContent = displayTrans;
      }
    } else {
      ytCooldownUntil = Date.now() + 2500;
    }
  } catch (_) {
    ytCooldownUntil = Date.now() + 2500;
  } finally {
    ytActiveDomRequests = Math.max(0, ytActiveDomRequests - 1);
    if (ytPendingText && ytPendingText !== targetText && config.enableYoutubeSubtitles && !ytTranslateTimer && ytActiveDomRequests < 2) {
      const nextWait = Math.max(40, ytLastRequestAt + 120 - Date.now(), ytCooldownUntil - Date.now());
      ytTranslateTimer = setTimeout(() => { ytTranslateTimer = null; runYoutubeTranslationWorker(); }, nextWait);
    }
  }
}

function teardownYoutubeSubtitles(keepToggleBtn = false) {
  if (ytRafId) { cancelAnimationFrame(ytRafId); ytRafId = null; }
  if (ytTranslateTimer) { clearTimeout(ytTranslateTimer); ytTranslateTimer = null; }
  unbindYoutubeVideoEvents();
  if (ytObserver) { ytObserver.disconnect(); ytObserver = null; }
  ytObservedContainer = null;
  if (ytActivePlayer) ytActivePlayer.classList.remove('imt-yt-sub-active');
  if (ytSubBox && ytSubBox.isConnected) ytSubBox.remove();
  ytSubBox = null;
  ytOrigEl = null;
  ytTransEl = null;
  if (!keepToggleBtn && ytToggleBtn && ytToggleBtn.isConnected) {
    ytToggleBtn.remove();
    ytToggleBtn = null;
  }
  lastYtRawText = '';
  ytLastTranslatedSource = '';
  ytPendingText = '';
}

function setupYoutubeSubtitleBoxAndObserver() {
  if (!isYouTubeVideoPage()) {
    teardownYoutubeSubtitles(false);
    return;
  }

  const currentVideoKey = getYoutubeVideoKey();
  if (currentVideoKey !== ytLastVideoKey) {
    ytLastVideoKey = currentVideoKey;
    ytRequestSeq++;
    ytTrackEpoch++;
    ytTrack = null;
    hideYoutubeSubtitleBox();
    try {
      window.postMessage({ source: 'KZ_YT_ISOLATED', type: 'REQUEST_BUFFERED_TIMEDTEXT' }, '*');
    } catch (_) {}
  }

  const player = getActiveYouTubePlayer();
  if (!player) return;

  if (ytActivePlayer && ytActivePlayer !== player) {
    ytActivePlayer.classList.remove('imt-yt-sub-active');
  }
  ytActivePlayer = player;
  ensurePlayerToggleButton(player);

  if (!config.enableYoutubeSubtitles) {
    teardownYoutubeSubtitles(true);
    return;
  }

  ensureYoutubeSubtitleBox(player);
  bindYoutubeVideoEvents(player);

  const captionContainer = player.querySelector('.ytp-caption-window-container');
  if (captionContainer) {
    if (ytObservedContainer !== captionContainer || !ytObserver) {
      if (ytObserver) { ytObserver.disconnect(); ytObserver = null; }
      ytObservedContainer = captionContainer;
      ytObserver = new MutationObserver((mutations) => {
        if (!config.enableYoutubeSubtitles) return;
        for (const m of mutations) {
          if (ytSubBox && m.target && ytSubBox.contains(m.target)) return;
        }
        scheduleYoutubeCaptionSync();
      });
      ytObserver.observe(captionContainer, { childList: true, subtree: true, characterData: true });
    }
  } else if (ytObserver) {
    ytObserver.disconnect();
    ytObserver = null;
    ytObservedContainer = null;
    if (!ytTrack) hideYoutubeSubtitleBox();
  }

  scheduleYoutubeCaptionSync();
}

function handleYoutubeMainMessage(event) {
  if (
    !event ||
    event.source !== window ||
    !event.data ||
    event.data.source !== 'KZ_YT_MAIN' ||
    event.data.type !== 'TIMEDTEXT_CAPTURED'
  ) {
    return;
  }
  if (!isYouTubeVideoPage()) return;

  const parsed = parseYoutubeTimedtext(event.data.body, event.data.url, config.userLang);
  if (!parsed || parsed.cues.length === 0) return;

  const currentVid = getCurrentYoutubeVideoId();
  if (parsed.videoId && currentVid && parsed.videoId !== currentVid) return;

  ytTrack = parsed;
  ytTrackEpoch++;
  ytCooldownUntil = 0;
  if (config.enableYoutubeSubtitles) syncYoutubeTrackDisplay();
}

// =========================================================
// 5. 內建瀏覽器內選字 → 觸發多口音 [譯][讀][讀][讀] 浮動列
// =========================================================
let webSelectionTimer = null;
let webMouseDownOnScrollbar = false;

/**
 * 判斷滑鼠事件座標是否位於視窗右側直捲軸或底部橫捲軸上，避免拉動捲軸誤觸發 [譯][讀]
 */
function isEventOnViewportScrollbar(ev) {
  const docEl = document.documentElement;
  if (!docEl || !ev) return false;
  const cw = docEl.clientWidth || window.innerWidth;
  const ch = docEl.clientHeight || window.innerHeight;
  return (cw > 0 && ev.clientX >= cw) || (ch > 0 && ev.clientY >= ch);
}

function initWebSelectionBridge() {
  // 在內建瀏覽器網頁內按下滑鼠（準備點其他位置或重新選字）即先隱藏既有 [譯][讀] 觸發列
  document.addEventListener('mousedown', (e) => {
    webMouseDownOnScrollbar = isEventOnViewportScrollbar(e);
    ipcRenderer.send('kz:web-dismiss-trigger');
  }, true);

  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return;
    if (webMouseDownOnScrollbar || isEventOnViewportScrollbar(e)) {
      webMouseDownOnScrollbar = false;
      return;
    }
    const target = e.target;
    if (target && target.closest && target.closest('#imt-floating-ball, #movie_player, .html5-video-player, input, textarea, button, select')) {
      return;
    }
    if (webSelectionTimer) clearTimeout(webSelectionTimer);
    webSelectionTimer = setTimeout(() => {
      try {
        const sel = window.getSelection();
        const text = (sel ? sel.toString() : '').trim();
        if (text && text.length >= 2 && text.length <= 1500) {
          ipcRenderer.send('kz:web-selection', {
            text,
            x: Math.round(e.screenX || 200),
            y: Math.round(e.screenY || 200)
          });
        }
      } catch (_) {}
    }, 60);
  }, true);

  // Alt+A / Option+A 快捷切換全頁雙語翻譯
  document.addEventListener('keydown', (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.code === 'KeyA' || e.key === 'a' || e.key === 'A' || e.key === 'å' || e.key === 'Å')) {
      const active = document.activeElement;
      const isTyping = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
      if (!isTyping && window === window.top) {
        e.preventDefault();
        e.stopPropagation();
        togglePageTranslation();
      }
    }
  }, true);
}

// =========================================================
// 6. 啟動初始化
// =========================================================
async function initBrowserController() {
  try {
    const initial = await ipcRenderer.invoke('kz:yt-get-config');
    if (initial && typeof initial === 'object') {
      config = { ...config, ...initial };
    }
  } catch (_) {}

  applyPageDisplayStyle(config.pageDisplayStyle);
  createFloatingBall();
  initWebSelectionBridge();
  checkAutoTranslateWhitelist();

  ipcRenderer.on('kz:web-toggle-translate', () => {
    if (window === window.top) togglePageTranslation();
  });

  ipcRenderer.on('kz:yt-settings-updated', (_e, nextCfg) => {
    if (!nextCfg || typeof nextCfg !== 'object') return;
    const prevLang = config.userLang;
    const prevEngine = config.engine;
    config = { ...config, ...nextCfg };
    applyPageDisplayStyle(config.pageDisplayStyle);
    updateFloatingBallState();
    updatePlayerToggleButtonState();
    checkAutoTranslateWhitelist();
    if (config.userLang !== prevLang || config.engine !== prevEngine) {
      clearYoutubeTranslationCache();
      if (isPageTranslating) {
        stopAndRestorePageTranslation();
        startPageTranslation();
      }
    }
    if (isYouTubeHost()) {
      setupYoutubeSubtitleBoxAndObserver();
    }
  });

  if (isYouTubeHost() && (window === window.top || (window.location.pathname || '').startsWith('/embed/'))) {
    window.addEventListener('message', handleYoutubeMainMessage);
    try {
      window.postMessage({ source: 'KZ_YT_ISOLATED', type: 'REQUEST_BUFFERED_TIMEDTEXT' }, '*');
    } catch (_) {}

    window.addEventListener('yt-navigate-start', () => {
      ytRequestSeq++;
      ytTrackEpoch++;
      ytTrack = null;
      hideYoutubeSubtitleBox();
    });

    window.addEventListener('yt-navigate-finish', () => {
      ytLastVideoKey = getYoutubeVideoKey();
      ytRequestSeq++;
      ytTrackEpoch++;
      ytTrack = null;
      hideYoutubeSubtitleBox();
      try {
        window.postMessage({ source: 'KZ_YT_ISOLATED', type: 'REQUEST_BUFFERED_TIMEDTEXT' }, '*');
      } catch (_) {}
      setupYoutubeSubtitleBoxAndObserver();
    });

    setupYoutubeSubtitleBoxAndObserver();
    if (ytCheckInterval) clearInterval(ytCheckInterval);
    ytCheckInterval = setInterval(setupYoutubeSubtitleBoxAndObserver, 1000);
  }
}

const IS_HTTP_PAGE =
  window.location.protocol === 'http:' || window.location.protocol === 'https:';

if (!IS_INTERNAL_NEW_TAB && IS_HTTP_PAGE) {
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => {
      initBrowserController();
    }, { once: true });
  } else {
    initBrowserController();
  }
}
