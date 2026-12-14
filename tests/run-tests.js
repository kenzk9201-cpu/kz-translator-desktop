/**
 * tests/run-tests.js - KZ翻譯 桌面常駐版自動化測試與規範合規檢查
 * 驗證：
 *   1. 英文單字 → displayMode: 'english_morpheme' 且三色字首/字根/字尾拼接還原正確
 *   2. 非英文語言（日/韓/法/德/中文）與英文長句 → displayMode: 'normal'（不套用三色詞素拆解）
 *   3. 規則 2/3/4 強制合規檢查（不含 zh-CN、預設模型 gemini-2.5-flash-lite、完整模型清單、無外部機械 TTS）
 *   4. 觸發模式設定切換（auto / hotkey）持久化與讀寫正確
 *   5. 所有 JS 語法與 HTML/CSS 關鍵色票檢查
 */

'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const Morpheme = require('../src/shared/morphemeEngine');
const {
  USER_LANGUAGES,
  LEARNING_LANGUAGES,
  GEMINI_MODELS,
  OPENAI_MODELS,
  DEFAULT_SETTINGS,
  createStore
} = require('../src/main/settingsStore');
const { lookupText, translateSubtitleBatch } = require('../src/main/translatorService');
const { synthesizeNaturalSpeech } = require('../src/main/ttsService');
const {
  isLangMatchingTarget,
  parseYoutubeTimedtext,
  findActiveCueIndex,
  findNextCueIndex,
  isRollingContinuation,
  normalizeYoutubeUrl,
  parseDomainWhitelist,
  isHostInDomainWhitelist,
  normalizeBrowserUrl,
  normalizeBrowserInput
} = require('../src/shared/youtubeSubtitleParser');
const {
  buildTriggerReadButtons,
  computeTriggerWindowWidth
} = require('../src/shared/accentButtons');
const {
  DEFAULT_GOOGLE_DOC_NAME,
  buildGoogleDocsPayload,
  GOOGLE_DOCS_GAS_CODE
} = require('../src/shared/googleDocsGasTemplate');

async function run() {
  let passed = 0;
  const check = (name, fn) => {
    fn();
    passed++;
    console.log(`[PASS] ${name}`);
  };

  // 1. 檢查所有 JS 檔案語法
  check('JS 語法檢查（main / preload / renderer / shared）', () => {
    const files = [
      'src/shared/morphemeEngine.js',
      'src/shared/youtubeSubtitleParser.js',
      'src/shared/accentButtons.js',
      'src/shared/googleDocsGasTemplate.js',
      'src/main/settingsStore.js',
      'src/main/selectionWatcher.js',
      'src/main/mac-selection-watcher.js',
      'src/main/translatorService.js',
      'src/main/ttsService.js',
      'src/main/youtubeWindow.js',
      'src/main/main.js',
      'src/preload/preload.js',
      'src/preload/browserShellPreload.js',
      'src/preload/youtubePreload.js',
      'src/renderer/popover.js',
      'src/renderer/settings.js'
    ];
    for (const rel of files) {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      new vm.Script(code, { filename: rel });
    }
  });

  // 1b. 檢查 start-win.bat 為純 ASCII + CRLF 且採背景分離啟動（不殘留黑視窗、零亂碼）
  check('start-win.bat 純 ASCII + CRLF + 背景分離啟動檢查', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'start-win.bat'));
    const str = raw.toString('ascii');
    assert.ok(Buffer.from(str, 'ascii').equals(raw), 'start-win.bat 不可含非 ASCII 位元組');
    assert.ok(str.includes('\r\n'), 'start-win.bat 必須使用 CRLF');
    assert.ok(str.includes('start ""') && str.includes('electron.exe'), 'start-win.bat 必須背景啟動 electron.exe');
  });

  // 2. 檢查三色詞素拆解與條件判斷（僅純英文單字才拆解，其他語言與長句絕不拆解）
  check('僅純英文單字進入字首紅/字根藍/字尾綠拆解模式', () => {
    assert.strictEqual(Morpheme.isSingleEnglishWord('incredible'), true);
    assert.strictEqual(Morpheme.isSingleEnglishWord('indifferent'), true);
    assert.strictEqual(Morpheme.isSingleEnglishWord('"transportation."'), true);
    assert.strictEqual(Morpheme.isSingleEnglishWord('unforgettable'), true);

    // 其他語言與多字句必須回傳 false（走一般翻譯模式）
    assert.strictEqual(Morpheme.isSingleEnglishWord('ありがとうございます'), false);
    assert.strictEqual(Morpheme.isSingleEnglishWord('안녕하세요'), false);
    assert.strictEqual(Morpheme.isSingleEnglishWord('café'), false);
    assert.strictEqual(Morpheme.isSingleEnglishWord('straße'), false);
    assert.strictEqual(Morpheme.isSingleEnglishWord('繁體中文'), false);
    assert.strictEqual(Morpheme.isSingleEnglishWord('Hello world'), false);

    // 驗證精準拆解結構
    const inc = Morpheme.analyzeWord('incredible');
    assert.deepStrictEqual(
      inc.segments.map((s) => `${s.text}:${s.role}`),
      ['in:prefix', 'cred:root', 'ible:suffix']
    );
    assert.strictEqual(inc.tipHighlight.text, 'cred');
    assert.strictEqual(inc.tipHighlight.role, 'root');

    const ind = Morpheme.analyzeWord('indifferent');
    assert.deepStrictEqual(
      ind.segments.map((s) => `${s.text}:${s.role}`),
      ['in:prefix', 'differ:root', 'ent:suffix']
    );
    assert.strictEqual(ind.tipHighlight.text, '-ent');
    assert.strictEqual(ind.tipHighlight.role, 'suffix');

    // 防誤拆與重複子音還原
    const unf = Morpheme.analyzeWord('unforgettable');
    assert.strictEqual(unf.segments.map((s) => s.text).join(''), 'unforgettable');
    assert.ok(unf.tipBody.includes('忘記'));
    assert.strictEqual(Morpheme.analyzeWord('inch').segments.length, 1);

    // 項目 A：plenty 顯示多詞性與 plen 字根；empty/dirty/guilty 不誤拆名詞字尾 -ty
    const pl = Morpheme.analyzeWord('plenty');
    assert.strictEqual(pl.pos, 'n./pron./adv.');
    assert.strictEqual(pl.segments[0].meaning, '滿、充裕');
    for (const adjWord of ['empty', 'dirty', 'pretty', 'guilty', 'salty']) {
      const res = Morpheme.analyzeWord(adjWord, { pos: 'adj.' });
      assert.strictEqual(res.segments.some((s) => s.role === 'suffix' && s.text === 'ty'), false, `${adjWord} 不應誤拆為名詞字尾 -ty`);
    }
  });

  // 3. 檢查全域規則 3 & 4（語言清單無 zh-CN、AI 模型清單與預設值正確）
  check('語言清單與 AI 模型選單規範檢查（規則 3 & 4）', () => {
    assert.strictEqual(USER_LANGUAGES[0].code, 'zh-TW');
    assert.strictEqual(LEARNING_LANGUAGES[0].code, 'en-US');
    assert.strictEqual(USER_LANGUAGES.some((l) => l.code === 'zh-CN'), false);
    assert.strictEqual(LEARNING_LANGUAGES.some((l) => l.code === 'zh-CN'), false);
    assert.strictEqual(DEFAULT_SETTINGS.geminiModel, 'gemini-2.5-flash-lite');

    const gIds = GEMINI_MODELS.map((m) => m.id);
    for (const req of ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-4.0-hydrogen', 'gemini-4.0-flash-lite', 'gemini-4.0-flash', 'gemini-3.8-flash-lite', '__custom__']) {
      assert.ok(gIds.includes(req), `缺少 Gemini 模型 ${req}`);
    }
    const oIds = OPENAI_MODELS.map((m) => m.id);
    for (const req of ['gpt-4o-mini', 'gpt-4.1-nano', '__custom__']) {
      assert.ok(oIds.includes(req), `缺少 OpenAI 模型 ${req}`);
    }
  });

  // 4. 檢查規則 2（無雲端機械 TTS 端點，純地端 window.speechSynthesis）
  check('語音引擎合規檢查（規則 2：僅 Google 地端語音，無 translate_tts）', () => {
    const ttsHtml = fs.readFileSync(path.join(ROOT, 'src/renderer/tts-worker.html'), 'utf8');
    assert.ok(ttsHtml.includes('window.speechSynthesis'));
    assert.ok(ttsHtml.includes('localService'));
    assert.strictEqual(ttsHtml.includes('translate_tts'), false);
  });

  // 5. 檢查參考圖色票 Token 完整度（含多字根區分色票）
  check('字首紅/多字根區分色/字尾綠與記憶技巧色票檢查', () => {
    const css = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');
    assert.ok(css.includes('--morph-prefix: #C8151B'));
    assert.ok(css.includes('--morph-root: #069EDF'));
    assert.ok(css.includes('--morph-root-2: #D67208'));
    assert.ok(css.includes('--morph-root-3: #7E3F98'));
    assert.ok(css.includes('--morph-root-4: #0E5A8A'));
    assert.ok(css.includes('--morph-suffix: #2CA637'));
    assert.ok(css.includes('--morph-tip-bg: #A59789'));
    assert.ok(css.includes('.morph-seg--root-2') && css.includes('.morph-detail-role--root-2') && css.includes('.morph-tip-key--root-2'));

    const popJs = fs.readFileSync(path.join(ROOT, 'src/renderer/popover.js'), 'utf8');
    const setJs = fs.readFileSync(path.join(ROOT, 'src/renderer/settings.js'), 'utf8');
    assert.ok(popJs.includes('buildSegmentStyleKeys') && popJs.includes('resolveTipStyleKey'));
    assert.ok(setJs.includes('buildSegmentStyleKeys') && setJs.includes('resolveTipStyleKey'));
  });

  // 6. 檢查設定檔儲存與觸發模式 1/2 切換
  check('觸發模式設定切換（auto / hotkey）與持久化讀寫', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-desktop-test-'));
    const store = createStore(tmpDir);
    assert.strictEqual(store.loadSettings().triggerMode, 'auto');
    store.saveSettings({ triggerMode: 'hotkey', hotkey: 'Ctrl+Shift+T', userLang: 'zh-CN' });
    const reloaded = store.loadSettings();
    assert.strictEqual(reloaded.triggerMode, 'hotkey');
    assert.strictEqual(reloaded.hotkey, 'Ctrl+Shift+T');
    // 防呆：zh-CN 自動轉為 zh-TW
    assert.strictEqual(reloaded.userLang, 'zh-TW');
    // 測試 Gmail 背景佇列持久化讀寫
    store.saveGmailQueueState({ queue: [{ subject: '查詢', card: { text: 'incredible' } }], countMap: { 查詢: 3 } });
    const qLoaded = store.loadGmailQueueState();
    assert.strictEqual(qLoaded.queue.length, 1);
    assert.strictEqual(qLoaded.countMap['查詢'], 3);
    // 測試 YouTube 雙語字幕與網頁白名單／樣式／懸浮球設定持久化
    assert.strictEqual(DEFAULT_SETTINGS.enableYoutubeSubtitles, true);
    assert.strictEqual(DEFAULT_SETTINGS.showFloatBall, true);
    assert.strictEqual(DEFAULT_SETTINGS.pageDisplayStyle, 'normal');
    store.saveSettings({
      enableYoutubeSubtitles: false,
      showFloatBall: false,
      pageDisplayStyle: 'highlight',
      autoTranslateDomains: 'news.ycombinator.com\nbbc.com'
    });
    const savedWeb = store.loadSettings();
    assert.strictEqual(savedWeb.enableYoutubeSubtitles, false);
    assert.strictEqual(savedWeb.showFloatBall, false);
    assert.strictEqual(savedWeb.pageDisplayStyle, 'highlight');
    assert.strictEqual(savedWeb.autoTranslateDomains, 'news.ycombinator.com\nbbc.com');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 6c. 檢查多口音 [讀] 按鈕色票與白名單網域匹配
  check('多口音彩色 [讀] 按鈕規則（澳綠／英淺紅／美淺藍／非英語淺藍）與白名單匹配', () => {
    const all3 = buildTriggerReadButtons('Hello world', ['en-US', 'en-GB', 'en-AU'], 'en-US');
    assert.deepStrictEqual(
      all3.map((b) => `${b.lang}:${b.colorKey}`),
      ['en-AU:green', 'en-GB:light-red', 'en-US:light-blue']
    );
    assert.strictEqual(computeTriggerWindowWidth(all3.length), 182);

    const two = buildTriggerReadButtons('incredible', ['en-AU', 'en-US'], 'en-GB');
    assert.deepStrictEqual(two.map((b) => `${b.lang}:${b.colorKey}`), ['en-AU:green', 'en-US:light-blue']);
    assert.strictEqual(computeTriggerWindowWidth(two.length), 140);

    // 非英語文字一律單一淺藍色
    const zhBtns = buildTriggerReadButtons('今天天氣很好', ['en-AU', 'en-GB', 'en-US'], 'en-US');
    assert.deepStrictEqual(zhBtns.map((b) => b.colorKey), ['light-blue']);
    const jaBtns = buildTriggerReadButtons('ありがとうございます', ['en-AU', 'en-GB', 'en-US'], 'en-US');
    assert.deepStrictEqual(jaBtns.map((b) => b.colorKey), ['light-blue']);
    const frBtns = buildTriggerReadButtons('café français', ['en-AU', 'en-GB', 'en-US'], 'en-US');
    assert.deepStrictEqual(frBtns.map((b) => b.colorKey), ['light-blue']);

    // 翻譯學習語言為非英語時，統一單一淺藍色
    const nonEnLearning = buildTriggerReadButtons('Hello', ['en-AU', 'en-GB', 'en-US'], 'ja-JP');
    assert.deepStrictEqual(nonEnLearning.map((b) => b.colorKey), ['light-blue']);

    // 白名單網域（含子網域）與網址正規化
    const wl = 'news.ycombinator.com\nreddit.com\ngithub.com';
    assert.strictEqual(parseDomainWhitelist(wl).length, 3);
    assert.strictEqual(isHostInDomainWhitelist('old.reddit.com', wl), true);
    assert.strictEqual(isHostInDomainWhitelist('github.com', wl), true);
    assert.strictEqual(isHostInDomainWhitelist('example.org', wl), false);
    assert.strictEqual(normalizeBrowserUrl('news.ycombinator.com'), 'https://news.ycombinator.com/');
    assert.strictEqual(normalizeBrowserUrl('https://github.com/kenzk9201-cpu'), 'https://github.com/kenzk9201-cpu');
    assert.strictEqual(normalizeBrowserUrl('dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    // 多分頁網址列／搜尋列輸入正規化（空白→空白新分頁、網域→HTTPS、關鍵字→Google 搜尋）
    assert.strictEqual(normalizeBrowserInput(''), '');
    assert.strictEqual(normalizeBrowserInput('bbc.com/news'), 'https://bbc.com/news');
    assert.strictEqual(normalizeBrowserInput('dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.strictEqual(
      normalizeBrowserInput('English news today'),
      'https://www.google.com/search?q=English%20news%20today'
    );
  });

  // 6b. 檢查 YouTube 字幕時間軸解析、二分搜尋與網址正規化
  check('YouTube 字幕時間軸解析 (json3 / XML / 重疊修正 / 滾動合併 / 二分搜尋)', () => {
    const json3Body = JSON.stringify({
      events: [
        { tStartMs: 0, dDurationMs: 5000, segs: [{ utf8: 'Hello everyone' }] },
        { tStartMs: 2500, dDurationMs: 3000, segs: [{ utf8: 'welcome back to the channel today.' }] }
      ]
    });
    const parsedJson = parseYoutubeTimedtext(json3Body, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', 'zh-TW');
    assert.ok(parsedJson && parsedJson.cues.length === 2);
    assert.strictEqual(parsedJson.videoId, 'dQw4w9WgXcQ');
    assert.strictEqual(parsedJson.isSameAsUserLang, false);
    assert.strictEqual(parsedJson.cues[0].endMs, 2500);
    assert.strictEqual(findActiveCueIndex(parsedJson.cues, 1200), 0);
    assert.strictEqual(findActiveCueIndex(parsedJson.cues, 3000), 1);
    assert.strictEqual(findNextCueIndex(parsedJson.cues, 2600), 1);

    const xmlBody = '<transcript><text start="0.5" dur="2.0">First &amp;amp; line</text><text start="3.0" dur="1.5">Second line</text></transcript>';
    const parsedXml = parseYoutubeTimedtext(xmlBody, 'https://www.youtube.com/api/timedtext?v=abc12345678&lang=en', 'zh-TW');
    assert.ok(parsedXml && parsedXml.cues.length === 2);
    assert.strictEqual(parsedXml.cues[0].startMs, 500);

    const zhTrack = parseYoutubeTimedtext(JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '這是中文原生字幕內容' }] }] }), 'https://www.youtube.com/api/timedtext?v=abc12345678&lang=zh-Hant&fmt=json3', 'zh-TW');
    assert.strictEqual(zhTrack.isSameAsUserLang, true);
    assert.strictEqual(isLangMatchingTarget('zh-TW', 'zh-TW'), true);
    assert.strictEqual(isRollingContinuation('welcome back to the channel today we', 'today we are going to build'), true);
    assert.strictEqual(normalizeYoutubeUrl(''), 'https://www.youtube.com/');
    assert.strictEqual(normalizeYoutubeUrl('dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.strictEqual(normalizeYoutubeUrl('https://youtu.be/dQw4w9WgXcQ?t=42'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42');
  });

  // 6c. 檢查捲軸防誤觸與 HCL Notes 視界防護（避免拉捲軸跳出 [譯][讀] 或在 Notes 視界誤送 Ctrl+C 複製文件）
  check('Windows 捲軸防誤觸、HCL Notes 視界防護與內建瀏覽器捲軸檢查', () => {
    const ps1Raw = fs.readFileSync(path.join(ROOT, 'src/main/win-selection-watcher.ps1'));
    assert.ok(ps1Raw[0] === 0xEF && ps1Raw[1] === 0xBB && ps1Raw[2] === 0xBF, 'win-selection-watcher.ps1 必須含 UTF-8 BOM，避免繁中 Windows PowerShell 5.1 Big5 誤讀中文註解吞掉換行');
    const ps1 = ps1Raw.toString('utf8');
    const watcherJs = fs.readFileSync(path.join(ROOT, 'src/main/selectionWatcher.js'), 'utf8');
    const preloadJs = fs.readFileSync(path.join(ROOT, 'src/preload/youtubePreload.js'), 'utf8');

    assert.ok(ps1.includes('IRIS.view') && ps1.includes('NotesLineView'), '必須攔截 HCL Notes 視界類別');
    assert.ok(ps1.includes('IsPointOnEdgeScrollbarStrip') && ps1.includes('GetScrollBarInfo') && ps1.includes('WM_NCHITTEST'), '必須包含多層捲軸與非客戶區偵測');
    assert.ok(ps1.includes('IsNotesDocumentSurface') && ps1.includes('NOTES_PROCESS_NAMES'), '必須區分 HCL Notes 視界與開啟文件區域');
    assert.ok(watcherJs.includes('shouldSkipAutoCopy') && watcherJs.includes('READ_UIA_HOTKEY'), 'selectionWatcher 必須尊重 skipCopy/hasZeroSelection 並保留快捷鍵觸發');
    assert.ok(preloadJs.includes('isEventOnViewportScrollbar') && preloadJs.includes('webMouseDownOnScrollbar'), '內建瀏覽器選字監聽必須排除視窗捲軸拖拉');

    // 在 Windows 環境下實際編譯 C# 類別並驗證每項防護函式的真實回傳值
    if (process.platform === 'win32') {
      const m = ps1.match(/\$csharp\s*=\s*@"([\s\S]*?)"@/);
      assert.ok(m && m[1], '應可擷取 win-selection-watcher.ps1 內嵌 C# 程式碼');
      const testScript = [
        '$ErrorActionPreference = "Stop"',
        'Add-Type -AssemblyName System.Windows.Forms, WindowsBase, UIAutomationClient, UIAutomationTypes',
        `$code = @"\n${m[1]}\n"@`,
        'Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms, WindowsBase, UIAutomationClient, UIAutomationTypes',
        '$checks = @(',
        '  ([KzSelectionHost]::IsBlockedClassName("ScrollBar") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedClassName("NotesScrollBar") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedClassName("IRIS.view") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedClassName("NotesLineView") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedClassName("SysListView32") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedClassName("IRIS.tedit") -eq $false),',
        '  ([KzSelectionHost]::IsBlockedClassName("Chrome_RenderWidgetHostHWND") -eq $false),',
        '  ([KzSelectionHost]::IsBlockedControlTypeName("ControlType.ScrollBar") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedControlTypeName("ControlType.Thumb") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedControlTypeName("ControlType.CheckBox") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedControlTypeName("ControlType.ListItem") -eq $true),',
        '  ([KzSelectionHost]::IsBlockedControlTypeName("ControlType.Document") -eq $false),',
        '  ([KzSelectionHost]::IsNotesDocumentSurface("IRIS.tedit", "") -eq $true),',
        '  ([KzSelectionHost]::IsNotesDocumentSurface("Chrome_RenderWidgetHostHWND", "") -eq $true),',
        '  ([KzSelectionHost]::IsNotesDocumentSurface("IRIS.view", "") -eq $false),',
        '  ([KzSelectionHost]::IsNotesDocumentSurface("SWT_Window0", "ControlType.Pane") -eq $false),',
        '  ([KzSelectionHost]::IsNotesDocumentSurface("SWT_Window0", "ControlType.Document") -eq $true),',
        '  ([KzSelectionHost]::IsPointOnEdgeScrollbarStrip(0, 0, 1920, 1080, 1912, 40, 20) -eq $true),',
        '  ([KzSelectionHost]::IsPointOnEdgeScrollbarStrip(0, 0, 1920, 1080, 1912, 1040, 20) -eq $true),',
        '  ([KzSelectionHost]::IsPointOnEdgeScrollbarStrip(0, 0, 1920, 1080, 500, 500, 20) -eq $false),',
        '  ([KzSelectionHost]::IsPointOnEdgeScrollbarStrip(100, 100, 180, 130, 175, 115, 20) -eq $false),',
        '  ([KzSelectionHost]::IsBrowserProcessName("chrome") -eq $true),',
        '  ([KzSelectionHost]::IsBrowserProcessName("msedge") -eq $true),',
        '  ([KzSelectionHost]::IsBrowserProcessName("nlnotes") -eq $false)',
        ')',
        'if ($checks -contains $false) { throw ("C# guard assertion failed: " + ($checks -join ",")) }',
        'Write-Output "CSHARP_GUARDS_OK"'
      ].join('\r\n');
      const tmpPs1 = path.join(os.tmpdir(), `kz-guard-test-${Date.now()}.ps1`);
      try {
        fs.writeFileSync(tmpPs1, '\uFEFF' + testScript, 'utf8');
        const out = execFileSync(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1],
          { encoding: 'utf8', timeout: 25000 }
        );
        assert.ok(out.includes('CSHARP_GUARDS_OK'), `C# 編譯與防護驗證未通過: ${out}`);
      } finally {
        try { fs.unlinkSync(tmpPs1); } catch (_) {}
      }
    }
  });

  // 6d. 檢查 Google Docs 單字卡設定預設值（「單字卡」）、Payload 格式（對齊 Smart Screen OCR Web App）、自訂名稱持久化與 Apps Script 語法
  check('Google Docs 預設「單字卡」設定、標準單字卡 Payload 與 Apps Script 語法檢查', () => {
    assert.strictEqual(DEFAULT_GOOGLE_DOC_NAME, '單字卡');
    assert.strictEqual(DEFAULT_SETTINGS.googleDocName, '單字卡');
    new vm.Script(GOOGLE_DOCS_GAS_CODE, { filename: 'google-docs-gas.gs' });
    assert.ok(GOOGLE_DOCS_GAS_CODE.includes('DocumentApp') && GOOGLE_DOCS_GAS_CODE.includes('DriveApp'));
    assert.ok(GOOGLE_DOCS_GAS_CODE.includes('renderWordCardInCell') && GOOGLE_DOCS_GAS_CODE.includes('renderSentenceCardInCell'));
    assert.ok(GOOGLE_DOCS_GAS_CODE.includes('#c01818') && GOOGLE_DOCS_GAS_CODE.includes('#0088cc') && GOOGLE_DOCS_GAS_CODE.includes('#059669'));

    // 驗證英文單字卡轉換為 mode='word' 完整結構（morphemes / meaning / memoryTip / examples / sourceText / savedAt）
    const wordPayload = buildGoogleDocsPayload({
      text: 'incredible',
      displayMode: 'english_morpheme',
      phonetic: '[ɪnˋkrɛdəb!]',
      pos: 'adj.',
      translation: '不可信的',
      morpheme: {
        segments: [
          { text: 'in', role: 'prefix', meaning: '不、否定' },
          { text: 'cred', role: 'root', meaning: '相信' },
          { text: 'ible', role: 'suffix', meaning: '可…的' }
        ],
        tipHighlight: { text: 'cred', role: 'root' },
        tipBody: ' = 相信（credit 信用）'
      },
      examples: [{ en: 'She looks incredible.', zh: '她看起來太不可思議了。' }]
    }, '單字卡');
    assert.strictEqual(wordPayload.docName, '單字卡');
    assert.strictEqual(wordPayload.sourceText, 'incredible');
    assert.strictEqual(wordPayload.card.mode, 'word');
    assert.strictEqual(wordPayload.card.meaning, '不可信的');
    assert.strictEqual(wordPayload.card.memoryTip, 'cred = 相信（credit 信用）');
    assert.strictEqual(wordPayload.card.morphemes.length, 3);
    assert.deepStrictEqual(
      wordPayload.card.morphemes.map((m) => `${m.type}:${m.label}:${m.part}`),
      ['prefix:字首:in', 'root:字根:cred', 'suffix:字尾:ible']
    );
    assert.strictEqual(wordPayload.card.examples.length, 1);

    // 驗證長句轉換為 mode='sentence' 並保留 sourceText 原文與 translation 譯文
    const sentPayload = buildGoogleDocsPayload({
      text: 'This tool works in any desktop application.',
      displayMode: 'normal',
      translation: '該工具適用於任何桌面應用程式。',
      examples: []
    }, '我的筆記');
    assert.strictEqual(sentPayload.docName, '我的筆記');
    assert.strictEqual(sentPayload.sourceText, 'This tool works in any desktop application.');
    assert.strictEqual(sentPayload.card.mode, 'sentence');
    assert.strictEqual(sentPayload.card.translation, '該工具適用於任何桌面應用程式。');

    // 驗證同步服務同時相容 { success: true } 與 { ok: true } 兩種 Apps Script 回傳格式
    const svcSrc = fs.readFileSync(path.join(ROOT, 'src/main/translatorService.js'), 'utf8');
    assert.ok(svcSrc.includes('!(data.success || data.ok)'), 'syncCardToGoogleDocs 必須同時相容 success:true 與 ok:true 回傳');

    // 驗證舊版 settings.json（含 gmailWebAppUrl）載入時自動移轉網址並套用預設「單字卡」名稱，且支援自訂名稱儲存
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-gdocs-test-'));
    try {
      const legacyUrl = 'https://script.google.com/macros/s/AKfycbTestLegacy/exec';
      fs.writeFileSync(path.join(tmpDir, 'settings.json'), JSON.stringify({
        gmailDraftSubject: '查詢',
        gmailWebAppUrl: legacyUrl
      }), 'utf8');
      const st = createStore(tmpDir);
      const loaded = st.loadSettings();
      assert.strictEqual(loaded.googleDocName, '單字卡', '預設文件名稱應為「單字卡」');
      assert.strictEqual(loaded.googleDocsWebAppUrl, legacyUrl, '應自動沿用舊版 gmailWebAppUrl');

      const updated = st.saveSettings({ ...loaded, googleDocName: '商用英文單字卡' });
      assert.strictEqual(updated.googleDocName, '商用英文單字卡');
      assert.strictEqual(st.loadSettings().googleDocName, '商用英文單字卡', '自訂 Google Docs 文件名稱應正確持久化');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 7. 實際驗證翻譯服務條件分流（英文單字含雙語例句中文翻譯 vs 日文 vs 英文長句）
  const enCard = await lookupText('incredible', DEFAULT_SETTINGS);
  assert.strictEqual(enCard.displayMode, 'english_morpheme');
  assert.ok(enCard.morpheme && enCard.morpheme.segments.length === 3);
  assert.ok(enCard.examples.length >= 2 && enCard.examples.every((ex) => ex.en && ex.zh), '英文單字雙語例句必須包含使用者語言翻譯');
  passed++;
  console.log(`[PASS] 實測 lookupText("incredible") -> displayMode=${enCard.displayMode}, ex1Zh=${enCard.examples[0].zh}`);

  const grpCard = await lookupText('group', DEFAULT_SETTINGS);
  assert.strictEqual(grpCard.displayMode, 'english_morpheme');
  assert.ok(grpCard.examples.length >= 2 && grpCard.examples.every((ex) => ex.en && ex.zh), 'group 雙語例句必須包含繁體中文翻譯');
  passed++;
  console.log(`[PASS] 實測 lookupText("group") -> ex1Zh=${grpCard.examples[0].zh} | ex2Zh=${grpCard.examples[1].zh}`);

  const jaCard = await lookupText('ありがとうございます', DEFAULT_SETTINGS);
  assert.strictEqual(jaCard.displayMode, 'normal');
  assert.strictEqual(jaCard.morpheme, null);
  passed++;
  console.log(`[PASS] 實測 lookupText("ありがとうございます") -> displayMode=${jaCard.displayMode}, translation=${jaCard.translation}`);

  const sentCard = await lookupText('This tool works in any desktop application.', DEFAULT_SETTINGS);
  assert.strictEqual(sentCard.displayMode, 'normal');
  assert.strictEqual(sentCard.morpheme, null);
  passed++;
  console.log(`[PASS] 實測 lookupText(英文長句) -> displayMode=${sentCard.displayMode}, translation=${sentCard.translation}`);

  // 8. 實測 Edge 自然神經人聲合成（告別生硬機械 SAPI 音）
  const voiceRes = await synthesizeNaturalSpeech('incredible', {}, DEFAULT_SETTINGS);
  assert.ok(voiceRes.audioDataUrl && voiceRes.audioDataUrl.startsWith('data:audio/mpeg;base64,'), '應回傳 Edge 自然神經人聲 MP3 DataURL');
  assert.ok(voiceRes.audioDataUrl.length > 1000, '音訊資料長度應大於 1000 bytes');
  passed++;
  console.log(`[PASS] 實測自然人聲合成 -> engine=${voiceRes.engine}, voice=${voiceRes.voiceUsed}, dataUrlLen=${voiceRes.audioDataUrl.length}`);

  // 8b. 實測 YouTube 字幕批次翻譯（5 句英文一次 POST 翻成繁體中文）
  const subLines = [
    'Welcome back to the channel everyone.',
    'Today we are going to build something amazing.',
    'Let me show you how this works in practice.',
    'Pre-translating subtitles removes playback lag.',
    'Thank you very much for watching this video.'
  ];
  const subTrans = await translateSubtitleBatch(subLines, DEFAULT_SETTINGS, { preferFastGoogle: true });
  assert.strictEqual(subTrans.length, 5, '字幕批次翻譯必須回傳相同筆數');
  assert.ok(subTrans.every((s) => typeof s === 'string' && s.trim().length > 0), '每句字幕翻譯結果皆不可為空');
  passed++;
  console.log(`[PASS] 實測 translateSubtitleBatch(5句) -> ${subTrans[0]} | ${subTrans[3]}`);

  console.log(`\nALL ${passed} TESTS PASSED!`);
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
