# KZ翻譯 桌面常駐版（Windows & macOS）

**KZ翻譯 桌面常駐版** 打破 Chrome 擴充功能只能翻譯網頁文字的限制，常駐於作業系統系統匣，讓你在 **Word、PDF、Excel、LINE、HCL Notes、記事本、VS Code、瀏覽器** 等任何能選取文字的軟體中，即時浮現 **`[譯][讀]`** 按鈕進行翻譯與發音！

---

## 核心特色

1. **全域任意軟體選字浮出 `[譯][讀]`（雙觸發模式可自由切換）**：
   - **模式 1（預設）**：滑鼠拖曳選字或雙擊單字放開後，游標旁立刻浮出不搶焦點的 **`[譯][讀]`** 迷你按鈕列（同時支援全域快捷鍵 `Alt+Q` 輔助）。
   - **模式 2（防誤觸）**：關閉自動滑鼠監聽，僅在按下自訂全域快捷鍵（預設 `Alt+Q`）時才於游標旁顯示 `[譯][讀]`。
   - Windows 端採用 **UI Automation 優先＋剪貼簿無損快照還原** 機制，讀取選取文字後不會覆蓋你原本剪貼簿中的文字或圖片。
2. **智慧條件卡片樣式**：
   - 按 **`[譯]`** 且選取內容為**純英文單字**（如 `incredible`、`indifferent`、`transportation`）→ 呈現字彙書風格 **「字首紅 (`#C8151B`)／字根藍 (`#069EDF`)／字尾綠 (`#2CA637`)」＋音標＋斜體詞性＋中文釋義＋灰褐圓角 `記憶技巧` 標籤**與 2 句雙語例句。
   - 按 **`[譯]`** 且選取內容為**其他語言（日文、韓文、法文、德文、西文、中文等）或英文長句／段落** → 呈現乾淨的標準雙語翻譯卡，不套用字首字根色塊。
   - 按 **`[讀]`** → 直接以 **Google 地端自然語音** 朗讀，免開翻譯視窗。
3. **多元翻譯引擎與 Google 地端語音**：
   - 支援 **Google 免費端點（免金鑰）**、**Google Gemini API**（預設 `gemini-2.5-flash-lite`，支援 Gemini 4.0、`gemini-3.8-flash-lite` 與自訂模型 ID）、**OpenAI 相容 API**（`gpt-4o-mini`、`gpt-4.1-nano` 與自訂 Base URL／模型 ID）。
   - 發音強制優先採用系統內建 **Google 地端自然語音 (`window.speechSynthesis` + `localService`)**，支援慢速 0.7x 與美／英／澳多口音依序朗讀。
4. **雙欄單字本、隨身免安裝與 Gmail 草稿同步**：
   - 收藏的單字可匯出 CSV／JSON，並相容 KZ翻譯 Chrome 擴充功能的 Gmail 草稿同步 Apps Script。
   - 在執行檔旁建立 `portable-data/` 資料夾即可自動切換為隨身免安裝模式。

---

## 本機開發與啟動

```bash
npm install
npm start
```

或於 Windows 直接雙擊 `start-win.bat`。

## 打包 Windows 安裝檔與免安裝可攜版 (`.exe`)

```bash
npm run build:win
```

推送至 GitHub `main` 分支後，GitHub Actions（`.github/workflows/build-desktop.yml`）亦會自動建置 Windows (`x64` NSIS + Portable `.exe`) 與 macOS (`arm64` / `x64` `.dmg` + `.zip`) 成品供下載。
