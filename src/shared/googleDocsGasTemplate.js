/**
 * googleDocsGasTemplate.js - Google Docs 單字卡同步用 Apps Script 程式碼範本與 Payload 轉換器
 * 與 Smart Screen OCR Google Docs Web App 100% 共用同一份結構（mode: 'word' / 'sentence'、
 * morphemes、memoryTip、examples、sourceText、savedAt），確保卡片格式、三色字根標記與實用例句完全一致。
 */

'use strict';

const DEFAULT_GOOGLE_DOC_NAME = '單字卡';

/**
 * 格式化儲存時間（yyyy/MM/dd HH:mm）
 */
function formatSavedTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 將 KZ翻譯 單字卡／句子物件轉換為 Google Docs Apps Script 標準 Payload
 * （完整支援 mode='word' 三色詞素＋記憶技巧＋詞素拆解＋實用例句，以及 mode='sentence' 原文＋譯文）
 */
function buildGoogleDocsPayload(card, docName = DEFAULT_GOOGLE_DOC_NAME) {
  const safeDocName = String(docName || DEFAULT_GOOGLE_DOC_NAME).trim() || DEFAULT_GOOGLE_DOC_NAME;
  const word = String(card?.text || card?.word || '').trim();
  const translation = String(card?.translation || card?.meaning || '').trim();
  const examples = Array.isArray(card?.examples)
    ? card.examples.filter((ex) => ex && (ex.en || ex.zh)).slice(0, 2)
    : [];

  const rawSegments = Array.isArray(card?.morpheme?.segments) && card.morpheme.segments.length > 0
    ? card.morpheme.segments
    : null;

  const morphemes = Array.isArray(card?.morphemes) && card.morphemes.length > 0
    ? card.morphemes
    : (rawSegments
        ? rawSegments.map((s) => ({
            type: s.role === 'prefix' ? 'prefix' : s.role === 'suffix' ? 'suffix' : 'root',
            label: s.role === 'prefix' ? '字首' : s.role === 'suffix' ? '字尾' : '字根',
            part: String(s.text || '').trim(),
            meaning: String(s.meaning || '核心字幹').trim()
          }))
        : (word ? [{ type: 'root', label: '字根', part: word, meaning: '核心字幹' }] : []));

  const tipHighlight = card?.morpheme?.tipHighlight?.text ? String(card.morpheme.tipHighlight.text) : '';
  const tipBody = card?.morpheme?.tipBody ? String(card.morpheme.tipBody) : '';
  const memoryTip = String(card?.memoryTip || `${tipHighlight}${tipBody}`).trim();

  // 英文單字／含詞素／含音標或例句之短詞彙採彩色單字卡（mode: 'word'）；長句段落採整句翻譯卡（mode: 'sentence'）
  const isWordMode = card?.mode === 'word'
    || card?.displayMode === 'english_morpheme'
    || Boolean(rawSegments)
    || (Boolean(word) && word.length <= 48 && !/[\r\n。！？!?]/.test(word) && (Boolean(card?.phonetic) || examples.length > 0));

  const savedAt = formatSavedTimestamp();

  return {
    docName: safeDocName,
    sourceText: word,
    savedAt,
    card: isWordMode
      ? {
          mode: 'word',
          word,
          phonetic: String(card?.phonetic || '').trim(),
          pos: String(card?.pos || '').trim(),
          meaning: translation,
          translation,
          memoryTip,
          morphemes,
          examples
        }
      : {
          mode: 'sentence',
          word,
          translation,
          examples
        }
  };
}

// 與 Smart Screen OCR 完全相容之統一 Google Docs Apps Script 程式碼
const GOOGLE_DOCS_GAS_CODE = `function doGet() {
  return buildJsonResponse({
    ok: true,
    service: 'KZ Translator Google Docs Sync',
    message: 'Web App 運作正常，請於 KZ翻譯 設定頁貼上此網址。'
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(rawBody);

    var docName = String(payload.docName || '單字卡').trim() || '單字卡';
    var card = payload.card || {};
    var sourceText = String(payload.sourceText || '').trim();
    var savedAt = String(payload.savedAt || Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Taipei', 'yyyy/MM/dd HH:mm'));

    var doc = findOrCreateGoogleDoc(docName);
    var body = doc.getBody();

    var cardTable = body.insertTable(0, [['']]);
    cardTable.setBorderColor('#cbd5e1');
    cardTable.setBorderWidth(1);

    var cell = cardTable.getCell(0, 0);
    cell.setBackgroundColor('#ffffff');
    cell.setPaddingTop(10);
    cell.setPaddingBottom(10);
    cell.setPaddingLeft(12);
    cell.setPaddingRight(12);

    if (card.mode === 'word') {
      renderWordCardInCell(cell, card, savedAt);
    } else {
      renderSentenceCardInCell(cell, card, sourceText, savedAt);
    }

    var spacer = body.insertParagraph(1, '');
    spacer.setSpacingBefore(0);
    spacer.setSpacingAfter(6);

    doc.saveAndClose();

    return buildJsonResponse({
      ok: true,
      success: true,
      docId: doc.getId(),
      docName: doc.getName(),
      docUrl: doc.getUrl(),
      savedAt: savedAt
    });
  } catch (err) {
    return buildJsonResponse({
      ok: false,
      success: false,
      error: (err && err.message) ? err.message : String(err)
    });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function findOrCreateGoogleDoc(docName) {
  var files = DriveApp.getFilesByName(docName);
  while (files.hasNext()) {
    var file = files.next();
    if (!file.isTrashed() && file.getMimeType() === MimeType.GOOGLE_DOCS) {
      return DocumentApp.openById(file.getId());
    }
  }
  return DocumentApp.create(docName);
}

function getMorphemeColor(type) {
  var t = String(type || '').toLowerCase();
  if (t === 'prefix' || t === '字首') return '#c01818';
  if (t === 'suffix' || t === '字尾') return '#059669';
  return '#0088cc';
}

function renderWordCardInCell(cell, card, savedAt) {
  var word = String(card.word || '').trim();
  var phonetic = String(card.phonetic || '').trim();
  var pos = String(card.pos || '').trim();
  var meaning = String(card.meaning || card.translation || '').trim();
  var memoryTip = String(card.memoryTip || '').trim();
  var morphemes = Array.isArray(card.morphemes) && card.morphemes.length > 0
    ? card.morphemes
    : [{ type: 'root', label: '字根', part: word, meaning: '核心字幹' }];

  var headPara = cell.getChild(0).asParagraph();
  headPara.setSpacingBefore(0);
  headPara.setSpacingAfter(4);

  for (var i = 0; i < morphemes.length; i++) {
    var m = morphemes[i];
    var part = String(m.part || '').trim();
    if (!part) continue;
    var seg = headPara.appendText(' ' + part + ' ');
    seg.setBackgroundColor(getMorphemeColor(m.type));
    seg.setForegroundColor('#ffffff');
    seg.setBold(true);
    seg.setFontSize(13);
  }

  if (phonetic) {
    var ph = headPara.appendText('  ' + phonetic);
    ph.setBackgroundColor(null);
    ph.setForegroundColor('#475569');
    ph.setBold(false);
    ph.setFontSize(11);
  }
  if (pos) {
    var posEl = headPara.appendText(' ' + pos);
    posEl.setBackgroundColor(null);
    posEl.setForegroundColor('#64748b');
    posEl.setItalic(true);
    posEl.setBold(false);
    posEl.setFontSize(11);
  }
  if (meaning) {
    var meanEl = headPara.appendText('  ' + meaning);
    meanEl.setBackgroundColor(null);
    meanEl.setForegroundColor('#0f172a');
    meanEl.setItalic(false);
    meanEl.setBold(true);
    meanEl.setFontSize(11.5);
  }

  if (memoryTip) {
    var tipPara = cell.appendParagraph('');
    tipPara.setSpacingBefore(2);
    tipPara.setSpacingAfter(4);
    var tipBadge = tipPara.appendText(' 記憶技巧 ');
    tipBadge.setBackgroundColor('#64748b');
    tipBadge.setForegroundColor('#ffffff');
    tipBadge.setBold(true);
    tipBadge.setFontSize(9);

    var tipText = tipPara.appendText('  ' + memoryTip);
    tipText.setBackgroundColor(null);
    tipText.setForegroundColor('#334155');
    tipText.setBold(false);
    tipText.setFontSize(10);
  }

  var morphPara = cell.appendParagraph('');
  morphPara.setSpacingBefore(2);
  morphPara.setSpacingAfter(6);
  for (var j = 0; j < morphemes.length; j++) {
    var item = morphemes[j];
    var pText = String(item.part || '').trim();
    if (!pText) continue;
    var label = String(item.label || (item.type === 'prefix' ? '字首' : item.type === 'suffix' ? '字尾' : '字根'));
    var tag = morphPara.appendText(' ' + label + ' ');
    tag.setBackgroundColor(getMorphemeColor(item.type));
    tag.setForegroundColor('#ffffff');
    tag.setBold(true);
    tag.setFontSize(9);

    var partTxt = morphPara.appendText(' ' + pText + ' ');
    partTxt.setBackgroundColor(null);
    partTxt.setForegroundColor('#0f172a');
    partTxt.setBold(true);
    partTxt.setFontSize(10);

    var meanTxt = morphPara.appendText(String(item.meaning || '').trim() + (j < morphemes.length - 1 ? '    ' : ''));
    meanTxt.setBackgroundColor(null);
    meanTxt.setForegroundColor('#475569');
    meanTxt.setBold(false);
    meanTxt.setFontSize(9.5);
  }

  var examples = Array.isArray(card.examples) ? card.examples.slice(0, 2) : [];
  if (examples.length > 0) {
    var exHeader = cell.appendParagraph('實用例句');
    exHeader.setSpacingBefore(3);
    exHeader.setSpacingAfter(2);
    exHeader.editAsText().setForegroundColor('#64748b').setBold(true).setFontSize(9);

    for (var k = 0; k < examples.length; k++) {
      var ex = examples[k] || {};
      if (ex.en) {
        var enPara = cell.appendParagraph((k + 1) + '. ' + String(ex.en).trim());
        enPara.setSpacingBefore(1);
        enPara.setSpacingAfter(1);
        enPara.editAsText().setForegroundColor('#0f172a').setBold(false).setFontSize(10);
      }
      if (ex.zh) {
        var zhPara = cell.appendParagraph('    ' + String(ex.zh).trim());
        zhPara.setSpacingBefore(0);
        zhPara.setSpacingAfter(3);
        zhPara.editAsText().setForegroundColor('#475569').setBold(false).setFontSize(9.5);
      }
    }
  }

  var foot = cell.appendParagraph('儲存時間：' + savedAt);
  foot.setAlignment(DocumentApp.HorizontalAlignment.RIGHT);
  foot.setSpacingBefore(2);
  foot.setSpacingAfter(0);
  foot.editAsText().setForegroundColor('#94a3b8').setFontSize(8.5);
}

function renderSentenceCardInCell(cell, card, sourceText, savedAt) {
  var firstPara = cell.getChild(0).asParagraph();
  firstPara.setSpacingBefore(0);

  var translation = String(card.translation || '').trim() || '（無翻譯內容）';
  if (sourceText) {
    firstPara.setSpacingAfter(4);
    var srcLabel = firstPara.appendText('原文：');
    srcLabel.setForegroundColor('#64748b').setBold(true).setFontSize(9.5);
    var srcBody = firstPara.appendText(sourceText);
    srcBody.setForegroundColor('#475569').setBold(false).setFontSize(9.5);

    var transPara = cell.appendParagraph(translation);
    transPara.setSpacingBefore(2);
    transPara.setSpacingAfter(4);
    transPara.editAsText().setForegroundColor('#0f172a').setBold(false).setFontSize(11);
  } else {
    firstPara.setSpacingAfter(4);
    var onlyTrans = firstPara.appendText(translation);
    onlyTrans.setForegroundColor('#0f172a').setBold(false).setFontSize(11);
  }

  var foot = cell.appendParagraph('儲存時間：' + savedAt);
  foot.setAlignment(DocumentApp.HorizontalAlignment.RIGHT);
  foot.setSpacingBefore(2);
  foot.setSpacingAfter(0);
  foot.editAsText().setForegroundColor('#94a3b8').setFontSize(8.5);
}

function buildJsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}`;

module.exports = {
  DEFAULT_GOOGLE_DOC_NAME,
  formatSavedTimestamp,
  buildGoogleDocsPayload,
  GOOGLE_DOCS_GAS_CODE
};
