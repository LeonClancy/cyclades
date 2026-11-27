# 開發計畫：拿掉人格、改用中性名稱、支援多隻 Telegram bot

狀態：完成（2026-11-27），驗證結果見 `docs/reports/clean-agent-multi-bot.md`

## 目標

1. 對話 agent 預設沒有人格。先前的人設載入功能與 narrator 整個移除，程式裡不留任何角色名稱。
2. 設定檔可以設定多隻 Telegram bot，所有 bot 共用同一個 delos。

## 依據的決策（實作前必讀）

- `docs/decisions/entry.md`：第 4 節（多隻 bot、事件由派出工作的 bot 回報）、第 7 節（預設沒有人格）。
- `docs/plans/persona-extraction.md`：人格是之後的功能，這次不做。
- `docs/reports/herald-delos-mvp.md`、`docs/reports/herald-messages.md`：現有行為。
- `AGENTS.md`：名稱（「對話 agent」）與設計底線。

## 範圍

### 1. 拿掉人格與 narrator

- 移除設定檔的 `persona` 欄位與載入程式；移除 `examples/navarch.persona.example.md`。
- 移除 `src/herald/narrator.ts` 與所有呼叫；工作訊息一律用 `work-message.ts` 的中性固定模板（原題、動作與按鈕維持由程式產生，選項按鈕保留）。
- 對話 agent 的 system prompt 只保留功能與安全規則，不帶人格、名字或稱呼。
- `src/herald/navarch.ts` 改名為中性名稱（例如 `src/herald/conversation.ts`、`ConversationAgent`），使用者看得到的錯誤訊息也不帶角色名稱（例如「對話 agent 暫時無法回覆」）。

### 2. 多隻 Telegram bot

**設定檔**

```json
"telegram": {
  "userId": 123456789,
  "bots": [
    { "name": "work", "botToken": "REPLACE_WITH_BOT_TOKEN" },
    { "name": "personal", "botToken": "REPLACE_WITH_BOT_TOKEN" }
  ]
}
```

- `name` 只用英數、底線、連字號，在清單內不能重複；至少一隻 bot。
- 所有 bot token 都要從各 agent 的環境變數濾掉，不能出現在 log 或事件紀錄。

**行為**

- 每隻 bot 各自 long polling、各自一段對話 agent 的 session、各自的無痕狀態。
- 所有 bot 都能查詢、讀取所有工作。
- **工作事件由派出那件工作的 bot 回報**：delos 記錄每件工作是從哪隻 bot 派出的（例如 `origin` 欄位），提問、核准、完成、失敗通知送到那隻 bot。
- 回覆提問與按鈕只在收到那則訊息的 bot 裡有效；其他 bot 的同樣 message ID 不能拿來回答。
- 身分檢查不變：只接受設定檔的 `userId`、私人聊天。

**delos 資料庫**

- `works` 表新增來源欄位。使用者本機已有舊的 `delos.sqlite`，要加上可重複執行的 migration（欄位不存在時才新增），舊工作的來源可以留空，留空的工作事件送到第一隻 bot。

### 3. 文件

- 更新 `README.md` 與 `examples/herald.config.example.json`。
- 報告寫在 `docs/reports/clean-agent-multi-bot.md`。
- 不要修改 `docs/decisions/`、`docs/plans/persona-extraction.md`、`AGENTS.md`，這些由 coordinator 負責。

## 測試

`bun test`，不呼叫真正的 Claude 或 Telegram：

- 程式裡（`src/`、`test/` 以外的範例與文件除外）找不到 `persona`、`narrator`、`Navarch` 等字樣。這一項用指令檢查並附在報告，不需要另外寫成測試。
- 對話 agent 的 system prompt 不含人格內容，安全規則仍在。
- 兩隻假 bot：從 A 派出的工作，提問與核准只送到 A；B 可以列出與讀取這件工作；在 B 用 A 那則提問的 message ID 回覆不會被當成答案。
- 每隻 bot 的無痕狀態互不影響。
- 兩隻 bot 的 token 都不出現在 agent 環境變數、log 與事件紀錄。
- 舊的 `delos.sqlite`（沒有來源欄位）可以正常開啟並完成 migration。
- 設定檔驗證：bot 名稱重複、空清單、名稱含非法字元都要拒絕。
- `bun run typecheck` 通過。

## 限制

- 只能修改 `<repo>` 內的檔案；不 commit、不 push、不建立 PR。
- 不要讀取 `~/.config/cyclades/`、`~/.local/share/cyclades/` 或任何真實 token；migration 用測試建立的舊版資料庫驗證。
- 不新增依賴。
- 這次不需要呼叫真正的 Claude。
- 文件用台灣繁體中文。
