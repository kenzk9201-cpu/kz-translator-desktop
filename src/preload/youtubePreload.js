/**
 * youtubePreload.js - 內建 YouTube 雙語字幕播放器 Preload（0ms 時間軸預先翻譯＋高速 DOM 備援）
 *   1. document_start 透過 webFrame.executeJavaScript 在 MAIN world 被動攔截 /api/timedtext
 *   2. Isolated world 解析完整時間軸並依播放進度超前批次翻譯（6 句即時啟動＋20 句超前預譯）
 *   3. 零 innerHTML 操作（相容 YouTube Trusted Types），並在播放器控制列內建「雙語」一鍵切換鈕
 */

'use strict';

const { ipcRenderer, webFrame } = require('electron');
const {
  isTextAlreadyTargetLang,
  parseYoutubeTimedtext,
  findActiveCueIndex,
  findNextCueIndex,
  isRollingContinuation
} = require('../shared/youtubeSubtitleParser');

// =========================================================
// 1. MAIN world 被動攔截 /api/timedtext（fetch + XHR）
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

try {
  webFrame.executeJavaScript(MAIN_HOOK_SOURCE, true).catch(() => {});
} catch (_) {}

// =========================================================
// 2. Isolated world 雙模式 0ms 雙語字幕引擎
// =========================================================
let config = {
  enableYoutubeSubtitles: true,
  userLang: 'zh-TW',
  engine: 'google'
};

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
    const { isLangMatchingTarget } = require('../shared/youtubeSubtitleParser');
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
  if (ytSubBox && ytSubBox.parentElement === player && ytSubBox.isConnected) {
    return;
  }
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
  if (ytSubBox && ytSubBox.style.display !== 'none') {
    ytSubBox.style.display = 'none';
  }
  if (ytActivePlayer) {
    ytActivePlayer.classList.remove('imt-yt-sub-active');
  }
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
    const res = await ipcRenderer.invoke('kz:translate-subtitles', {
      texts,
      preferFastGoogle: false
    });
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
  if (!ytTrack || !ytActivePlayer || !ytActivePlayer.isConnected || !config.enableYoutubeSubtitles) {
    return false;
  }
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
  if (!rawText) {
    hideYoutubeSubtitleBox();
    return;
  }
  if (isTextAlreadyTargetLang(rawText, config.userLang)) {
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
    if (ytTranslateTimer) {
      clearTimeout(ytTranslateTimer);
      ytTranslateTimer = null;
    }
    const cached = ytLocalCache.get(rawText);
    ytLastTranslatedSource = rawText;
    if (ytTransEl && ytTransEl.textContent !== cached) ytTransEl.textContent = cached;
    return;
  }

  if (visualLines.length >= 2 && visualLines.every((line) => ytLocalCache.has(line))) {
    const combinedCached = visualLines.map((line) => ytLocalCache.get(line)).filter(Boolean).join(' ');
    setYoutubeLocalCache(rawText, combinedCached);
    ytPendingText = '';
    if (ytTranslateTimer) {
      clearTimeout(ytTranslateTimer);
      ytTranslateTimer = null;
    }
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
  if (ytTranslateTimer) {
    clearTimeout(ytTranslateTimer);
    ytTranslateTimer = null;
  }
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
      ytTranslateTimer = setTimeout(() => {
        ytTranslateTimer = null;
        runYoutubeTranslationWorker();
      }, ytCooldownUntil - now);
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
      ytTranslateTimer = setTimeout(() => {
        ytTranslateTimer = null;
        runYoutubeTranslationWorker();
      }, nextWait);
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
    const res = await ipcRenderer.invoke('kz:translate-subtitles', {
      texts: payloadTexts,
      preferFastGoogle: true
    });

    if (res && res.ok && Array.isArray(res.translations)) {
      if (cleanLines.length >= 2) {
        cleanLines.forEach((line, idx) => {
          const lineTrans = String(res.translations[idx] || '').trim();
          if (lineTrans && lineTrans.toLowerCase() !== line.toLowerCase()) {
            setYoutubeLocalCache(line, lineTrans);
          }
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
      ytTranslateTimer = setTimeout(() => {
        ytTranslateTimer = null;
        runYoutubeTranslationWorker();
      }, nextWait);
    }
  }
}

function teardownYoutubeSubtitles(keepToggleBtn = false) {
  if (ytRafId) {
    cancelAnimationFrame(ytRafId);
    ytRafId = null;
  }
  if (ytTranslateTimer) {
    clearTimeout(ytTranslateTimer);
    ytTranslateTimer = null;
  }
  unbindYoutubeVideoEvents();
  if (ytObserver) {
    ytObserver.disconnect();
    ytObserver = null;
  }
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
      if (ytObserver) {
        ytObserver.disconnect();
        ytObserver = null;
      }
      ytObservedContainer = captionContainer;
      ytObserver = new MutationObserver((mutations) => {
        if (!config.enableYoutubeSubtitles) return;
        for (const m of mutations) {
          if (ytSubBox && m.target && ytSubBox.contains(m.target)) return;
        }
        scheduleYoutubeCaptionSync();
      });
      ytObserver.observe(captionContainer, {
        childList: true,
        subtree: true,
        characterData: true
      });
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
  if (config.enableYoutubeSubtitles) {
    syncYoutubeTrackDisplay();
  }
}

async function initYoutubeController() {
  if (!isYouTubeHost()) return;
  if (window !== window.top && !(window.location.pathname || '').startsWith('/embed/')) return;

  try {
    const initial = await ipcRenderer.invoke('kz:yt-get-config');
    if (initial && typeof initial === 'object') {
      config = { ...config, ...initial };
    }
  } catch (_) {}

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

  ipcRenderer.on('kz:yt-settings-updated', (_e, nextCfg) => {
    if (!nextCfg || typeof nextCfg !== 'object') return;
    const prevLang = config.userLang;
    const prevEngine = config.engine;
    config = { ...config, ...nextCfg };
    updatePlayerToggleButtonState();
    if (config.userLang !== prevLang || config.engine !== prevEngine) {
      clearYoutubeTranslationCache();
    }
    setupYoutubeSubtitleBoxAndObserver();
  });

  setupYoutubeSubtitleBoxAndObserver();
  if (ytCheckInterval) clearInterval(ytCheckInterval);
  ytCheckInterval = setInterval(setupYoutubeSubtitleBoxAndObserver, 1000);
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', () => {
    initYoutubeController();
  }, { once: true });
} else {
  initYoutubeController();
}
