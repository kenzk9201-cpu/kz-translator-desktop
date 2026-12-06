/**
 * translatorService.js - KZ翻譯 桌面版翻譯與詞素解析核心
 * 核心條件顯示規則：
 *   - 若選取文字為「純英文單字」且偵測語言為英文 → displayMode: 'english_morpheme'
 *     呈現「字首紅 (#C8151B)／字根藍 (#069EDF)／字尾綠 (#2CA637)＋記憶技巧＋音標＋詞性＋例句」
 *   - 若為其他語言（日/韓/法/德/西/中文等）或英文多字長句／段落 → displayMode: 'normal'
 *     呈現標準 KZ翻譯 雙語釋義與例句，不套用三色字首字根樣式。
 */

'use strict';

const Morpheme = require('../shared/morphemeEngine');
const { USER_LANGUAGES, LEARNING_LANGUAGES } = require('./settingsStore');

const lookupCache = new Map();
const subtitleCache = new Map();

function getEffectiveGeminiModel(settings) {
  if (settings.geminiModel === '__custom__') {
    return (settings.geminiCustomModel || 'gemini-2.5-flash-lite').trim();
  }
  return (settings.geminiModel || 'gemini-2.5-flash-lite').trim();
}

function getEffectiveOpenAIModel(settings) {
  if (settings.openaiModel === '__custom__') {
    return (settings.openaiCustomModel || 'gpt-4o-mini').trim();
  }
  return (settings.openaiModel || 'gpt-4o-mini').trim();
}

function toGoogleLang(code) {
  const raw = String(code || 'zh-TW');
  if (raw === 'zh-TW') return 'zh-TW';
  return raw.split('-')[0].toLowerCase();
}

function getLangDisplayName(code) {
  const found = [...USER_LANGUAGES, ...LEARNING_LANGUAGES].find((x) => x.code === code);
  if (found) return found.label;
  const map = {
    en: '英文', ja: '日文', ko: '韓文', fr: '法文', de: '德文',
    es: '西班牙文', 'zh-TW': '繁體中文', zh: '中文', pt: '葡萄牙文',
    it: '義大利文', ru: '俄文', vi: '越南文', th: '泰文'
  };
  return map[code] || map[String(code || '').split('-')[0]] || code || '自動偵測';
}

function formatPosAbbrev(rawPos) {
  const p = String(rawPos || '').toLowerCase().trim();
  const map = {
    adjective: 'adj.', noun: 'n.', verb: 'v.', adverb: 'adv.',
    preposition: 'prep.', conjunction: 'conj.', pronoun: 'pron.',
    形容詞: 'adj.', 名詞: 'n.', 動詞: 'v.', 副詞: 'adv.', 介詞: 'prep.'
  };
  return map[p] || (p ? (p.endsWith('.') ? p : `${p}.`) : '');
}

/**
 * 優先採用 Electron 原生 Chromium 網路層 (net.fetch)，自動相容 Windows 系統 Proxy、企業憑證與 IPv4/IPv6 快速切換；
 * 於純 Node.js 單元測試環境則自動降級使用全域 fetch。
 */
function getRuntimeFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return electron.net.fetch.bind(electron.net);
    }
  } catch (_) {}
  return globalThis.fetch.bind(globalThis);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const runtimeFetch = getRuntimeFetch();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await runtimeFetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoogleTranslate(text, targetLang, sourceLang = 'auto', lightweight = false) {
  const tl = toGoogleLang(targetLang);
  const sl = sourceLang === 'auto' ? 'auto' : toGoogleLang(sourceLang);
  const dtParams = lightweight ? 'dt=t' : 'dt=t&dt=bd&dt=ex&dt=rm';
  const clients = ['gtx', 'at', 'dict-chrome-ex'];
  let lastErr = null;
  for (const client of clients) {
    const url = `https://translate.googleapis.com/translate_a/single?client=${client}&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&${dtParams}&q=${encodeURIComponent(text)}`;
    try {
      const res = await fetchWithTimeout(url, {}, 10000);
      if (res.ok) return await res.json();
      lastErr = new Error(`Google 翻譯連線失敗 (${res.status})`);
      if (res.status !== 429 && res.status !== 403) break;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Google 翻譯連線失敗');
}

async function translateBatchGoogle(texts, targetLang, settings = null) {
  if (!texts || texts.length === 0) return [];
  const delimiter = '\n\n||||\n\n';
  try {
    if (texts.length === 1) {
      const d = await fetchGoogleTranslate(texts[0], targetLang, 'auto', true);
      const single = Array.isArray(d?.[0]) ? d[0].map((s) => s?.[0] || '').join('').trim() : '';
      if (single) return [single];
    } else {
      const d = await fetchGoogleTranslate(texts.join(delimiter), targetLang, 'auto', true);
      const merged = Array.isArray(d?.[0]) ? d[0].map((s) => s?.[0] || '').join('') : '';
      const parts = merged.split(/\s*\|{3,4}\s*/).map((p) => p.trim()).filter(Boolean);
      if (parts.length === texts.length) return parts;
    }
  } catch (_) {}

  // 若合併翻譯分段不符或逾時，逐句使用輕量 dt=t 端點重試
  const out = [];
  for (const t of texts) {
    let translated = '';
    try {
      const d = await fetchGoogleTranslate(t, targetLang, 'auto', true);
      translated = Array.isArray(d?.[0]) ? d[0].map((s) => s?.[0] || '').join('').trim() : '';
    } catch (_) {}
    out.push(translated);
  }

  // 若仍有空白例句翻譯且使用者已設定 Gemini API Key，自動以 Gemini 補翻確保雙語例句完整
  if (out.some((x) => !x) && settings && (settings.geminiApiKey || '').trim()) {
    try {
      const apiKey = settings.geminiApiKey.trim();
      const model = getEffectiveGeminiModel(settings);
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [{ text: `請將以下 JSON 字串陣列逐句翻譯為「${getLangDisplayName(targetLang)}」，嚴格只輸出等長 JSON 字串陣列：\n${JSON.stringify(texts)}` }]
          }],
          generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
        })
      }, 15000);
      if (res.ok) {
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
        const arr = JSON.parse(raw.replace(/^```(?:json)?|```$/gi, '').trim());
        if (Array.isArray(arr) && arr.length === texts.length) {
          return arr.map((s, i) => String(s || out[i] || '').trim());
        }
      }
    } catch (_) {}
  }

  return out;
}

/**
 * 判斷輸入文字是否屬於「使用者母語」（若是，自動改翻向學習語言）
 */
function resolveTargetLanguage(text, settings) {
  const userLang = settings.userLang || 'zh-TW';
  const learningLang = settings.learningLang || 'en-US';
  if (/[\u4e00-\u9fff]/.test(text) && !/[\u3040-\u30ff]/.test(text) && userLang === 'zh-TW') {
    return learningLang;
  }
  return userLang;
}

/**
 * 主查詢入口：依據文字語言自動決定「英文三色詞素記憶卡」或「其他語言一般翻譯」
 */
async function lookupText(rawText, settings) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('選取內容為空');

  const isSingleEnWord = Morpheme.isSingleEnglishWord(text);
  const queryText = isSingleEnWord ? Morpheme.normalizeEnglishWord(text) : text;
  const cacheKey = `${settings.engine}:${settings.userLang}:${settings.learningLang}:${queryText.toLowerCase()}`;
  if (lookupCache.has(cacheKey)) {
    return lookupCache.get(cacheKey);
  }

  let result;
  if (settings.engine === 'gemini' && (settings.geminiApiKey || '').trim()) {
    result = await lookupWithGemini(queryText, isSingleEnWord, settings);
  } else if (settings.engine === 'openai' && ((settings.openaiApiKey || '').trim() || !(settings.openaiBaseUrl || '').includes('api.openai.com'))) {
    result = await lookupWithOpenAI(queryText, isSingleEnWord, settings);
  } else {
    result = await lookupWithGoogleFree(queryText, isSingleEnWord, settings);
  }

  if (lookupCache.size > 500) {
    lookupCache.delete(lookupCache.keys().next().value);
  }
  lookupCache.set(cacheKey, result);
  return result;
}

async function lookupWithGoogleFree(text, isSingleEnWord, settings) {
  const curated = isSingleEnWord ? Morpheme.CURATED_LEXICON[text.toLowerCase()] : null;
  const targetLang = resolveTargetLanguage(text, settings);
  let translation = curated?.zh || '';
  let pos = curated?.pos || '';
  let phonetic = curated?.phonetic || '';
  let detectedLang = isSingleEnWord ? 'en' : 'auto';
  const extraPosMeanings = [];
  const sourceExamples = [];

  try {
    const queryTerm = (isSingleEnWord && /^[A-Z][a-z]+$/.test(text)) ? text.toLowerCase() : text;
    const gData = await fetchGoogleTranslate(queryTerm, targetLang, isSingleEnWord ? 'en' : 'auto');
    if (typeof gData?.[2] === 'string' && gData[2]) detectedLang = gData[2];

    if (Array.isArray(gData?.[0])) {
      const gTrans = gData[0].map((seg) => seg?.[0] || '').join('').trim();
      if (gTrans && (!curated || settings.userLang !== 'zh-TW')) {
        translation = gTrans;
      }
      const lastSeg = gData[0][gData[0].length - 1];
      if (!phonetic && lastSeg && typeof lastSeg[3] === 'string' && lastSeg[3].trim()) {
        phonetic = `[${lastSeg[3].trim()}]`;
      }
    }

    if (Array.isArray(gData?.[1])) {
      for (const entry of gData[1].slice(0, 3)) {
        const entryPos = formatPosAbbrev(entry?.[0] || '');
        const terms = Array.isArray(entry?.[1]) ? entry[1].slice(0, 4).join('；') : '';
        if (entryPos && terms) {
          if (!pos) pos = entryPos;
          extraPosMeanings.push(`${entryPos} ${terms}`);
        }
      }
      if (!curated && extraPosMeanings.length > 0 && isSingleEnWord) {
        const primaryTerms = Array.isArray(gData[1][0]?.[1]) ? gData[1][0][1].slice(0, 3).join('；') : '';
        if (primaryTerms && (!translation || translation.toLowerCase() === text.toLowerCase())) {
          translation = primaryTerms;
        } else if (primaryTerms && !translation.includes(primaryTerms.split('；')[0])) {
          translation = `${translation}；${primaryTerms}`;
        }
      }
    }

    if (Array.isArray(gData?.[13]?.[0])) {
      for (const exItem of gData[13][0]) {
        const rawEx = String(exItem?.[0] || '').replace(/<\/?b>/gi, '').trim();
        if (rawEx.length > 5 && !sourceExamples.includes(rawEx)) {
          sourceExamples.push(rawEx);
          if (sourceExamples.length >= 2) break;
        }
      }
    }
  } catch (err) {
    if (!curated) {
      if (!isSingleEnWord) throw err;
      translation = '（離線模式：已套用本機字首字根字尾拆解）';
    }
  }

  // 僅當確認是純英文單字時查詢 Free Dictionary API 補齊音標與真實英文例句
  if (isSingleEnWord) {
    try {
      const dictRes = await fetchWithTimeout(
        `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(text.toLowerCase())}`,
        {},
        1800
      );
      if (dictRes.ok) {
        const dictData = await dictRes.json();
        const entry = dictData?.[0];
        if (!phonetic) {
          const rawPhon = entry?.phonetic || entry?.phonetics?.find((p) => p.text)?.text || '';
          if (rawPhon) phonetic = `[${rawPhon.replace(/^\/|\/$/g, '')}]`;
        }
        for (const m of (entry?.meanings || [])) {
          if (!pos && m.partOfSpeech) pos = formatPosAbbrev(m.partOfSpeech);
          for (const d of (m.definitions || [])) {
            if (d?.example && sourceExamples.length < 2) {
              const ex = d.example.trim();
              if (ex && !sourceExamples.includes(ex)) sourceExamples.push(ex);
            }
          }
        }
      }
    } catch (_) {}

    if (sourceExamples.length < 2) {
      const defaults = [
        `Many people found the result ${text.toLowerCase()} when they first saw it.`,
        `Knowing the word ${text.toLowerCase()} makes reading English articles much easier.`
      ];
      for (const s of defaults) {
        if (sourceExamples.length >= 2) break;
        sourceExamples.push(s);
      }
    }
  }

  const examples = [];
  if (sourceExamples.length > 0) {
    const translatedEx = await translateBatchGoogle(sourceExamples.slice(0, 2), settings.userLang || 'zh-TW', settings);
    sourceExamples.slice(0, 2).forEach((en, idx) => {
      examples.push({ en, zh: translatedEx[idx] || '' });
    });
  }

  const isEnglishMorpheme = isSingleEnWord;
  const morpheme = isEnglishMorpheme
    ? Morpheme.analyzeWord(text, { phonetic, pos, zh: translation })
    : null;

  return {
    text,
    displayMode: isEnglishMorpheme ? 'english_morpheme' : 'normal',
    phonetic: morpheme?.phonetic || phonetic,
    pos: morpheme?.pos || pos,
    translation: translation || text,
    extraPosMeanings,
    sourceLang: detectedLang || (isSingleEnWord ? 'en' : 'auto'),
    sourceLangName: getLangDisplayName(detectedLang || (isSingleEnWord ? 'en' : 'auto')),
    targetLang,
    morpheme,
    examples,
    engineUsed: 'Google 免費端點'
  };
}

function buildAiPrompt(text, isSingleEnWord, settings) {
  const targetLang = resolveTargetLanguage(text, settings);
  const targetName = getLangDisplayName(targetLang);
  if (isSingleEnWord) {
    return `請針對英文單字「${text}」，以「${targetName}」提供精準翻譯與字首/字根/字尾解析。
嚴格回傳純 JSON（不要 Markdown 標籤）：
{
  "translation": "簡潔自然的多義翻譯（以分號分隔）",
  "pos": "詞性縮寫（如 adj. / n. / v. / adv.）",
  "phonetic": "方括號音標（如 [ɪnˋkrɛdəb!]）",
  "sourceLang": "en",
  "morphemes": [
    { "text": "原單字精確切分段落", "role": "prefix 或 root 或 suffix", "meaning": "該詞素簡短中文含義" }
  ],
  "tipHighlight": { "text": "記憶技巧最關鍵詞素（如 cred 或 -ent）", "role": "prefix 或 root 或 suffix" },
  "tipBody": "＝核心含義，並以連字號說明記憶法（如：＝相信，in-cred-ible 表示「不可信的」。）",
  "examples": [
    { "en": "自然英文例句 1", "zh": "對應 ${targetName} 翻譯" },
    { "en": "自然英文例句 2", "zh": "對應 ${targetName} 翻譯" }
  ]
}
注意：morphemes 陣列所有 text 直接串接必須完全等於「${text.toLowerCase()}」。`;
  }

  return `請將以下文字精準自然地翻譯為「${targetName}」：
「${text}」
嚴格回傳純 JSON（不要 Markdown 標籤）：
{
  "translation": "流暢準確的翻譯結果",
  "pos": "若為單一詞彙請填詞性，長句留空",
  "phonetic": "若為外語詞彙請提供讀音/音標，長句留空",
  "sourceLang": "偵測到的原文語言代碼（如 ja, ko, fr, de, es, zh-TW, en）",
  "examples": []
}`;
}

function parseAiJson(rawText, fallbackText) {
  let cleaned = String(rawText || '').trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s !== -1 && e !== -1 && e > s) cleaned = cleaned.slice(s, e + 1);
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    return { translation: cleaned || fallbackText, examples: [] };
  }
}

async function lookupWithGemini(text, isSingleEnWord, settings) {
  const apiKey = settings.geminiApiKey.trim();
  const model = getEffectiveGeminiModel(settings);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: buildAiPrompt(text, isSingleEnWord, settings) }] }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
    })
  }, 15000);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API 錯誤 (${res.status})：${errText.slice(0, 140)}`);
  }
  const data = await res.json();
  const parsed = parseAiJson(data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}', text);
  const morpheme = isSingleEnWord
    ? Morpheme.analyzeWord(text, {
        morphemes: parsed.morphemes,
        phonetic: parsed.phonetic,
        pos: parsed.pos,
        zh: parsed.translation,
        tipHighlight: parsed.tipHighlight,
        tipBody: parsed.tipBody
      })
    : null;
  const srcLang = parsed.sourceLang || (isSingleEnWord ? 'en' : 'auto');
  return {
    text,
    displayMode: isSingleEnWord ? 'english_morpheme' : 'normal',
    phonetic: morpheme?.phonetic || parsed.phonetic || '',
    pos: morpheme?.pos || parsed.pos || '',
    translation: parsed.translation || text,
    extraPosMeanings: [],
    sourceLang: srcLang,
    sourceLangName: getLangDisplayName(srcLang),
    targetLang: resolveTargetLanguage(text, settings),
    morpheme,
    examples: Array.isArray(parsed.examples) ? parsed.examples.slice(0, 2) : [],
    engineUsed: `Gemini (${model})`
  };
}

async function lookupWithOpenAI(text, isSingleEnWord, settings) {
  const apiKey = (settings.openaiApiKey || '').trim();
  const baseUrl = (settings.openaiBaseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const model = getEffectiveOpenAIModel(settings);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [{ role: 'user', content: buildAiPrompt(text, isSingleEnWord, settings) }]
    })
  }, 15000);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OpenAI API 錯誤 (${res.status})：${errText.slice(0, 140)}`);
  }
  const data = await res.json();
  const parsed = parseAiJson(data?.choices?.[0]?.message?.content || '{}', text);
  const morpheme = isSingleEnWord
    ? Morpheme.analyzeWord(text, {
        morphemes: parsed.morphemes,
        phonetic: parsed.phonetic,
        pos: parsed.pos,
        zh: parsed.translation,
        tipHighlight: parsed.tipHighlight,
        tipBody: parsed.tipBody
      })
    : null;
  const srcLang = parsed.sourceLang || (isSingleEnWord ? 'en' : 'auto');
  return {
    text,
    displayMode: isSingleEnWord ? 'english_morpheme' : 'normal',
    phonetic: morpheme?.phonetic || parsed.phonetic || '',
    pos: morpheme?.pos || parsed.pos || '',
    translation: parsed.translation || text,
    extraPosMeanings: [],
    sourceLang: srcLang,
    sourceLangName: getLangDisplayName(srcLang),
    targetLang: resolveTargetLanguage(text, settings),
    morpheme,
    examples: Array.isArray(parsed.examples) ? parsed.examples.slice(0, 2) : [],
    engineUsed: `OpenAI (${model})`
  };
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 同步單字卡至 Gmail 草稿（相容原 KZ翻譯 Chrome 擴充功能 Apps Script）
 */
async function syncCardToGmailDraft(card, settings) {
  const url = (settings.gmailWebAppUrl || '').trim();
  const subject = (settings.gmailDraftSubject || '查詢').trim() || '查詢';
  if (!url.startsWith('https://script.google.com/macros/s/')) {
    throw new Error('請先至設定頁填寫有效的 Google Apps Script Web App URL');
  }
  const savedAt = new Date().toLocaleString('zh-TW', { hour12: false });
  // 多字根單字依序使用不同色票（天藍／琥珀橘／紫羅蘭／深海軍藍）以清楚區分
  const rootPalette = ['#069EDF', '#D67208', '#7E3F98', '#0E5A8A'];
  let rootOrder = 0;
  const headerHtml = card.displayMode === 'english_morpheme' && Array.isArray(card.morpheme?.segments)
    ? card.morpheme.segments.map((s) => {
        const bg = s.role === 'prefix'
          ? '#C8151B'
          : s.role === 'suffix'
            ? '#2CA637'
            : rootPalette[(rootOrder++) % rootPalette.length];
        return `<span style="background:${bg};color:#fff;padding:2px 5px;font-weight:700;display:inline-block;">${escapeHtml(s.text)}</span>`;
      }).join('')
    : `<strong style="font-size:16px;">${escapeHtml(card.text)}</strong>`;

  const cardHtml = `<div style="font-family:system-ui,sans-serif;background:#fff;border:1px solid #d6d3cd;border-radius:8px;padding:12px 14px;margin-bottom:10px;max-width:640px;">` +
    `<div style="margin-bottom:6px;">${headerHtml} <span style="color:#475569;margin-left:8px;">${escapeHtml(card.phonetic || '')}</span> <i>${escapeHtml(card.pos || '')}</i> <strong>${escapeHtml(card.translation || '')}</strong></div>` +
    (card.morpheme?.tipBody ? `<div style="font-size:13px;color:#334155;"><span style="background:#A59789;color:#fff;border-radius:99px;padding:1px 8px;font-size:11px;margin-right:6px;">記憶技巧</span>${escapeHtml(card.morpheme.tipHighlight?.text || '')}${escapeHtml(card.morpheme.tipBody)}</div>` : '') +
    (Array.isArray(card.examples) && card.examples.length > 0
      ? card.examples.map((ex, i) => `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:6px 9px;margin-top:6px;font-size:12.5px;"><div style="color:#0f172a;">${i + 1}. ${escapeHtml(ex.en || '')}</div><div style="color:#64748b;margin-top:2px;">${escapeHtml(ex.zh || '')}</div></div>`).join('')
      : '') +
    `<div style="font-size:11px;color:#94a3b8;margin-top:6px;">${savedAt}</div></div>`;

  // Google Apps Script 冷啟動與寫入 Gmail 草稿常需 15~45 秒，將逾時放寬至 60 秒並透過 Electron Chromium 網路層傳送
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    redirect: 'follow',
    credentials: 'omit',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      subject,
      card: {
        word: card.text,
        phonetic: card.phonetic || '',
        translation: card.translation || '',
        examples: card.examples || [],
        savedAt
      },
      cardHtml
    })
  }, 60000);

  const raw = await res.text();
  if (raw.includes('accounts.google.com') || raw.includes('ServiceLogin') || raw.trim().startsWith('<!DOCTYPE html>')) {
    throw new Error('Google 要求登入或權限不足：請確認 Apps Script 部署的「誰可以存取」已設為「所有人 (Anyone)」並使用 /exec 網址。');
  }
  let data = null;
  try { data = JSON.parse(raw); } catch (_) {}
  if (!data || !data.success) {
    throw new Error(data?.error || `Gmail 草稿同步失敗（回傳：${raw.slice(0, 100)}）`);
  }
  return { ...data, subject };
}

async function fetchGoogleTranslatePost(text, targetLang, forcePost = false) {
  const cleanText = String(text || '');
  const tl = toGoogleLang(targetLang);
  const usePost = forcePost || cleanText.length > 500;
  const clients = ['gtx', 'at', 'dict-chrome-ex'];
  let lastErr = null;

  for (const client of clients) {
    try {
      let res;
      if (usePost) {
        const postUrl = `https://translate.googleapis.com/translate_a/single?client=${client}&sl=auto&tl=${encodeURIComponent(tl)}&dt=t`;
        res = await fetchWithTimeout(postUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: `q=${encodeURIComponent(cleanText)}`
        }, 8000);
      } else {
        const getUrl = `https://translate.googleapis.com/translate_a/single?client=${client}&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(cleanText)}`;
        res = await fetchWithTimeout(getUrl, {}, 8000);
      }
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.[0])) {
          return data[0].map((s) => s?.[0] || '').join('');
        }
        lastErr = new Error('Google 翻譯回傳格式異常');
      } else {
        lastErr = new Error(`Google 翻譯連線失敗 (${res.status})`);
        if (res.status !== 429 && res.status !== 403) break;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Google 字幕翻譯失敗');
}

async function translateSubtitleBatchGoogle(texts, targetLang) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  if (texts.length === 1) {
    const single = await fetchGoogleTranslatePost(texts[0], targetLang, false);
    return [String(single || '').trim()];
  }

  const cleanLines = texts.map((t) => String(t || '').replace(/\r?\n+/g, ' ').trim());
  const combined = cleanLines.join('\n');
  try {
    const combinedTranslated = await fetchGoogleTranslatePost(combined, targetLang, true);
    const parts = combinedTranslated.split(/\r?\n/).map((p) => p.trim());
    if (parts.length === cleanLines.length) {
      return parts;
    }
  } catch (_) {}

  if (cleanLines.length > 4) {
    const mid = Math.ceil(cleanLines.length / 2);
    const [firstHalf, secondHalf] = await Promise.all([
      translateSubtitleBatchGoogle(cleanLines.slice(0, mid), targetLang),
      translateSubtitleBatchGoogle(cleanLines.slice(mid), targetLang)
    ]);
    return [...firstHalf, ...secondHalf];
  }

  return Promise.all(
    cleanLines.map(async (t) => {
      try {
        const out = await fetchGoogleTranslatePost(t, targetLang, false);
        return String(out || '').trim();
      } catch (_) {
        return '';
      }
    })
  );
}

function parseJsonArrayResponse(rawText, expectedLength) {
  let cleaned = String(rawText || '').trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => (typeof item === 'string' ? item : String(item ?? '')));
    }
    if (parsed && typeof parsed === 'object') {
      const firstArr = Object.values(parsed).find((v) => Array.isArray(v));
      if (firstArr) return firstArr.map((item) => String(item ?? ''));
    }
  } catch (_) {
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start !== -1 && end > start) {
      try {
        const sub = JSON.parse(cleaned.slice(start, end + 1));
        if (Array.isArray(sub)) return sub.map((item) => String(item ?? ''));
      } catch (_) {}
    }
  }
  if (expectedLength === 1 && cleaned) return [cleaned];
  throw new Error('AI 字幕批次回傳格式無法解析');
}

async function translateSubtitleBatchAI(texts, targetLang, settings) {
  const targetName = getLangDisplayName(targetLang);
  const prompt = `請將以下 JSON 字串陣列中的影片字幕逐句翻譯為自然流暢的「${targetName} (${targetLang})」。必須嚴格回傳完全相同長度的 JSON 字串陣列（Array of strings，長度為 ${texts.length}），不要加 Markdown 或任何解釋：`;

  if (settings.engine === 'gemini' && (settings.geminiApiKey || '').trim()) {
    const apiKey = settings.geminiApiKey.trim();
    const model = getEffectiveGeminiModel(settings);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: prompt }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(texts) }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
      })
    }, 15000);
    if (!res.ok) throw new Error(`Gemini API 錯誤 (${res.status})`);
    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const arr = parseJsonArrayResponse(raw, texts.length);
    if (arr.length === texts.length) return arr;
    throw new Error('Gemini 字幕回傳筆數不符');
  }

  if (settings.engine === 'openai' && ((settings.openaiApiKey || '').trim() || !(settings.openaiBaseUrl || '').includes('api.openai.com'))) {
    const apiKey = (settings.openaiApiKey || '').trim();
    const baseUrl = (settings.openaiBaseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    const model = getEffectiveOpenAIModel(settings);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: JSON.stringify(texts) }
        ]
      })
    }, 15000);
    if (!res.ok) throw new Error(`OpenAI API 錯誤 (${res.status})`);
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || '';
    const arr = parseJsonArrayResponse(raw, texts.length);
    if (arr.length === texts.length) return arr;
    throw new Error('OpenAI 字幕回傳筆數不符');
  }

  throw new Error('AI 引擎未設定金鑰');
}

async function translateSubtitleBatch(texts, settings, options = {}) {
  const list = Array.isArray(texts) ? texts : [];
  if (list.length === 0) return [];

  const tl = settings?.userLang || 'zh-TW';
  const requestedEngine = options?.preferFastGoogle ? 'google' : (settings?.engine || 'google');
  const results = new Array(list.length).fill('');
  const uncachedIndices = [];
  const uncachedTexts = [];

  list.forEach((raw, idx) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return;
    const key = `SUB:${requestedEngine}:${tl}:${trimmed}`;
    if (subtitleCache.has(key)) {
      results[idx] = subtitleCache.get(key);
    } else {
      uncachedIndices.push(idx);
      uncachedTexts.push(trimmed);
    }
  });

  if (uncachedTexts.length === 0) return results;

  let usedEngine = requestedEngine;
  let translated = [];
  if (requestedEngine === 'google') {
    translated = await translateSubtitleBatchGoogle(uncachedTexts, tl);
  } else {
    try {
      translated = await translateSubtitleBatchAI(uncachedTexts, tl, settings);
    } catch (_) {
      usedEngine = 'google';
      translated = await translateSubtitleBatchGoogle(uncachedTexts, tl);
    }
  }

  uncachedIndices.forEach((origIdx, i) => {
    const trans = String(translated[i] || '').trim();
    results[origIdx] = trans;
    if (trans) {
      const key = `SUB:${usedEngine}:${tl}:${uncachedTexts[i]}`;
      if (subtitleCache.size >= 3000) {
        subtitleCache.delete(subtitleCache.keys().next().value);
      }
      subtitleCache.set(key, trans);
    }
  });

  return results;
}

module.exports = {
  lookupText,
  translateSubtitleBatch,
  syncCardToGmailDraft,
  getEffectiveGeminiModel,
  getEffectiveOpenAIModel,
  getLangDisplayName
};
