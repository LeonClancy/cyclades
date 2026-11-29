# 開發計畫：里程碑 3，多廠家訂閱 SDK 與參數控制

狀態：實作完成，待本機三家驗收（2026-11-29）

## 目標與驗收情境

在單機開發環境（本機同時跑 delos、motu、CLI 與 Telegram 入口）下，透過同一套控制面與入口管理 Claude、Codex、Gemini（`agy acp`）三家訂閱制 SDK，支援派工時指定 `agent`、`model`、`effort`，並妥善處理不可暫停核准的無限等待、子程序異常中斷通知與子程序清理。

驗收情境：

1. 在 `cyc start` 與 Telegram `/new` 指定 `--agent`、`--model`、`--effort` 派工；`cyc works`、`/works`、`cyc show` 能看到該工作使用的 agent、model 與 effort。
2. 同一份 motu 同時註冊 Claude、Codex、Gemini（依機器設定檔啟用），`cyc machines` 與 `/machines` 顯示三家各自的能力宣告；派工指定未啟用或不支援的能力時，delos 直接拒絕並回報清楚錯誤。
3. 使用 Codex（`codex app-server`）完成一次含需求決策、動作核准（允許或拒絕，無限等待不主動逾時）與工作 branch push 的完整流程；等待核准期間若子程序意外結束，motu 回報 `failed`（`interrupted`）且不會留下殭屍子程序。
4. 使用 Gemini（`agy acp --sandbox`）完成一次開發工作；未信任的 repo 含 `.agents/hooks.json` 或 `.agents/mcp_config.json` 時，motu 在派發前就拒絕啟動並回報原因；回合中若 agent 寫入上述檔案，motu 立即終止並回報 `failed`。
5. 工作執行中收到 `stop` 或 motu 關閉時，三家 adapter 的子程序與暫存資源皆確實釋放。

## 實作前必讀

- `AGENTS.md`、`.agents/skills/cyclades-architecture/SKILL.md`、`.agents/skills/cyclades-implementation/SKILL.md`（實作照 `cyclades-implementation` skill）。
- `docs/decisions/execution-adapters.md`、`docs/decisions/execution-contract.md`、`docs/decisions/isolation-baseline.md`。
- `docs/decisions/packages.md`、`docs/decisions/layers.md`、`docs/decisions/storage.md`、`docs/decisions/protocol.md`、`docs/decisions/entry.md`。
- 本計畫的前一步完成後，參考該步實際變更過的契約與介面，不憑記憶推測。

## 分三步實作

| 步驟 | 範圍 | 完成條件 |
|---|---|---|
| 1. 統一契約、控制層抽象、等待中斷處理與 Claude 參數支援 | 第 1、2、3、4 節 | contract、delos、motu 控制層、Claude adapter、CLI 與 Telegram 支援 `agent`/`model`/`effort` 與不可暫停核准的無限等待及異常中斷處理；既有一切測試與新測試通過 |
| 2. Codex adapter（`codex app-server`） | 第 5 節 | 用假的 stdio JSON-RPC server 跑通 Codex 派工、決策、核准（無限等待與子程序意外中斷）、steer、stop 與子程序清理；三項檢查通過 |
| 3. Gemini adapter（`agy acp`） | 第 6 節 | 完成實作前補測後，用假的 ACP stdio server 跑通派工、`.agents/` 攔截、`.env` 防護、權限請求與子程序清理；三項檢查通過 |

每一步都在前一步 review 通過後才開始，確保每個 diff 單人看得完。

## 實作前待使用者確認

1. **Step 3 的 Gemini ACP client 依賴**：依 `docs/decisions/execution-adapters.md` 原規劃要引入 ACP TS SDK（`@agentclientprotocol/sdk`），但也可選擇在 `packages/motu/src/io/adapters/gemini/` 直接寫薄 JSON-RPC 2.0 stdio client、不新增依賴。Step 3 動工前確認採用哪一種。
2. **模型名稱驗證策略**：本計畫採「`model` 為非空字串（由各 adapter 驗證或回報錯誤），`effort` 為統一列舉（`off | low | medium | high`）」，不把各家會常變動的模型名稱寫死在 `contract` 裡。

## 範圍

### 1. contract（`packages/contract`）

可依賴：無（維持純 zod schema、型別與純函式，不做 I/O、不 import 任何 SDK）。

| 變更 | 內容 | 相容性 |
|---|---|---|
| `EffortSchema` | 新增 `z.enum(["off", "low", "medium", "high"])` | 新增型別 |
| `ModelNameSchema` | 新增 `z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/)` | 新增型別 |
| `CapabilitiesSchema` | 新增選填 `effort: z.boolean().optional()`、`models: z.array(ModelNameSchema).optional()`（供機器宣告建議或限制清單） | 向後相容，舊欄位不變 |
| `WorkProfileSchema`、`StartWorkSchema`、`ClientCommandSchema`（`work.start`） | 加入選填 `model?: ModelName`、`effort?: Effort` | 舊 client 不帶時行為不變 |
| `WorkSchema` | 加入 `model: ModelNameSchema.nullable().default(null)`、`effort: EffortSchema.nullable().default(null)` | 舊資料預設為 `null`；delos 與入口一起升級 |
| 錯誤碼 | `DomainErrorSchema` 維持現有代碼（不支援的 agent 或能力回 `invalid` 或 `unavailable`） | 不變 |

公開 API：由 `packages/contract/src/main.ts` 匯出 `EffortSchema`、`Effort`、`ModelNameSchema`、`ModelName`。

### 2. delos（`packages/delos`）

可依賴：`@cyclades/contract`（儲存層加 Drizzle）。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/routing.ts`（擴充） | 派工路由除了比對 `repo` 與 `online`，同步檢查目標機器是否宣告支援指定的 `agent`（以及當請求帶 `effort` 且機器明確宣告 `effort: false` 時拒絕） |
| control | `src/control/delos.ts`（擴充） | `work.start` 寫入並轉送 `model`、`effort`；核准等待期間若收到 `failed`（`interrupted`），關閉對應待答核准並通知來源入口 |
| store | `src/store/schema.ts`、`src/store/store.ts`、新 migration | `works` 新增可為空的 `model`、`effort` 欄位；migration 由 `drizzle-kit` 產生並測試從 M2 資料庫直接升級 |

公開 API：`@cyclades/delos/client` 不改簽名，`work.start` 接受選填 `model`、`effort`。

### 3. motu 核心抽象與子程序生命週期（`packages/motu`）

可依賴：`@cyclades/contract`；各家 SDK 僅允許出現在 `src/io/adapters/<vendor>/`。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/isolation.ts`（擴充） | 新增未信任 repo 掃描純函式（檢查 `.agents/hooks.json`、`.agents/mcp_config.json`、`.agents/plugins/`），以及 effort 到各家設定的純映射規則 |
| control | `src/control/ports.ts`、`src/control/motu.ts`（重構） | 將寫死的 `agent !== "claude"` 改為由 `main.ts` 注入 `Record<Agent, AdapterFactory>` 與各自能力宣告；針對 `pausableApproval: false` 的核准不設逾時（無限等待直到收到 `exec.answerApproval` 或 `exec.stop`），並監聽子程序異常結束以回報 `failed`（`interrupted`）；確保 `stop` 與 `AsyncDispose` 呼叫所有 session 清理 |
| io | `src/io/config.ts`（擴充） | 設定檔新增 `agents` 區段（開關各家啟用狀態、選填預設 `model` / `effort`、各家 binary 路徑與獨立設定目錄），所有設定在 IO 層以 zod 驗證 |
| io | `src/io/adapters/claude/session.ts`（擴充） | 支援傳入 `model` 與 `effort`（轉為 Claude SDK 對應選項，若不支援則記錄並拒絕或退回明確錯誤） |

### 4. CLI 與 Telegram 入口（`apps/cli`、`apps/telegram`）

可依賴：`@cyclades/delos/client`、`@cyclades/contract`。

| App | 層與檔案 | 職責 |
|---|---|---|
| `apps/cli` | `src/io/options.ts`、`src/control/cyc.ts`、`src/io/terminal.ts` | `cyc start` 新增 `--agent`、`--model`、`--effort`；`cyc works`、`cyc show`、`cyc machines` 顯示 agent、model、effort 與三家能力 |
| `apps/telegram` | `src/logic/commands.ts`、`src/logic/messages.ts`、`src/control/telegram.ts` | `/new` 支援選填旗標（例如 `/new [--agent codex] [--model ...] [--effort high] [--web] <repo> <prompt>`）；顯示工作摘要與中斷通知 |

### 5. Step 2：Codex adapter（`packages/motu/src/io/adapters/codex/`）

| 層 | 檔案 | 職責 |
|---|---|---|
| io | `src/io/adapters/codex/rpc.ts` | 啟動 `codex app-server`（stdio JSON-RPC 2.0），管理請求 ID、notification 派發、逾時與 `AbortSignal`、關閉時確保子程序終止（SIGTERM 後逾時 SIGKILL） |
| io | `src/io/adapters/codex/schema.ts` | 用 zod 驗證 `codex app-server` 送入的 notification、approval request、`turn/completed` 與 usage 事件（SDK/協定型別不外漏） |
| io | `src/io/adapters/codex/session.ts` | 實作 `Session` 介面：套用環境變數白名單、`shell_environment_policy`、未信任專案設定、`outputSchema` 結構化輸出、`model` 與 `effort`（`reasoning.effort`）、`turn/steer`、`turn/interrupt`、核准 callback（`pausable: false`）與 `item/started` 稽核事件 |

憑證與資料位置：Codex 登入憑證留在各台機器本機（`~/.codex/auth.json`），透過讀取拒絕清單擋在 agent 執行環境之外，不進 delos。

### 6. Step 3：Gemini adapter（`packages/motu/src/io/adapters/gemini/`）

Step 3 動工前先做簡短實機驗證（補齊 `open-questions.md` 列出的 4 個 `agy acp` 問題），再實作：

| 層 | 檔案 | 職責 |
|---|---|---|
| io | `src/io/adapters/gemini/acp.ts` | 透過 stdio 驅動 `agy acp --sandbox`，管理生命週期、`AbortSignal` 與子程序強制回收 |
| io | `src/io/adapters/gemini/schema.ts` | 用 zod 驗證 ACP `session/update`、權限請求與 `session/prompt` 回應 |
| io | `src/io/adapters/gemini/session.ts` | 實作 `Session` 介面：環境變數白名單、派發前與每回合後檢查未信任 repo 的 `.agents/` 禁止檔（呼叫 logic 層純函式，發現即拒跑或終止工作）、工作目錄 `.env` 讀取防護、文字格式需求決策解析（解析失敗退回簡答題）、`session/cancel` 中斷、`usage` 回報 |

憑證與資料位置：Antigravity 登入憑證留在各台機器本機（`~/.gemini`），不進 delos。

## 邊界檢查

- 依賴方向掃描測試（`Bun.Transpiler` `scanImports`）維持既有規則並補檢：
  - `packages/motu/src/io/adapters/codex/` 不可被控制層、邏輯層或 Claude/Gemini adapter import（僅 `src/main.ts` 組裝）。
  - `packages/motu/src/io/adapters/gemini/` 同上。
  - 任何 adapter 的原生型別與協定名稱不得出現在 `packages/contract`、`packages/delos` 或 `apps/*`。
- 邊界驗證點：
  - `contract`：`ModelNameSchema`、`EffortSchema`、`WorkProfileSchema`、`CapabilitiesSchema`。
  - `delos`：SQLite 讀出的 `capabilities` JSON 欄位與新增欄位驗證。
  - `motu`：`motu.json` 新增 `agents` 區塊；Codex stdio JSON-RPC 所有入站訊息；Gemini ACP 所有入站訊息；未信任 repo 掃描結果。
  - `apps/cli`、`apps/telegram`：命令列與 `/new` 旗標解析。

## 測試

- **logic**：
  - `delos/logic/routing.ts`：依 `agent` 與 `effort` 能力篩選機器、找不到支援機器時回報正確錯誤。
  - `motu/logic/isolation.ts`：未信任 repo 掃描 `.agents/hooks.json`、`.agents/mcp_config.json`、`.agents/plugins/`；effort 參數映射。
  - `apps/telegram/logic/commands.ts`：`/new` 解析 `--agent`、`--model`、`--effort` 與 `--web` 各種組合及非法參數拒絕。
- **store**：
  - `delos/store`（`:memory:` SQLite）：保存與讀回 `model`、`effort`；從 M2 資料庫直接套用新 migration 升級；等待核准期間工作被中斷時正確關閉待答核准。
- **control**：
  - `motu/control/motu.ts`：多 adapter 註冊與分派；不可暫停核准不主動逾時、收到 `exec.answerApproval` 後直接回覆執行中的 adapter；等待核准期間若假 adapter 意外結束，送出 `failed`（`interrupted`）；`stop` 與 `AsyncDispose` 呼叫所有 active session 的清理。
- **io 與整合**：
  - Step 1：假的 Claude SDK 驗證 `model`、`effort` 傳遞；真實 delos + motu + CLI + Telegram 整合測試。
  - Step 2：假的 `codex app-server` stdio 腳本，測完整派工、決策、核准允許／拒絕、等待核准時子程序意外退出、`steer`、`stop` 與子程序退出碼驗證（無 orphan process）。
  - Step 3：假的 `agy acp` stdio 腳本，測派工、未信任 repo 含 `.agents/hooks.json` 拒跑、回合中寫入 `.agents/mcp_config.json` 立即終止、決策純文字解析失敗退回簡答題、權限請求與子程序清理。
- **手動驗收（交給使用者）**：本機使用真實 Claude、Codex、agy 訂閱，對暫存 demo repo 各跑一次派工與核准流程，驗證 `cyc machines` 顯示三家能力且 bare repo 均產生對應工作 branch。

## 不做

以下留待後續里程碑，不在 M3 實作：

- **M4**：不綁 repo 的聊天 Session、中立對話紀錄（Transcript）、`/provider` 跨廠家交接、`/new` 開新聊天與 Telegram 群組閒聊。
- **M5**：獨立 `cyclades-tools` repo 與 MCP 工具箱掛載。
- **M6**：雲端 VM 部署、TLS、多機跨網連線。
- kybernetes、Mouseion 記憶、durable 層重啟續跑、Orca 入口、web admin。

## 限制

- 不讀、不印、不改使用者的真實憑證檔與 `~/.config/cyclades/`；所有自動化測試使用暫存目錄與假的 SDK／stdio server。
- 測試不連外部網路或真實訂閱服務；真實三家訂閱驗收由使用者手動執行。
- Step 1、Step 2 不新增第三方依賴；Step 3 若需引入 `@agentclientprotocol/sdk` 須先獲使用者確認。
- 每一步實作完成後由審查者驗證 `bun check`、`bunx biome check`、`bun test`、`git diff --check`，未經使用者確認不 commit、不 push。

## 交付

- 分三步交付程式與測試，每步各自通過三項檢查與依賴方向測試。
- `README.md` 補上啟用 Codex 與 Gemini 的設定範例與本機三家手動驗收步驟。
- 實作完成後回報每步的實際測試結果、未驗證項目、已知風險與契約相容性說明。
