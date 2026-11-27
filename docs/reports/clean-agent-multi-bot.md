# 中性對話 agent 與多 bot 驗證報告

## 行為

- 對話 agent 的 system prompt 只保留回覆語言、delos 工具範圍和安全規則。工作通知一律使用中性固定模板，原題、動作、選項和按鈕仍由程式組出。
- 每隻 bot 有自己的 long polling、對話 session、無痕狀態、訊息對應與發送節流。所有 bot 共用 delos，可查詢同一份工作登記和事件。
- 派工時由入口帶入 bot 的設定名稱，delos 將名稱存到 `works.origin`。通知送回相同名稱的 bot。提問回覆會核對原訊息 ID 和送出該訊息的 bot ID，按鈕則使用各 bot 自己的訊息與 callback 對應。 [Telegram Message](https://core.telegram.org/bots/api#message)
- 設定驗證要求至少一隻 bot、名稱符合英數及底線與連字號，名稱與 token 都不能重複。所有設定中的 token 都會從 agent 的環境變數過濾掉。

## 設定與 migration

把舊設定的單一 token 搬到 `telegram.bots[0].botToken`，加上固定的 `name`，共用的 `telegram.userId` 照原值填寫。啟動方式維持 `bun run cyclades -- --config <path>`。 [設定範例](../../examples/herald.config.example.json)

delos 啟動時檢查 `works` 的欄位，缺少 `origin` 才在 SQLite transaction 裡新增。舊工作與事件保留，來源為 `NULL` 的工作若產生新通知，由設定清單第一隻 bot 接收。已存來源名稱的工作會依該名稱路由。啟動前的歷史事件可查詢，沿用既有的讀取游標行為。更換 token 可沿用同一名稱，改名或移除來源 bot 後，該名稱的工作通知不會轉送給其他 bot。

## 檔案

| 檔案 | 變更 |
|---|---|
| `src/cyclades.ts` | 對每隻 bot 啟動獨立的 herald 與對話 agent，共用 delos 和 motu |
| `src/delos/index.ts` | 新增工作來源、可重複執行的 migration 和中性的對話事件名稱 |
| `src/herald/config.ts` | 驗證多 bot 設定，集中過濾所有 bot token，移除人格載入 |
| `src/herald/conversation.ts`（原 `src/herald/navarch.ts`） | 中性名稱與 system prompt，把派工來源綁定入口 |
| `src/herald/index.ts`、`src/herald/telegram.ts` | 依來源送通知，核對回覆的原訊息發送者 |
| `src/herald/work-message.ts`、`src/herald/narrator.ts` | 固定模板改用中性文字，移除獨立生成開場的程式 |
| `README.md`、`examples/herald.config.example.json`、`examples/navarch.persona.example.md` | 更新設定範例和啟動說明，移除舊的人格範例 |
| `test/herald-delos.test.ts` | 補上多 bot 路由、session 隔離、token 過濾、設定邊界及舊版 SQLite 驗證 |
| `docs/reports/clean-agent-multi-bot.md` | 設定方式與驗證結果 |

## 驗證

- `bun run typecheck` 通過。
- `bun test` 共 23 項通過，0 項失敗。
- `git diff --check` 通過。
- `rg -ni '\b(?:persona|narrator|navarch)\b' src test` 沒有符合項。檔名搜尋也未找到舊角色、人格範例或開場元件檔名。

兩隻假 bot 的測試刻意讓各自的提問撞到相同 message ID，確認跨 bot 的回覆與按鈕無法回答，原 bot 的回答可正常送達。測試也驗證 B 可讀 A 的工作摘要與事件，A 的提問、核准及完成通知只送到 A，無來源的失敗通知只送到第一隻 bot。無痕 session 維持獨立，兩個假 token 都沒有出現在兩種 agent 的環境、log 或工作事件。

依計畫完成。這次用測試建立的舊版 SQLite 驗證 migration，沒有執行真實 Telegram 或 Claude 呼叫。沒有新增依賴。
