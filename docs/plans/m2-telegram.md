# 開發計畫：里程碑 2，Telegram 入口

狀態：進行中（2026-11-28 使用者確認範圍與設計）

## 目標與驗收情境

在手機上用 Telegram 派工、回答提問與核准；CLI 派出的工作也能在 Telegram 查得到並回答。驗證「一個控制面，多個入口」。

驗收情境：

1. 啟動 delos、motu、Telegram 入口。用 `cyc pair telegram --bot work` 取得配對碼，在 Telegram 私訊 bot `/pair <配對碼>`，綁定成功。
2. 在 Telegram 傳 `/new demo <prompt>` 派工。agent 的需求決策出現在 Telegram，按選項按鈕回答；動作核准按「拒絕」；工作完成後收到完成通知，工作 branch 已推到本機 bare repo。
3. 用另一個沒綁定的 Telegram 帳號私訊 bot，任何操作都被拒絕。
4. Telegram 入口重啟後，之前送出的按鈕仍然有效；重啟期間的事件不會漏送、不會重送。
5. 用 `cyc start` 派出的工作，事件不會主動推到 Telegram，但在 Telegram 用 `/works`、`/show` 查得到，也能回答。

## 實作前必讀

- `AGENTS.md`、`.agents/skills/cyclades-implementation/SKILL.md`（實作照這份 skill）。
- `docs/decisions/entry.md`：第一部分全部，第二部分全部。這份計畫是它的實作。
- `docs/decisions/packages.md`、`layers.md`、`storage.md`、`protocol.md`、`isolation-baseline.md` 第 7 節。
- `docs/reports/m1-step1.md`、`m1-step1.5.md`、`m1-step2.md`：delos client API、JSON-RPC method、motu 行為。
- tag `archive/v0` 的 `src/herald/telegram.ts` 只當參考：Bot API 的 long polling、429 的 `retry_after`、4096 字上限等實測細節。結構照本計畫重寫。

## 分兩步實作

| 步驟 | 範圍 | 完成條件 |
|---|---|---|
| 1. delos 與 contract | 第 1、2、3 節 | 用 delos client 與假的 Telegram 入口（測試裡直接走 WebSocket）驗證角色、配對、綁定、來源推送；三項檢查通過 |
| 2. Telegram 入口 | 第 4 節，加上第 6、7 節的整合測試與手動驗收 | 驗收情境 1 到 5 用假的 Bot API 與假的 Claude SDK 跑通；三項檢查通過 |

第 2 步在第 1 步 review 通過後才開始。

## 範圍

### 1. contract（`packages/contract`）

| 變更 | 內容 | 相容性 |
|---|---|---|
| 角色 | `RoleSchema` 加入 `telegram` | 舊 token 不受影響 |
| 操作者 | client 的 request 可以帶選填的 `actor: { channel: "telegram", account: <Telegram user ID 字串> }`。只有 `telegram` 角色會被要求帶，其他角色帶了一律拒絕 | 既有 request 不帶時行為不變 |
| 配對 | 新增 `pairing.create`（`cli` 才能用，參數 `channel`、`bot`，回傳配對碼與到期時間）、`pairing.redeem`（`telegram` 才能用，參數 `code`，帳號取自 `actor`，bot 取自 token 名稱）、`pairing.revoke`（`cli` 才能用，參數 `channel`、`bot`、選填 `account`） | 新增 method |
| 來源 | `Work` 加上 `origin`（派工的 token 名稱與角色）；`events.subscribe` 加上選填 `origin: "self"`，只推送這個連線的 token 派出的工作 | 舊工作 `origin` 為空，不會被 `origin: "self"` 推送 |

### 2. delos（`packages/delos`）

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `logic/routing.ts`（擴充） | 角色權限表照 `entry.md` 第 1.3 節：`telegram` 可以查詢、派工、傳話、回答需求決策、核准（核准限按鈕，由入口保證）；沒有綁定的 `actor` 只能呼叫 `pairing.redeem`。配對碼是否有效、是否過期的判斷 |
| control | `control/delos.ts`（擴充） | 每個 `telegram` 角色的 request 先查綁定；派工時記錄 `origin`；`events.subscribe` 的 `origin: "self"` 篩選；配對的產生、兌換、撤銷 |
| store | `store/schema.ts`、`store/store.ts`、新的 migration | 新增 `pairing_codes`（只存配對碼雜湊、bot、到期時間、是否已用）、`identity_bindings`（channel、bot、account、建立時間）；`works` 加 `origin` 欄位。migration 由 `drizzle-kit` 產生 |
| io | `io/server.ts`、`io/credentials.ts` | `token issue --role telegram --name <bot 名稱>`；把 token 名稱交給控制層判斷 `origin` 與配對的 bot |

- 配對碼：32 位元以上亂數，顯示為好輸入的格式（例如 4 組 4 碼），只存雜湊，10 分鐘有效，只能用一次，綁定到指定的 bot。兌換失敗不回傳原因細節，只回傳失敗。
- 綁定以（bot、account）為單位：同一個 Telegram 帳號在不同 bot 要各自配對。
- 撤銷綁定後，該帳號之後的 request 一律拒絕。

### 3. CLI（`apps/cli`）

- `cyc pair telegram --bot <名稱>`：印出配對碼與到期時間。
- `cyc unpair telegram --bot <名稱> [--account <id>]`。
- 只依賴 `@cyclades/delos/client`。

### 4. Telegram 入口（`apps/telegram`，新增）

一個行程對應一隻 bot；多隻 bot 就跑多個行程，各自有設定檔、bot token 檔、delos token 與資料目錄。

| 層 | 檔案（建議） | 職責 |
|---|---|---|
| io | `io/bot-api.ts` | 用 `fetch` 呼叫 Bot API（`getUpdates` long polling、`sendMessage`、`editMessageReplyMarkup`、`answerCallbackQuery`）。429 依 `retry_after` 重試一次；逾時用 `AbortSignal`。**bot token 只出現在這個檔案，錯誤訊息與 log 不能含 URL 或 token** |
| io | `io/updates.ts` | 用 zod 驗證 update；只接受私人聊天（`chat.type` 為 `private` 且 `chat.id` 等於 `from.id`）；轉成內部的「指令」「回覆」「按鈕」三種輸入 |
| io | `io/config.ts` | 設定檔：delos 位址、delos token 檔、bot token 檔、bot 名稱、資料目錄。bot token 檔權限要是 `0600`，否則拒絕啟動 |
| control | `control/telegram.ts` | 指令處理、把事件轉成訊息、把回覆與按鈕轉成 `work.answerDecision`、`work.answerApproval`；每個 request 帶 `actor`。對外送訊息用控制層定義的介面，由 io 實作 |
| logic | `logic/commands.ts` | 解析指令文字（純函式） |
| logic | `logic/messages.ts` | 組訊息版面：原題、選項、動作描述由程式產生；agent 寫的文字放在次要位置並標明來源；超過 4096 字時截斷並提示用 `/show` 或 `cyc show` 看完整內容。中性用語，不加人格或稱呼 |
| logic | `logic/callback.ts` | `callback_data` 的短代碼格式與解析（64 bytes 以內） |
| store | `store/schema.ts`、`store/store.ts`、migration | SQLite 加 Drizzle：已送出的訊息與題目的對應（chat、message ID、workId、題目種類與 ID、選項），以及事件訂閱的最後 `seq`。重啟後按鈕與回覆仍有效、事件不漏不重 |

指令（里程碑 2 不做對話 agent，一般訊息回覆可用指令清單）：

| 指令 | 對應 |
|---|---|
| `/pair <配對碼>` | `pairing.redeem` |
| `/new [--web] <repo> <prompt>` | `work.start`（不用 `/start`，那是 Telegram 開啟 bot 時預設送出的指令） |
| `/works` | `works.list`，等你回答的標出來 |
| `/show <work 短 ID>` | `events.list` 的摘要（最後幾筆，有上限） |
| `/send <work 短 ID> <文字>` | `work.send` |
| `/stop <work 短 ID>` | `work.stop` |
| `/machines` | `machines.list` |
| `/help` | 指令清單 |

互動：

- 啟動時用 `events.subscribe` 加 `origin: "self"`，從上次的 `seq` 接續。
- 需求決策：訊息附選項按鈕；也可以用「回覆」那則訊息作答。
- 動作核准：只有「允許／拒絕／停止」三個按鈕，不接受打字。
- 按鈕被處理後移除；delos 回 `alreadyAnswered` 時告知已有人回答。
- 不是綁定帳號的訊息：除了 `/pair` 一律不處理，只回一句固定的拒絕訊息。

### 5. 依賴與資料位置

| 資料 | 存在哪裡 |
|---|---|
| bot token | Telegram 入口所在機器的 token 檔（`0600`），不進 delos，不進任何 agent 的環境變數 |
| Telegram 入口的 delos token | 同上，另一個檔案 |
| 配對碼、綁定 | delos SQLite（配對碼只存雜湊） |
| 訊息與題目的對應、事件游標 | Telegram 入口自己的 SQLite（資料目錄由設定檔指定） |
| Telegram 的 message ID、chat ID | 只在 Telegram 入口，不進 delos 與 contract（設計底線第 3 條） |

新增依賴：無。Bot API 用 `fetch`；Telegram 入口的儲存層沿用 `drizzle-orm@0.45.4`、`drizzle-kit@0.31.11`（已在 repo 內）。

## 邊界檢查

- 依賴方向測試加入 `apps/telegram`：只能 import `@cyclades/delos/client` 與 `@cyclades/contract`；Drizzle 只在它的 `store/`；bot token 相關的 `fetch` 只在 `io/bot-api.ts`。
- 邊界驗證點：Telegram update（`io/updates.ts` 的 zod schema）、設定檔、delos 回應（client 已驗證）、儲存層讀出的 JSON 欄位（選項）、`callback_data`（`logic/callback.ts` 解析失敗就忽略）。

## 測試

- logic：指令解析、訊息版面（截斷、標明來源、去掉控制字元）、`callback_data` 格式、角色權限表、配對碼有效期。
- store：delos 的配對與綁定、`origin`；Telegram 入口的訊息對應與游標，對 `:memory:` SQLite。
- 整合：假的 Bot API（本機 `Bun.serve`）、真的 delos、motu 與假的 Claude SDK，走完驗收情境 1 到 5。另外涵蓋：未綁定帳號被拒、群組訊息被忽略、配對碼過期或重複使用、撤銷綁定、`alreadyAnswered`、429 重試、Telegram 入口重啟後按鈕仍有效、事件不漏不重、錯誤 log 不含 bot token。

## 手動驗收（交給使用者）

報告寫出步驟：在 BotFather 建一隻 bot、把 token 寫進 repo 外的檔案、發 telegram token、啟動四個行程、配對、在手機上走完驗收情境 2。實作者不碰真的 bot token，也不連 Telegram，真機驗收由使用者執行。

## 不做

- 對話 agent、kybernetes。
- 單一行程同時服務多隻 bot（多隻 bot 跑多個行程）。
- 不可逆核准的第二道確認。
- Orca 入口、跨網路部署與 TLS、事件的 30 天清理。

## 限制

- 不讀、不印、不改使用者的 `~/.config/cyclades/` 與任何真實 token；測試只用暫存目錄。
- 不連 Telegram 或任何遠端服務；不新增依賴。
- 不 commit、不 push。偏離本計畫或決策時，先停下來問。

## 交付

- 程式與測試；`docs/reports/m2-step1.md`、`docs/reports/m2-step2.md`：完成項目、設計決策、偏離與理由、實際跑過的測試、沒測到的部分、已知風險、手動驗收步驟。
- README 補上 Telegram 入口的啟動方式。
