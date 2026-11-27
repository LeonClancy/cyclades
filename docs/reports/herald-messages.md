# herald 選項按鈕與工作訊息驗證報告

## 修改檔案

| 檔案 | 內容 |
|---|---|
| `src/cyclades.ts` | 啟動時將獨立 narrator 接到 herald |
| `src/herald/index.ts` | 選項按鈕和文字回覆共用 delos 的單次回答流程，送出後編輯原訊息並移除按鈕 |
| `src/herald/narrator.ts` | 用全新的 Claude Agent SDK query 寫開場，停用工具與 session 落盤，限制一個回合與 20 秒 |
| `src/herald/work-message.ts` | 用程式呈現原題、動作、摘要與錯誤，並在 narrator 失敗時提供固定開場 |
| `src/herald/telegram.ts` | 共用訊息附件與已回答的編輯流程 |
| `test/herald-delos.test.ts` | 用假 SDK 與假 Telegram 驗證選項路由、原文、fallback 和無痕模式 |
| `docs/decisions/entry.md` | 補上選項按鈕和獨立 narrator 的行為 |
| `docs/reports/herald-messages.md` | 記錄驗證結果與真實 narrator 範例 |

沿用既有的 delos `replyToDecision`。按鈕和文字回覆都由它依 `workId` 與事件序號消耗同一筆待回答的提問。選項 callback 只帶識別碼與索引，herald 依訊息 ID 對應到選項原文。無痕指令繼續只控制主對話，主對話可用 `get_work` 查到原始工作事件。套件與設定檔格式維持原樣。

## 測試

- `bun run typecheck` 通過。
- `bun test` 共 20 項通過，0 項失敗。
- `git diff --check` 通過。

測試涵蓋有選項與簡答題、按鈕和文字回覆先到先算、他人與群組按鈕被忽略、不同訊息的 callback 無法混用、callback 不超過 64 bytes、答完移除按鈕。也驗證事件夾帶派工指令時 narrator 沒有工具可用，SDK 失敗、逾時與不合規輸出會用固定開場，原文和按鈕仍照常送出。開場內文只出現在傳給 Telegram 的訊息，delos 仍保存原始工作事件，log 只記 `eventSent`。

## 真實 narrator 訊息

兩次各送一筆人造事件給真實 Claude，訊息由假的 Telegram API 接收。SDK 啟動資訊均顯示 `tools: []`、`mcp_servers: []`，各使用一個回合，合計估計費用 0.028234 美元。SDK 與 Bot API 的選項依安裝套件型別及官方文件確認。 [Claude Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript) · [Telegram InlineKeyboardButton](https://core.telegram.org/bots/api#inlinekeyboardbutton)

### 提問

```text
艦長，demo 專案的 README 撰寫工作卡在介紹段落的語氣，需要您在「正式」與「輕鬆」之間做選擇。考量這份 README 主要是給新加入的同事看，我傾向建議採用輕鬆語氣，比較親切，能降低新人閱讀的門檻；但如果文件也可能對外或需要維持公司一致的文件風格，正式語氣會比較保險，請您定奪。

──────────
原題
[demo 43508357]
README 的介紹要用正式還是輕鬆的語氣？
正式
輕鬆
這份 README 會提供給新加入的同事。
```

按鈕為「正式」與「輕鬆」。

### 核准

```text
艦長，demo 這項工作目前暫停，等您核准刪除工作目錄外的舊版指南 /fixture/old-guide.md，理由是新版指南已經放進 demo。由於這個檔案不在工作目錄內，用 rm 刪除後無法透過版本控制復原，建議先確認沒有其他地方還在引用舊版，或先備份，再決定是否核准。

──────────
原動作
[demo 4db12068]
rm /fixture/old-guide.md
/fixture/old-guide.md
Claude 提供的理由：新版指南已放進 demo，但舊版留在工作目錄外。
```

按鈕為「允許」、「拒絕」與「停止」。

## 與計畫的差異

- Telegram 文本裝不下時，完整原文放在同一則訊息的附件，開場、工作標籤和按鈕留在附件訊息上。已回答的文字超過 240 個 UTF-16 code units 時，狀態顯示預覽，motu 仍收到完整答案。這樣可保留原文，也能在 Telegram 的字數上限內更新狀態。
- 等待核准逾時時送出一則新的工作回報，附原動作和同一筆 delos 核准的按鈕。從任一則訊息回答後，兩則都會移除按鈕。
- 真實 Telegram 手機介面未實測。使用者原本在跑的 Cyclades 行程持續使用啟動時的版本，這次驗證全程使用獨立的假 Telegram fixture。
