# 執行層契約

狀態：accepted，2026-11-27。

## 背景

motu 透過 adapter 驅動各家 agent（見 [execution-adapters.md](execution-adapters.md)）。契約是 motu 核心與 adapter 之間的介面：核心只認得契約裡的指令、事件與狀態，各家的原生 ID、欄位與流程留在 adapter 內（核心思想第 7 條）。契約從入口的需求往下推，依據是 [agent-loop-and-capabilities.md](../research/agent-loop-and-capabilities.md) 查證的各家行為，以及 2026-11-27 與使用者逐題確認的四個選擇。

## 決定

### 1. 指令

| 指令 | 參數 | 行為 |
|---|---|---|
| `start` | `workId`、agent 種類、工作目錄、prompt、要注入的機器脈絡、上限（回合數、預算）、隔離基準 | 開始一件工作。`workId` 由 Cyclades 產生，各家原生的 session／thread ID 只存在 adapter 內 |
| `send` | `workId`、文字 | 工作正在跑：**插話**，送進目前的回合。工作在等需求決策或已結束：用 resume 把文字當成下一則訊息送進去 |
| `answerApproval` | `workId`、`approvalId`、`allow`／`deny`／`stop` | 回覆動作核准 |
| `stop` | `workId` | 中斷目前的回合，工作停止 |
| `status` | `workId` | 查目前狀態 |

### 2. 事件

| 事件 | 內容 | 備註 |
|---|---|---|
| `started` | `workId` | |
| `toolCall` | 工具名稱、參數摘要 | **選用能力**，見第 5 節 |
| `needsDecision` | 問題、選項（選擇題）或作答提示（簡答題） | 由「結束回合」產生，見第 3 節 |
| `needsApproval` | `approvalId`；結構化的動作描述（種類、指令、路徑、網域、branch）；agent 自己寫的理由；`pausable` | agent 的理由是不可信內容，herald 要放在次要位置並標明來源 |
| `approvalExpired` | `approvalId`、被拒絕的動作 | 逾時後自動拒絕並記成待辦，見第 4 節 |
| `completed` | 摘要、產出（branch、commit、PR） | |
| `failed` | 原因分類：超過上限、執行錯誤、被中斷 | subagent 因核准失敗也要轉成這個事件或 `needsApproval`，不能只回報給父 agent |
| `stopped` | | 回應 `stop` |
| `usage` | token 與費用 | 能回報的 adapter 才送 |

### 3. 需求決策用「結束回合」處理

- 指令檔規定：需要人做決定時，agent 把問題與選項寫成這一回合的最後一則訊息，然後結束回合。
- adapter 看到回合結束、最後一則訊息是提問，就送出 `needsDecision`，行程可以放掉。
- 人回答後，核心用 `send` 送出答案，adapter 以 resume 接回同一個 session。
- 提問要有固定格式。支援強制結構化輸出的 adapter（Claude `outputFormat`、Codex `outputSchema`）用 schema；不支援的（Gemini over ACP）靠指令檔規定格式，adapter 解析失敗時退回當成簡答題。
- 各家原生的提問工具（Claude `AskUserQuestion`、Codex `requestUserInput`）能停用就停用；停用不了的，adapter 轉成 `needsDecision`，等待規則比照第 4 節。

### 4. 動作核准

- 選項只有三個：**允許、拒絕、停止**。「之後同類動作都放行」不在聊天裡設定，要改各台機器的隔離基準。
- `pausable` 表示這個核准能不能先放掉行程：
  - Claude：可以，用 `defer` 結束回合，人回覆後 resume。等多久都可以。2026-11-27 實作確認：resume 同一個 session 後，被延後的那個 tool call 會重新進入 `PreToolUse` hook，hook 依 tool call ID、工具名稱與原始指令比對後套用人的答案（[Hooks 文件](https://code.claude.com/docs/en/hooks#defer-a-tool-call-for-later)）。官方只保證一次延後一個 tool call。
  - Codex、Gemini：不行，行程要活著等。**預設等 30 分鐘**，逾時就替人回覆拒絕，送出 `approvalExpired`，並把「這個動作等你核准」記成待辦。人之後核准時，核心開新回合請 agent 重做。
- 動作核准從 callback 或 hook 內部發出，不等回合結束才判斷。
- push、開 PR、merge 由 motu 代為執行，agent 不持有憑證（見 [isolation-baseline.md](isolation-baseline.md) 第 6 節）。推到工作專屬 branch 自動放行；其他由 motu 送出 `needsApproval`。

### 5. 能力宣告

每個 adapter 啟動時宣告自己的能力，核心與 herald 依此決定行為與介面上要顯示什麼。全量工具稽核列為能力，不強制。

| 能力 | Claude（行程內 SDK） | Codex（app-server） | Gemini（`agy acp`） |
|---|---|---|---|
| `auditAllToolCalls` | 是（`PreToolUse`） | 是（`item/started`） | 是（ACP 的 `tool_call` 包含自動執行的呼叫，2026-11-27 spike 確認） |
| `pausableApproval` | 是 | 否 | 否 |
| `steer` | 是（`streamInput`） | 是（`turn/steer`） | 是（回合進行中送 ACP prompt 會變成 steer） |
| `resume` | 是 | 是 | 是 |
| `fork` | 是 | 是 | 否（只有 CLI 有 `/fork`） |
| `structuredOutput` | 是 | 是 | 否（`--json-schema` 只在 print 模式） |
| `contextInjection` | 是（`systemPrompt`） | 是（`developer_instructions`） | 是（只能 append，走 `_meta.antigravity`） |
| `usage` | 是 | 是 | 部分（token 數在 `session/prompt` 回應；`usage_update` 只有 context 用量，沒有費用） |
| `isolation` | `builtin-sandbox` | `builtin-sandbox` | `builtin-sandbox` |

Gemini 欄位的依據是 2026-11-27 本機 `agy acp`（Antigravity ACP Server 1.5.17）的 `initialize` 回應，以及 [ACP 文件](https://antigravity.google/docs/ide/extensions/acp.md)、[hooks 文件](https://antigravity.google/docs/hooks.md)。

### 6. 狀態

```mermaid
stateDiagram-v2
    [*] --> running: start
    running --> awaitingDecision: 回合結束且最後一則是提問
    awaitingDecision --> running: send（resume）
    running --> awaitingApproval: needsApproval
    awaitingApproval --> running: allow／deny
    awaitingApproval --> paused: 可暫停（Claude defer）
    paused --> running: allow／deny（resume）
    awaitingApproval --> idleWithTodo: 30 分鐘逾時，自動拒絕
    idleWithTodo --> running: 人核准後開新回合重做
    running --> completed
    running --> failed
    running --> stopped: stop
    awaitingApproval --> stopped: stop
    completed --> running: send（resume，追加工作）
```

## 理由

- **需求決策不依賴各家提問 API**，三家都能用同一條路，而且等多久都不佔行程。真正需要各家特殊機制的只剩動作核准，複雜度集中在一處。
- **核准只留三個選項**，三家原生都支援，adapter 不用替任何一家補功能；也避免在手機上一時手滑放寬權限。
- **30 分鐘逾時**：人在線上時幾分鐘內就能核准，不必重做；不在線上時，行程不會無限期掛著，也不怕 motu 重開或機器睡眠。
- **預設插話**：三家都支援；會在中途傳話，多半是發現方向不對，越早送到越好。
- **全量稽核列為能力**：主要用途是事後查證，擋動作靠的是 sandbox 與核准規則；強制要求會讓只能自報的 agent 進不來。

## 被否決的選項

- **全量稽核強制要求**：Gemini 可能不夠格；稽核不是安全邊界。
- **核准一直等**：motu 重開或機器睡眠時核准會遺失。
- **核准馬上拒絕**：人在線上時也一定要重做一輪。
- **核准加上「本工作都允許」或研究報告的六個值**：Claude 與 Gemini 要由 motu 自行實作；在聊天裡放寬權限有風險。
- **中途傳話預設排隊，或每次讓人選**：前者糾正方向太慢，後者每句話多一步。

## 之後要驗證

- `agy acp` 的 spike 結果見 `docs/reports/agy-acp-spike.md`：repo 內 `.agents/` 的 hooks 與 MCP 在未信任時就會執行，對策見 `docs/decisions/isolation-baseline.md` 第 5 節。
- Codex 的 `requestUserInput` 能否停用。
