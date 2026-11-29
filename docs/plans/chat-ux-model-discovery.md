# 開發計畫：Telegram 聊天體驗、自動模型探測與進階選項（`typing`、Model Catalog、`/fast`）

狀態：實作完成，待實機驗收（2026-11-29）

## 目標與驗收情境

完善 Telegram 聊天與 Web Admin 的日常操作體驗，消除「等待回覆沒有狀態提示」與「必須手打不確定的模型名稱／effort」兩個痛點，並解鎖三家供應商（含 `agy` 1.5.20）的動態模型與思考深度切換及 `/fast` 快速模式。

驗收情境：

1. **Telegram 處理中狀態（`typing...`）**：在私訊或白名單群組送出聊天訊息後，bot 立刻顯示「正在輸入…」並每 4 秒續送 `sendChatAction(typing)`，直到回覆或錯誤送達、連線中斷或安全逾時時立即停止，不會殘留背景 timer。
2. **三家自動探測模型、Effort 與 Fast 能力**：`motu` 啟動時並行向啟用的供應商探測可用模型與支援的 effort 等級與 fast 支援，並隨 `Machine.capabilities` 註冊到 `delos`：
   - Claude：透過 `claude-agent-sdk` 的 `supportedModels()` 取得模型清單、`supportedEffortLevels`、`supportsThinkingOff`、`supportsFastMode`。
   - Codex：透過 `codex app-server` 的 `model/list` 取得非隱藏模型、`supportedReasoningEfforts`、`isDefault`、`additionalSpeedTiers`／`serviceTiers`。
   - Gemini：透過 `agy acp` 的 `session/new` 解析 `configOptions`（`model`、`thought_level`）與 `models.availableModels`，並實際支援執行期 `session/set_config_option` 切換模型與思考深度。
   - 單家探測逾時或尚未登入時優雅降級，不阻斷 `motu` 啟動或其他供應商註冊。
3. **Telegram 互動式切換選單與 `/fast`**：
   - `/provider`、`/model`、`/effort`、`/fast` 不帶參數時回傳 inline 按鈕選單，只顯示目前機器與模型實際支援的項目並標記預設與使用中狀態；點按鈕直接生效並清除按鈕。
   - 原本帶參數的文字指令（`/provider <agent>`、`/model <name|default>`、`/effort <level|default>`、`/fast <on|off|default>`）維持相容。
   - 群組內只有已綁定本人可操作選單按鈕，未綁定成員點按鈕回「此帳號未綁定。」且不變更狀態。
   - `/session` 顯示 `Agent`、`Model`、`Effort`、`Fast`；`/fast` 加入啟動自動註冊的 Telegram 指令清單。
4. **Web Admin 動態選單連動**：
   - Sessions 詳情、Works 派工、Telegram 群組白名單表單的 `Model` 與 `Effort` 欄位改為依選定 `Agent` 從上線機器的 `modelCatalog` 動態產生下拉選單；Sessions 與群組表單新增 `Fast` 開關（不支援的模型自動停用並標示原因）。
   - 總覽頁顯示各供應商探測到的模型數量與清單；對話解析區塊若有開啟 `fast` 則一併標示。
5. **簡潔聊天搜尋節奏**：聊天模式開啟網路工具時，系統指令提示一般資訊查詢以 1 次搜尋取得重點後直接回覆，避免反覆改寫關鍵字多輪重搜。

## 實作前必讀

- `AGENTS.md`、`.agents/skills/cyclades-architecture/SKILL.md`、`.agents/skills/cyclades-implementation/SKILL.md`
- `docs/decisions/packages.md`、`docs/decisions/layers.md`、`docs/decisions/protocol.md`、`docs/decisions/storage.md`、`docs/decisions/entry.md`
- `docs/plans/m4-chat-archon-telegram.md`、`docs/plans/m5-web-admin.md`

## 分三步實作

| 步驟 | 範圍 | 完成條件 |
|---|---|---|
| 1. contract 與 delos：ModelCatalog、Effort 擴充、`fast` 欄位與路由驗證 | 第 1、2 節 | 擴充 `EffortSchema`、`ModelOptionSchema`、`CapabilitySchema.modelCatalog`、`ChatSession.fast`、`TelegramGroup.defaultFast`、`ChatTrace.fast`；產生 SQLite migration `0006_chat_fast.sql`（含舊版升級測試）；路由驗證模型／effort／fast 相容性；`bun check`、`bunx biome check`、`bun test`、`git diff --check` 全過 |
| 2. motu：三家能力自動探測、Gemini 模型／Effort 切換、`fast` 執行期套用 | 第 3 節 | 實作 Claude／Codex／Gemini 啟動並行探測（含逾時與失敗降級）、Claude `fastMode`、Codex `serviceTier: "fast"`、Gemini `session/set_config_option`、聊天簡潔搜尋提示；補齊假 CLI／SDK 單元與整合測試；全套檢查與測試通過 |
| 3. apps/telegram 與 apps/web：`typing` 狀態、互動按鈕選單與動態下拉選單 | 第 4、5 節 | 實作 Telegram `sendChatAction(typing)` 續送與清理、`/provider`／`/model`／`/effort`／`/fast` inline 按鈕與權限檢查、Web Admin 動態 Model／Effort／Fast 表單連動與總覽顯示；依賴方向、XSS 檢查與全套測試通過 |

每一步都在前一步 review 通過後才開始。

## 範圍

### 1. contract（`packages/contract`）

可依賴：`zod`。

| 變更 | 內容 | 相容性 |
|---|---|---|
| `EffortSchema` 擴充 | `z.enum(["off", "low", "medium", "high", "xhigh", "max", "ultra"])` | 向後相容既有四階 |
| `ModelOptionSchema` | `z.strictObject({ id: ModelNameSchema, name: z.string().min(1).max(128), description: z.string().min(1).max(256).optional(), isDefault: z.boolean().optional(), efforts: z.array(EffortSchema).max(10).default([]), supportsFast: z.boolean().optional() })` | 新增型別，由 `main.ts` 匯出 |
| `CapabilitySchema` 擴充 | 新增 `modelCatalog: z.array(ModelOptionSchema).max(100).optional()`、`fast: z.boolean().optional()` | 保留原有 `models`、`effort` 欄位相容 |
| 聊天與群組 `fast` 欄位 | `ChatSessionSchema` 新增 `fast: z.boolean().default(false)`；`TelegramGroupSchema` 新增 `defaultFast: z.boolean().default(false)`；`chatSwitch` 新增 `fast: z.boolean().optional()`；`upsertGroup` 新增 `defaultFast: z.boolean().optional()`；`ChatExecuteSchema` 與 `ChatTraceSchema` 新增 `fast: z.boolean().optional()` | 舊資料預設 `false` |

### 2. delos（`packages/delos`）

可依賴：`@cyclades/contract`（儲存層加 Drizzle）。

| 層 | 檔案 | 職責 |
|---|---|---|
| store | `src/store/schema.ts`、`src/store/store.ts`、`0006_chat_fast.sql` | `chat_sessions` 新增 `fast integer DEFAULT 0 NOT NULL`、`telegram_groups` 新增 `default_fast integer DEFAULT 0 NOT NULL`（使用 `bun --cwd packages/delos run generate -- --name chat_fast` 產生）；讀寫 `fast`／`defaultFast`，並於 `store.test.ts` 驗證從既有資料庫升級 |
| logic | `src/logic/routing.ts`、`src/logic/chat.ts` | `agentTarget` 支援依 `modelCatalog` 驗證 `model`、`effort` 與 `fast`：若 `modelCatalog` 存在，選中模型（未指定時取 `isDefault` 那筆）須支援所選 `effort`（若該模型列出非空 `efforts`）與 `fast`（`supportsFast === true`）；無 `modelCatalog` 時回退檢查原有 `models`、`effort`、`fast` 欄位 |
| control | `src/control/delos.ts` | `chatSwitch` 支援切換 `fast`（切換 `agent` 未顯式傳 `fast` 時自動重設為 `false`；切換 `model` 未顯式傳 `fast` 且新模型不支援 `fast` 時自動重設為 `false`；顯式傳 `fast: true` 但模型不支援時回 `invalid`）；`chatSend` 傳遞 `fast` 給 `motu`；`upsertGroup`／`newChatSession` 串接 `defaultFast` |

### 3. motu（`packages/motu`）

可依賴：`@cyclades/contract`、`zod` 與既有三家 SDK。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/chat.ts`、`src/logic/isolation.ts` | `chatInstructions` 在 `allowWeb: true` 時補上簡潔查詢原則（一般查詢以 1 次網路搜尋取得重點後直接回覆，不要反覆改寫關鍵字多輪查證）；`codexEffort` 與 `claudeEffortOptions` 支援擴充後的 `Effort` 值（Claude `off` 用 disabled thinking，其餘透傳 `effort`；Codex `off` 轉 `"none"`，其餘透傳） |
| control | `src/control/ports.ts`、`src/control/chat.ts` | `ChatTurn` 新增 `fast?: boolean`；`createMotuChats` 傳遞 `fast` 並寫入 `trace.fast`（僅於開啟或顯式設定時保留） |
| io（探測與執行） | `src/io/adapters/claude/session.ts` | 新增 `probeClaudeCapabilities(settings)` 呼叫 `supportedModels()`（含逾時與失敗降級）；`createClaudeChatSession` 支援 `fast`（啟動 `settings.fastMode` + 熱切換 `applyFlagSettings({ fastMode })`）與完整 effort 等級 |
| io（探測與執行） | `src/io/adapters/codex/session.ts` | 新增 `probeCodexCapabilities(settings)` 透過 `codex app-server` `model/list` 取得非隱藏模型、efforts 與 `supportsFast`（`additionalSpeedTiers` 含 `"fast"` 或 `serviceTiers` 含 `"priority"`）；`createCodexChatSession` 於 `turn/start` 傳入 `serviceTier: turn.fast ? "fast" : null` |
| io（探測與執行） | `src/io/adapters/gemini/session.ts` | 新增 `probeGeminiCapabilities(settings)` 透過 `agy acp` `session/new` 解析 `configOptions`（`model`、`thought_level`）與 `models.availableModels` 對應每模型的 `efforts`（務必清理暫存目錄）；`createGeminiChatSession` 透過 `session/set_config_option` 支援執行期切換 `model` 與 `thought_level`，並於 `ChatRunResult` 回報實際 `model` |
| main | `src/main.ts` | 啟動註冊前並行探測所有啟用的 provider（每家獨立 10 秒逾時，失敗記錄 warning 並降級為靜態能力），將 `modelCatalog`、`models`、`fast` 合併進註冊能力 |

### 4. Telegram 入口（`apps/telegram`）

可依賴：`@cyclades/delos/client`、`@cyclades/contract`、`zod`、Drizzle（僅 `store/`）。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/commands.ts` | `/provider`、`/model`、`/effort`、`/fast` 無參數時解析為 `{ type: "menu", kind }`；`/fast on\|off\|default` 解析為 `{ type: "switch", fast: boolean }`；`botCommands` 補上 `fast` |
| logic | `src/logic/callback.ts` | 新增聊天設定 callback 編解碼（總長嚴格 <= 64 bytes）：切換供應商、切換模型（含 `default`）、切換 effort（含 `default`）、切換 fast（`on`/`off`）；非法格式一律 fail closed 回 `undefined` |
| logic | `src/logic/messages.ts` | `sessionSummary` 顯示 `Fast` 狀態；`help` 補上 `/fast` 與無參數開選單說明；新增純函式產生 `/provider`、`/model`、`/effort`、`/fast` 的文字與 inline keyboard（標記目前值與預設值，只列當前機器／模型支援項目） |
| control | `src/control/telegram.ts` | `BotPort` 新增 `sendTyping(chatId)`；聊天回合開始時立即送出 `typing` 並每 4 秒續送，收到對應 `turnId` 的 `chat.reply`、重連或逾時（10 分鐘）時清除；處理無參數選單指令與設定按鈕 callback（嚴格維持本人綁定權限邊界） |
| io | `src/io/bot-api.ts` | `Method` 加入 `"sendChatAction"` 並實作 `sendTyping(chatId)`（`action: "typing"`） |

### 5. Web Admin 入口（`apps/web`）

可依賴：`@cyclades/delos/client`、`@cyclades/contract`、`zod`（不新增第三方依賴）。

| 層 | 檔案 | 職責 |
|---|---|---|
| io | `src/io/index.html`、`src/io/app.js`、`src/io/app.css` | 依 `/api/machines` 線上機器的 `modelCatalog` 動態渲染 Sessions、Works、Telegram 群組表單的 `Model` 與 `Effort` 下拉選單（含「預設」選項與不支援時的退回保留）；Sessions 與群組表單補上 `Fast` 勾選框（依當前模型 `supportsFast` 自動啟用／停用）；Overview 顯示模型目錄摘要；Trace 摘要與詳細資訊顯示 `fast` 狀態；全程維持純 `textContent` 渲染，零 `innerHTML` |

## 邊界檢查與測試

- **依賴方向**：`test/dependency-direction.test.ts` 持續通過，新增探測與選單邏輯嚴格遵守四層邊界。
- **不呼叫真實外部服務**：測試一律以假 SDK、假 stdio 子程序與假 Bot API 驗證：
  - `contract` / `delos`：擴充後 `Effort`、`modelCatalog` 路由驗證、`fast` 切換與跨廠家自動重設、`0006_chat_fast.sql` 升級測試。
  - `motu`：三家能力探測成功、逾時／錯誤降級、Claude `fastMode` 熱切換、Codex `serviceTier: "fast"`、Gemini `session/set_config_option` 切換 `model` 與 `thought_level`。
  - `apps/telegram`：`sendChatAction(typing)` 在收到回覆與斷線時正確送出並停止、無參數選單按鈕與 callback 切換（含群組未綁定成員點按鈕被拒）、`/fast` 指令與 `botCommands` 同步。
  - `apps/web`：驗證 `sessions/switch` 與 `groups` 支援 `fast`/`defaultFast`、XSS 掃描維持 `ZERO_UNSAFE_DOM`。
- **不新增第三方依賴**，每步通過 `bun check`、`bunx biome check`、`bun test`、`git diff --check`，未經確認不 commit、不 push。
