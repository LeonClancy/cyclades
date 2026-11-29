# 開發計畫：里程碑 4，聊天 Session、Telegram 私聊／群聊與 Archon

狀態：實作完成，待真機驗收（2026-11-29）

## 目標與驗收情境

在 Telegram 私訊與白名單群組內直接用自然語言跟 Claude、Codex、Gemini 聊天，支援隨時透過指令切換供應商、模型、effort 與開啟新 session（跨廠家切換保留對話脈絡）；本人私訊預設啟用 Archon，可直接用自然語言查詢機器與工作、派發開發 Work、傳話或停止，同時守住憑證與核准安全邊界。

驗收情境：

1. **私訊聊天與切換**：在 Telegram 私訊 bot 直接打字聊天，收到回覆；依序送出 `/provider codex`、`/model ...`、`/effort low`、繼續對話確認前情脈絡有帶過去（跨廠家 handoff）；送出 `/new` 後對話重新開始。
2. **私訊 Archon**：在 Telegram 私訊說「現在有哪些機器跟 repo？幫我用 Claude 查一下 cyclades 的 README」，Archon 透過 Delos 控制工具查詢並派出一件開發 Work，該 Work 的提問、核准按鈕與完成通知直接推回這則私訊。
3. **Archon 權限硬擋**：嘗試誘導 Archon 代替核准不可逆動作、修改群組白名單或存取本機檔案／shell；本機無檔案與 shell 工具，且 delos 以 `archon` 角色拒絕所有核准與管理請求。
4. **群組白名單與閒聊**：透過 `cyc group add`（或 M5 Web Admin）將群組加入白名單（預設 `mention`）。未列白名單的群組訊息一律忽略；白名單群組裡其他人 `@bot` 或回覆 bot 訊息可正常閒聊，但無法使用 `/provider`、`/model`、`/effort`、`/new`、`/work`、`/stop`，也不掛 Archon 控制工具。
5. **手動派工並存**：在私訊使用 `/work [--agent ...] [--model ...] [--effort ...] [--web] <repo> <prompt>` 仍可直接精準派發開發工作，舊有按鈕核准與回覆決策功能不退化。

## 實作前必讀

- `AGENTS.md`、`.agents/skills/cyclades-architecture/SKILL.md`、`.agents/skills/cyclades-implementation/SKILL.md`（實作照 `cyclades-implementation` skill）。
- `docs/decisions/entry.md`、`docs/decisions/packages.md`、`docs/decisions/layers.md`、`docs/decisions/storage.md`、`docs/decisions/protocol.md`、`docs/decisions/execution-contract.md`、`docs/decisions/isolation-baseline.md`。
- `docs/plans/m2-telegram.md`、`docs/plans/m3-multi-sdk.md`。

## 分三步實作

| 步驟 | 範圍 | 完成條件 |
|---|---|---|
| 1. contract 與 delos：Chat Session、群組白名單、直接綁定與 Archon 角色 | 第 1、2 節 | 契約、SQLite migration、路由權限表、中立對話史交接、群組與直接綁定、Archon 代理執行全過單元與整合測試；三項檢查通過 |
| 2. motu：聊天執行模式與 Archon 本機 loopback MCP | 第 3 節 | 三家 adapter 支援無 repo／零本機工具的 `chat` 與 `archon` 模式，並透過本機 loopback MCP 走 `motu.archonCall` 調度 delos；假 SDK 與假子程序測試全過；三項檢查通過 |
| 3. Telegram 私聊／群聊與 CLI 管理指令 | 第 4、5 節 | Telegram 支援私訊 Archon 聊天、白名單群組閒聊、`/provider` `/model` `/effort` `/new` `/session` `/work`；CLI 補齊 `bind`、`bindings`、`groups`、`group add/remove`；假 Bot API 與真實 delos／motu 走完驗收情境 1 到 5；三項檢查通過 |

每一步都在前一步 review 通過後才開始，確保單一 diff 可完整檢視。

## 範圍

### 1. contract（`packages/contract`）

可依賴：無（純 zod schema、型別與純函式，無 I/O、不 import SDK）。

| 變更 | 內容 | 相容性 |
|---|---|---|
| 新 ID 與型別 | `SessionIdSchema`（uuid brand）、`ChatTurnIdSchema`（uuid brand）、`TelegramChatIdSchema`（`/^-?[1-9][0-9]{0,18}$/` brand，支援負數群組 ID）、`ChatModeSchema`（`chat \| archon`）、`GroupTriggerSchema`（`mention \| always`） | 新增型別 |
| 角色擴充 | `RoleSchema` 加入 `"archon"`（僅供 delos 內部驗證 `motu.archonCall` 權限，不對外簽發長期 token） | 既有 token 不受影響 |
| 群組與綁定 | `IdentityBindingSchema`（`channel`、`bot`、`account`、`createdAt`）；`TelegramGroupSchema`（`channel`、`bot`、`chatId`、`title`、`trigger`、`defaultAgent`、`defaultModel`、`defaultEffort`、`machine`） | 新增 schema |
| 聊天 Session 與訊息 | `ChatScopeSchema`（`channel`、`bot`、`chatId`、`kind: "private" \| "group"`）；`ChatSessionSchema`（`id`、`scope`、`agent`、`model`、`effort`、`machineId`、`mode`、`active`、`updatedAt`）；`ChatMessageSchema`（`id`、`sessionId`、`role: "user" \| "assistant"`、`speaker`、`text`、`agent`、`createdAt`） | 新增 schema |
| client methods | `chat.send`（`scope`、`text`、`speaker`）、`chat.switch`（`scope`、`agent?`、`model?`、`effort?`、`machine?`）、`chat.new`（`scope`）、`chat.status`（`scope`）、`chat.list`、`chat.history`（`sessionId`、`limit?`）、`binding.create`（`channel`、`bot`、`account`）、`binding.list`、`group.upsert`、`group.remove`、`group.list` | 新增 method，舊 client 呼叫不變 |
| motu 聊天指令與回報 | `exec.chat`（`sessionId`、`turnId`、`agent`、`model?`、`effort?`、`mode`、`text`、`handoff?: { role, speaker?, text }[]`、`resetNativeSession: boolean`）；`exec.chatStop`（`sessionId`）；`motu.chatReport`（`sessionId`、`turnId`、`event: completed(reply) \| failed(reason)`）；`motu.archonCall`（`sessionId`、`turnId`、`command`: 僅限 `machines \| works \| status \| start \| send \| stop \| events`） | 新增 JSON-RPC method，既有 `exec.*` 與 `motu.report` 行為不變 |
| 事件推送 | `events.subscribe` 或新增 `chat.reply` 推送事件（聊天回覆附帶 `sessionId`、`scope`、`turnId`、`text` 或 `error`，依來源 bot 推回入口） | 向後相容，舊訂閱者只收既有 `Work` 事件，新增訂閱選項或獨立欄位不破壞既有解析 |

公開 API：由 `packages/contract/src/main.ts` 匯出所有新增 schema、型別與 `ClientMethods` 項目。

### 2. delos（`packages/delos`）

可依賴：`@cyclades/contract`（儲存層加 Drizzle）。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/routing.ts`（擴充） | 角色權限表加入 `archon`（允許 `machines`、`works`、`status`、`start`、`send`、`stop`、`events`；嚴格拒絕 `answerDecision`、`answerApproval`、配對、綁定、群組與聊天控制）；`cli` 允許 `binding.create`/`binding.list`/`group.*`/`chat.list`/`chat.history`；`telegram` 允許 `chat.send`/`chat.switch`/`chat.new`/`chat.status`/`group.list` |
| logic | `src/logic/chat.ts`（新增） | 純函式：判斷是否需要跨廠家或切機 handoff（`resetNativeSession`）、依字元上限（預設 16 KB）與最近筆數（預設 30 則）裁剪中立對話史、組裝群組發言者前綴、選擇聊天目標機器（依支援該 `agent`/`model`/`effort` 的在線機器，不要求 `repo`） |
| store | `src/store/schema.ts`、`src/store/store.ts`、新 migration | 新增 `telegram_groups`、`chat_sessions`、`chat_messages` 三張表；`binding.create`、`binding.list` 操作既有 `identity_bindings`。migration 由 `drizzle-kit` 產生並測從 M3 資料庫升級 |
| control | `src/control/delos.ts`（擴充） | 管理聊天 session 建立、單一 session 串行防併發（同 session 前一回合未完時排隊或回覆忙碌）、`chat.send` 權限分流（私訊須為已綁定本人 → `mode: "archon"`；群組須在 `telegram_groups` 白名單內 → `mode: "chat"`，不要求發言者本人綁定）；`chat.switch` 與 `chat.new` 僅限已綁定本人；處理 `motu.archonCall`（先驗證該 `sessionId` 確為執行中的 `archon` 模式，再以 `role: "archon"` 執行指令，若為 `work.start` 則將新 Work 的 `origin` 設為原私訊來源 `{ role: "telegram", name: session.scope.bot }`） |
| io | `src/io/server.ts`、`src/io/client.ts`、`src/io/wire.ts` | 接線新增 JSON-RPC method 與聊天回覆通知 |

### 3. motu：聊天模式與 Archon Loopback MCP（`packages/motu`）

可依賴：`@cyclades/contract`；各家 SDK 僅允許出現在 `src/io/adapters/<vendor>/`。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/chat.ts`（新增） | 純函式：產生 `chat` 與 `archon` 模式的 system prompt（中性用語、明確告知無本機檔案／shell 權限；`archon` 模式說明可用 `cyclades_*` 工具與不可代替核准規則）、組裝 handoff 歷史文字、遮蔽回覆內容中的秘密與控制字元 |
| control | `src/control/ports.ts`、`src/control/motu.ts`（擴充） | 新增 `ChatSession` port 與 `exec.chat` / `exec.chatStop` 流程：每個聊天 session 使用獨立空暫存目錄（不開 git worktree、不讀任何 repo、不執行 git push）；當 `mode === "archon"` 時，由控制層注入 `archonCall(command)` callback 給本機 Archon MCP server，轉發 `motu.archonCall` 至 delos；`mode === "chat"` 時不啟動 Archon MCP；確保關閉與中斷時回收所有聊天子程序與 loopback HTTP server |
| io | `src/io/archon-mcp.ts`（新增） | 用 `Bun.serve` 綁定 `127.0.0.1:0` 的極薄 MCP JSON-RPC 2.0 server（實作 `initialize`、`notifications/initialized`、`tools/list`、`tools/call`），每個 Archon session 持有一組隨機一次性 bearer header（只對本機 loopback 生效，絕不記錄到 log，也完全不含任何 delos token）。提供 6 個工具：`cyclades_list_machines`、`cyclades_list_works`、`cyclades_show_work`、`cyclades_start_work`、`cyclades_send_work`、`cyclades_stop_work`。所有工具參數經 zod 驗證後交給控制層 `archonCall` |
| io | `src/io/adapters/claude/session.ts`（擴充） | 支援 `createClaudeChatSession`：空暫存目錄、`tools: []`、`disallowedTools` 關閉全部檔案／shell／web 工具；`mode === "archon"` 時透過 `mcpServers` 只掛上該次 loopback Archon MCP 並僅允許 `mcp__cyclades__*`；`mode === "chat"` 時 `mcpServers: {}`；同廠家延續原生 `sessionId`，`resetNativeSession` 時重開並帶入 handoff 歷史 |
| io | `src/io/adapters/codex/session.ts`（擴充） | 支援 `createCodexChatSession`：空暫存目錄、唯讀受限權限、關閉 shell／寫檔／網路工具；`mode === "archon"` 時在 `thread/start` 只開放該次 loopback Archon MCP（僅連 `127.0.0.1` 指定埠）；`mode === "chat"` 時維持 `mcp_servers` 全關 |
| io | `src/io/adapters/gemini/session.ts`（擴充） | 支援 `createGeminiChatSession`：空暫存目錄、`--sandbox`、拒絕一切檔案／shell 工具；`mode === "archon"` 時透過 `session/new` 的 `mcpServers` 掛入該次 loopback Archon MCP；`mode === "chat"` 時 `mcpServers: []` |

資料與憑證位置：
- 中立對話紀錄與群組白名單存在 delos SQLite。
- 各家原生聊天 session ID 僅存在 motu 記憶體（重啟後自動由 delos 中立對話史 handoff 重建，不遺失脈絡）。
- Archon 完全碰不到 delos token、bot token、repo 檔案與本機憑證。

### 4. Telegram 入口（`apps/telegram`）

可依賴：`@cyclades/delos/client`、`@cyclades/contract`、`zod`（儲存層加 Drizzle）。

| 層 | 檔案 | 職責 |
|---|---|---|
| io | `src/io/bot-api.ts`（擴充） | 新增 `getMe()`（啟動時取得 bot username 與 bot user ID，用於群組 `@bot` 提及與回覆 bot 判斷）；`sendMessage` 支援群組負數 chat ID 與 `reply_to_message_id` |
| io | `src/io/updates.ts`（擴充） | 用 zod 驗證 `private`、`group`、`supergroup` 聊天更新（忽略 `channel`）；解析 `chatId`、`chatKind`、`from.id`、發言者顯示名（經清理截斷）、是否 `@bot` 提及、是否回覆 bot 訊息 |
| logic | `src/logic/commands.ts`（擴充） | `/new` 改為開啟新聊天 session；派開發工作改為 `/work [--agent ...] [--model ...] [--effort ...] [--web] <repo> <prompt>`；新增 `/provider <claude\|codex\|gemini>`、`/model <name\|default>`、`/effort <off\|low\|medium\|high\|default>`、`/session`；一般非指令文字轉為 `{ type: "chat", text }`（不再一律回 `/help`） |
| logic | `src/logic/messages.ts`（擴充） | 更新 `/help` 清單、新增 session 狀態與切換結果排版、聊天回覆截斷保護（4096 字上限） |
| control | `src/control/telegram.ts`（擴充） | 私訊一般文字優先檢查是否回覆進行中決策題，否則送 `chat.send`（`kind: "private"`）；群組訊息先對照 delos 群組白名單（可快取並定時或事件更新，實際權限一律由 delos 驗證），符合 `mention`（`@bot` 或回覆 bot）或 `always` 時送 `chat.send`（`kind: "group"`）；群組內的控制指令（`/provider`、`/model`、`/effort`、`/new`、`/work`、`/stop`、`/works`、`/show`、`/machines`）一律帶 `actor` 由 delos 驗證本人身分；開發 Work 的核准按鈕維持只送本人私訊 |

### 5. CLI 補充（`apps/cli`）

可依賴：`@cyclades/delos/client`、`@cyclades/contract`（type only）。

- `cyc bind telegram --bot <名稱> --account <數字 ID>` 與 `cyc bindings`：直接新增與查看 Telegram 本人帳號綁定（與配對碼並存）。
- `cyc groups`、`cyc group add telegram --bot <名稱> --chat <群組 ID> [--title <名稱>] [--trigger mention|always] [--agent ...] [--model ...] [--effort ...]`、`cyc group remove telegram --bot <名稱> --chat <群組 ID>`。

## 邊界檢查

- 依賴方向掃描測試（`test/dependency-direction.test.ts`）確認：
  - `packages/motu/src/io/archon-mcp.ts` 屬於 `io/`，不可 import `logic/` 或 `adapters/*`，僅由 `main.ts` 或控制層介面組裝。
  - `packages/motu/src/logic/chat.ts` 與 `packages/delos/src/logic/chat.ts` 維持純函式，無任何 I/O 與外部 SDK import。
  - `apps/telegram` 維持只能透過 `io/bot-api.ts` 呼叫 `fetch`，且不能 import `delos` 內部或 `motu`。
- 邊界驗證點：
  - `contract`：`TelegramChatIdSchema`、`ChatScopeSchema`、`TelegramGroupSchema`、`ChatSessionSchema`、`motu.archonCall` 白名單指令。
  - `delos`：SQLite 讀出的 session 與 group 資料、`motu.archonCall` 確認目標 session 為 `archon` 模式且指令在白名單內。
  - `motu`：Archon MCP 收到的所有 JSON-RPC 請求與工具參數經 zod 嚴格驗證；驗證一次性 loopback bearer header。
  - `apps/telegram`：群組 update、負數 chatId、`@bot` 提及解析。

## 測試

- **logic**：
  - `delos/logic/routing.ts`：`archon` 角色權限表（允許查詢／派工／停止，拒絕核准／決策／配對／群組管理）。
  - `delos/logic/chat.ts`：跨廠家切換 handoff 判定、歷史截斷上限、群組發言者標記、無 repo 目標機器挑選。
  - `apps/telegram/logic/commands.ts`：`/work`、`/new`、`/provider`、`/model`、`/effort`、`/session` 與一般文字辨識。
- **store**：
  - `delos/store`（`:memory:` SQLite）：`telegram_groups`、`chat_sessions`、`chat_messages` CRUD、從 M3 資料庫升級 migration。
- **io 與控制層整合**：
  - `motu`：Archon loopback MCP 驗證（無效 header 拒絕、非法工具或核准呼叫拒絕、`cyclades_start_work` 成功經 `motu.archonCall` 派工並繼承原 Telegram bot 來源）；三家假 adapter 驗證 `chat` 模式零工具與跨廠家 handoff。
  - `apps/telegram`（假 Bot API + 真 delos + 真 motu + 假三家 adapter）：跑完驗收情境 1 到 5，涵蓋未白名單群組忽略、群組 `mention` vs `always`、群組非本人下 `/provider` 或 `/work` 被拒、私訊 Archon 派工後核准按鈕送回本人私訊。

## 不做

- Web Admin（留待 M5）。
- 獨立 MCP 工具箱 `cyclades-tools`（讀 YT、瀏覽社群等自製工具，留待 M6）。
- 長對話背景 LLM 自動摘要壓縮（M4 先用最近 N 則加字元上限裁剪）。
- 群組內多成員個別額度統計、人格載入。

## 限制

- 不新增第三方依賴（MCP loopback server 用 `Bun.serve` 與 zod 直接實作）。
- 不讀、不印、不改真實憑證與 bot token；所有自動化測試使用暫存目錄與假 SDK／假 Bot API。
- 實作完成每步均須通過 `bun check`、`bunx biome check`、`bun test`、`git diff --check`，未經使用者確認不 commit、不 push。

## 交付

- 分三步交付程式與測試，每步各自通過完整檢查與 review。
- 更新 `README.md` 補上 Telegram 私聊、群聊白名單、切換指令與 Archon 使用說明。
