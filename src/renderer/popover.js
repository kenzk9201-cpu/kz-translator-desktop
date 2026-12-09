/**
 * popover.js - 浮動翻譯氣泡控制器
 * 依 card.displayMode 自動切換呈現樣式：
 *   - 'english_morpheme'：呈現「字首紅／字根藍／字尾綠＋記憶技巧」教科書單字卡
 *   - 'normal'          ：呈現其他語言或長句的乾淨雙語翻譯卡
 */

(() => {
  const rootEl = document.getElementById('popoverRoot');
  const bodyEl = document.getElementById('popoverBody');
  const titleEl = document.getElementById('popoverHeaderTitle');
  const pinBtn = document.getElementById('pinBtn');
  const openMainBtn = document.getElementById('openMainBtn');
  const closeBtn = document.getElementById('closeBtn');

  let isPinned = false;
  let currentCard = null;
  let currentAccents = ['en-US'];

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function highlightWord(sentence, word) {
    const safe = escapeHtml(sentence);
    const clean = String(word || '').replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '');
    if (!clean) return safe;
    const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return safe.replace(new RegExp(`(\\b${esc}[a-zA-Z]*\\b)`, 'gi'), '<mark>$1</mark>');
  }

  function syncHeight() {
    requestAnimationFrame(() => {
      const h = rootEl.scrollHeight + 4;
      window.kzDesktop.resizePopover(h);
    });
  }

  /**
   * 計算各詞素對應之色票後綴；若單字含多個字根則依序輪替 root / root-2 / root-3 / root-4 以不同顏色區分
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
   * 依據記憶技巧高亮文字比對對應字根色票，使下方提示文字與上方單字色塊顏色一致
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

  function renderEnglishMorphemeBody(card) {
    const morph = card.morpheme;
    const segs = morph?.segments || [{ text: card.text, role: 'root', meaning: '' }];
    const styleKeys = buildSegmentStyleKeys(segs);
    const badgeHtml = segs.map((seg, idx) => {
      return `<span class="morph-seg morph-seg--${styleKeys[idx]}">${escapeHtml(seg.text)}</span>`;
    }).join('');

    let tipHtml = '';
    if (morph?.tipHighlight || morph?.tipBody) {
      const keyStyle = resolveTipStyleKey(morph.tipHighlight, segs, styleKeys);
      tipHtml = `<div class="morph-entry-tip"><span class="morph-tip-pill">記憶技巧</span><span class="morph-tip-key morph-tip-key--${keyStyle}">${escapeHtml(morph.tipHighlight?.text || '')}</span>${escapeHtml(morph.tipBody || '')}</div>`;
    }

    const breakdownHtml = `<div class="morph-breakdown-row">${segs.map((s, idx) => {
      const roleLabel = s.role === 'prefix' ? '字首' : s.role === 'suffix' ? '字尾' : '字根';
      return `<span class="morph-detail-chip"><span class="morph-detail-role morph-detail-role--${styleKeys[idx]}">${roleLabel}</span><strong>${escapeHtml(s.text)}</strong><span>${escapeHtml(s.meaning || '詞幹')}</span></span>`;
    }).join('')}</div>`;

    return `
      <div class="morph-entry">
        <div class="morph-word-badge">${badgeHtml}</div>
        <div class="morph-entry-meta">
          <div class="morph-entry-head">
            ${card.phonetic ? `<span class="morph-phonetic">${escapeHtml(card.phonetic)}</span>` : ''}
            ${card.pos ? `<span class="morph-pos">${escapeHtml(card.pos)}</span>` : ''}
            <span class="morph-meaning">${escapeHtml(card.translation || '')}</span>
          </div>
          ${tipHtml}
        </div>
      </div>
      ${breakdownHtml}
    `;
  }

  function renderNormalBody(card) {
    const extraHtml = Array.isArray(card.extraPosMeanings) && card.extraPosMeanings.length > 0
      ? `<div class="normal-extra-pos">${escapeHtml(card.extraPosMeanings.join(' ｜ '))}</div>`
      : '';
    return `
      <div class="normal-head">
        <div class="normal-source">${escapeHtml(card.text)}</div>
        <span class="normal-lang-tag">${escapeHtml(card.sourceLangName || '自動偵測')}</span>
      </div>
      ${card.phonetic ? `<div class="normal-phonetic">${escapeHtml(card.phonetic)} ${escapeHtml(card.pos || '')}</div>` : ''}
      <div class="normal-translation">${escapeHtml(card.translation || '')}</div>
      ${extraHtml}
    `;
  }

  function renderReadyCard(card, isSaved) {
    currentCard = card;
    titleEl.textContent = card.displayMode === 'english_morpheme'
      ? `KZ翻譯 · 英文詞素拆解（${card.engineUsed || ''}）`
      : `KZ翻譯 · ${card.sourceLangName || '一般翻譯'}（${card.engineUsed || ''}）`;

    const mainSection = card.displayMode === 'english_morpheme'
      ? renderEnglishMorphemeBody(card)
      : renderNormalBody(card);

    const examplesHtml = Array.isArray(card.examples) && card.examples.length > 0
      ? `<div class="examples-block">
          <div class="examples-title">雙語例句</div>
          ${card.examples.map((ex, i) => `
            <div class="example-item">
              <div>
                <div class="example-en">${i + 1}. ${card.displayMode === 'english_morpheme' ? highlightWord(ex.en, card.text) : escapeHtml(ex.en)}</div>
                <div class="example-zh">${escapeHtml(ex.zh || '')}</div>
              </div>
              <button type="button" class="btn btn-sm js-ex-speak" data-text="${escapeHtml(ex.en)}">朗讀</button>
            </div>
          `).join('')}
        </div>`
      : '';

    const multiBtnHtml = card.displayMode === 'english_morpheme' && currentAccents.length > 1
      ? '<button type="button" class="btn btn-sm js-speak-multi">多口音讀</button>'
      : '';

    bodyEl.innerHTML = `
      ${mainSection}
      <div class="popover-toolbar">
        <div class="toolbar-group">
          <button type="button" class="btn btn-sm js-speak">自然發音</button>
          <button type="button" class="btn btn-sm js-speak-slow">慢速</button>
          ${multiBtnHtml}
        </div>
        <div class="toolbar-group">
          <button type="button" class="btn btn-sm js-copy">複製</button>
          <button type="button" class="btn btn-sm ${isSaved ? '' : 'btn-primary'} js-save">${isSaved ? '已收藏' : '收藏單字本'}</button>
          <button type="button" class="btn btn-sm js-gdocs">存 Docs</button>
        </div>
      </div>
      <div class="status-line is-hidden" id="statusLine"></div>
      ${examplesHtml}
    `;

    const statusLine = document.getElementById('statusLine');
    const setStatus = (msg, isErr = false) => {
      statusLine.textContent = msg;
      statusLine.classList.remove('is-hidden');
      statusLine.classList.toggle('is-error', isErr);
      syncHeight();
    };

    bodyEl.querySelector('.js-speak')?.addEventListener('click', () => {
      window.kzDesktop.speakText({ text: card.text, isSlow: false });
    });
    bodyEl.querySelector('.js-speak-slow')?.addEventListener('click', () => {
      window.kzDesktop.speakText({ text: card.text, isSlow: true });
    });
    bodyEl.querySelector('.js-speak-multi')?.addEventListener('click', () => {
      window.kzDesktop.speakText({ text: card.text, isSlow: false, multiAccents: currentAccents });
    });
    bodyEl.querySelectorAll('.js-ex-speak').forEach((btn) => {
      btn.addEventListener('click', () => window.kzDesktop.speakText({ text: btn.dataset.text || '', isSlow: false }));
    });
    bodyEl.querySelector('.js-copy')?.addEventListener('click', async () => {
      const tip = card.morpheme ? `\n記憶技巧：${card.morpheme.tipHighlight?.text || ''}${card.morpheme.tipBody || ''}` : '';
      await window.kzDesktop.copyText(`${card.text} ${card.phonetic || ''} ${card.pos || ''}\n${card.translation || ''}${tip}`.trim());
      setStatus('已複製到剪貼簿');
    });
    bodyEl.querySelector('.js-save')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const res = await window.kzDesktop.toggleWordbook(card);
      btn.textContent = res.saved ? '已收藏' : '收藏單字本';
      btn.classList.toggle('btn-primary', !res.saved);
      setStatus(res.saved ? '已加入本機單字本' : '已從本機單字本移除');
    });
    bodyEl.querySelector('.js-gdocs')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await window.kzDesktop.syncGoogleDocs(card);
        if (!res || !res.ok) {
          setStatus(res?.error || 'Google Docs 同步失敗', true);
        } else {
          const countHint = res.data?.totalCount ? `（累計 ${res.data.totalCount} 張）` : '';
          btn.textContent = '已存入';
          setStatus(`已瞬間存入 Google Docs「${res.docName || '單字卡'}」${countHint}，背景自動同步中`);
          setTimeout(() => { btn.textContent = '存 Docs'; }, 1800);
        }
      } catch (err) {
        setStatus(err.message || 'Google Docs 同步失敗', true);
      } finally {
        btn.disabled = false;
      }
    });

    syncHeight();
  }

  pinBtn.addEventListener('click', () => {
    isPinned = !isPinned;
    pinBtn.classList.toggle('is-active', isPinned);
    pinBtn.textContent = isPinned ? '已釘選' : '釘選';
    window.kzDesktop.setPopoverPinned(isPinned);
  });

  openMainBtn.addEventListener('click', () => window.kzDesktop.openSettingsWindow());
  closeBtn.addEventListener('click', () => window.kzDesktop.closePopover());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') window.kzDesktop.closePopover();
  });

  window.kzDesktop.onPopoverState((state) => {
    if (!state) return;
    isPinned = Boolean(state.isPinned);
    pinBtn.classList.toggle('is-active', isPinned);
    pinBtn.textContent = isPinned ? '已釘選' : '釘選';
    if (Array.isArray(state.multiEnglishAccents)) currentAccents = state.multiEnglishAccents;

    if (state.status === 'loading') {
      titleEl.textContent = 'KZ翻譯 · 查詢中...';
      bodyEl.innerHTML = `<div class="loading-box">正在翻譯「${escapeHtml((state.text || '').slice(0, 60))}」...</div>`;
      syncHeight();
    } else if (state.status === 'error') {
      titleEl.textContent = 'KZ翻譯 · 查詢異常';
      bodyEl.innerHTML = `<div class="loading-box" style="color:var(--status-err);">${escapeHtml(state.error || '翻譯失敗')}</div>`;
      syncHeight();
    } else if (state.status === 'ready' && state.card) {
      renderReadyCard(state.card, Boolean(state.isSaved));
    }
  });
})();
