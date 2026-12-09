/**
 * settings.js - KZ翻譯 桌面常駐版主控制視窗邏輯
 * 負責觸發模式切換、即時預覽測試、雙欄單字本與語言／AI／Google 地端語音／Gmail 設定管理。
 */

(() => {
  let state = {
    settings: null,
    wordbook: [],
    constants: null,
    registeredHotkey: '',
    hotkeyError: ''
  };
  let toastTimer = null;

  const el = {
    tabBtns: document.querySelectorAll('.tab-btn'),
    panels: document.querySelectorAll('.tab-panel'),
    wbCount: document.getElementById('wbCount'),
    liveStatusPill: document.getElementById('liveStatusPill'),
    modeCardAuto: document.getElementById('modeCardAuto'),
    modeCardHotkey: document.getElementById('modeCardHotkey'),
    cfgHotkey: document.getElementById('cfgHotkey'),
    hotkeyStatusHint: document.getElementById('hotkeyStatusHint'),
    cfgPaused: document.getElementById('cfgPaused'),
    cfgAutoStart: document.getElementById('cfgAutoStart'),
    dataDirHint: document.getElementById('dataDirHint'),
    saveTriggerBtn: document.getElementById('saveTriggerBtn'),
    testInput: document.getElementById('testInput'),
    runTestBtn: document.getElementById('runTestBtn'),
    testResultBox: document.getElementById('testResultBox'),
    wbSearch: document.getElementById('wbSearch'),
    wbContainer: document.getElementById('wbContainer'),
    exportCsvBtn: document.getElementById('exportCsvBtn'),
    exportJsonBtn: document.getElementById('exportJsonBtn'),
    cfgUserLang: document.getElementById('cfgUserLang'),
    cfgLearningLang: document.getElementById('cfgLearningLang'),
    cfgEngine: document.getElementById('cfgEngine'),
    cfgGeminiModel: document.getElementById('cfgGeminiModel'),
    geminiCustomWrap: document.getElementById('geminiCustomWrap'),
    cfgGeminiCustomModel: document.getElementById('cfgGeminiCustomModel'),
    cfgGeminiApiKey: document.getElementById('cfgGeminiApiKey'),
    cfgOpenaiModel: document.getElementById('cfgOpenaiModel'),
    openaiCustomWrap: document.getElementById('openaiCustomWrap'),
    cfgOpenaiCustomModel: document.getElementById('cfgOpenaiCustomModel'),
    cfgOpenaiBaseUrl: document.getElementById('cfgOpenaiBaseUrl'),
    cfgOpenaiApiKey: document.getElementById('cfgOpenaiApiKey'),
    cfgTtsEngine: document.getElementById('cfgTtsEngine'),
    cfgEdgeEnglishVoice: document.getElementById('cfgEdgeEnglishVoice'),
    cfgGeminiTtsVoice: document.getElementById('cfgGeminiTtsVoice'),
    cfgTtsRate: document.getElementById('cfgTtsRate'),
    testVoiceBtn: document.getElementById('testVoiceBtn'),
    cfgGoogleDocName: document.getElementById('cfgGoogleDocName'),
    cfgGoogleDocsUrl: document.getElementById('cfgGoogleDocsUrl'),
    testGoogleDocsBtn: document.getElementById('testGoogleDocsBtn'),
    copyGasCodeBtn: document.getElementById('copyGasCodeBtn'),
    saveAllConfigBtn: document.getElementById('saveAllConfigBtn'),
    topbarYtBtn: document.getElementById('topbarYtBtn'),
    ytUrlInput: document.getElementById('ytUrlInput'),
    openYtPlayerBtn: document.getElementById('openYtPlayerBtn'),
    openYtHomeBtn: document.getElementById('openYtHomeBtn'),
    cfgShowFloatBall: document.getElementById('cfgShowFloatBall'),
    cfgPageDisplayStyle: document.getElementById('cfgPageDisplayStyle'),
    cfgAutoTranslateDomains: document.getElementById('cfgAutoTranslateDomains'),
    saveWebConfigBtn: document.getElementById('saveWebConfigBtn'),
    cfgEnableYoutubeSubtitles: document.getElementById('cfgEnableYoutubeSubtitles'),
    multiEnglishAccentsWrap: document.getElementById('multiEnglishAccentsWrap'),
    nonEnglishAccentHint: document.getElementById('nonEnglishAccentHint'),
    toast: document.getElementById('toast')
  };

  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('is-visible'), 2600);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * 計算各詞素對應色票後綴；多字根單字依序輪替 root / root-2 / root-3 / root-4 以不同顏色區分
   */
  function buildSegmentStyleKeys(segments) {
    let rootOrder = 0;
    return segments.map((seg) => {
      if (seg.role === 'prefix') return 'prefix';
      if (seg.role === 'suffix') return 'suffix';
      const variant = rootOrder % 4;
      rootOrder += 1;
      return variant === 0 ? 'root' : `root-${variant + 1}`;
    });
  }

  /**
   * 依據記憶技巧高亮詞素比對對應色票，確保提示字與單字色塊顏色一致
   */
  function resolveTipStyleKey(tipHighlight, segments, styleKeys) {
    const role = tipHighlight?.role || 'root';
    if (role === 'prefix') return 'prefix';
    if (role === 'suffix') return 'suffix';
    const normTip = String(tipHighlight?.text || '').replace(/^-+|-+$/g, '').trim().toLowerCase();
    if (normTip) {
      const idx = segments.findIndex(
        (seg) => seg.role === 'root' && String(seg.text || '').trim().toLowerCase() === normTip
      );
      if (idx >= 0 && styleKeys[idx]) return styleKeys[idx];
    }
    return 'root';
  }

  function renderMorphemeCardHtml(item) {
    const segs = item.morpheme?.segments || [{ text: item.text, role: 'root', meaning: '' }];
    const styleKeys = buildSegmentStyleKeys(segs);
    const badgeHtml = segs.map((seg, idx) => {
      return `<span class="morph-seg morph-seg--${styleKeys[idx]}">${escapeHtml(seg.text)}</span>`;
    }).join('');

    let tipHtml = '';
    if (item.morpheme?.tipHighlight || item.morpheme?.tipBody) {
      const keyStyle = resolveTipStyleKey(item.morpheme.tipHighlight, segs, styleKeys);
      tipHtml = `<div class="morph-entry-tip"><span class="morph-tip-pill">記憶技巧</span><span class="morph-tip-key morph-tip-key--${keyStyle}">${escapeHtml(item.morpheme.tipHighlight?.text || '')}</span>${escapeHtml(item.morpheme.tipBody || '')}</div>`;
    }

    return `
      <div class="morph-entry">
        <div class="morph-word-badge">${badgeHtml}</div>
        <div class="morph-entry-meta">
          <div class="morph-entry-head">
            ${item.phonetic ? `<span class="morph-phonetic">${escapeHtml(item.phonetic)}</span>` : ''}
            ${item.pos ? `<span class="morph-pos">${escapeHtml(item.pos)}</span>` : ''}
            <span class="morph-meaning">${escapeHtml(item.translation || '')}</span>
          </div>
          ${tipHtml}
        </div>
      </div>
    `;
  }

  function updateModeCardsUI() {
    const selected = document.querySelector('input[name="triggerMode"]:checked')?.value || 'auto';
    el.modeCardAuto.classList.toggle('is-selected', selected === 'auto');
    el.modeCardHotkey.classList.toggle('is-selected', selected === 'hotkey');
  }

  function updateStatusPill() {
    const s = state.settings;
    if (!s) return;
    if (s.paused) {
      el.liveStatusPill.textContent = '已暫停全域監聽';
    } else if (s.triggerMode === 'auto') {
      el.liveStatusPill.textContent = `模式 1：自動滑鼠選字＋${state.registeredHotkey || s.hotkey}`;
    } else {
      el.liveStatusPill.textContent = `模式 2：僅快捷鍵 (${state.registeredHotkey || s.hotkey})`;
    }
    if (state.hotkeyError) {
      el.hotkeyStatusHint.textContent = state.hotkeyError;
      el.hotkeyStatusHint.style.color = 'var(--status-err)';
    } else {
      el.hotkeyStatusHint.textContent = `目前生效快捷鍵：${state.registeredHotkey || s.hotkey}`;
      el.hotkeyStatusHint.style.color = '';
    }
  }

  /**
   * 掃描瀏覽器內建語音，將 Google + localService 地端語音強制排第一順位
   */
  function populateVoiceList() {
    if (!('speechSynthesis' in window)) return;
    const all = window.speechSynthesis.getVoices() || [];
    if (all.length === 0) {
      el.cfgVoiceURI.innerHTML = '<option value="">自動選取 Google 地端語音</option>';
      el.voiceHint.textContent = '尚未偵測到系統語音，發音時將自動套用預設地端引擎。';
      return;
    }
    const tLang = (el.cfgLearningLang.value || 'en-US').toLowerCase();
    const tPrefix = tLang.split('-')[0];
    const score = (v) => {
      const n = String(v.name || '').toLowerCase();
      const l = String(v.lang || '').replace('_', '-').toLowerCase();
      let sc = l === tLang ? 500 : l.startsWith(tPrefix) ? 280 : -1000;
      const isG = n.includes('google');
      if (isG && v.localService) sc += 2000;
      else if (isG) sc += 1300;
      else if (v.localService) sc += 300;
      if (n.includes('natural') || n.includes('neural')) sc += 450;
      if (n.includes('microsoft david') || n.includes('microsoft zira') || n.includes('espeak')) sc -= 1200;
      return sc;
    };
    const sorted = [...all].sort((a, b) => score(b) - score(a));
    el.cfgVoiceURI.innerHTML = sorted.map((v) => {
      const tag = v.name.toLowerCase().includes('google') && v.localService ? ' [Google 地端推薦]' : v.localService ? ' [地端]' : '';
      return `<option value="${escapeHtml(v.voiceURI)}">${escapeHtml(v.name)} (${escapeHtml(v.lang)})${tag}</option>`;
    }).join('');

    const savedUri = state.settings?.selectedVoiceURI || '';
    if (savedUri && sorted.some((v) => v.voiceURI === savedUri)) {
      el.cfgVoiceURI.value = savedUri;
    } else {
      el.cfgVoiceURI.selectedIndex = 0;
    }
    el.voiceHint.textContent = `共偵測 ${sorted.length} 組語音，第一順位預設：${sorted[0].name} (${sorted[0].lang})`;
  }

  function applySettingsToForm(s) {
    const radio = document.querySelector(`input[name="triggerMode"][value="${s.triggerMode === 'hotkey' ? 'hotkey' : 'auto'}"]`);
    if (radio) radio.checked = true;
    updateModeCardsUI();

    el.cfgHotkey.value = s.hotkey || 'Alt+Q';
    el.cfgPaused.checked = Boolean(s.paused);
    el.cfgAutoStart.checked = Boolean(s.autoStart);

    el.cfgUserLang.value = s.userLang || 'zh-TW';
    el.cfgLearningLang.value = s.learningLang || 'en-US';
    el.cfgEngine.value = s.engine || 'google';
    el.cfgGeminiModel.value = s.geminiModel || 'gemini-2.5-flash-lite';
    el.cfgGeminiCustomModel.value = s.geminiCustomModel || '';
    el.cfgGeminiApiKey.value = s.geminiApiKey || '';
    el.cfgOpenaiModel.value = s.openaiModel || 'gpt-4o-mini';
    el.cfgOpenaiCustomModel.value = s.openaiCustomModel || '';
    el.cfgOpenaiBaseUrl.value = s.openaiBaseUrl || 'https://api.openai.com/v1';
    el.cfgOpenaiApiKey.value = s.openaiApiKey || '';
    el.cfgTtsEngine.value = s.ttsEngine || 'edge-neural';
    el.cfgEdgeEnglishVoice.value = s.edgeEnglishVoice || 'en-US-JennyNeural';
    el.cfgGeminiTtsVoice.value = s.geminiTtsVoice || 'Kore';
    el.cfgTtsRate.value = String(s.ttsRate || 0.95);
    el.cfgGoogleDocName.value = s.googleDocName || '單字卡';
    el.cfgGoogleDocsUrl.value = s.googleDocsWebAppUrl || s.gmailWebAppUrl || '';
    if (el.cfgEnableYoutubeSubtitles) {
      el.cfgEnableYoutubeSubtitles.checked = s.enableYoutubeSubtitles !== false;
    }
    if (el.cfgShowFloatBall) {
      el.cfgShowFloatBall.checked = s.showFloatBall !== false;
    }
    if (el.cfgPageDisplayStyle) {
      el.cfgPageDisplayStyle.value = s.pageDisplayStyle || 'normal';
    }
    if (el.cfgAutoTranslateDomains) {
      el.cfgAutoTranslateDomains.value = s.autoTranslateDomains || '';
    }

    document.querySelectorAll('.accent-chk').forEach((chk) => {
      chk.checked = (s.multiEnglishAccents || ['en-US']).includes(chk.value);
    });
    updateEnglishAccentVisibility();
    el.geminiCustomWrap.classList.toggle('is-hidden', el.cfgGeminiModel.value !== '__custom__');
    el.openaiCustomWrap.classList.toggle('is-hidden', el.cfgOpenaiModel.value !== '__custom__');
    updateStatusPill();
  }

  function updateEnglishAccentVisibility() {
    const isEn = String(el.cfgLearningLang?.value || 'en-US').toLowerCase().startsWith('en');
    if (el.multiEnglishAccentsWrap) {
      el.multiEnglishAccentsWrap.classList.toggle('is-hidden', !isEn);
    }
    if (el.nonEnglishAccentHint) {
      el.nonEnglishAccentHint.classList.toggle('is-hidden', isEn);
    }
  }

  function collectSettingsFromForm() {
    const checkedAccents = Array.from(document.querySelectorAll('.accent-chk:checked')).map((c) => c.value);
    return {
      triggerMode: document.querySelector('input[name="triggerMode"]:checked')?.value || 'auto',
      hotkey: el.cfgHotkey.value.trim() || 'Alt+Q',
      paused: el.cfgPaused.checked,
      autoStart: el.cfgAutoStart.checked,
      userLang: el.cfgUserLang.value,
      learningLang: el.cfgLearningLang.value,
      engine: el.cfgEngine.value,
      geminiModel: el.cfgGeminiModel.value,
      geminiCustomModel: el.cfgGeminiCustomModel.value.trim(),
      geminiApiKey: el.cfgGeminiApiKey.value.trim(),
      openaiModel: el.cfgOpenaiModel.value,
      openaiCustomModel: el.cfgOpenaiCustomModel.value.trim(),
      openaiBaseUrl: el.cfgOpenaiBaseUrl.value.trim() || 'https://api.openai.com/v1',
      openaiApiKey: el.cfgOpenaiApiKey.value.trim(),
      ttsEngine: el.cfgTtsEngine.value || 'edge-neural',
      edgeEnglishVoice: el.cfgEdgeEnglishVoice.value || 'en-US-JennyNeural',
      geminiTtsVoice: el.cfgGeminiTtsVoice.value || 'Kore',
      ttsRate: Number(el.cfgTtsRate.value || 0.95),
      multiEnglishAccents: checkedAccents.length > 0 ? checkedAccents : ['en-US'],
      googleDocName: el.cfgGoogleDocName.value.trim() || '單字卡',
      googleDocsWebAppUrl: el.cfgGoogleDocsUrl.value.trim(),
      gmailWebAppUrl: el.cfgGoogleDocsUrl.value.trim(),
      enableYoutubeSubtitles: el.cfgEnableYoutubeSubtitles ? el.cfgEnableYoutubeSubtitles.checked : true,
      showFloatBall: el.cfgShowFloatBall ? el.cfgShowFloatBall.checked : true,
      pageDisplayStyle: el.cfgPageDisplayStyle ? el.cfgPageDisplayStyle.value : 'normal',
      autoTranslateDomains: el.cfgAutoTranslateDomains ? el.cfgAutoTranslateDomains.value.trim() : ''
    };
  }

  async function saveCurrentForm() {
    const next = collectSettingsFromForm();
    const res = await window.kzDesktop.saveSettings(next);
    state.settings = res.settings;
    state.registeredHotkey = res.registeredHotkey;
    state.hotkeyError = res.hotkeyError;
    updateStatusPill();
    showToast(res.hotkeyError ? `已儲存（注意：${res.hotkeyError}）` : '設定已儲存並立即生效');
  }

  async function runPreviewLookup(rawText) {
    const q = String(rawText ?? el.testInput.value).trim();
    if (!q) return;
    el.testInput.value = q;
    el.testResultBox.innerHTML = '<div class="field-hint">正在翻譯查詢...</div>';
    try {
      const res = await window.kzDesktop.lookupText(q);
      const card = res.card;
      const body = card.displayMode === 'english_morpheme'
        ? renderMorphemeCardHtml(card)
        : `
          <div class="normal-head">
            <div class="normal-source">${escapeHtml(card.text)}</div>
            <span class="normal-lang-tag">${escapeHtml(card.sourceLangName || '一般翻譯')}</span>
          </div>
          ${card.phonetic ? `<div class="normal-phonetic">${escapeHtml(card.phonetic)}</div>` : ''}
          <div class="normal-translation">${escapeHtml(card.translation || '')}</div>
        `;
      el.testResultBox.innerHTML = `
        <div style="border:1px solid var(--border-hairline);border-radius:8px;padding:14px 16px;background:var(--bg-surface);">
          ${body}
          <div style="margin-top:10px;display:flex;gap:6px;">
            <button type="button" class="btn btn-sm js-prev-speak">地端發音</button>
            <button type="button" class="btn btn-sm js-prev-save">${res.isSaved ? '已收藏於單字本' : '收藏單字本'}</button>
          </div>
        </div>
      `;
      el.testResultBox.querySelector('.js-prev-speak')?.addEventListener('click', () => {
        window.kzDesktop.speakText({ text: card.text, isSlow: false });
      });
      el.testResultBox.querySelector('.js-prev-save')?.addEventListener('click', async (e) => {
        const r = await window.kzDesktop.toggleWordbook(card);
        e.currentTarget.textContent = r.saved ? '已收藏於單字本' : '收藏單字本';
        showToast(r.saved ? '已收藏至單字本' : '已從單字本移除');
      });
    } catch (err) {
      el.testResultBox.innerHTML = `<div class="field-hint" style="color:var(--status-err);">${escapeHtml(err.message || '查詢失敗')}</div>`;
    }
  }

  function renderWordbook() {
    el.wbCount.textContent = String(state.wordbook.length);
    const kw = (el.wbSearch.value || '').trim().toLowerCase();
    const list = kw
      ? state.wordbook.filter((w) =>
          w.text.toLowerCase().includes(kw) ||
          (w.translation || '').toLowerCase().includes(kw) ||
          (w.morpheme?.tipBody || '').toLowerCase().includes(kw)
        )
      : state.wordbook;

    if (list.length === 0) {
      el.wbContainer.innerHTML = '<div class="surface" style="text-align:center;color:var(--ink-muted);">目前尚無收藏項目。選字翻譯後點「收藏單字本」即可建立雙欄個人單字冊。</div>';
      return;
    }

    el.wbContainer.innerHTML = `
      <div class="wordbook-sheet">
        ${list.map((item) => `
          <div class="wordbook-item" data-word="${escapeHtml(item.text)}">
            ${item.displayMode === 'english_morpheme' && item.morpheme
              ? renderMorphemeCardHtml(item)
              : `<div class="normal-head"><div class="normal-source">${escapeHtml(item.text)}</div><span class="normal-lang-tag">${escapeHtml(item.sourceLangName || '譯文')}</span></div><div style="font-size:14.5px;color:var(--ink-secondary);">${escapeHtml(item.translation || '')}</div>`
            }
            <div class="wordbook-actions">
              <button type="button" class="btn btn-sm js-wb-speak">地端朗讀</button>
              <button type="button" class="btn btn-sm js-wb-del">移除</button>
            </div>
          </div>
        `).join('')}
      </div>
    `;

    el.wbContainer.querySelectorAll('.wordbook-item').forEach((row) => {
      const w = row.dataset.word;
      row.querySelector('.js-wb-speak')?.addEventListener('click', () => window.kzDesktop.speakText({ text: w, isSlow: false }));
      row.querySelector('.js-wb-del')?.addEventListener('click', async () => {
        await window.kzDesktop.deleteWordbookItem(w);
        showToast(`已移除「${w}」`);
      });
    });
  }

  async function init() {
    const boot = await window.kzDesktop.getBootstrap();
    state.settings = boot.settings;
    state.wordbook = boot.wordbook || [];
    state.constants = boot.constants;
    state.registeredHotkey = boot.registeredHotkey;
    state.hotkeyError = boot.hotkeyError;

    el.dataDirHint.textContent = `資料儲存路徑：${boot.dataDir}`;

    el.cfgUserLang.innerHTML = boot.constants.USER_LANGUAGES
      .map((l) => `<option value="${l.code}">${escapeHtml(l.label)}</option>`).join('');
    el.cfgLearningLang.innerHTML = boot.constants.LEARNING_LANGUAGES
      .map((l) => `<option value="${l.code}">${escapeHtml(l.label)}</option>`).join('');
    el.cfgGeminiModel.innerHTML = boot.constants.GEMINI_MODELS
      .map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join('');
    el.cfgOpenaiModel.innerHTML = boot.constants.OPENAI_MODELS
      .map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join('');
    el.cfgTtsEngine.innerHTML = boot.constants.TTS_ENGINES
      .map((t) => `<option value="${t.id}">${escapeHtml(t.label)}</option>`).join('');
    const enVoices = [
      ...(boot.constants.EDGE_VOICES_BY_LANG['en-US'] || []),
      ...(boot.constants.EDGE_VOICES_BY_LANG['en-GB'] || []),
      ...(boot.constants.EDGE_VOICES_BY_LANG['en-AU'] || [])
    ];
    el.cfgEdgeEnglishVoice.innerHTML = enVoices
      .map((v) => `<option value="${v.id}">${escapeHtml(v.label)}</option>`).join('');
    el.cfgGeminiTtsVoice.innerHTML = boot.constants.GEMINI_TTS_VOICES
      .map((v) => `<option value="${v.id}">${escapeHtml(v.label)}</option>`).join('');

    applySettingsToForm(state.settings);
    renderWordbook();

    // 分頁切換
    el.tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        el.tabBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
        el.panels.forEach((p) => p.classList.toggle('is-active', p.id === `panel-${target}`));
      });
    });

    document.querySelectorAll('input[name="triggerMode"]').forEach((r) => {
      r.addEventListener('change', updateModeCardsUI);
    });
    el.saveTriggerBtn.addEventListener('click', saveCurrentForm);
    el.saveAllConfigBtn.addEventListener('click', saveCurrentForm);
    if (el.saveWebConfigBtn) {
      el.saveWebConfigBtn.addEventListener('click', saveCurrentForm);
    }
    if (el.cfgLearningLang) {
      el.cfgLearningLang.addEventListener('change', updateEnglishAccentVisibility);
    }
    if (el.topbarYtBtn) {
      el.topbarYtBtn.addEventListener('click', () => window.kzDesktop.openYoutubePlayer(''));
    }
    if (el.openYtPlayerBtn) {
      el.openYtPlayerBtn.addEventListener('click', () => {
        window.kzDesktop.openYoutubePlayer(el.ytUrlInput?.value || '');
      });
    }
    if (el.openYtHomeBtn) {
      el.openYtHomeBtn.addEventListener('click', () => {
        window.kzDesktop.openYoutubePlayer('https://www.youtube.com/');
      });
    }
    if (el.ytUrlInput) {
      el.ytUrlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          window.kzDesktop.openYoutubePlayer(el.ytUrlInput.value || '');
        }
      });
    }
    if (el.cfgEnableYoutubeSubtitles) {
      el.cfgEnableYoutubeSubtitles.addEventListener('change', saveCurrentForm);
    }
    if (el.cfgShowFloatBall) {
      el.cfgShowFloatBall.addEventListener('change', saveCurrentForm);
    }
    if (el.cfgPageDisplayStyle) {
      el.cfgPageDisplayStyle.addEventListener('change', saveCurrentForm);
    }
    el.testGoogleDocsBtn.addEventListener('click', async () => {
      el.testGoogleDocsBtn.disabled = true;
      el.testGoogleDocsBtn.textContent = '寫入測試中...';
      try {
        const docName = el.cfgGoogleDocName.value.trim() || '單字卡';
        const res = await window.kzDesktop.syncGoogleDocs(
          {
            text: 'incredible',
            displayMode: 'english_morpheme',
            phonetic: '[ɪnˋkrɛdəb!]',
            pos: 'adj.',
            translation: '不可信的；無法相信的（KZ翻譯 桌面版連線測試）',
            morpheme: {
              segments: [
                { text: 'in', role: 'prefix' },
                { text: 'cred', role: 'root' },
                { text: 'ible', role: 'suffix' }
              ],
              tipHighlight: { text: 'cred', role: 'root' },
              tipBody: ' = 相信（credit 信用）'
            },
            examples: [{ en: 'This desktop tool is incredible.', zh: '這個桌面工具非常出色。' }]
          },
          {
            overrideSettings: {
              googleDocName: docName,
              googleDocsWebAppUrl: el.cfgGoogleDocsUrl.value.trim()
            }
          }
        );
        showToast(res.ok ? `測試寫入 Google Docs「${res.docName || docName}」成功！` : `測試失敗：${res.error}`);
      } catch (err) {
        showToast(`測試失敗：${err.message || err}`);
      } finally {
        el.testGoogleDocsBtn.disabled = false;
        el.testGoogleDocsBtn.textContent = '測試寫入 Google Docs';
      }
    });
    el.copyGasCodeBtn.addEventListener('click', async () => {
      try {
        const code = await window.kzDesktop.getGoogleDocsGasCode();
        await window.kzDesktop.copyText(code);
        showToast('已複製 Google Docs Apps Script 程式碼！請貼入 Apps Script 並重新部署（授權存取 Google 文件與雲端硬碟）。');
      } catch (err) {
        showToast(`複製失敗：${err.message || err}`);
      }
    });
    el.cfgGeminiModel.addEventListener('change', () => {
      el.geminiCustomWrap.classList.toggle('is-hidden', el.cfgGeminiModel.value !== '__custom__');
    });
    el.cfgOpenaiModel.addEventListener('change', () => {
      el.openaiCustomWrap.classList.toggle('is-hidden', el.cfgOpenaiModel.value !== '__custom__');
    });
    el.testVoiceBtn.addEventListener('click', () => {
      window.kzDesktop.speakText({
        text: 'incredible, indifferent',
        lang: el.cfgLearningLang.value,
        rate: Number(el.cfgTtsRate.value || 0.95),
        ttsEngine: el.cfgTtsEngine.value,
        edgeVoice: el.cfgEdgeEnglishVoice.value
      });
    });

    el.runTestBtn.addEventListener('click', () => runPreviewLookup());
    el.testInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runPreviewLookup();
    });
    document.querySelectorAll('.sample-chip').forEach((chip) => {
      chip.addEventListener('click', () => runPreviewLookup(chip.dataset.sample));
    });

    el.wbSearch.addEventListener('input', renderWordbook);
    el.exportCsvBtn.addEventListener('click', async () => {
      const r = await window.kzDesktop.exportWordbook('csv');
      if (r.ok) showToast(`已匯出 CSV：${r.filePath}`);
    });
    el.exportJsonBtn.addEventListener('click', async () => {
      const r = await window.kzDesktop.exportWordbook('json');
      if (r.ok) showToast(`已匯出 JSON：${r.filePath}`);
    });

    // 同步系統匣的即時狀態變更
    window.kzDesktop.onSettingsUpdated((payload) => {
      state.settings = payload.settings;
      state.registeredHotkey = payload.registeredHotkey;
      state.hotkeyError = payload.hotkeyError;
      applySettingsToForm(state.settings);
    });
    window.kzDesktop.onWordbookUpdated((list) => {
      state.wordbook = list || [];
      renderWordbook();
    });

    // 預設先呈現一張 incredible 參考圖樣式預覽
    runPreviewLookup('incredible');
  }

  init();
})();
