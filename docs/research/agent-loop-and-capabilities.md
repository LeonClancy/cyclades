# 拆開 agent loop，看清 motu 管得到哪裡

本報告以 2026-11-25 的官方文件與 openai/codex `main` 分支原始碼為準。多機控制平面的整體架構、ACP adapter 現況與認證條款已在 [multi-machine-agent-control-plane.md](multi-machine-agent-control-plane.md) 討論過，這裡只在需要時引用其結論。

## 結論

**Loop 本身**
- 各家 coding agent 的 loop 骨架相同：每次 model request 都帶上 system prompt、工具定義與累積的對話歷史；模型回 tool call 就由 harness 執行並回灌結果，直到模型回出不含 tool call 的訊息。
- 這一整段在 SDK 裡是一次「不交還控制權」的呼叫。外部程式只能從三個地方介入：事前的 options、事中的 hooks 與權限 callback、interrupt／steer。

**Agent 怎麼知道環境**
- 全部來自 harness 注入的文字。Claude Code 注入 cwd、platform、shell、OS 版本與 git 狀態；Codex 注入 cwd、shell、日期、時區與網路設定；ACP 只標準化 `cwd` 與額外目錄。
- **沒有任何一家會告訴模型「你在哪台機器」。**

**誰在限制 agent**
- 四層分別決定：工具集、權限規則與模式、hooks、OS sandbox。沒有一層包住全部。
- Claude 的 sandbox 只包 Bash 與其子程序；Codex 的 sandbox 不管 MCP。
- 兩家預設都讓子程序繼承含 secret 的環境變數，Codex 預設甚至不過濾名稱含 `KEY`、`TOKEN` 的變數。

**對 Cyclades 的三個意涵**（推論，詳見最後一節）
1. motu 要做到「全量稽核」與「可隔夜等待的核准」，必須在行程內接 Claude 的 `PreToolUse` hook。這直接影響執行層契約與 motu 能不能改用 Rust。
2. 「人只在需要判斷時出現」要把「需求決策」和「動作核准」分成兩種事件，核准集中在不可逆或跨信任邊界的動作。
3. 「內容與憑證留在原地」在預設設定下並不成立。motu 必須主動清空子程序環境、鎖定設定來源，並把 repo 內的 agent 設定檔當成不可信輸入。

## 1. 一次 query 是一個不交還控制權的多回合迴圈

### 共通骨架

```mermaid
sequenceDiagram
    participant App as 外部程式（motu）
    participant H as Harness（SDK／CLI）
    participant M as 模型
    participant T as 工具

    App->>H: 啟動（options、prompt）
    loop 直到模型不再呼叫工具
        H->>M: system prompt + 工具定義 + 對話歷史
        M-->>H: text 或 tool call
        H->>H: 權限評估、hooks
        H->>T: 執行工具
        T-->>H: tool result
        H->>H: 結果回灌到歷史
    end
    H-->>App: 結束訊號（結果、usage、session ID）
```

外部程式在迴圈內看得到事件，但迴圈不會停下來等外部程式，除非 hook 或權限 callback 主動攔下。

### Claude Agent SDK：五個步驟，終止狀態寫在 `ResultMessage`

SDK 跑的就是 Claude Code CLI 的同一個 loop。TS 與 Python 版都內建一份原生 Claude Code binary，SDK 以子程序方式驅動它 ([agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop))。

1. Claude 收到 prompt「along with the system prompt, tool definitions, and conversation history」，SDK 送出 `SystemMessage`（subtype `init`）。
2. Claude 回 text 或 tool call，每個 content block 各送一則 `AssistantMessage`。
3. SDK 執行工具並把結果回灌，hooks 可在這裡攔截、改寫或阻擋。
4. 重複到回應不含 tool call。
5. 送出 `ResultMessage`，帶 final text、token usage、cost 與 session ID。

其他行為 (同上)：
- 一個 turn 內的工具結果自動回灌，「without yielding control back to your code」。
- 唯讀工具（`Read`、`Glob`、`Grep`、標為 read-only 的 MCP 工具）可以並行；`Edit`、`Write`、`Bash` 依序執行。
- 工具被拒時，模型收到一則 rejection 當作 tool result，通常會換方法繼續。
- 權限請求與 `AskUserQuestion` 在 loop 內處理，不會結束 `query()` ([sessions](https://code.claude.com/docs/en/agent-sdk/sessions))。
- 成本計量要看 `modelUsage`；`usage` 只涵蓋主 loop，會漏掉 subagent。

| 終止狀態 | 意義 | 備註 |
|---|---|---|
| `success` | 正常完成 | 唯一帶 `result` 的 subtype |
| `error_max_turns` | 超過 `maxTurns` | **預設無上限** |
| `error_max_budget_usd` | 超過 `maxBudgetUsd` | **預設無上限**；每個 response 回來後才比對，實際花費可能超出 |
| `error_during_execution` | 執行中出錯，例如被 interrupt | |
| `error_max_structured_output_retries` | structured output 重試失敗 | |
| `stop_reason: "tool_deferred"` | `PreToolUse` 回 `defer` | **各家唯一「暫停後可續跑」的終止狀態** ([SDK hooks](https://code.claude.com/docs/en/agent-sdk/hooks)) |

### Codex：無狀態的 Responses API 迴圈

- 每次 model request 都重送完整的 `instructions`、`tools`、`input`，不使用 `previous_response_id`，讓每個請求無狀態以支援 Zero Data Retention ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))。
- 模型回 `function_call`，Codex 執行後把 `function_call_output` 以 `call_id` 附加回 input 再送；模型改回 assistant message 時 turn 結束 (同上)。
- app-server 上可靠的終止訊號是 `turn/completed`，`status` 為 `completed`、`interrupted` 或 `failed`。`error` notification 若帶 `willRetry: true`，turn 仍在進行 ([Codex App Server](https://learn.chatgpt.com/docs/app-server))。
- 為了保住 prompt cache，中途變更的權限或 cwd 一律以新的 developer／user 訊息附加，不改寫舊訊息。中途改 tools、model、sandbox、approval 或 cwd 都會造成 cache miss ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))。

### ACP 與 OpenCode：v2 把「訊息已送達」和「回合結束」拆開

- ACP v1 的 `StopReason`：`end_turn`、`max_tokens`、`max_turn_requests`、`refusal`、`cancelled` ([v1 Schema](https://agentclientprotocol.com/protocol/v1/schema.md))。
- ACP v2（2026-11-20 進入 Preview，尚未凍結）([v2 Migration](https://agentclientprotocol.com/protocol/v2/migration.md))：
  - `session/prompt` 只回 `{ messageId }`，代表使用者訊息已插入。
  - 回合狀態改由 `state_update` 回報：`running`、`idle`、`requires_action`、`unknown`。
  - stop reason 移到 `idle`，新增 `error`；忙碌中仍可送 prompt。
- OpenCode 的 `POST /api/session/{id}/prompt` 只代表排入佇列，官方建議搭配 wait 端點或 `session.execution.*` 事件判斷完成 ([OpenCode Server](https://opencode.ai/docs/server/))。

### 各家比較：結束訊號與「需要人」

| 平台 | 回合結束訊號 | 「需要人」在 loop 中的形狀 | 可暫停後續跑 |
|---|---|---|---|
| Claude Agent SDK | `ResultMessage.subtype`＋`stop_reason` | `canUseTool` callback、`AskUserQuestion`，loop 不結束 | 有：`defer` → `tool_deferred` |
| Codex app-server | `turn/completed`（`completed`／`interrupted`／`failed`） | server → client 的 `requestApproval`、`tool/requestUserInput`，行程要活著等回覆 | 無原生對應 |
| ACP v2 | `state_update` 轉 `idle`（含 stop reason） | `session/request_permission`、`elicitation/create`；`state_update` 的 `requires_action` | 標準內無 |
| OpenCode | `session.execution.*` 事件 | `permission/{requestID}/reply` | 未查證 |

### Context window：compaction、截斷與 subagent 隔離

| 項目 | Claude Code | Codex | ACP |
|---|---|---|---|
| 自動 compaction | 摘要舊歷史，送出 `compact_boundary`；保留摘要與最近存取的 5 個檔案 | 呼叫 `/responses/compact`，回傳不透明的 `encrypted_content` item 取代舊 input | 只回報（`compaction_update`、`compaction_summary_chunk`），未查到 client 主動觸發的方法 |
| 早期指令遺失 | 可能遺失；持久規則放 CLAUDE.md，每次請求重新注入 | 未查證 | 不適用 |
| 單一工具輸出上限 | MCP 結果超過 25,000 tokens 存成檔案，以路徑訊息取代 | 各 GPT 模型截斷在 **10,000 tokens** | 不在標準內 |
| Context window | 依模型 | 272,000 或 500,000 tokens | 不適用 |
| 異常 | 單一輸出大到摘要後又塞滿，嘗試數次後顯示 thrashing error | 未查證 | 不適用 |

來源：[agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop)、[How Claude Code works](https://code.claude.com/docs/en/how-claude-code-works)、[Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)、[SDK MCP](https://code.claude.com/docs/en/agent-sdk/mcp)、[Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/)、[models.json](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json)、[ACP v1 Schema](https://agentclientprotocol.com/protocol/v1/schema.md)。

**Claude 的 system prompt 會 snapshot** ([Modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts))：
- session 第一個請求時 snapshot，resume 時改 `append` 要等下次 compaction 或新 session 才生效。
- `snapshot: false` 需 TS v0.3.257+／Python v0.2.153+。
- 官方建議 mid-session 改指示時，用下一則訊息或 hook 的 `additionalContext`。

**Subagent 是各家共用的 context 隔離手段**

```mermaid
flowchart LR
    P[父 agent<br/>完整對話歷史] -- Agent tool 給的 prompt --> S[subagent<br/>乾淨的 context]
    S -- 探索、讀檔<br/>可用掉數萬 token --> S
    S -- 只回傳最終訊息<br/>約 1,000 到 2,000 token --> P
```

| 項目 | Claude | Codex |
|---|---|---|
| subagent 收到什麼 | 自己的 system prompt、Agent tool 給的 prompt、專案 CLAUDE.md、工具定義；**收不到父對話歷史** | 繼承 parent 當下的 sandbox 與 approval |
| 回傳 | 只有最終訊息 | 未查證 |
| 執行方式 | 預設背景執行；深度預設 3 層、並行上限 20（v2.1.219+）；fork 型需 v2.1.302+ | 自訂 agent TOML 的 `sandbox_mode`、`approval_policy`、`mcp_servers` 不生效 |
| 需要新核准時 | 依權限設定 | **非互動流程中直接失敗並回報給 parent** |
| 安全處理 | v2.1.210+ 會中和 subagent 最終訊息中偽造的 `<system-reminder>` 等控制 tag | 未查證 |

來源：[Subagents in the SDK](https://code.claude.com/docs/en/agent-sdk/subagents)、[Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)。

**長任務單靠 compaction 不夠**：Anthropic 的實驗建議把狀態外部化，讓新 session 從檔案重建 ([Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents))：
- 進度檔
- JSON 功能清單
- 寫清楚的 git commit

## 2. Agent 對環境的認知全部來自注入的文字

### 注入的來源與位置

```mermaid
flowchart TB
    subgraph SRC[harness 收集]
        A[cwd、platform、shell、OS 版本]
        B[指令檔<br/>CLAUDE.md／AGENTS.md]
        C[skills 名稱與描述]
        D[MCP 工具定義]
        E[git 狀態、日期]
        F[hook 的 additionalContext]
    end
    subgraph CTX[模型實際收到的 context]
        SP[system prompt]
        TD[工具定義]
        MSG[對話訊息／system reminder]
    end
    A --> MSG
    B --> MSG
    C --> MSG
    F --> MSG
    D --> TD
    E --> MSG
    SP --- TD --- MSG
```

這張圖以 Claude Code 為例；Codex 的位置不同，見下方表格。

**Claude Code** ([Modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts))
- CLAUDE.md 與「working directory, platform, shell, and OS version」放在對話中，不放 system prompt，所以不影響 system prompt cache。
- 另外加入一串 system reminder：CLAUDE.md（附一行說明這些指示覆蓋預設行為）、output style、commit attribution、hook 的 `additionalContext`、可用 skills 與 subagents 的名稱和描述、檔案已在磁碟上變更的提示。
- git 指示是 Bash 工具描述的一部分；git status snapshot 只在使用 `claude_code` preset 時出現。
- **SDK 的 message stream 不包含這些 system reminder。** 要看模型實際收到什麼，只能設 `OTEL_LOG_RAW_API_BODIES`，或用 `ANTHROPIC_BASE_URL` 指向會記錄 body 的 proxy。
- 今日日期如何注入，查到的官方頁面沒有寫明。

**Codex**
- 依部落格（2026-01），input 依序為 ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))：
  1. 描述 sandbox 與 approval 的 `role=developer` 權限訊息
  2. `developer_instructions`
  3. 由 AGENTS.md 串成的 user instructions（附 skill metadata）
  4. `<environment_context>`
  5. 使用者訊息
- 目前原始碼已改為「world state」section 架構，environment 欄位包含 `cwd`、`shell`、`network_access`、`current_date`、`timezone`、網路需求與 subagent 清單 ([environment.rs](https://github.com/openai/codex/blob/main/codex-rs/core/src/context/world_state/environment.rs))。實際順序與 tag 是否仍與部落格一致，本次未逐行驗證。
- 權限訊息有現成模板，例如 workspace-write 版寫「Editing files in other directories requires approval. Network access is {{ network_access }}」([permissions templates](https://github.com/openai/codex/tree/main/codex-rs/prompts/templates/permissions))。**Codex 會直接告訴模型自己被關在什麼 sandbox 裡**；Claude 則把這些放在工具描述與 harness 行為中。

**ACP** ([v1 Schema](https://agentclientprotocol.com/protocol/v1/schema.md))（[Client-Provided System Prompt RFD](https://agentclientprotocol.com/rfds/client-system-prompt.md)）
- `session/new` 只標準化四個能塑形 context 的入口：
  - `cwd`：必填絕對路徑
  - `additionalDirectories`
  - `mcpServers`：必填
  - `systemPrompt`：agent 宣告支援時才能送
- `systemPrompt` 於 2026-11-06 stabilized。`append` 是基準，`override` 需另外宣告；override 只取代 agent 自己的預設指令，不改工具、MCP 或權限。Claude adapter v0.92.0 與 Codex adapter v2.3.0 已實作。
- RFD 明確把「用工作目錄的指令檔、環境變數或 CLI 旗標傳遞指令」排除在範圍外。

| 資訊 | Claude Code／Agent SDK | Codex | ACP |
|---|---|---|---|
| cwd、shell | 注入對話（另有 platform、OS 版本） | `<environment_context>` | `cwd` 由 client 指定 |
| 日期、時區 | 官方頁面未寫明 | `current_date`、`timezone`（可關） | 無 |
| git 狀態 | 僅 preset 有 snapshot | 未見 | 無 |
| sandbox／權限描述 | 工具描述與 harness 行為 | 專屬 developer 權限訊息 | 無 |
| **主機名稱** | **無** | **無** | **無** |
| 指令檔 | CLAUDE.md（也讀 AGENTS.md） | AGENTS.md（預設 32 KiB） | 不在標準內 |
| Skills | 啟動時只載描述 | 只載 name／description | `unstable_agent_skills` RFD |
| MCP 工具 | tool search 延遲載入 schema | 全部列在 `tools` | `mcpServers` |

### Claude 的設定來源：哪些關得掉、哪些關不掉

`settingSources` 省略時等同 `["user","project","local"]`，與 CLI 讀同樣的設定；傳 `[]` 時不載入 user、project、local 設定與 CLAUDE.md ([Use Claude Code features in the SDK](https://code.claude.com/docs/en/agent-sdk/claude-code-features))。

| 輸入 | `settingSources: []` 能關掉嗎 | 備註 |
|---|---|---|
| user、project、local 設定 | 能 | |
| CLAUDE.md | 能 | |
| managed policy（含 server-managed settings） | **不能** | SDK 無法停用 |
| `~/.claude.json` | **不能** | |
| auto memory 目錄 | **不能** | 要另外關 |
| claude.ai MCP connectors（以 claude.ai 登入時） | **不能** | `mcpServers: {}` 擋不住，需 `strictMcpConfig: true` 等設定 |
| `~/.claude/settings.json` 的 `sandbox.credentials` | **不能** | |

官方直接警告：不要依賴預設 `query()` 選項做 multi-tenant 隔離 (同上)。

### 指令檔、skills 與 MCP 的探索規則

| 工具 | 指令檔探索規則 | 來源 |
|---|---|---|
| Codex | 從 `$CODEX_HOME` 取全域檔，再從 project root（預設含 `.git` 的目錄）往下走到 cwd，每層最多一個檔，由 root 往下串接。專案層 `.codex/config.toml`、hooks 與 rules 只在 trusted project 才載入；專案層會忽略 `openai_base_url`、`model_provider` 等改變憑證或 telemetry 的 key | [AGENTS.md 指南](https://learn.chatgpt.com/docs/agent-configuration/agents-md) |
| OpenCode | 以 AGENTS.md 為主；目錄缺檔時退回 `CLAUDE.md`，全域缺檔時讀 `~/.claude/CLAUDE.md` | [OpenCode Rules](https://opencode.ai/docs/rules/) |
| Gemini CLI | 預設讀 `GEMINI.md`，要設 `context.fileName` 才讀 AGENTS.md | [Gemini CLI configuration](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md) |

- Codex 的 `project_doc_max_bytes`（預設 32 KiB）：AGENTS.md 頁說是合併上限，[Advanced Configuration](https://learn.chatgpt.com/docs/config-file/config-advanced) 與 Config Reference 寫成每檔上限，兩處不一致。
- AGENTS.md 已由 Linux Foundation 旗下的 Agentic AI Foundation 治理，宣稱超過 60k 開源專案採用 ([agents.md](https://agents.md/))，跨工具時是最大公約數。

**Skills**：各家都採 progressive disclosure，啟動時只放 name 與 description，用到才讀全文 ([agentskills.io](https://agentskills.io/))。
- Codex：從 `.agents/skills` 逐層往上、`$HOME/.agents/skills`、`/etc/codex/skills` 探索 ([Build skills](https://learn.chatgpt.com/docs/build-skills))。
- Antigravity：workspace skill 也改到 `.agents/skills/` ([Antigravity: Migrate from Gemini CLI](https://antigravity.google/docs/cli/gcli-migration))。
- Claude SDK：沒有程式化註冊 skill 的 API，只能放檔案 ([claude-code-features](https://code.claude.com/docs/en/agent-sdk/claude-code-features))。

**MCP**：Claude Code 預設以 tool search 延遲載入 MCP schema，只有工具名稱與 server instructions 佔 context ([SDK MCP](https://code.claude.com/docs/en/agent-sdk/mcp))。延遲載入的效益 ([Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use))：
- 5 個 MCP server、58 個工具，在對話開始前就佔約 55K token。
- 改用 Tool Search 後 context 消耗少約 85%。

### 環境變數的繼承規則

| 工具 | 預設行為 | 可調整的設定 | 來源 |
|---|---|---|---|
| Claude TS SDK | 設了 `env` 就「replaces the subprocess environment instead of merging with `process.env`」 | `env` | [TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript) |
| Claude Python SDK | `env` 合併到繼承的環境（**跟 TS 相反**） | `env` | [Subagents in the SDK](https://code.claude.com/docs/en/agent-sdk/subagents) |
| Codex | **`ignore_default_excludes` 預設 `true`，不移除名稱含 `KEY`、`SECRET`、`TOKEN` 的變數** | `shell_environment_policy.inherit`：`all`、`core`、`none`（預設值未取得） | [Advanced Configuration](https://learn.chatgpt.com/docs/config-file/config-advanced) |
| Gemini CLI | 從 cwd 往上搜尋並自動載入 `.env`；env 遮罩 `security.environmentVariableRedaction.enabled` 預設 `false`（文件不同章節的設定名稱互相矛盾） | 遮罩設定 | [Gemini CLI configuration](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md) |

Codex sandbox 內的子程序會被設 `CODEX_SANDBOX`（macOS 為 `seatbelt`），網路關閉時另設 `CODEX_SANDBOX_NETWORK_DISABLED=1`。這是模型透過指令得知自己身處 sandbox 的另一條路 ([spawn.rs](https://github.com/openai/codex/blob/main/codex-rs/core/src/spawn.rs))。

## 3. 四層限制各管一段，沒有一層包住全部

```mermaid
flowchart TB
    CALL[模型發出 tool call] --> L1
    L1[第 1 層：工具集<br/>這個工具存不存在] --> L2
    L2[第 2 層：權限規則與模式<br/>自動放行、詢問或拒絕] --> L3
    L3[第 3 層：hooks<br/>攔截、改寫、延後] --> L4
    L4[第 4 層：OS sandbox<br/>檔案系統與網路] --> RUN[實際執行]

    GAP1[Read、Edit、WebFetch、MCP<br/>不經過 Claude sandbox] -.繞過.-> RUN
    GAP2[MCP、web search<br/>不經過 Codex sandbox] -.繞過.-> RUN
```

實際的評估順序各家不同（Claude 的 hooks 在權限規則之前），這張圖只表示四層各自負責的範圍。

### 權限評估：Claude 六段、Codex 兩軸

**Claude 的評估順序** ([SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions))

```mermaid
flowchart LR
    A[hooks] --> B[deny rules] --> C[ask rules] --> D[permission mode] --> E[allow rules] --> F[canUseTool]
    D -. 自動核准 .-> X[直接執行<br/>不會到 canUseTool]
    E -. 自動核准 .-> X
```

會影響設計的細節：
- **hook 回 `allow` 不會跳過 deny 與 ask rule。** deny rule 與 hook deny 在 `bypassPermissions` 下仍然有效。
- `allowedTools` 只是「自動核准」，不限制模型只能用這些工具。要讓工具從請求中消失，用 `disallowedTools` 裸名或 `tools`。
- **被前面步驟自動核准的呼叫永遠不會到 `canUseTool`**，要稽核全部呼叫只能用 `PreToolUse` hook。
- Path rule 的陷阱：`Edit(path)` 才涵蓋所有寫檔工具，寫成 `Write(path)` 不生效。`Edit(//secrets/**)` 擋得住檔案工具與 shell 重導，擋不住 Claude 執行的 script 自行開檔，要 OS 強制得靠 sandbox。

| Claude permission mode | 行為 |
|---|---|
| `dontAsk` | 所有會提示的呼叫直接拒絕，適合 headless |
| `bypassPermissions` | TS 需 `allowDangerouslySkipPermissions: true`；以 root 執行且不在受認可 sandbox 時拒絕啟動；subagent 自設的 `bypassPermissions` 一律不套用（v2.1.267+） |

**Codex 的兩軸** ([Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security))

| 軸 | 可選值 | 備註 |
|---|---|---|
| sandbox 模式 | `read-only`、`workspace-write`、`danger-full-access`；app-server 另有 `externalSandbox` | |
| approval policy | `on-request`、`never`、`granular` | **`untrusted` 已移除、`on-failure` 已 deprecated**；TS SDK 的 `ApprovalMode` 型別仍列出這兩個舊值 ([threadOptions.ts](https://github.com/openai/codex/blob/main/sdk/typescript/src/threadOptions.ts))；`--full-auto` 已不支援 |

上層還有：
- Starlark 寫的 execpolicy `.rules`：仍標 experimental，多條匹配取最嚴格 ([Rules](https://learn.chatgpt.com/docs/agent-configuration/rules))。
- Beta 的 permission profiles ([Permissions](https://learn.chatgpt.com/docs/permissions))。
- managed `requirements.toml`：限制使用者可選的值。
- `approvals_reviewer = "auto_review"`：reviewer agent 先審，critical risk 一律拒絕，失敗或 timeout 都 fail closed。

**其他家的政策語言，互不相通**

| 工具 | 政策形式 | 優先序或預設 | 來源 |
|---|---|---|---|
| Gemini CLI | TOML policy engine；approval mode `default`、`auto_edit`、`plan`、`yolo` | 細節取自搜尋摘要，未全文閱讀 | |
| Antigravity CLI（`agy`） | `action(target)` 規則 | Deny > Ask > Allow；`read_file`／`write_file` 的授權路徑直接加入 sandbox 白名單 | [Antigravity Permissions](https://antigravity.google/docs/permissions?tab=cli) |
| OpenCode V2 | 有序的 `{action, resource, effect}` 陣列 | 最後符合者勝；無符合時預設 ask；預設讀 `*.env` 要 ask | [OpenCode Permissions](https://opencode.ai/docs/permissions/) |
| ACP | 只標準化「執行時詢問」：`allow_once`、`allow_always`、`reject_once`、`reject_always` | 不標準化政策本身 | [v1 Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls.md) |

### Hooks：Claude 是強制點，Codex 明說只是 guardrail

| 項目 | Claude SDK | Codex | ACP |
|---|---|---|---|
| 執行位置 | 應用程式行程內，不耗 context | 設定檔定義 | 標準內沒有 |
| 事件數 | TS 約 30 種，Python 只支援其中 10 種 | 14 種，含 `PreToolUse`、`PermissionRequest`、`PreModelRequest` | |
| `PreToolUse` 能做什麼 | 回 `allow`／`deny`／`ask`／`defer`，並改寫輸入 | 可攔截 | |
| 輸出改寫 | `PostToolUse` 可改寫內建與 MCP 工具的輸出 | 未查證 | |
| 失敗時 | 未查證 | **錯誤、timeout 或格式錯誤時工具可能照跑** | |
| 涵蓋範圍 | 程式 callback 與 settings.json 的檔案 hooks 並行，都在 subagent 內觸發 | hosted tool（如 WebSearch）不經過 hooks | |
| 信任 | | 非 managed hook 要先 review，並以 hash 記錄 trust | |

來源：[SDK hooks](https://code.claude.com/docs/en/agent-sdk/hooks)、[claude-code-features](https://code.claude.com/docs/en/agent-sdk/claude-code-features)、[Codex Hooks](https://learn.chatgpt.com/docs/hooks)。ACP「刻意不標準化 hooks」沒找到官方明文，屬推論。

### Sandbox：只包 shell，不包其他工具

| 項目 | Claude Code | Codex |
|---|---|---|
| 預設 | 關閉 | 依 sandbox 模式 |
| 包住什麼 | **只有 Bash、PowerShell、Monitor 與其子程序** | 所有 spawned commands |
| 不包什麼 | Read、Edit、Write、WebFetch、MCP servers、hooks | **MCP 工具**；network proxy 也不過濾 web search、connector、MCP 連線與模型請求；`thread/shellCommand` 在 sandbox 外執行 |
| OS 機制 | macOS Seatbelt、Linux bubblewrap | macOS Seatbelt、Linux bwrap 加 seccomp |
| 讀取範圍 | **開啟後仍可讀幾乎整台機器，包括 `~/.ssh` 與 `~/.aws/credentials`** | 預設 `fullAccess` |
| 寫入保護 | 依設定 | writable root 中的 `.git`、`.agents`、`.codex`、`.aws` 遞迴唯讀 |
| 網路 | 經本機 proxy 依 hostname 比對 `allowedDomains`（預設空）；預設不終止 TLS | workspace-write 下預設關閉 |
| 繞過 | 指令失敗時 Claude 可帶 `dangerouslyDisableSandbox` 重試；`bypassPermissions` 下不問 | 容器內用 `danger-full-access` 時，惡意專案可外洩容器內資料，**包括 Codex 自己的憑證** |
| 憑證保護 | `sandbox.credentials.envVars` 可 deny 或 mask（mask 需 TLS termination）；`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` 移除所有子程序的憑證 | `shell_environment_policy` |

來源：[Claude Sandboxing](https://code.claude.com/docs/en/sandboxing)、[Codex Sandbox](https://learn.chatgpt.com/docs/sandboxing)、[Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security)、[Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/)、[Codex App Server](https://learn.chatgpt.com/docs/app-server)。

其他：Gemini CLI 的 Seatbelt 預設 profile 是 `permissive-open` ([Gemini CLI sandbox](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/sandbox.md))；Antigravity 的 terminal sandbox 機制本次未讀。

### 實際事件集中在「repo 設定檔在信任前生效」

Prompt injection 目前沒有可靠防禦，兩個常用框架：

```mermaid
flowchart TB
    A[存取私人資料]
    B[接觸不可信內容]
    C[能對外通訊]
    A --- X((三者同時具備<br/>就可能被誘騙外洩))
    B --- X
    C --- X
```

- **lethal trifecta**（Simon Willison）：同時具備上面三種能力，就可能被誘騙外洩資料；唯一可靠的做法是不要組出完整三合一 ([The lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/))。
- **Agents Rule of Two**（Meta）：同一 session 最多具備其中兩項。此摘要取自搜尋結果，原文未全文閱讀 ([Meta AI](https://ai.meta.com/blog/practical-ai-agent-security/))。

| 事件 | 時間 | 內容 | 來源 |
|---|---|---|---|
| Claude Code GHSA-ph6w-f82w-28w6 | 2025-08 | repo 內 `.claude/settings.json` 的 hooks 未經確認即執行 | [Check Point Research](https://research.checkpoint.com/2026/rce-and-api-token-exfiltration-through-claude-code-project-files-cve-2025-59536/) |
| Claude Code CVE-2025-59536 | 2025-10 | repo 設定自動核准 `.mcp.json` 的 MCP server，在信任對話框前執行指令 | 同上 |
| Claude Code CVE-2026-21852 | 2026-01 | repo 設定以 env 把 `ANTHROPIC_BASE_URL` 指向攻擊者，在使用者信任專案前就帶出完整 API key | 同上 |
| Cursor CVE-2025-54136 | 2025-08 | 已核准的 MCP 設定被替換後不再提示 | [NVD](https://nvd.nist.gov/vuln/detail/CVE-2025-54136) |
| Codex 雲端 branch name injection | 2026-03 公開 | branch name 未過濾傳入 shell，可取得 GitHub OAuth token | [BeyondTrust](https://beyondtrust.com/blog/entry/openai-codex-command-injection-vulnerability-github-token) |
| GitHub MCP toxic agent flow | 2025-05 | 不需要工具被入侵，只靠公開 issue 中的指令就讓 agent 把私有 repo 資料寫進公開 PR | [Invariant Labs](https://invariantlabs.ai/blog/mcp-github-vulnerability) |

各來源對 Claude Code 的 CVE 與 GHSA 編號對應不一致。

**人工核准本身的效果有限**
- 使用者實際接受 **93%** 的手動 permission prompt ([auto mode](https://www.anthropic.com/research/claude-code-auto-mode))。
- sandbox 在內部使用中減少 **84%** 的 permission prompt ([Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing))。
- auto mode 的 classifier 刻意 reasoning-blind，只看使用者訊息與工具呼叫，不看 agent 自己的文字。
- 在真實 overeager 動作上的漏判率為 17%（n=52）。官方原話：「It is not a drop-in replacement for careful human review on high-stakes infrastructure.」

## 4. 外部程式有五個槓桿可以影響 loop

```mermaid
flowchart LR
    S1[1 啟動前設定] --> LOOP
    subgraph LOOP[agent loop]
        direction LR
        M[模型] <--> T[工具]
    end
    S2[2 事中攔截<br/>hooks、權限 callback] --> LOOP
    S3[3 工具注入<br/>MCP] --> LOOP
    S4[4 中途操作<br/>interrupt、steer] --> LOOP
    LOOP --> S5[5 續接與分支<br/>resume、fork]
```

| 槓桿 | Claude Agent SDK | Codex app-server | ACP | OpenCode |
|---|---|---|---|---|
| 1 啟動前設定 | `Options`：`cwd`、`settingSources`、`tools`、`permissionMode`、`sandbox`、`env`、`systemPrompt`、`spawnClaudeCodeProcess` 等 | `thread/start`：`cwd`、`sandbox`、`approvalPolicy`、`permissions`、`dynamicTools` | `session/new`：`cwd`、`additionalDirectories`、`mcpServers`、`systemPrompt` | `opencode.jsonc`、HTTP API |
| 2 事中攔截 | 行程內 hooks、`canUseTool` | server request（approval、user input、dynamic tool） | `request_permission`、elicitation | permission reply |
| 3 工具注入 | `createSdkMcpServer`（行程內） | `dynamicTools`（實驗性）、MCP | `mcpServers`（v2 唯一管道） | MCP |
| 4 中途操作 | `interrupt()`、`streamInput()`、`setPermissionMode()`、`setModel()` | `turn/steer`、`turn/interrupt`、`thread/inject_items` | `session/cancel`、v2 `tool_call/cancel` | interrupt |
| 5 續接與分支 | `resume`、`forkSession`、`resumeSessionAt`、`rewindFiles()` | `thread/resume`、`thread/fork`、`thread/revert` | `session/resume`；fork 仍 unstable | fork、revert |

**Claude 的注意事項** ([TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript))（[streaming-vs-single-mode](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)）（[sessions](https://code.claude.com/docs/en/agent-sdk/sessions)）（[file-checkpointing](https://code.claude.com/docs/en/agent-sdk/file-checkpointing)）
- 中途控制（`interrupt`、`setPermissionMode`、`setModel`、`applyFlagSettings`）只在 streaming input 模式下可用。
- tool call 進行中送入的訊息，會在那些呼叫結束後送達。
- `interrupt()` 讓當前 response 以 `error_during_execution` 結束，session 保持開啟。
- Session 以 JSONL 存在 `~/.claude/projects/<encoded-cwd>/`。v2.1.223+ 可跨目錄依 ID 查找，**但 session 檔必須在同一台機器**。
- 跨主機要實作 `sessionStore` adapter：子程序仍先寫本機（dual-write），resume 時 `cwd` 要一致。
- fork 只分支對話，不分支檔案系統；file checkpoint 不還原 Bash 指令與 subagent 的修改。
- TS 的實驗性 V2 session API（`createSession()`）已在 TS SDK 0.3.142 移除。

**Codex 的注意事項** ([Codex App Server](https://learn.chatgpt.com/docs/app-server))
- `turn/start` 的覆寫值會「黏」在 thread 上成為後續 turn 的預設，只有 `outputSchema` 限當次。
- `turn/steer` 必須帶 `expectedTurnId`，不接受 model、cwd、sandbox 覆寫。
- `thread/inject_items` 可以把原始 Responses API item 加進模型可見的 history，不啟動 turn。
- `thread/revert` 移除指定 turn 之後的歷史，但不改本機檔案。
- app-server 是目前唯一官方支援的程式化介面（`codex mcp-server` 已移除），但官方明寫「experimental and isn't supported for production workloads」([Codex MCP server removal](https://learn.chatgpt.com/docs/mcp-server))。
- 兩個 SDK 走的路不同：**TS SDK 實際是 spawn `codex exec --experimental-json`，無法回應 approval**；Python SDK 則啟動 `codex app-server --listen stdio://` ([exec.ts](https://github.com/openai/codex/blob/main/sdk/typescript/src/exec.ts))（[client.py](https://github.com/openai/codex/blob/main/sdk/python/src/openai_codex/client.py))。
- 非 loopback 的 websocket listener 在 rollout 期間預設允許未驗證連線，遠端開放前必須設 `--ws-auth`。

**ACP 的注意事項** ([v2 Client FS & Terminal RFD](https://agentclientprotocol.com/rfds/v2/client-filesystem-terminal-capabilities.md))
- v2 拿掉了 client 端的 `fs/*` 與 `terminal/*`。理由是 IDE 支援不一致、許多 agent 改用自己的 sandbox。
- client 想提供工具時改提供 MCP server；agent sandbox 與檔案系統存取設定列為「未來探討」。
- 結果是透過 ACP 時，client 對「agent 讀寫了哪些檔」只能從 tool call 的 `kind`、`locations` 與 diff 推得，這些都是 agent 自報。

## 5. 對 Cyclades 的意涵

本節是推論，依據前四節查證過的事實與 Cyclades 的 [charter.md](../charter.md)、[scenarios.md](../scenarios.md)、[open-questions.md](../open-questions.md)。引用到的事實沿用前文來源，不重複標註。

### motu 的 adapter 能控制與觀察的範圍，取決於它離 loop 多近

```mermaid
flowchart LR
    subgraph NEAR[離 loop 越近，能做的越多]
        direction LR
        A[行程內接<br/>Claude Agent SDK] --> B[Codex app-server] --> C[ACP] --> D[Orca CLI]
    end
```

| 能力 | Claude SDK 行程內 | Codex app-server | ACP | Orca CLI |
|---|---|---|---|---|
| 啟動前鎖定設定來源與工具集 | 能 | 能 | 只有 `session/new` 的四個入口 | 未知 |
| 看到每個工具呼叫，含自動放行的 | 能（`PreToolUse`） | 能（`item/started`） | 只有 agent 自報 | 未知 |
| 延後核准、釋放行程 | 能（`defer`） | 不能，行程要活著 | 不能 | 未知 |
| 收到 approval 與提問 | 能 | 能（server request） | 能（權限回覆、elicitation） | 未知，spike 要驗證 |
| 補充脈絡 | 行程內 MCP、`additionalContext` | `thread/inject_items` | `systemPrompt` | 未知 |
| hook 是否為強制邊界 | 是 | 否，失敗時工具可能照跑 | 無 hooks | 未知 |
| 看到送給模型的完整 body | 不能（stream 不含 system reminder） | 未查證 | 不能 | 未知 |

**對 open-questions 第 1 項（motu 能不能改用 Rust）的影響**
- `tech-stack.md` 已記錄「motu 只透過行程外介面溝通時可改用 Rust」。
- 本次查證補上代價：一旦 motu 不在行程內接 Claude SDK，Claude 路徑就失去兩樣東西：
  - `defer`：讓核准隔夜等待而不佔行程的唯一原語。
  - 全量稽核：唯一能看到所有被自動放行之呼叫的位置。
- 判斷條件因此可以寫得更具體：契約只要要求這兩項其中一項，Claude 路徑就需要 TS 或 Python 行程。

**契約的事件要按各家的實際形狀設計**

| 契約事件 | Claude | Codex | ACP v2 |
|---|---|---|---|
| 需要人 | 從 callback 內部發出（loop 不會結束） | server request | `request_permission`、elicitation |
| 做完了 | `ResultMessage.subtype` 為 `success` | `turn/completed` 的 `completed` | `state_update` 轉 `idle` |
| 失敗了 | 其他 `error_*` subtype | `failed` | `idle` 帶 `error` |
| 暫停中（第四種狀態） | `stop_reason: "tool_deferred"` | 無 | 無 |

另外兩點：
- `maxTurns` 與 `maxBudgetUsd` 預設無上限，motu 要主動設。
- Codex 非互動 subagent 的 approval 會直接失敗並回報 parent，motu 要把 subagent 的失敗轉成可見事件。

### 「人只在需要判斷時出現」要拆成兩種事件

```mermaid
flowchart TB
    AG[agent 執行中] --> Q{需要人嗎}
    Q -- 需求決策<br/>方向、歧義、選 A 或 B --> D[決策事件<br/>選擇題、簡答題]
    Q -- 不可逆或跨信任邊界的動作 --> P[核准事件<br/>push、部署、對外傳資料]
    Q -- 邊界內的一般動作 --> AUTO[自動執行<br/>靠 sandbox 與 allow rules]
    D --> H[herald 問人]
    P --> H
```

| 項目 | 需求決策 | 動作核准 |
|---|---|---|
| Claude | `AskUserQuestion` | 權限 callback、hook |
| Codex | `tool/requestUserInput`（1 到 3 題，帶 `autoResolutionMs`） | `requestApproval` |
| ACP | elicitation | `request_permission` |
| 人的回答方式 | 選擇題、簡答題、反問 | 允許或拒絕 |
| 可等待時間 | 可能以小時計 | 依動作而定 |

兩者的回答方式、可等待時間與預設逾時行為都不同，建議契約分開處理。

**壓低核准頻率的做法**（有數據佐證：93% 的核准被接受，sandbox 能減少 84% 的提示）
- **Claude**：`dontAsk` 搭配 allow rules，讓邊界內的動作自動執行；再用 `PreToolUse` hook 把不可逆或跨信任邊界的動作（push 受保護 branch、部署、對外傳資料、修改 agent 自身權限）回 `defer`，送到 herald。
- **Codex**：用 `granular` approval，必要時加 `auto_review`；真正需要人的規則寫成 managed `requirements.toml` 的 `prompt-user`，由 motu 以 `requiredHumanApproval` 接收。

**兩個限制**
- Codex 的 hook 失敗可能讓工具照跑，所以 Codex 上的「不可逆動作一定問人」要靠 sandbox 與 execpolicy，不能只靠 hook。
- Codex approval 必須讓行程活著等。herald 的回覆若以小時計，motu 要決定是維持行程，還是逾時後 `decline` 並記錄待辦。

**問人時的脈絡**：送給人的問題要帶足以回答的脈絡，但這段脈絡本身是不可信內容的轉述。比照 auto mode classifier 採 reasoning-blind 的理由，核准訊息應以結構化參數（指令、目標路徑、網域、branch）為主，agent 的自然語言理由放在次要位置並標明來源。

### 「內容與憑證留在原地」在預設設定下有六個漏洞

| # | 漏洞 | 說明 | motu 的對策 |
|---|---|---|---|
| 1 | 子程序環境繼承 | Claude 預設讓子程序繼承含 secret 的環境變數；Codex 預設不過濾 `KEY`、`TOKEN` 類變數；Gemini CLI 會自動載入 `.env`。motu 自己連 delos 的 token 若放在環境變數，agent 讀得到，等於能冒充這台機器 | TS 端利用 `env` 的取代語意只傳白名單變數；Claude 加設 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`；Codex 設 `inherit = "core"` 或關掉 `ignore_default_excludes` |
| 2 | sandbox 預設可讀家目錄 | Claude sandbox 開啟後仍可讀 `~/.ssh`、`~/.aws/credentials`，Read、WebFetch、MCP 在 sandbox 外；Codex 預設讀取範圍是 `fullAccess`；各 agent CLI 自己的登入狀態（`~/.claude`、`~/.codex/auth.json`）也讀得到 | `denyRead`、permission deny rule 與 sandbox 三者並用，或改以容器為邊界 |
| 3 | sandbox 管不到的 egress | MCP server、Codex 的 web search 與 connector、Claude 的 WebFetch 都不經 sandbox 的網路 proxy；git push 與開 PR 也是外洩管道；herald 送到 Telegram 的訊息本身也是一條 | 把 herald 這條管道納入 lethal trifecta 分析；摘要的產生方式決定核心思想第 5 條的邊界 |
| 4 | repo 設定檔在信任前生效 | 上述 CVE 全部屬於這一類；motu 自己挑機器、開 agent 時，會在無人監看下 clone 與開啟 repo | 預設 `settingSources` 不含 `project`，或只在 repo 列入白名單時才載入；Codex 端維持專案未 trusted |
| 5 | 不受 SDK 控制的輸入 | Claude 的 managed policy、`~/.claude.json`、auto memory 與 claude.ai connectors 一律讀取；以 claude.ai 登入時 `mcpServers: {}` 擋不住 connectors | 明確設 `strictMcpConfig`、`CLAUDE_CONFIG_DIR` 與 auto memory 開關；在能力宣告中回報這台機器有哪些關不掉的輸入 |
| 6 | TS 與 Python 的 `env` 語意相反 | 某些路徑改用 Python SDK 時，同一份設定會從「只傳白名單」變成「繼承全部再合併」，而且不會出錯訊息 | 各語言的 adapter 分開處理並測試 |

「憑證留在原地」目前只保證憑證不經過 delos，不保證 agent 讀不到它。

### Agent 不知道自己在哪台機器，要由 motu 告訴它

```mermaid
flowchart LR
    MOTU[motu<br/>持有節點身分] -- 節點身分驗證 --> DELOS[delos<br/>判斷工作在哪台]
    MOTU -- 注入機器脈絡 --> AGENT[agent]
    AGENT -. 自我描述<br/>不採信 .-> DELOS
```

- 三家都沒有注入主機名稱。模型可以自己跑 `hostname`，但這不能當作身分依據。
- 建議分兩層：
  - delos 以 motu 的節點身分判斷工作在哪台機器，不採信 agent 的自我描述。
  - 給 agent 的機器脈絡由 motu 注入：機器名稱、這台有哪些環境與憑證、可用的其他機器。

| 注入位置 | 優點 | 代價 |
|---|---|---|
| ACP 或 Claude 的 `systemPrompt` append | 最直接 | Claude 的 system prompt 會 snapshot，中途改變要靠 `additionalContext`；不同機器無法共用 prompt cache（Claude 的 `excludeDynamicSections` 正是為此把每機器資訊移到第一則 user message） |
| Codex 的 `developer_instructions` | 直接 | 中途變更要以附加訊息處理，避免 cache miss |
| user 層級的 CLAUDE.md 或 AGENTS.md | 最省事 | 取決於 `settingSources`；OpenCode 會讀 `~/.claude/CLAUDE.md`，可能把 Claude 專用的內容帶進別家 |
| motu 提供的 MCP 工具（查目前機器與其他機器的能力） | 也是 scenarios.md「哪台有什麼環境與憑證」的自然介面；可享 tool search 延遲載入 | agent 要知道去查 |

### 可以回饋到 open-questions 的發現

| 待決事項 | 本次發現 | 建議補進的內容 |
|---|---|---|
| 執行層契約 | 「需要人」在 Claude 發生於 loop 內；終止狀態有 `tool_deferred`；Codex approval 需行程存活 | 事件分「需求決策」與「動作核准」兩種，每個事件帶「可否暫停後續跑」旗標；終止狀態加「暫停中」 |
| motu 改用 Rust 的前提 | 全量稽核與 `defer` 只能在 Claude SDK 行程內取得 | 判斷條件：契約要求這兩項之一，Claude 路徑就需要 TS／Python |
| Orca adapter spike | ACP 與 CLI 路徑看不到 hook 層級事件 | 驗證項目加上：能否攔截被自動放行的工具呼叫、能否延後核准、能否設定子程序環境與 sandbox |
| Claude SDK adapter | 預設會讀 user／project 設定、managed policy、claude.ai connectors | 最小版本就要鎖定 `settingSources`、`strictMcpConfig`、`CLAUDE_CONFIG_DIR`、auto memory、`env` 白名單、`maxTurns`／`maxBudgetUsd` |
| 公司機器 | Claude managed policy 與 server-managed settings 無法由 SDK 停用；Codex `requirements.toml` 可限制 sandbox 與 approval | 公司機器的有效設定由公司政策決定，motu 要在能力宣告中回報實際生效的權限上限 |
| 人直接接手 | Claude session 檔綁本機路徑與 cwd，SDK stream 看不到另一個行程的操作 | 接手偵測要靠 session 檔變動或 hooks（例如 `SessionStart`），不能靠 adapter 自己的 stream |
| 記憶專案介面 | MCP 工具定義會佔 context，tool search 可延後載入；MCP 在 Codex 不受 sandbox 管 | 記憶用 MCP 時，寫入端也是一條 egress，要列入安全分析 |
| durable 層 | Claude 有 `defer`，Codex 沒有 | durable 層要處理兩類核准：可釋放行程的與必須維持行程的 |
| 新增 | 各家預設讓 agent 讀得到家目錄與環境變數中的憑證 | 新增「每台機器的隔離基準」：env 白名單、讀取限制、egress allowlist、repo 信任政策 |

以上建議已補進 [open-questions.md](../open-questions.md)。

## 結論

- **真正的邊界在 motu 啟動 agent 的那一刻。** 各家的 sandbox 都只包 shell，環境變數預設繼承，家目錄預設可讀。motu 傳了哪些環境變數、載入了哪些設定來源、把哪些路徑與網域放進白名單，決定了核心思想第 5、6 條能不能落實。隔離基準值得在動工前就寫成 decision。
- **「暫停」不對稱。** 人在手機上的回應以小時計，只有 Claude 的 `defer` 能讓 agent 停下來而不佔行程；Codex 與 ACP 都要求行程活著等待。這讓執行層契約、motu 的實作語言與 durable 層三個待決事項綁在一起，宜一起決定。
- **差異集中在不標準化的部分。** 各家 loop 的骨架已經趨同，差異集中在 hooks、權限與 sandbox。這些正是 Cyclades 的 adapter 最需要深入、也最難抽象的地方。
