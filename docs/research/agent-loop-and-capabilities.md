# 拆開 agent loop，看清 motu 管得到哪裡

各家 coding agent 的 loop 骨架相同：每次 model request 都帶上 system prompt、工具定義與累積的對話歷史，模型回 tool call 就由 harness 執行並把結果回灌，直到模型回出不含 tool call 的訊息為止；這一整段在 SDK 裡是一次「不交還控制權」的呼叫，外部程式只能從事前的 options、事中的 hooks 與權限 callback、以及 interrupt／steer 介入。Agent 對自己所在環境的認知，全部來自 harness 注入的文字：Claude Code 注入 cwd、platform、shell、OS 版本與 git 狀態，Codex 注入 cwd、shell、日期、時區與網路設定，ACP 只標準化 `cwd` 與額外目錄；**沒有任何一家會告訴模型「你在哪台機器」**。能碰什麼由四層分別決定（工具集、權限規則與模式、hooks、OS sandbox），但沒有一層包住全部：Claude 的 sandbox 只包 Bash 與其子程序，Codex 的 sandbox 不管 MCP，兩家預設都讓子程序繼承含 secret 的環境變數，Codex 甚至預設不過濾名稱含 `KEY`、`TOKEN` 的變數。對 Cyclades 而言，這代表三件事：motu 要做到「全量稽核」與「可隔夜等待的核准」，必須在行程內接 Claude 的 `PreToolUse` hook，這直接影響執行層契約與 motu 能不能改用 Rust；「人只在需要判斷時出現」要把「需求決策」和「動作核准」分成兩種事件，並把核准集中在不可逆或跨信任邊界的動作；「內容與憑證留在原地」在預設設定下並不成立，motu 必須主動清空子程序環境、鎖定設定來源，並把 repo 內的 agent 設定檔當成不可信輸入。本報告以 2026-11-25 的官方文件與 openai/codex `main` 分支原始碼為準；多機控制平面的整體架構、ACP adapter 現況與認證條款已在先前的報告 [multi-machine-agent-control-plane.md](multi-machine-agent-control-plane.md) 討論過，這裡只在需要時引用其結論。

## 一次 query 是一個不交還控制權的多回合迴圈

### Claude Agent SDK：五個步驟，終止狀態寫在 `ResultMessage`

Claude Agent SDK 跑的就是 Claude Code CLI 的同一個 loop，TS 與 Python 版都內建一份原生 Claude Code binary，SDK 以子程序方式驅動它 ([agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop))。流程分五步：Claude 收到 prompt「along with the system prompt, tool definitions, and conversation history」，SDK 送出 `SystemMessage`（subtype `init`）；Claude 回 text 或 tool call，每個 content block 各送一則 `AssistantMessage`；SDK 執行工具並把結果回灌，hooks 可在這裡攔截、改寫或阻擋；重複到回應不含 tool call；最後送出 `ResultMessage`，帶 final text、token usage、cost 與 session ID。一個 turn 內的工具結果會自動回灌，「without yielding control back to your code」(同上)。唯讀工具（`Read`、`Glob`、`Grep`、標為 read-only 的 MCP 工具）可以並行，`Edit`、`Write`、`Bash` 依序執行；工具被拒時，模型收到的是一則 rejection 當作 tool result，通常會換方法繼續 (同上)。

停止條件全部寫在 `ResultMessage.subtype`：`success`、`error_max_turns`、`error_max_budget_usd`、`error_during_execution`（例如被 interrupt）、`error_max_structured_output_retries`，只有 `success` 帶 `result` (同上)。**`maxTurns` 與 `maxBudgetUsd` 預設都是無上限**；budget 只在每個 model response 回來後比對，所以實際花費可能超出「一個 response 加上仍在跑的 subagent」(同上)。另一個終止原因來自 hook：`PreToolUse` 回 `permissionDecision: "defer"` 時，回合以 `stop_reason: "tool_deferred"` 結束，之後可以 resume 那個 call ([SDK hooks](https://code.claude.com/docs/en/agent-sdk/hooks))。這是各家之中唯一「暫停後可續跑」的終止狀態。權限請求與 `AskUserQuestion` 則在 loop 內處理，不會結束 `query()` ([sessions](https://code.claude.com/docs/en/agent-sdk/sessions))。成本計量要看 `modelUsage`，`usage` 只涵蓋主 loop，會漏掉 subagent ([agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop))。

### Codex：無狀態的 Responses API 迴圈，turn 結束看 `turn/completed`

Codex 每次 model request 都重送完整的 `instructions`、`tools`、`input`，不使用 `previous_response_id`，讓每個請求無狀態以支援 Zero Data Retention ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))。模型回 `function_call`，Codex 執行後把 `function_call_output` 以 `call_id` 附加回 input 再送；模型改回 assistant message 時 turn 結束 (同上)。在 app-server 上，可靠的終止訊號是 `turn/completed`，`status` 為 `completed`、`interrupted` 或 `failed`；`error` notification 若帶 `willRetry: true`，turn 仍在進行 ([Codex App Server](https://learn.chatgpt.com/docs/app-server))。為了保住 prompt cache，Codex 對中途變更的權限或 cwd 一律附加新的 developer／user 訊息，不改寫舊訊息；中途改 tools、model、sandbox、approval 或 cwd 都會造成 cache miss ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))。

### ACP 與 OpenCode：v2 把「訊息已送達」和「回合結束」拆開

ACP v1 的 `StopReason` 有 `end_turn`、`max_tokens`、`max_turn_requests`、`refusal`、`cancelled` ([v1 Schema](https://agentclientprotocol.com/protocol/v1/schema.md))。v2（2026-11-20 進入 Preview，尚未凍結）改成 `session/prompt` 只回 `{ messageId }`，代表使用者訊息已插入；回合狀態改由 `state_update` 回報 `running`、`idle`、`requires_action`、`unknown`，stop reason 移到 `idle` 並新增 `error`，忙碌中仍可送 prompt ([v2 Migration](https://agentclientprotocol.com/protocol/v2/migration.md))。OpenCode 的 HTTP API 走同樣方向：`POST /api/session/{id}/prompt` 只代表排入佇列，官方建議搭配 wait 端點或 `session.execution.*` 事件判斷完成 ([OpenCode Server](https://opencode.ai/docs/server/))。

| 平台 | 回合結束訊號 | 「需要人」在 loop 中的形狀 | 可暫停後續跑 |
|---|---|---|---|
| Claude Agent SDK | `ResultMessage.subtype`＋`stop_reason` | `canUseTool` callback、`AskUserQuestion`，loop 不結束 | 有：`defer` → `tool_deferred` |
| Codex app-server | `turn/completed`（`completed`／`interrupted`／`failed`） | server → client 的 `requestApproval`、`tool/requestUserInput`，行程要活著等回覆 | 無原生對應 |
| ACP v2 | `state_update` 轉 `idle`（含 stop reason） | `session/request_permission`、`elicitation/create`；`state_update` 的 `requires_action` | 標準內無 |
| OpenCode | `session.execution.*` 事件 | `permission/{requestID}/reply` | 未查證 |

### Context window：compaction、截斷與 subagent 隔離

三家都在接近上限時自動 compaction，但做法不同。Claude Code 摘要舊歷史並送出 `compact_boundary`；早期指令可能遺失，持久規則應放 CLAUDE.md，因為它每次請求都重新注入；若單一輸出大到摘要後立刻又塞滿，嘗試數次後會停止並顯示 thrashing error ([agent-loop](https://code.claude.com/docs/en/agent-sdk/agent-loop))（[How Claude Code works](https://code.claude.com/docs/en/how-claude-code-works)）。Anthropic 的說明指出 compaction 後保留摘要與最近存取的 5 個檔案 ([Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents))。MCP 工具結果超過 25,000 tokens 時，Claude Code 存成檔案，以一則指出路徑的訊息取代 tool result ([SDK MCP](https://code.claude.com/docs/en/agent-sdk/mcp))。Codex 改呼叫 `/responses/compact`，回傳不透明的 `encrypted_content` compaction item 取代舊 input ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))；目前 `models.json` 中各 GPT 模型的單一 tool output 截斷在 **10,000 tokens**，context window 為 272,000 或 500,000 ([models.json](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json))。ACP 只「回報」compaction（`compaction_update`、`compaction_summary_chunk`），本次未查到 client 主動觸發 compaction 的標準方法 ([v1 Schema](https://agentclientprotocol.com/protocol/v1/schema.md))。

Claude 的 system prompt 在 session 第一個請求時被 snapshot，resume 時改 `append` 要等到下次 compaction 或新 session 才生效；`snapshot: false` 需 TS v0.3.257+／Python v0.2.153+。官方建議 mid-session 改指示時用下一則訊息或 hook 的 `additionalContext` ([Modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts))。

Subagent 是各家共用的 context 隔離手段。Claude 的非 fork subagent 只收到自己的 system prompt、Agent tool 給的 prompt、專案 CLAUDE.md 與工具定義，收不到父對話歷史，最後只有最終訊息回到父 agent；預設在背景執行，深度預設 3 層、並行上限 20（v2.1.219+），fork 型需 v2.1.302+ ([Subagents in the SDK](https://code.claude.com/docs/en/agent-sdk/subagents))。v2.1.210+ 會中和 subagent 最終訊息中偽造的 `<system-reminder>` 等控制 tag，這是把 subagent 輸出視為不可信輸入的具體實作 (同上)。Codex 的 subagent 繼承 parent 當下的 sandbox 與 approval，自訂 agent TOML 裡的 `sandbox_mode`、`approval_policy`、`mcp_servers` 不會生效；**非互動流程中，subagent 需要新 approval 的動作會直接失敗並回報給 parent** ([Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents))。Anthropic 的實驗顯示 subagent 可以在乾淨 context 中用掉數萬 token，只回傳約 1,000 到 2,000 token 的摘要；長任務單靠 compaction 不夠，要把狀態外部化到進度檔、JSON 功能清單與 git commit，讓新 session 從檔案重建 ([Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents))（[Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)）。

## Agent 對環境的認知全部來自注入的文字

### 注入了什麼、放在哪裡

Claude Code 把 CLAUDE.md 與「working directory, platform, shell, and OS version」放在對話中，不放 system prompt，所以不影響 system prompt cache ([Modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts))。它還會自行加入一串 system reminder：CLAUDE.md（附一行說明這些指示覆蓋預設行為）、output style、commit attribution、hook 的 `additionalContext`、可用 skills 與 subagents 的名稱和描述、檔案已在磁碟上變更的提示 (同上)。git 指示是 Bash 工具描述的一部分，git status snapshot 只在使用 `claude_code` preset 時出現 (同上)。**SDK 的 message stream 不包含這些 system reminder**；要看模型實際收到什麼，只能設 `OTEL_LOG_RAW_API_BODIES` 或用 `ANTHROPIC_BASE_URL` 指向會記錄 body 的 proxy (同上)。本次查到的官方頁面沒有寫明今日日期如何注入。

Codex 的 input 依部落格（2026-01）描述依序為：描述 sandbox 與 approval 的 `role=developer` 權限訊息、`developer_instructions`、由 AGENTS.md 串成的 user instructions（附 skill metadata）、`<environment_context>`、使用者訊息 ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))。目前原始碼已改為「world state」section 架構，environment 欄位包含 `cwd`、`shell`、`network_access`、`current_date`、`timezone`、網路需求與 subagent 清單 ([environment.rs](https://github.com/openai/codex/blob/main/codex-rs/core/src/context/world_state/environment.rs))；實際順序與 tag 是否仍與部落格一致，本次未逐行驗證。權限訊息有現成模板，例如 workspace-write 版寫「Editing files in other directories requires approval. Network access is {{ network_access }}」([permissions templates](https://github.com/openai/codex/tree/main/codex-rs/prompts/templates/permissions))。換句話說，**Codex 會直接告訴模型自己被關在什麼 sandbox 裡**，Claude 則把這些放在工具描述與 harness 行為中。

ACP 的 `session/new` 只標準化四個能塑形 context 的入口：`cwd`（必填絕對路徑）、`additionalDirectories`、`mcpServers`（必填），以及 agent 宣告支援時的 `systemPrompt` ([v1 Schema](https://agentclientprotocol.com/protocol/v1/schema.md))。`systemPrompt` 於 2026-11-06 stabilized，`append` 是基準、`override` 需另外宣告，override 只取代 agent 自己的預設指令，不改工具、MCP 或權限；Claude adapter v0.92.0 與 Codex adapter v2.3.0 已實作。RFD 明確把「用工作目錄的指令檔、環境變數或 CLI 旗標傳遞指令」排除在範圍外 ([Client-Provided System Prompt RFD](https://agentclientprotocol.com/rfds/client-system-prompt.md))。

| 資訊 | Claude Code／Agent SDK | Codex | ACP |
|---|---|---|---|
| cwd、shell | 注入對話（另有 platform、OS 版本） | `<environment_context>` | `cwd` 由 client 指定 |
| 日期、時區 | 官方頁面未寫明 | `current_date`、`timezone`（可關） | 無 |
| git 狀態 | 僅 preset 有 snapshot | 未見 | 無 |
| sandbox／權限描述 | 工具描述與 harness 行為 | 專屬 developer 權限訊息 | 無 |
| 主機名稱 | 無 | 無 | 無 |
| 指令檔 | CLAUDE.md（也讀 AGENTS.md） | AGENTS.md（預設 32 KiB） | 不在標準內 |
| Skills | 啟動時只載描述 | 只載 name／description | `unstable_agent_skills` RFD |
| MCP 工具 | tool search 延遲載入 schema | 全部列在 `tools` | `mcpServers` |

### 指令檔、skills 與 MCP 的探索規則

`settingSources` 省略時等同 `["user","project","local"]`，與 CLI 讀同樣的設定；傳 `[]` 時不載入 user、project、local 設定與 CLAUDE.md ([Use Claude Code features in the SDK](https://code.claude.com/docs/en/agent-sdk/claude-code-features))。但有五類輸入**不受 `settingSources` 控制、一律讀取**：managed policy（含 server-managed settings，SDK 無法停用）、`~/.claude.json`、auto memory 目錄、以 claude.ai 登入時的 claude.ai MCP connectors（`mcpServers: {}` 擋不住，需 `strictMcpConfig: true` 等設定），以及 `~/.claude/settings.json` 中的 `sandbox.credentials` 項目。官方直接警告不要依賴預設 `query()` 選項做 multi-tenant 隔離 (同上)。

Codex 的 AGENTS.md 從 `$CODEX_HOME` 取全域檔，再從 project root（預設含 `.git` 的目錄）往下走到 cwd，每層最多一個檔，由 root 往下串接 ([Custom instructions with AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md))。`project_doc_max_bytes`（預設 32 KiB）在 AGENTS.md 頁說是合併上限，在 [Advanced Configuration](https://learn.chatgpt.com/docs/config-file/config-advanced) 與 Config Reference 卻寫成每檔上限，兩處不一致。專案層 `.codex/config.toml`、hooks 與 rules 只在 trusted project 才載入，而且專案層會忽略 `openai_base_url`、`model_provider` 等改變憑證或 telemetry 的 key (同上)。OpenCode 以 AGENTS.md 為主，目錄缺檔時退回 `CLAUDE.md`，全域缺檔時讀 `~/.claude/CLAUDE.md` ([OpenCode Rules](https://opencode.ai/docs/rules/))；Gemini CLI 預設讀 `GEMINI.md`，要設 `context.fileName` 才讀 AGENTS.md ([Gemini CLI configuration](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md))。AGENTS.md 已由 Linux Foundation 旗下的 Agentic AI Foundation 治理，宣稱超過 60k 開源專案採用 ([agents.md](https://agents.md/))；跨工具時它是最大公約數。

Skills 在各家都採 progressive disclosure：啟動時只放 name 與 description，用到才讀全文 ([agentskills.io](https://agentskills.io/))。Codex 從 `.agents/skills` 逐層往上、`$HOME/.agents/skills`、`/etc/codex/skills` 探索 ([Build skills](https://learn.chatgpt.com/docs/build-skills))；Antigravity 的 workspace skill 也改到 `.agents/skills/` ([Antigravity: Migrate from Gemini CLI](https://antigravity.google/docs/cli/gcli-migration))。Claude SDK 沒有程式化註冊 skill 的 API，只能放檔案 ([claude-code-features](https://code.claude.com/docs/en/agent-sdk/claude-code-features))。MCP 方面，Claude Code 預設以 tool search 延遲載入 MCP schema，只有工具名稱與 server instructions 佔 context ([SDK MCP](https://code.claude.com/docs/en/agent-sdk/mcp))。延遲載入的效益很具體：Anthropic 量到 5 個 MCP server、58 個工具在對話開始前就佔約 55K token，改用 Tool Search 後 context 消耗少約 85% ([Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use))。

### 環境變數的繼承規則各家相反

Claude TS SDK 的 `env` 一旦設定就「replaces the subprocess environment instead of merging with `process.env`」([TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript))，Python SDK 的 `env` 則是合併到繼承的環境 ([Subagents in the SDK](https://code.claude.com/docs/en/agent-sdk/subagents))。Codex 由 `shell_environment_policy` 控制，`inherit` 可為 `all`、`core`、`none`；**`ignore_default_excludes` 預設為 `true`，也就是預設不移除名稱含 `KEY`、`SECRET`、`TOKEN` 的變數** ([Advanced Configuration](https://learn.chatgpt.com/docs/config-file/config-advanced))。`inherit` 本身的預設值本次未從文件取得。Codex sandbox 內的子程序會被設 `CODEX_SANDBOX`（macOS 為 `seatbelt`）與網路關閉時的 `CODEX_SANDBOX_NETWORK_DISABLED=1`，這是模型透過指令得知自己身處 sandbox 的另一條路 ([spawn.rs](https://github.com/openai/codex/blob/main/codex-rs/core/src/spawn.rs))。Gemini CLI 會自動從 cwd 往上搜尋並載入 `.env`，env 遮罩設定 `security.environmentVariableRedaction.enabled` 預設 `false`，而且文件不同章節的設定名稱互相矛盾 ([Gemini CLI configuration](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md))。

## 四層限制各管一段，沒有一層包住全部

### 權限評估：Claude 六段、Codex 兩軸

Claude 的權限依固定順序評估：hooks → deny rules → ask rules → permission mode → allow rules → `canUseTool` ([SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions))。三個細節會影響設計。第一，**hook 回 `allow` 不會跳過 deny 與 ask rule**，deny rule 與 hook deny 在 `bypassPermissions` 下仍然有效。第二，`allowedTools` 只是「自動核准」，不限制模型只能用這些工具；要讓工具從請求中消失得用 `disallowedTools` 裸名或 `tools`。第三，**被前面步驟自動核准的呼叫永遠不會到 `canUseTool`**，要稽核全部呼叫只能用 `PreToolUse` hook (同上)。模式方面，`dontAsk` 把所有會提示的呼叫直接拒絕，適合 headless；`bypassPermissions` 在 TS 需 `allowDangerouslySkipPermissions: true`，以 root 執行且不在受認可 sandbox 時拒絕啟動；subagent 自設的 `bypassPermissions` 一律不套用（v2.1.267+）(同上)。Path rule 有陷阱：`Edit(path)` 才涵蓋所有寫檔工具，寫成 `Write(path)` 不生效；`Edit(//secrets/**)` 擋得住檔案工具與 shell 重導，擋不住 Claude 執行的 script 自行開檔，要 OS 強制得靠 sandbox (同上)。

Codex 把限制拆成兩軸。sandbox 模式為 `read-only`、`workspace-write`、`danger-full-access`，app-server 另有 `externalSandbox`；approval policy 目前只剩 `on-request`、`never`、`granular`，**`untrusted` 已移除、`on-failure` 已 deprecated**，但 TS SDK 的 `ApprovalMode` 型別仍列出這兩個舊值 ([Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security))（[threadOptions.ts](https://github.com/openai/codex/blob/main/sdk/typescript/src/threadOptions.ts)）。`--full-auto` 已不支援 (同上)。上層還有 Starlark 寫的 execpolicy `.rules`（仍標 experimental，多條匹配取最嚴格）、Beta 的 permission profiles，以及 managed `requirements.toml` 限制使用者可選的值 ([Rules](https://learn.chatgpt.com/docs/agent-configuration/rules))（[Permissions](https://learn.chatgpt.com/docs/permissions)）。`approvals_reviewer = "auto_review"` 讓 reviewer agent 先審，critical risk 一律拒絕、失敗或 timeout 都 fail closed ([Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security))。

其他家各有一套政策語言，互不相通：Gemini CLI 用 TOML policy engine 與 `default`／`auto_edit`／`plan`／`yolo` 四種 approval mode；Antigravity CLI（`agy`）用 `action(target)` 規則，優先序 Deny > Ask > Allow，並把 `read_file`／`write_file` 的授權路徑直接加入 sandbox 白名單 ([Antigravity Permissions](https://antigravity.google/docs/permissions?tab=cli))；OpenCode V2 用有序的 `{action, resource, effect}` 陣列，最後符合者勝、無符合時預設 ask，預設讀 `*.env` 要 ask ([OpenCode Permissions](https://opencode.ai/docs/permissions/))。Gemini CLI 的 policy engine 與 plan mode 細節取自搜尋摘要，未全文閱讀。ACP 只標準化「執行時詢問」（`session/request_permission` 的 `allow_once`、`allow_always`、`reject_once`、`reject_always`），不標準化政策本身 ([v1 Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls.md))。

### Hooks：Claude 是強制點，Codex 明說只是 guardrail

Claude SDK 的 hooks 在應用程式行程內執行、不耗 context，TS 支援約 30 種事件，Python 只支援其中 10 種；`PreToolUse` 可回 `allow`／`deny`／`ask`／`defer` 並改寫輸入，`PostToolUse` 可以改寫內建與 MCP 工具的輸出 ([SDK hooks](https://code.claude.com/docs/en/agent-sdk/hooks))。程式 callback 與 settings.json 的檔案 hooks 會並行，兩者都在 subagent 內觸發 ([claude-code-features](https://code.claude.com/docs/en/agent-sdk/claude-code-features))。Codex 也有 `PreToolUse`、`PermissionRequest`、`PreModelRequest` 等 14 種事件，非 managed hook 要先 review 並以 hash 記錄 trust；但文件寫明 `PreToolUse` 錯誤、timeout 或格式錯誤時工具可能照跑，hooks 是 guardrail 而非完整的 enforcement 邊界，而且 hosted tool（如 WebSearch）不經過 hooks ([Hooks](https://learn.chatgpt.com/docs/hooks))。ACP 標準內沒有 hooks；本次沒找到 ACP 官方明文說明「刻意不標準化 hooks」，這點屬推論。

### Sandbox：只包 shell，不包其他工具

Claude Code 的 sandbox 預設關閉，**只包 Bash、PowerShell、Monitor 與其子程序**；Read、Edit、Write、WebFetch、MCP servers、hooks 都在 sandbox 外。開啟後預設仍**可讀幾乎整台機器，包括 `~/.ssh` 與 `~/.aws/credentials`**，子程序繼承 Claude Code 的環境變數（含 secret）([Sandboxing](https://code.claude.com/docs/en/sandboxing))。網路全部經本機 proxy 依 hostname 比對 `allowedDomains`（預設空），預設 proxy 不終止 TLS；指令在 sandbox 失敗時，Claude 可以帶 `dangerouslyDisableSandbox` 重試，是否需要核准依模式而定，`bypassPermissions` 下不問 (同上)。憑證保護要另外設定：`sandbox.credentials.envVars` 可 deny 或 mask（mask 由 proxy 對允許的 host 代入真值，需 TLS termination），`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` 對所有子程序移除憑證 (同上)。

Codex 的 sandbox 套用在所有 spawned commands，macOS 用 Seatbelt、Linux 用 bwrap 加 seccomp ([Sandbox](https://learn.chatgpt.com/docs/sandboxing))。workspace-write 下網路預設關閉，writable root 中的 `.git`、`.agents`、`.codex`、`.aws` 遞迴唯讀 ([Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security))。但 **MCP 工具不受 Codex sandbox 管控** ([Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/))，network proxy 也不過濾 web search、connector、MCP server 連線與模型請求 ([Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security))。app-server 的 `thread/shellCommand` 是使用者發起、在 sandbox 外執行的指令 ([Codex App Server](https://learn.chatgpt.com/docs/app-server))。官方提醒：若以容器為邊界在容器內用 `danger-full-access`，惡意專案可以外洩容器內可存取的資料，**包括 Codex 自己的憑證** ([Agent approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security))。Gemini CLI 的 Seatbelt 預設 profile 是 `permissive-open` ([Gemini CLI sandbox](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/sandbox.md))；Antigravity 的 terminal sandbox 機制本次未讀。

### 實際事件集中在「repo 設定檔在信任前生效」

Prompt injection 目前沒有可靠防禦。Simon Willison 的 lethal trifecta 指出，同時具備存取私人資料、接觸不可信內容、能對外通訊三種能力，就可能被誘騙外洩資料，唯一可靠的做法是不要組出完整三合一 ([The lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/))；Meta 的「Agents Rule of Two」主張同一 session 最多具備其中兩項，此摘要取自搜尋結果，原文未全文閱讀 ([Meta AI](https://ai.meta.com/blog/practical-ai-agent-security/))。2025 到 2026 的 coding agent 漏洞有共同模式：Claude Code 的 GHSA-ph6w-f82w-28w6（repo 內 `.claude/settings.json` 的 hooks 未經確認即執行）、CVE-2025-59536（repo 設定自動核准 `.mcp.json` 的 MCP server，在信任對話框前執行指令）、CVE-2026-21852（repo 設定以 env 把 `ANTHROPIC_BASE_URL` 指向攻擊者，在使用者信任專案前就帶出完整 API key）([Check Point Research](https://research.checkpoint.com/2026/rce-and-api-token-exfiltration-through-claude-code-project-files-cve-2025-59536/))；各來源對 CVE 與 GHSA 編號的對應不一致。Cursor 的 CVE-2025-54136 則是已核准的 MCP 設定被替換後不再提示 ([NVD](https://nvd.nist.gov/vuln/detail/CVE-2025-54136))。Codex 雲端曾把 branch name 未過濾傳入 shell，可取得 GitHub OAuth token ([BeyondTrust](https://beyondtrust.com/blog/entry/openai-codex-command-injection-vulnerability-github-token))。GitHub MCP 的「toxic agent flow」不需要工具被入侵，只靠公開 issue 中的指令就讓 agent 把私有 repo 資料寫進公開 PR ([Invariant Labs](https://invariantlabs.ai/blog/mcp-github-vulnerability))。

人工核准本身的效果有限。Anthropic 統計使用者實際接受 **93%** 的手動 permission prompt ([auto mode](https://www.anthropic.com/research/claude-code-auto-mode))，sandbox 在內部使用中減少 **84%** 的 permission prompt ([Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing))。auto mode 的 classifier 刻意 reasoning-blind，只看使用者訊息與工具呼叫，不看 agent 自己的文字；在真實 overeager 動作上的漏判率為 17%（n=52），官方原話是「It is not a drop-in replacement for careful human review on high-stakes infrastructure.」([auto mode](https://www.anthropic.com/research/claude-code-auto-mode))。

## 外部程式有五個槓桿可以影響 loop

| 槓桿 | Claude Agent SDK | Codex app-server | ACP | OpenCode |
|---|---|---|---|---|
| 啟動前設定 | `Options`：`cwd`、`settingSources`、`tools`、`permissionMode`、`sandbox`、`env`、`systemPrompt`、`spawnClaudeCodeProcess` 等 | `thread/start`：`cwd`、`sandbox`、`approvalPolicy`、`permissions`、`dynamicTools` | `session/new`：`cwd`、`additionalDirectories`、`mcpServers`、`systemPrompt` | `opencode.jsonc`、HTTP API |
| 事中攔截 | 行程內 hooks、`canUseTool` | server request（approval、user input、dynamic tool） | `request_permission`、elicitation | permission reply |
| 工具注入 | `createSdkMcpServer`（行程內） | `dynamicTools`（實驗性）、MCP | `mcpServers`（v2 唯一管道） | MCP |
| 中途操作 | `interrupt()`、`streamInput()`、`setPermissionMode()`、`setModel()` | `turn/steer`、`turn/interrupt`、`thread/inject_items` | `session/cancel`、v2 `tool_call/cancel` | interrupt |
| 續接與分支 | `resume`、`forkSession`、`resumeSessionAt`、`rewindFiles()` | `thread/resume`、`thread/fork`、`thread/revert` | `session/resume`；fork 仍 unstable | fork、revert |

Claude 的中途控制（`interrupt`、`setPermissionMode`、`setModel`、`applyFlagSettings`）只在 streaming input 模式下可用 ([TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript))（[streaming-vs-single-mode](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode))。tool call 進行中送入的訊息會在那些呼叫結束後送達；`interrupt()` 讓當前 response 以 `error_during_execution` 結束、session 保持開啟 (同上)。Session 以 JSONL 存在 `~/.claude/projects/<encoded-cwd>/`，v2.1.223+ 可跨目錄依 ID 查找，**但 session 檔必須在同一台機器**；跨主機要實作 `sessionStore` adapter（子程序仍先寫本機，dual-write，resume 時 `cwd` 要一致）([sessions](https://code.claude.com/docs/en/agent-sdk/sessions))。fork 只分支對話，不分支檔案系統；file checkpoint 不還原 Bash 指令與 subagent 的修改 ([file-checkpointing](https://code.claude.com/docs/en/agent-sdk/file-checkpointing))。TS 的實驗性 V2 session API（`createSession()`）已在 TS SDK 0.3.142 移除 ([sessions](https://code.claude.com/docs/en/agent-sdk/sessions))。

Codex 的 `turn/start` 覆寫值會「黏」在 thread 上成為後續 turn 的預設，只有 `outputSchema` 限當次；`turn/steer` 必須帶 `expectedTurnId`，不接受 model、cwd、sandbox 覆寫 ([Codex App Server](https://learn.chatgpt.com/docs/app-server))。`thread/inject_items` 可以把原始 Responses API item 加進模型可見的 history 而不啟動 turn，`thread/revert` 移除指定 turn 之後的歷史但不改本機檔案 (同上)。app-server 是目前唯一官方支援的程式化介面（`codex mcp-server` 已移除），但官方明寫「experimental and isn't supported for production workloads」([Codex MCP server removal](https://learn.chatgpt.com/docs/mcp-server))。兩個 SDK 走的路不同：**TS SDK 實際是 spawn `codex exec --experimental-json`，無法回應 approval**；Python SDK 則啟動 `codex app-server --listen stdio://` ([exec.ts](https://github.com/openai/codex/blob/main/sdk/typescript/src/exec.ts))（[client.py](https://github.com/openai/codex/blob/main/sdk/python/src/openai_codex/client.py))。非 loopback 的 websocket listener 在 rollout 期間預設允許未驗證連線，遠端開放前必須設 `--ws-auth` ([Codex App Server](https://learn.chatgpt.com/docs/app-server))。

ACP v2 拿掉了 client 端的 `fs/*` 與 `terminal/*`，理由是 IDE 支援不一致、許多 agent 改用自己的 sandbox；client 想提供工具時改提供 MCP server，agent sandbox 與檔案系統存取設定列為「未來探討」 ([v2 Client FS & Terminal RFD](https://agentclientprotocol.com/rfds/v2/client-filesystem-terminal-capabilities.md))。結果是透過 ACP 時，client 對「agent 讀寫了哪些檔」只能從 tool call 的 `kind`、`locations` 與 diff 推得，這些都是 agent 自報。

## 對 Cyclades 的意涵

本節是推論，依據前四節查證過的事實與 Cyclades 的 [charter.md](../charter.md)、[scenarios.md](../scenarios.md)、[open-questions.md](../open-questions.md)。引用到的事實沿用前文來源，不重複標註。

### motu 的 adapter 能控制與觀察的範圍，取決於它離 loop 多近

把介入點依距離排開，可以看出 adapter 能做什麼。**行程內接 Claude Agent SDK** 時，motu 能在啟動前鎖定設定來源與工具集，在事中透過 `PreToolUse` 看到每一個工具呼叫（包含被 allow rule 自動放行、永遠不會到 `canUseTool` 的那些），用 `defer` 讓回合結束、釋放行程，之後再續跑；它也能注入行程內 MCP 工具。它看不到的是 system reminder 與實際送給模型的完整 body，SDK stream 不含這些。**接 Codex app-server** 時，motu 能收到 approval 與 user input 的 server request，用 `item/started` 做全量觀察，用 `thread/inject_items` 補脈絡；但 Codex hooks 不是強制邊界，approval 沒有 `defer`，行程必須活著等回覆。**經 ACP** 時，motu 只剩 `session/new` 的四個入口、事後的權限回覆與取消，看不到 hook 層級的事件，檔案存取只有 agent 自報。**經 Orca CLI** 時，介入點完全取決於 Orca 對外暴露什麼，目前沒有證據顯示它能把 agent 的權限請求或 `PreToolUse` 等級的事件往外送。

這對 open-questions 第 1 項的後半段有直接影響。`tech-stack.md` 已記錄「motu 只透過行程外介面溝通時可改用 Rust」，本次查證補上代價：一旦 motu 不在行程內接 Claude SDK，Claude 路徑就失去 `defer` 與全量稽核，前者是讓核准隔夜等待而不佔行程的唯一原語，後者是唯一能看到所有被自動放行之呼叫的位置。所以 Rust 化的判斷條件可以寫得更具體：契約若要求「可延後的核准」或「全量工具稽核」這兩項中任一項，Claude 路徑就需要 TS 或 Python 行程。

契約的「需要人」「做完了」「失敗了」事件也要按各家的實際形狀設計。Claude 的權限請求與 `AskUserQuestion` 發生在 loop 內，不會結束 `query()`，所以「需要人」必須從 callback 內部發出，不能等回合結束才判斷；「做完了」與「失敗了」要同時看 `ResultMessage.subtype` 與 `stop_reason`，其中 `tool_deferred` 是第四種狀態「暫停中」。Codex 以 `turn/completed.status` 判斷，ACP v2 以 `state_update` 轉 `idle` 判斷。另外，`maxTurns` 與 `maxBudgetUsd` 預設無上限，Codex 非互動 subagent 的 approval 會直接失敗並回報 parent，這兩點都意味著 motu 要主動設上限，並把 subagent 的失敗轉成可見事件。

### 「人只在需要判斷時出現」要拆成兩種事件

核心思想第 4 條把「需要人的決定」和「不可逆的事」並列，查證結果顯示兩者在各家是不同的機制。需求決策對應 Claude 的 `AskUserQuestion`、Codex 的 `tool/requestUserInput`（1 到 3 題，帶 `autoResolutionMs`）與 ACP 的 elicitation，形狀正好是 scenarios.md 想要的選擇題與簡答題。動作核准對應 Claude 的權限 callback 與 hook、Codex 的 `requestApproval`、ACP 的 `request_permission`。建議契約把它們分成兩種事件，因為人的回答方式、可等待的時間與預設逾時行為都不同。

動作核准的頻率要壓低，這有數據佐證：93% 的手動核准被接受，sandbox 能減少 84% 的提示。可行的組合是：Claude 端用 `dontAsk` 搭配 allow rules 讓邊界內的動作自動執行，再用 `PreToolUse` hook 把不可逆或跨信任邊界的動作（push 受保護 branch、部署、對外傳資料、修改 agent 自身權限）回 `defer` 送到 herald；Codex 端用 `granular` approval，必要時加 `auto_review`，真正需要人的規則寫成 managed `requirements.toml` 的 `prompt-user`，由 motu 以 `requiredHumanApproval` 接收。這裡有兩個要注意的限制。Codex 的 hook 失敗可能讓工具照跑，所以 Codex 上的「不可逆動作一定問人」要靠 sandbox 與 execpolicy，不能只靠 hook。Codex approval 必須讓行程活著等，herald 回覆若以小時計，motu 要決定是維持行程、還是逾時後 `decline` 並記錄待辦。

送給人的問題要帶「足以讓人回答的脈絡」，但這段脈絡本身是不可信內容的轉述。auto mode classifier 採 reasoning-blind 的理由同樣適用：核准訊息應以結構化參數（指令、目標路徑、網域、branch）為主，agent 的自然語言理由放在次要位置並標明來源。

### 「內容與憑證留在原地」在預設設定下有六個漏洞

第一，**子程序環境繼承**。Claude 預設讓子程序繼承含 secret 的環境變數，Codex 預設不過濾 `KEY`、`TOKEN` 類變數，Gemini CLI 會自動載入 `.env`。motu 自己連 delos 的 token 若放在環境變數，agent 執行的任何指令都讀得到，等於讓 agent 可以冒充這台機器。motu 應在 TS 端利用 `env` 的取代語意只傳白名單變數，Claude 加設 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`，Codex 設 `inherit = "core"` 或關掉 `ignore_default_excludes`。

第二，**sandbox 預設可讀家目錄**。Claude sandbox 開啟後仍可讀 `~/.ssh` 與 `~/.aws/credentials`，而且 Read、WebFetch、MCP 在 sandbox 外；Codex 預設讀取範圍是 `fullAccess`。各台機器上 agent CLI 自己的登入狀態（`~/.claude`、`~/.codex/auth.json`）也在可讀範圍內，Codex 文件已明說惡意專案可外洩 Codex 憑證。「憑證留在原地」只保證憑證不經過 delos，不保證 agent 讀不到它。要做到後者，需要 `denyRead`、permission deny rule 與 sandbox 三者並用，或改以容器為邊界。

第三，**sandbox 管不到的 egress**。MCP server、Codex 的 web search 與 connector、Claude 的 WebFetch 都不經 sandbox 的網路 proxy，git push 與開 PR 也是外洩管道。Cyclades 自己還多一條：herald 送到 Telegram 的問題與摘要。若訊息內容包含 repo 內容，核心思想第 5 條「入口只傳遞人需要的部分」的邊界就由 motu 產生摘要的方式決定，這條管道應該納入 lethal trifecta 的分析。

第四，**repo 設定檔在信任前生效**。上述 CVE 全部屬於這一類。motu 若要「自己挑機器、準備環境、開 agent」，就會在無人監看下 clone 與開啟 repo。建議預設 `settingSources` 不含 `project`，或只在 repo 已列入白名單時才載入；Codex 端維持專案未 trusted 的狀態，讓專案層 config、hooks 與 rules 不生效。

第五，**不受 SDK 控制的輸入**。Claude 的 managed policy、`~/.claude.json`、auto memory 與 claude.ai connectors 一律讀取；以 claude.ai 登入時，`mcpServers: {}` 擋不住 connectors。motu 要讓各台機器行為一致，必須明確設 `strictMcpConfig`、`CLAUDE_CONFIG_DIR` 與 auto memory 開關，並在能力宣告中回報這台機器有哪些無法關閉的輸入。

第六，**TS 與 Python 的 `env` 語意相反**。若之後 motu 的某些路徑改用 Python SDK，同一份設定會從「只傳白名單」變成「繼承全部再合併」，這是不會出錯訊息的漏洞。

### Agent 不知道自己在哪台機器，要由 motu 告訴它

查證過的三家都沒有注入主機名稱。Claude 給 cwd、platform、shell、OS 版本，Codex 給 cwd、shell、日期、時區與網路設定，ACP 只給 cwd。模型可以自己跑 `hostname`，但這不能當作身分依據。建議分兩層處理：delos 以 motu 的節點身分判斷工作在哪台機器，從不採信 agent 的自我描述；給 agent 的機器脈絡則由 motu 注入，內容包括機器名稱、這台有哪些環境與憑證、可用的其他機器。

注入位置有幾個選項，各有代價。ACP 與 Claude 的 `systemPrompt` append 最直接，但 Claude 的 system prompt 會 snapshot，中途改變要靠 `additionalContext`；放在 system prompt 也會讓不同機器無法共用 prompt cache，Claude 的 `excludeDynamicSections` 正是為此把每機器資訊移到第一則 user message。Codex 用 `developer_instructions`，中途變更以附加訊息處理以免 cache miss。用 user 層級的 CLAUDE.md 或 AGENTS.md 寫機器資訊最省事，但它取決於 `settingSources`，而且 OpenCode 會讀 `~/.claude/CLAUDE.md`，可能把 Claude 專用的內容帶進別家。另一個選項是由 motu 提供一個 MCP 工具，讓 agent 查詢目前的機器與其他機器的能力；這同時是 scenarios.md「想要被記得的事」中「哪台有什麼環境與憑證」的自然介面，也受 tool search 延遲載入的好處，代價是 agent 要知道去查。

### 可以回饋到 open-questions 的發現

| 待決事項 | 本次發現 | 建議補進的內容 |
|---|---|---|
| 1. 執行層契約 | 「需要人」在 Claude 發生於 loop 內；終止狀態有 `tool_deferred`；Codex approval 需行程存活 | 事件分「需求決策」與「動作核准」兩種，每個事件帶「可否暫停後續跑」旗標；終止狀態加「暫停中」 |
| 1. motu 改用 Rust 的前提 | 全量稽核與 `defer` 只能在 Claude SDK 行程內取得 | 把判斷條件寫成：契約要求這兩項之一，Claude 路徑就需要 TS／Python |
| 2. Orca adapter spike | ACP 與 CLI 路徑看不到 hook 層級事件 | spike 驗證項目加上：能否攔截被自動放行的工具呼叫、能否延後核准、能否設定子程序環境與 sandbox |
| 3. Claude SDK adapter | 預設會讀 user／project 設定、managed policy、claude.ai connectors | 最小版本就要鎖定 `settingSources`、`strictMcpConfig`、`CLAUDE_CONFIG_DIR`、auto memory、`env` 白名單、`maxTurns`／`maxBudgetUsd` |
| 7. 公司機器 | Claude managed policy 與 server-managed settings 無法由 SDK 停用；Codex `requirements.toml` 可限制 sandbox 與 approval | 公司機器的有效設定由公司政策決定，motu 要在能力宣告中回報實際生效的權限上限 |
| 8. 人直接接手 | Claude session 檔綁本機路徑與 cwd，SDK stream 看不到另一個行程的操作 | 接手偵測要靠 session 檔變動或 hooks（例如 `SessionStart`），不能靠 adapter 自己的 stream |
| 9. 記憶專案介面 | MCP 工具定義會佔 context，tool search 可延後載入；MCP 在 Codex 不受 sandbox 管 | 記憶用 MCP 時，寫入端也是一條 egress，要列入安全分析 |
| 10. durable 層 | Claude 有 `defer`，Codex 沒有 | durable 層要處理兩類核准：可釋放行程的與必須維持行程的 |
| 新增 | 各家預設讓 agent 讀得到家目錄與環境變數中的憑證 | 新增一項「每台機器的隔離基準」：env 白名單、讀取限制、egress allowlist、repo 信任政策 |

## 結論

查證前容易把「憑證留在原地」理解成「憑證不經過 delos」，查證後發現這只解決了一半。各家的 sandbox 都只包 shell，環境變數預設繼承，家目錄預設可讀，所以真正的邊界在每台機器上 motu 啟動 agent 的那一刻：它傳了哪些環境變數、載入了哪些設定來源、把哪些路徑與網域放進白名單。motu 因此不只是轉送訊息的常駐程式，它是每台機器上唯一能落實核心思想第 5、6 條的元件，隔離基準值得在動工前就寫成 decision。

另一個改變理解的發現是「暫停」的不對稱。人在手機上的回應以小時計，只有 Claude 的 `defer` 能讓 agent 停下來而不佔行程；Codex 與 ACP 都要求行程活著等待。這讓執行層契約、motu 的實作語言與 durable 層三個待決事項綁在一起，宜一起決定。各家 loop 的骨架已經趨同，差異集中在 hooks、權限與 sandbox 這些不在任何標準裡的部分，而這正是 Cyclades 的 adapter 最需要深入、也最難抽象的地方。
