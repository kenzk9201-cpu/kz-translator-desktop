/**
 * ttsService.js - KZ翻譯 桌面版自然人聲語音合成服務
 * 徹底取代 Windows Electron 預設的生硬機械 SAPI 語音：
 *   1. edge-neural（預設免金鑰）：Microsoft Edge 大聲朗讀神經網路自然人聲（含美/英/澳/日/韓/法/德/西/台語系），內建音訊快取
 *   2. google-gemini（需 Gemini API Key）：Google Gemini 官方自然人聲 (gemini-2.5-flash-preview-tts)
 *   3. 離線自動備援：無網路時優雅降級至瀏覽器地端語音 (window.speechSynthesis)
 */

'use strict';

const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts';

const TTS_ENGINES = [
  { id: 'edge-neural', label: 'Edge 自然神經人聲（預設・免費免金鑰）' },
  { id: 'google-gemini', label: 'Google Gemini 官方自然人聲（需 Gemini API Key）' },
  { id: 'system-local', label: '系統內建地端語音（離線備援）' }
];

const EDGE_VOICES_BY_LANG = {
  'en-US': [
    { id: 'en-US-JennyNeural', label: '🇺🇸 Jenny（美式自然女聲・預設）' },
    { id: 'en-US-AriaNeural', label: '🇺🇸 Aria（美式生動女聲）' },
    { id: 'en-US-GuyNeural', label: '🇺🇸 Guy（美式清晰男聲）' }
  ],
  'en-GB': [
    { id: 'en-GB-SoniaNeural', label: '🇬🇧 Sonia（英式優雅女聲）' },
    { id: 'en-GB-RyanNeural', label: '🇬🇧 Ryan（英式沉穩男聲）' }
  ],
  'en-AU': [
    { id: 'en-AU-NatashaNeural', label: '🇦🇺 Natasha（澳洲自然女聲）' }
  ],
  'zh-TW': [
    { id: 'zh-TW-HsiaoChenNeural', label: '🇹🇼 曉臻（台灣自然女聲）' },
    { id: 'zh-TW-YunJheNeural', label: '🇹🇼 雲哲（台灣清晰男聲）' }
  ],
  'ja-JP': [
    { id: 'ja-JP-NanamiNeural', label: '🇯🇵 Nanami（日語自然女聲）' }
  ],
  'ko-KR': [
    { id: 'ko-KR-SunHiNeural', label: '🇰🇷 SunHi（韓語自然女聲）' }
  ],
  'fr-FR': [
    { id: 'fr-FR-DeniseNeural', label: '🇫🇷 Denise（法語自然女聲）' }
  ],
  'de-DE': [
    { id: 'de-DE-KatjaNeural', label: '🇩🇪 Katja（德語自然女聲）' }
  ],
  'es-ES': [
    { id: 'es-ES-ElviraNeural', label: '🇪🇸 Elvira（西班牙語自然女聲）' }
  ]
};

const DEFAULT_EDGE_VOICE_BY_LANG = {
  'en-US': 'en-US-JennyNeural',
  'en-GB': 'en-GB-SoniaNeural',
  'en-AU': 'en-AU-NatashaNeural',
  'zh-TW': 'zh-TW-HsiaoChenNeural',
  'ja-JP': 'ja-JP-NanamiNeural',
  'ko-KR': 'ko-KR-SunHiNeural',
  'fr-FR': 'fr-FR-DeniseNeural',
  'de-DE': 'de-DE-KatjaNeural',
  'es-ES': 'es-ES-ElviraNeural'
};

const GEMINI_TTS_VOICES = [
  { id: 'Kore', label: 'Kore（清亮自然・預設）' },
  { id: 'Aoede', label: 'Aoede（溫潤柔和）' },
  { id: 'Puck', label: 'Puck（輕快自然）' },
  { id: 'Charon', label: 'Charon（沉穩男聲）' }
];

// 簡易 LRU 音訊快取，重複唸同一單字 0ms 秒播
const audioCache = new Map();

function detectSpeechLang(text, preferredLang = 'en-US') {
  const s = String(text || '').trim();
  if (/[\u3040-\u30ff]/.test(s)) return 'ja-JP';
  if (/[\uac00-\ud7af]/.test(s)) return 'ko-KR';
  if (/[\u4e00-\u9fff]/.test(s)) return 'zh-TW';
  if (/[àâçéèêëîïôùûüœ]/i.test(s)) return 'fr-FR';
  if (/[äöüß]/i.test(s)) return 'de-DE';
  if (/[ñ¿¡]/i.test(s)) return 'es-ES';
  const raw = String(preferredLang || 'en-US').trim();
  if (DEFAULT_EDGE_VOICE_BY_LANG[raw]) return raw;
  const pref = raw.split('-')[0].toLowerCase();
  if (pref === 'en') return 'en-US';
  if (pref === 'ja') return 'ja-JP';
  if (pref === 'ko') return 'ko-KR';
  if (pref === 'fr') return 'fr-FR';
  if (pref === 'de') return 'de-DE';
  if (pref === 'es') return 'es-ES';
  if (pref === 'zh') return 'zh-TW';
  return 'en-US';
}

function escapeSsml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function pcmToWavBuffer(pcmBuffer, sampleRate = 24000) {
  const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + buf.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(buf.length, 40);
  return Buffer.concat([header, buf]);
}

async function synthesizeEdgeNeural(text, voiceName) {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 10000, synthesisTimeoutMs: 20000 });
  try {
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(escapeSsml(text));
    const chunks = [];
    for await (const chunk of audioStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buf = Buffer.concat(chunks);
    if (buf.length < 128) throw new Error('Edge 神經語音回傳音訊為空');
    return {
      audioDataUrl: `data:audio/mpeg;base64,${buf.toString('base64')}`,
      voiceUsed: voiceName,
      engine: 'edge-neural'
    };
  } finally {
    try { tts.close(); } catch (_) {}
  }
}

async function synthesizeGeminiAudio(text, apiKey, voiceName = 'Kore') {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: `Read aloud clearly and naturally: ${text}` }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
      }
    })
  });
  if (!res.ok) throw new Error(`Gemini TTS 失敗 (${res.status})`);
  const data = await res.json();
  const inline = data?.candidates?.[0]?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData;
  if (!inline?.data) throw new Error('Gemini TTS 未回傳音訊資料');
  const rawBuf = Buffer.from(inline.data, 'base64');
  const mime = String(inline.mimeType || '');
  const rateMatch = /rate=(\d+)/i.exec(mime);
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
  const wavBuf = mime.includes('wav') ? rawBuf : pcmToWavBuffer(rawBuf, sampleRate);
  return {
    audioDataUrl: `data:audio/wav;base64,${wavBuf.toString('base64')}`,
    voiceUsed: voiceName,
    engine: 'google-gemini'
  };
}

/**
 * 合成自然人聲音訊 DataURL（含 LRU 快取與自動容錯）
 */
async function synthesizeNaturalSpeech(text, options = {}, settings = {}) {
  const clean = String(text || '').trim().slice(0, 600);
  if (!clean) throw new Error('無朗讀內容');

  const engine = options.ttsEngine || settings.ttsEngine || 'edge-neural';
  const lang = detectSpeechLang(clean, options.lang || settings.learningLang || 'en-US');

  if (engine === 'system-local') {
    return { fallbackLocal: true, lang };
  }

  const preferredVoice = String(settings.edgeEnglishVoice || '').trim();
  const preferredMatchesLang = preferredVoice && preferredVoice.toLowerCase().startsWith(`${lang.toLowerCase()}-`);
  const edgeVoice = (options.edgeVoice && String(options.edgeVoice).trim())
    || (preferredMatchesLang ? preferredVoice : '')
    || DEFAULT_EDGE_VOICE_BY_LANG[lang]
    || 'en-US-JennyNeural';

  const geminiVoice = settings.geminiTtsVoice || 'Kore';
  const cacheKey = `${engine}:${lang}:${engine === 'google-gemini' ? geminiVoice : edgeVoice}:${clean}`;
  if (audioCache.has(cacheKey)) {
    return audioCache.get(cacheKey);
  }

  try {
    let result;
    if (engine === 'google-gemini' && (settings.geminiApiKey || '').trim()) {
      result = await synthesizeGeminiAudio(clean, settings.geminiApiKey.trim(), geminiVoice);
    } else {
      result = await synthesizeEdgeNeural(clean, edgeVoice);
    }
    if (audioCache.size > 120) {
      audioCache.delete(audioCache.keys().next().value);
    }
    audioCache.set(cacheKey, result);
    return result;
  } catch (err) {
    // 若 Gemini 失敗先嘗試 Edge 自然神經人聲；若離線再平滑回退至地端語音
    if (engine === 'google-gemini') {
      try {
        return await synthesizeEdgeNeural(clean, edgeVoice);
      } catch (_) {}
    }
    return { fallbackLocal: true, lang, error: err.message };
  }
}

module.exports = {
  TTS_ENGINES,
  EDGE_VOICES_BY_LANG,
  GEMINI_TTS_VOICES,
  detectSpeechLang,
  synthesizeNaturalSpeech
};
