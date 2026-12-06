/**
 * youtubeSubtitleParser.js - YouTube 字幕時間軸解析、雙語比對與網址正規化共用語法模組
 * 純 CommonJS 模組，可供 Electron Main / Preload 與自動化測試共用。
 */

'use strict';

function normalizeLangForMatch(lang) {
  const lower = String(lang || '').trim().replace('_', '-').toLowerCase();
  if (!lower) return '';
  if (lower === 'zh-hant' || lower === 'zh-tw' || lower === 'zh-hk') return 'zh-tw';
  if (lower === 'zh-hans' || lower === 'zh-cn' || lower === 'zh-sg') return 'zh-cn';
  return lower.split('-')[0];
}

function isLangMatchingTarget(trackLang, userLang) {
  const normTrack = normalizeLangForMatch(trackLang);
  const normUser = normalizeLangForMatch(userLang);
  if (!normTrack || !normUser) return false;
  return normTrack === normUser;
}

function isTextAlreadyTargetLang(text, targetLang) {
  const target = String(targetLang || '').trim().toLowerCase();
  if (!text || !target) return false;

  if (target.startsWith('zh') && !/[\u3040-\u30ff\uac00-\ud7af]/.test(text)) {
    const cjkCount = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
    const nonSpaceLen = text.replace(/\s+/g, '').length;
    return nonSpaceLen > 0 && (cjkCount / nonSpaceLen) > 0.75;
  }

  if (target === 'en' || target.startsWith('en-')) {
    return /[a-zA-Z]/.test(text) && /^[a-zA-Z0-9\s.,!?'"():;\-–—&%$#@/+[\]]+$/.test(text);
  }

  return false;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function parseYoutubeTimedtext(body, url, userLang = 'zh-TW') {
  if (typeof body !== 'string') return null;
  const trimmed = body.trim();
  if (!trimmed) return null;

  let videoId = '';
  let lang = '';
  let tlang = '';
  try {
    const qIndex = String(url || '').indexOf('?');
    if (qIndex !== -1) {
      const params = new URLSearchParams(String(url).slice(qIndex + 1));
      videoId = params.get('v') || '';
      lang = params.get('lang') || '';
      tlang = params.get('tlang') || '';
    }
  } catch (_) {}

  const rawCues = [];
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      const events = Array.isArray(data?.events) ? data.events : [];
      for (const ev of events) {
        if (!ev || !Array.isArray(ev.segs)) continue;
        const text = ev.segs.map((s) => s?.utf8 || '').join('').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const startMs = Math.max(0, Number(ev.tStartMs) || 0);
        const durMs = Math.max(0, Number(ev.dDurationMs) || 0);
        const prev = rawCues[rawCues.length - 1];
        if (prev && prev.startMs === startMs) {
          prev.text = `${prev.text} ${text}`.replace(/\s+/g, ' ').trim();
          if (durMs > prev.durMs) prev.durMs = durMs;
        } else {
          rawCues.push({ startMs, durMs, text });
        }
      }
    } catch (_) {
      return null;
    }
  } else if (trimmed.startsWith('<')) {
    const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = pRegex.exec(trimmed)) !== null) {
      const attrs = m[1] || '';
      const tMatch = attrs.match(/\bt\s*=\s*["'](\d+)["']/);
      if (!tMatch) continue;
      const dMatch = attrs.match(/\bd\s*=\s*["'](\d+)["']/);
      const startMs = Math.max(0, Number(tMatch[1]) || 0);
      const durMs = dMatch ? Math.max(0, Number(dMatch[1]) || 0) : 0;
      const text = decodeXmlEntities((m[2] || '').replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      rawCues.push({ startMs, durMs, text });
    }
    if (rawCues.length === 0) {
      const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
      while ((m = textRegex.exec(trimmed)) !== null) {
        const attrs = m[1] || '';
        const sMatch = attrs.match(/\bstart\s*=\s*["']([\d.]+)["']/);
        if (!sMatch) continue;
        const dMatch = attrs.match(/\bdur\s*=\s*["']([\d.]+)["']/);
        const startMs = Math.max(0, Math.round((Number(sMatch[1]) || 0) * 1000));
        const durMs = dMatch ? Math.max(0, Math.round((Number(dMatch[1]) || 0) * 1000)) : 0;
        const text = decodeXmlEntities((m[2] || '').replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim();
        if (!text) continue;
        rawCues.push({ startMs, durMs, text });
      }
    }
  } else {
    return null;
  }

  if (rawCues.length === 0) return null;

  rawCues.sort((a, b) => a.startMs - b.startMs);

  const normalized = [];
  for (let i = 0; i < rawCues.length; i++) {
    const cur = rawCues[i];
    const next = rawCues[i + 1];
    const rawEnd = cur.startMs + (cur.durMs > 0 ? cur.durMs : 4000);
    let endMs = rawEnd;
    if (next && next.startMs > cur.startMs) {
      endMs = Math.min(rawEnd, next.startMs);
    }
    if (endMs <= cur.startMs) {
      endMs = cur.startMs + Math.max(500, cur.durMs || 2000);
    }
    normalized.push({ startMs: cur.startMs, endMs, text: cur.text });
  }

  const merged = [];
  for (const cue of normalized) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.text.length < 22 &&
      (cue.startMs - prev.endMs) <= 150 &&
      (prev.text.length + 1 + cue.text.length) <= 85 &&
      (cue.endMs - prev.startMs) <= 4500
    ) {
      prev.text = `${prev.text} ${cue.text}`.replace(/\s+/g, ' ').trim();
      prev.endMs = Math.max(prev.endMs, cue.endMs);
    } else {
      merged.push({
        startMs: cue.startMs,
        endMs: cue.endMs,
        text: cue.text,
        trans: null,
        status: 'idle'
      });
    }
  }

  const effectiveTrackLang = tlang || lang;
  const sampleText = merged.slice(0, 5).map((c) => c.text).join(' ');
  const isSameAsUserLang =
    isLangMatchingTarget(effectiveTrackLang, userLang) ||
    isTextAlreadyTargetLang(sampleText, userLang);

  return {
    videoId,
    lang: effectiveTrackLang,
    isSameAsUserLang,
    url: String(url || ''),
    cues: merged
  };
}

function findActiveCueIndex(cues, timeMs) {
  if (!Array.isArray(cues) || cues.length === 0) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (timeMs < cue.startMs) {
      hi = mid - 1;
    } else if (timeMs >= cue.endMs) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function findNextCueIndex(cues, timeMs) {
  if (!Array.isArray(cues) || cues.length === 0) return 0;
  let lo = 0;
  let hi = cues.length - 1;
  let ans = cues.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].endMs > timeMs) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function isRollingContinuation(a, b) {
  if (!a || !b) return false;
  if (b.startsWith(a) || a.startsWith(b)) return true;
  const wordsA = a.split(/\s+/).filter(Boolean);
  const wordsB = b.split(/\s+/).filter(Boolean);
  if (wordsA.length >= 2 && wordsB.length >= 2) {
    const tailA = wordsA.slice(-2).join(' ');
    if (b.includes(tailA)) return true;
    const tailB = wordsB.slice(-2).join(' ');
    if (a.includes(tailB)) return true;
  }
  if (a.length >= 12 && b.includes(a.slice(-12))) return true;
  if (b.length >= 12 && a.includes(b.slice(-12))) return true;
  return false;
}

function normalizeYoutubeUrl(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return 'https://www.youtube.com/';

  if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) {
    return `https://www.youtube.com/watch?v=${raw}`;
  }

  let candidate = raw;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    const u = new URL(candidate);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const vid = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (vid) {
        const out = new URL('https://www.youtube.com/watch');
        out.searchParams.set('v', vid);
        const t = u.searchParams.get('t');
        if (t) out.searchParams.set('t', t);
        return out.toString();
      }
      return 'https://www.youtube.com/';
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (u.protocol === 'http:') u.protocol = 'https:';
      return u.toString();
    }
  } catch (_) {}

  return 'https://www.youtube.com/';
}

function parseDomainWhitelist(rawStr) {
  return String(rawStr || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean);
}

function isHostInDomainWhitelist(hostname, rawWhitelist) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;
  const list = parseDomainWhitelist(rawWhitelist);
  return list.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function normalizeBrowserUrl(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return 'https://www.youtube.com/';

  if (/^[a-zA-Z0-9_-]{11}$/.test(raw) && !raw.includes('.')) {
    return `https://www.youtube.com/watch?v=${raw}`;
  }

  let candidate = raw;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return 'https://www.youtube.com/';
    }
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const vid = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (vid) {
        const out = new URL('https://www.youtube.com/watch');
        out.searchParams.set('v', vid);
        const t = u.searchParams.get('t');
        if (t) out.searchParams.set('t', t);
        return out.toString();
      }
      return 'https://www.youtube.com/';
    }
    return u.toString();
  } catch (_) {}

  return 'https://www.youtube.com/';
}

function normalizeBrowserInput(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return '';

  if (/^https?:\/\//i.test(raw)) {
    return normalizeBrowserUrl(raw);
  }

  if (/^[a-zA-Z0-9_-]{11}$/.test(raw) && !raw.includes('.')) {
    return `https://www.youtube.com/watch?v=${raw}`;
  }

  // 判斷是否像網域／網址（不含空白且含點號或 localhost）
  const looksLikeHost = !/\s/.test(raw) && (
    /^localhost(:\d+)?(\/|$)/i.test(raw) ||
    /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(:\d+)?(\/.*)?$/.test(raw)
  );
  if (looksLikeHost) {
    return normalizeBrowserUrl(raw);
  }

  // 其餘關鍵字直接交由 Google 搜尋
  return `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
}

module.exports = {
  normalizeLangForMatch,
  isLangMatchingTarget,
  isTextAlreadyTargetLang,
  decodeXmlEntities,
  parseYoutubeTimedtext,
  findActiveCueIndex,
  findNextCueIndex,
  isRollingContinuation,
  normalizeYoutubeUrl,
  parseDomainWhitelist,
  isHostInDomainWhitelist,
  normalizeBrowserUrl,
  normalizeBrowserInput
};
