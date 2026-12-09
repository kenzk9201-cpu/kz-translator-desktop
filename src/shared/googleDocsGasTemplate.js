/**
 * googleDocsGasTemplate.js - Google Docs 單字卡同步用 Apps Script 程式碼範本
 * 支援自動尋找或建立指定名稱（預設「單字卡」）之 Google Docs 文件，
 * 並以原生彩色詞素卡片表格（字首紅／多字根區分色／字尾綠＋記憶技巧＋中英例句）插在文件最上方。
 */

'use strict';

const DEFAULT_GOOGLE_DOC_NAME = '單字卡';

const GOOGLE_DOCS_GAS_CODE = `function doPost(e) {
  // 1. 取得排他鎖，避免連續快速點擊儲存時同時寫入 Google Docs 發生競爭衝突
  var lock = LockService.getUserLock();
  lock.waitLock(20000);

  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var docName = String(payload.docName || payload.subject || '單字卡').trim() || '單字卡';
    var card = payload.card || {};

    // 2. 以 PropertiesService 快取文件 ID，並驗證檔案未刪除且名稱一致（O(1) 快速定位）
    var props = PropertiesService.getUserProperties();
    var docIdKey = 'KZ_GDOC_ID_' + docName;
    var countKey = 'KZ_GDOC_COUNT_' + docName;
    var doc = null;
    var createdNew = false;

    var cachedId = props.getProperty(docIdKey);
    if (cachedId) {
      try {
        var cachedFile = DriveApp.getFileById(cachedId);
        if (cachedFile && !cachedFile.isTrashed() && String(cachedFile.getName()).trim() === docName) {
          doc = DocumentApp.openById(cachedId);
        }
      } catch (_) {
        doc = null;
      }
    }

    // 若快取失效或使用者更改文件名稱，於 Google Drive 尋找同名 Google Docs 文件
    if (!doc) {
      var files = DriveApp.getFilesByName(docName);
      while (files.hasNext()) {
        var f = files.next();
        if (!f.isTrashed() && f.getMimeType() === MimeType.GOOGLE_DOCS) {
          doc = DocumentApp.openById(f.getId());
          break;
        }
      }
    }

    // 若找不到同名文件，自動建立新的 Google Docs 文件
    if (!doc) {
      doc = DocumentApp.create(docName);
      createdNew = true;
    }

    props.setProperty(docIdKey, doc.getId());

    var body = doc.getBody();
    var prevCount = createdNew ? 0 : (parseInt(props.getProperty(countKey) || '0', 10) || 0);
    var totalCount = prevCount + 1;
    props.setProperty(countKey, String(totalCount));

    // 3. 確保文件頂部標題與統計列存在，最新單字卡固定插在標題下方（方便一開啟就複習最新單字）
    var HEADER_MARKER = 'KZ翻譯 - 單字卡收藏';
    var firstText = body.getNumChildren() > 0 && body.getChild(0).getType() === DocumentApp.ElementType.PARAGRAPH
      ? body.getChild(0).asParagraph().getText()
      : '';

    if (firstText.indexOf(HEADER_MARKER) !== 0) {
      var titlePara = body.insertParagraph(0, HEADER_MARKER + '（' + docName + '）');
      titlePara.setHeading(DocumentApp.ParagraphHeading.HEADING1);
      titlePara.setSpacingAfter(4);
      titlePara.editAsText().setForegroundColor('#1E293B');

      var subPara = body.insertParagraph(1, '累計收藏 ' + totalCount + ' 張單字卡 · 最新單字顯示於最上方');
      subPara.setSpacingAfter(10);
      var sTxt = subPara.editAsText();
      sTxt.setFontSize(9.5);
      sTxt.setForegroundColor('#64748B');
    } else if (body.getNumChildren() > 1 && body.getChild(1).getType() === DocumentApp.ElementType.PARAGRAPH) {
      var existingSub = body.getChild(1).asParagraph();
      existingSub.setText('累計收藏 ' + totalCount + ' 張單字卡 · 最新單字顯示於最上方');
      var esTxt = existingSub.editAsText();
      esTxt.setFontSize(9.5);
      esTxt.setForegroundColor('#64748B');
    }

    // 4. 於標題下方（index 2）插入單字卡表格（保留字首紅／多字根區分色／字尾綠）
    var insertIdx = Math.min(2, body.getNumChildren());
    var spacer = body.insertParagraph(insertIdx, '');
    spacer.setSpacingBefore(0);
    spacer.setSpacingAfter(6);
    spacer.editAsText().setFontSize(4);

    var table = body.insertTable(insertIdx, [['']]);
    table.setBorderColor('#D6D3CD');
    table.setBorderWidth(1);
    var cell = table.getCell(0, 0);
    cell.setBackgroundColor('#FFFFFF');
    cell.setPaddingTop(8);
    cell.setPaddingBottom(8);
    cell.setPaddingLeft(12);
    cell.setPaddingRight(12);

    // 卡片第 1 行：三色詞素單字（或原字詞）＋音標＋詞性＋中文釋義
    var headPara = cell.getChild(0).asParagraph();
    headPara.setSpacingBefore(0);
    headPara.setSpacingAfter(4);

    var rootPalette = ['#069EDF', '#D67208', '#7E3F98', '#0E5A8A'];
    var rootOrder = 0;
    var segments = (card.displayMode === 'english_morpheme' && card.morpheme && Array.isArray(card.morpheme.segments) && card.morpheme.segments.length > 0)
      ? card.morpheme.segments
      : null;

    if (segments) {
      for (var sIdx = 0; sIdx < segments.length; sIdx++) {
        var seg = segments[sIdx];
        var segText = String(seg.text || '');
        if (!segText) continue;
        var bg = seg.role === 'prefix'
          ? '#C8151B'
          : (seg.role === 'suffix' ? '#2CA637' : rootPalette[(rootOrder++) % rootPalette.length]);
        var tSeg = headPara.appendText(' ' + segText + ' ');
        tSeg.setBold(true);
        tSeg.setFontSize(12.5);
        tSeg.setForegroundColor('#FFFFFF');
        tSeg.setBackgroundColor(bg);
      }
    } else {
      var tWord = headPara.appendText(String(card.word || ''));
      tWord.setBold(true);
      tWord.setFontSize(13);
      tWord.setForegroundColor('#0F172A');
      tWord.setBackgroundColor(null);
    }

    if (card.phonetic) {
      var tPh = headPara.appendText('  ' + String(card.phonetic));
      tPh.setBold(false);
      tPh.setFontSize(10);
      tPh.setForegroundColor('#475569');
      tPh.setBackgroundColor(null);
    }
    if (card.pos) {
      var tPos = headPara.appendText('  ' + String(card.pos));
      tPos.setBold(false);
      tPos.setItalic(true);
      tPos.setFontSize(10);
      tPos.setForegroundColor('#64748B');
      tPos.setBackgroundColor(null);
    }
    if (card.translation) {
      var tTr = headPara.appendText('   ' + String(card.translation));
      tTr.setBold(true);
      tTr.setItalic(false);
      tTr.setFontSize(11);
      tTr.setForegroundColor('#0F172A');
      tTr.setBackgroundColor(null);
    }

    // 卡片第 2 行：記憶技巧（若有）
    if (card.morpheme && card.morpheme.tipBody) {
      var tipPara = cell.appendParagraph('');
      tipPara.setSpacingBefore(2);
      tipPara.setSpacingAfter(4);
      var tBadge = tipPara.appendText(' 記憶技巧 ');
      tBadge.setBold(true);
      tBadge.setFontSize(9);
      tBadge.setForegroundColor('#FFFFFF');
      tBadge.setBackgroundColor('#A59789');

      var tipHighlight = card.morpheme.tipHighlight && card.morpheme.tipHighlight.text ? String(card.morpheme.tipHighlight.text) : '';
      if (tipHighlight) {
        var tHl = tipPara.appendText('  ' + tipHighlight);
        tHl.setBold(true);
        tHl.setFontSize(10);
        tHl.setForegroundColor('#0F172A');
        tHl.setBackgroundColor(null);
      }
      var tBody = tipPara.appendText((tipHighlight ? '' : '  ') + String(card.morpheme.tipBody));
      tBody.setBold(false);
      tBody.setFontSize(10);
      tBody.setForegroundColor('#334155');
      tBody.setBackgroundColor(null);
    }

    // 卡片第 3..N 行：中英雙語例句
    var examples = Array.isArray(card.examples) ? card.examples : [];
    for (var i = 0; i < examples.length; i++) {
      var ex = examples[i] || {};
      if (!ex.en && !ex.zh) continue;
      var exPara = cell.appendParagraph('');
      exPara.setSpacingBefore(2);
      exPara.setSpacingAfter(2);
      if (ex.en) {
        var tEn = exPara.appendText((i + 1) + '. ' + String(ex.en));
        tEn.setFontSize(10);
        tEn.setForegroundColor('#0F172A');
        tEn.setBackgroundColor(null);
      }
      if (ex.zh) {
        var tZh = exPara.appendText((ex.en ? '\\n    ' : '') + String(ex.zh));
        tZh.setFontSize(9.5);
        tZh.setForegroundColor('#64748B');
        tZh.setBackgroundColor(null);
      }
    }

    // 卡片末行：儲存時間
    var savedAt = String(card.savedAt || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy/MM/dd HH:mm:ss'));
    var timePara = cell.appendParagraph(savedAt);
    timePara.setSpacingBefore(3);
    timePara.setSpacingAfter(0);
    var tTime = timePara.editAsText();
    tTime.setFontSize(8.5);
    tTime.setForegroundColor('#94A3B8');

    doc.saveAndClose();

    return ContentService.createTextOutput(JSON.stringify({
      success: true,
      status: createdNew ? 'created' : 'appended',
      docName: docName,
      docId: doc.getId(),
      docUrl: doc.getUrl(),
      totalCount: totalCount
    })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      error: String(err)
    })).setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}`;

module.exports = {
  DEFAULT_GOOGLE_DOC_NAME,
  GOOGLE_DOCS_GAS_CODE
};
