/**
 * settingsStore.js - KZ翻譯 桌面常駐版設定與單字本持久化管理
 * 支援標準使用者資料夾模式與隨身免安裝模式（若同層存在 portable-data/ 則自動寫入該處）。
 */

'use strict';

const fs = require('fs');
const path = require('path');

// 嚴格遵守使用者語言固定清單（不含簡體中文）
const USER_LANGUAGES = [
  { code: 'zh-TW', label: '🇹🇼 繁體中文 (zh-TW)' },
  { code: 'en-US', label: '🇺🇸 English (en-US)' },
  { code: 'en-GB', label: '🇬🇧 English (en-GB)' },
  { code: 'ja-JP', label: '🇯🇵 日本語 (ja-JP)' },
  { code: 'ko-KR', label: '🇰🇷 한국어 (ko-KR)' },
  { code: 'es-ES', label: '🇪🇸 Español (es-ES)' },
  { code: 'fr-FR', label: '🇫🇷 Français (fr-FR)' },
  { code: 'de-DE', label: '🇩🇪 Deutsch (de-DE)' }
];

// 嚴格遵守學習語言固定清單（不含簡體中文）
const LEARNING_LANGUAGES = [
  { code: 'en-US', label: '🇺🇸 English (en-US)' },
  { code: 'en-GB', label: '🇬🇧 English (en-GB)' },
  { code: 'ja-JP', label: '🇯🇵 日本語 (ja-JP)' },
  { code: 'ko-KR', label: '🇰🇷 한국어 (ko-KR)' },
  { code: 'zh-TW', label: '🇹🇼 繁體中文 (zh-TW)' },
  { code: 'es-ES', label: '🇪🇸 Español (es-ES)' },
  { code: 'fr-FR', label: '🇫🇷 Français (fr-FR)' },
  { code: 'de-DE', label: '🇩🇪 Deutsch (de-DE)' }
];

// 嚴格遵守 AI API 模型選單規範
const GEMINI_MODELS = [
  { id: 'gemini-2.5-flash-lite', label: 'gemini-2.5-flash-lite（預設免費推薦）' },
  { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash（免費推薦）' },
  { id: 'gemini-4.0-hydrogen', label: 'gemini-4.0-hydrogen（Gemini 4.0）' },
  { id: 'gemini-4.0-flash-lite', label: 'gemini-4.0-flash-lite（Gemini 4.0）' },
  { id: 'gemini-4.0-flash', label: 'gemini-4.0-flash（Gemini 4.0）' },
  { id: 'gemini-3.8-flash-lite', label: 'gemini-3.8-flash-lite（Gemini 3.x Flash-Lite）' },
  { id: '__custom__', label: '手動輸入自訂模型 ID' }
];

const OPENAI_MODELS = [
  { id: 'gpt-4o-mini', label: 'gpt-4o-mini（OpenAI 輕量）' },
  { id: 'gpt-4.1-nano', label: 'gpt-4.1-nano（OpenAI 輕量）' },
  { id: '__custom__', label: '手動輸入自訂模型 ID' }
];

const DEFAULT_SETTINGS = {
  // 觸發方式設定：'auto'（滑鼠拖曳／雙擊選字放開即顯示 [譯][讀]＋快捷鍵輔助）| 'hotkey'（僅全域快捷鍵觸發）
  triggerMode: 'auto',
  hotkey: 'Alt+Q',
  paused: false,
  autoStart: false,
  // 語言設定（嚴格禁止簡體中文）
  userLang: 'zh-TW',
  learningLang: 'en-US',
  // 翻譯引擎與 AI 模型設定
  engine: 'google', // 'google' | 'gemini' | 'openai'
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash-lite',
  geminiCustomModel: '',
  openaiApiKey: '',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiModel: 'gpt-4o-mini',
  openaiCustomModel: '',
  // 自然語音發音設定（預設採用 Edge 自然神經人聲，徹底擺脫 Windows 機械 SAPI 語音）
  ttsEngine: 'edge-neural', // 'edge-neural' | 'google-gemini' | 'system-local'
  edgeEnglishVoice: 'en-US-JennyNeural',
  geminiTtsVoice: 'Kore',
  ttsRate: 0.95,
  selectedVoiceURI: '',
  multiEnglishAccents: ['en-US'],
  // Google Docs 單字卡同步設定（預設文件名稱：「單字卡」，可於設定頁自行調整）
  googleDocName: '單字卡',
  googleDocsWebAppUrl: '',
  // 舊版欄位保留以利平滑相容既有設定檔
  gmailDraftSubject: '查詢',
  gmailWebAppUrl: '',
  // 內建雙語網頁與 YouTube 雙語字幕設定
  enableYoutubeSubtitles: true,
  showFloatBall: true,
  pageDisplayStyle: 'normal', // 'normal' | 'dashed' | 'highlight' | 'mask'
  autoTranslateDomains: 'news.ycombinator.com\nreddit.com\ngithub.com'
};

/**
 * 決定資料儲存目錄：若執行檔旁存在 portable-data 資料夾，自動啟用隨身模式
 */
function resolveDataDir(defaultUserDataDir) {
  try {
    const exeDir = process.env.PORTABLE_EXECUTABLE_DIR
      || (process.execPath ? path.dirname(process.execPath) : process.cwd());
    const portableDir = path.join(exeDir, 'portable-data');
    if (fs.existsSync(portableDir) && fs.statSync(portableDir).isDirectory()) {
      return portableDir;
    }
  } catch (_) {}
  return defaultUserDataDir;
}

/**
 * 建立設定與單字本檔案存取器
 */
function createStore(userDataDir) {
  const dataDir = resolveDataDir(userDataDir);
  fs.mkdirSync(dataDir, { recursive: true });

  const settingsPath = path.join(dataDir, 'settings.json');
  const wordbookPath = path.join(dataDir, 'wordbook.json');
  const gmailQueuePath = path.join(dataDir, 'gmail-queue.json');

  function loadGmailQueueState() {
    try {
      if (fs.existsSync(gmailQueuePath)) {
        const parsed = JSON.parse(fs.readFileSync(gmailQueuePath, 'utf8'));
        return {
          queue: Array.isArray(parsed.queue) ? parsed.queue : [],
          countMap: (parsed.countMap && typeof parsed.countMap === 'object') ? parsed.countMap : {}
        };
      }
    } catch (_) {}
    return { queue: [], countMap: {} };
  }

  function saveGmailQueueState(state) {
    const safe = {
      queue: Array.isArray(state?.queue) ? state.queue : [],
      countMap: (state?.countMap && typeof state.countMap === 'object') ? state.countMap : {}
    };
    fs.writeFileSync(gmailQueuePath, JSON.stringify(safe, null, 2), 'utf8');
    return safe;
  }

  function loadSettings() {
    try {
      if (fs.existsSync(settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const merged = { ...DEFAULT_SETTINGS, ...parsed };
        // 自動沿用舊版已填寫的 Apps Script Web App URL，避免升級後需重新貼上
        if (!merged.googleDocsWebAppUrl && parsed.gmailWebAppUrl) {
          merged.googleDocsWebAppUrl = String(parsed.gmailWebAppUrl).trim();
        }
        if (!merged.googleDocName || !String(merged.googleDocName).trim()) {
          merged.googleDocName = DEFAULT_SETTINGS.googleDocName;
        }
        // 防呆：若舊檔誤含簡體中文則強制修正為繁體中文
        if (merged.userLang === 'zh-CN') merged.userLang = 'zh-TW';
        if (merged.learningLang === 'zh-CN') merged.learningLang = 'en-US';
        return merged;
      }
    } catch (_) {}
    return { ...DEFAULT_SETTINGS };
  }

  function saveSettings(next) {
    const merged = { ...DEFAULT_SETTINGS, ...next };
    if (merged.userLang === 'zh-CN') merged.userLang = 'zh-TW';
    if (merged.learningLang === 'zh-CN') merged.learningLang = 'en-US';
    fs.writeFileSync(settingsPath, JSON.stringify(merged, null, 2), 'utf8');
    return merged;
  }

  function loadWordbook() {
    try {
      if (fs.existsSync(wordbookPath)) {
        const list = JSON.parse(fs.readFileSync(wordbookPath, 'utf8'));
        return Array.isArray(list) ? list : [];
      }
    } catch (_) {}
    return [];
  }

  function saveWordbook(list) {
    const safeList = Array.isArray(list) ? list : [];
    fs.writeFileSync(wordbookPath, JSON.stringify(safeList, null, 2), 'utf8');
    return safeList;
  }

  return {
    dataDir,
    settingsPath,
    wordbookPath,
    gmailQueuePath,
    loadSettings,
    saveSettings,
    loadWordbook,
    saveWordbook,
    loadGmailQueueState,
    saveGmailQueueState
  };
}

module.exports = {
  USER_LANGUAGES,
  LEARNING_LANGUAGES,
  GEMINI_MODELS,
  OPENAI_MODELS,
  DEFAULT_SETTINGS,
  createStore
};
