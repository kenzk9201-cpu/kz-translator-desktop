/**
 * accentButtons.js - 計算選字浮動列 [譯][讀]... 之多口音按鈕與色票
 * 規則：
 *   - 英文文字：依已勾選之英語口音顯示多個 [讀] 按鈕：
 *       澳洲 (en-AU) = 綠色 ('green')
 *       英國 (en-GB) = 淺紅色 ('light-red')
 *       美國 (en-US) = 淺藍色 ('light-blue')
 *   - 非英語文字（中文／日文／韓文／法／德／西等）：一律顯示單一淺藍色 ('light-blue') [讀] 按鈕
 */

'use strict';

const ACCENT_ORDER = ['en-AU', 'en-GB', 'en-US'];

const ACCENT_META = {
  'en-AU': { lang: 'en-AU', colorKey: 'green', label: '讀', title: '澳洲英語發音 (en-AU)' },
  'en-GB': { lang: 'en-GB', colorKey: 'light-red', label: '讀', title: '英國英語發音 (en-GB)' },
  'en-US': { lang: 'en-US', colorKey: 'light-blue', label: '讀', title: '美國英語發音 (en-US)' }
};

function isEnglishTextForAccentButtons(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/[\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff\u0e00-\u0e7f\u0400-\u04ff\u0600-\u06ff]/.test(s)) {
    return false;
  }
  if (/[àâçéèêëîïôùûüœäöüßñ¿¡]/i.test(s)) {
    return false;
  }
  return /[a-zA-Z]/.test(s);
}

function buildTriggerReadButtons(text, multiEnglishAccents, learningLang = 'en-US') {
  const isLearningEnglish = String(learningLang || 'en-US').trim().toLowerCase().startsWith('en');
  if (!isLearningEnglish || !isEnglishTextForAccentButtons(text)) {
    return [{
      lang: '',
      colorKey: 'light-blue',
      label: '讀',
      title: '朗讀選取文字'
    }];
  }

  const rawList = Array.isArray(multiEnglishAccents) ? multiEnglishAccents : [];
  const selectedSet = new Set(rawList.filter((code) => Boolean(ACCENT_META[code])));
  const ordered = ACCENT_ORDER.filter((code) => selectedSet.has(code));
  const finalAccents = ordered.length > 0 ? ordered : ['en-US'];

  return finalAccents.map((code) => ({ ...ACCENT_META[code] }));
}

function computeTriggerWindowWidth(readButtonCount) {
  const count = Math.max(1, Number(readButtonCount) || 1);
  return 56 + count * 42;
}

module.exports = {
  ACCENT_ORDER,
  ACCENT_META,
  isEnglishTextForAccentButtons,
  buildTriggerReadButtons,
  computeTriggerWindowWidth
};
