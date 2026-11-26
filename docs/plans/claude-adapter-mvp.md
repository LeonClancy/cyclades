# 開發計畫：Claude adapter 最小版本

狀態：完成（2026-11-27），驗證結果見 `docs/reports/claude-adapter-mvp.md`

## 目標

做出第一個能實際跑起來的版本，讓人看到「一件工作」從開始到結束的樣子：motu 用 Claude adapter 啟動 agent，套用隔離基準，把 agent 的行為轉成契約事件；終端機暫時扮演 herald，印出事件，並讓人回答需求決策與動作核准。

## 依據的決策（實作前必讀）

- `docs/decisions/tech-stack.md`：TypeScript 加 Bun。Bun 1.4.5 已全域安裝（Homebrew），這一版不用 mise。
- `docs/decisions/execution-contract.md`：指令、事件、狀態、能力宣告。
- `docs/decisions/isolation-baseline.md`：環境變數、讀取限制、網路、repo 信任、push。
- `docs/decisions/execution-adapters.md`：Claude 走行程內的 Claude Agent SDK。
- `docs/research/agent-loop-and-capabilities.md`：Claude SDK 的行為細節（權限順序、hooks、sandbox、`env` 語意、`defer`）。
- `AGENTS.md`：名稱（delos、motu、herald）與設計底線。

## 範圍

### 1. 專案骨架

- `package.json`、`tsconfig.json`、`src/`、`test/`，用 Bun 執行與測試（`bun test`）。
- 依賴只加 `@anthropic-ai/claude-agent-sdk`，**鎖定精確版本**（2026-11-27 npm 最新是 0.3.332）。不加其他執行期依賴；需要的話先在報告說明理由。
- `bun.lock` 要產生並納入。

### 2. 契約型別（`src/contract/`）

依 `execution-contract.md` 定義：指令（`start`、`send`、`answerApproval`、`stop`、`status`）、事件（`started`、`toolCall`、`needsDecision`、`needsApproval`、`approvalExpired`、`completed`、`failed`、`stopped`、`usage`）、狀態、能力宣告。只放型別與純函式，不 import 任何 SDK。

### 3. 隔離基準（`src/motu/isolation/`）

- 從一份機器設定檔（JSON，路徑用 CLI 參數指定；附一份 `examples/motu.config.example.json`）讀出：額外的環境變數、額外的拒絕讀取路徑、shell 網路白名單、信任的 repo 白名單、核准逾時（預設 30 分鐘）。
- 純函式產生：
  - 白名單環境變數（預設 `PATH`、`HOME`、`USER`、`SHELL`、`LANG`、`TERM`、`TMPDIR`，加上設定檔補充的）。
  - 拒絕讀取清單（照 `isolation-baseline.md` 第 3 節，加上設定檔補充的）。
  - 某個 repo 是否在信任白名單。

### 4. Claude adapter（`src/motu/adapters/claude/`）

用 `query()` 的 streaming input 模式，依下列規則設定：

| 項目 | 設定 |
|---|---|
| 設定來源 | `settingSources: []`；repo 在信任白名單內才加 `project` |
| MCP | `strictMcpConfig: true`，不傳任何 MCP server |
| 環境變數 | `env` 只傳白名單（TS 的 `env` 會整個取代），並加 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` |
| 讀取限制 | 拒絕清單同時寫成權限的 deny rule（`Read(...)`、`Edit(...)`）與 sandbox 的讀取限制 |
| sandbox | 開啟；shell 網路只允許設定檔裡的白名單 |
| 提問工具 | `AskUserQuestion` 放進 `disallowedTools` |
| push | `git push` 一律 deny（push 由 motu 代為執行） |
| 上限 | `maxTurns`、`maxBudgetUsd` 由 `start` 傳入，不可省略 |
| 權限模式 | 邊界內的動作自動執行；不可逆或對外的動作（第一版至少：`gh pr`、`gh release`、`npm publish`、`git push` 以外的遠端寫入、`rm -rf` 工作目錄以外的路徑）走動作核准 |

行為：

- **全量稽核**：`PreToolUse` hook 對每個工具呼叫送出 `toolCall` 事件。
- **動作核准**：`PreToolUse` hook 判斷為需核准的動作時，送出 `needsApproval`，並優先用 `defer` 結束回合；人回覆後 resume，讓被延後的呼叫繼續或被拒絕。**`defer` 之後如何 resume 被延後的呼叫，研究報告沒查到**，請從安裝的 SDK 型別與官方文件確認。如果確認不了，改用「行程活著等、30 分鐘逾時」的做法（契約對 Codex、Gemini 的規則），並在報告中寫明。
- **需求決策**：用 `outputFormat` 的 JSON schema 規定每回合的最終輸出，例如 `{ status: "done" | "needs_decision", summary, question?, options? }`。`needs_decision` 轉成 `needsDecision` 事件；`send` 時用 resume 把答案送進同一個 session。
- **中途傳話**：工作在跑時 `send` 用 `streamInput` 插話；回合已結束時用 resume。
- **停止**：`interrupt()`。
- **用量**：從 `modelUsage` 送出 `usage`。
- **能力宣告**：照 `execution-contract.md` 第 5 節 Claude 那一欄。
- 各家原生 session ID 只存在 adapter 內，對外只用 `workId`。

### 5. motu 代為 push（`src/motu/git/`）

- `pushWorkBranch(repoPath, workId)`：只接受 `cyclades/<workId>` 格式的 branch 名稱（嚴格 regex），用 `Bun.spawn` 或 `execFile` 傳參數陣列執行，**不經過 shell**。
- 用 motu 自己的環境執行，不是 agent 的白名單環境。
- 推到工作 branch 以外的目標一律拒絕（第一版不實作開 PR）。

### 6. 終端機 demo（`src/demo/`）

- `bun run demo -- --config <path> --repo <path> --prompt "<文字>" [--max-turns N] [--max-budget-usd X]`
- 終端機扮演 herald：
  - 每個事件印一行，格式清楚（時間、事件種類、重點內容）。`toolCall` 可以縮短顯示。
  - 收到 `needsDecision` 時，印出問題與選項，讀取終端機輸入當答案，再用 `send` 送回。
  - 收到 `needsApproval` 時，讓人輸入允許、拒絕或停止。
  - 結束時印出最終摘要、用量，以及工作 branch 是否已由 motu push。
- 附一個 `scripts/demo-setup.sh` 或等效的 Bun 腳本：在暫存目錄建一個小 git repo，加一個 **本機 bare repo 當 remote**，讓 push 不需要連外。

## 測試

- `bun test` 涵蓋純函式與轉換邏輯，**不呼叫真正的 Claude**：
  - 白名單環境變數與拒絕清單的產生
  - repo 信任判斷
  - branch 名稱驗證（含注入字串，例如 `cyclades/x; rm -rf ~`、全形空白）
  - 最終輸出轉成 `needsDecision`／`completed` 事件
  - 判斷哪些工具呼叫需要核准
  - 狀態轉換
- 用 adapter 包一層可替換的 SDK 介面，讓測試能用假的 SDK 回應驗證事件順序。

## 實際跑一次

- 在 demo 用的暫存 repo 跑一次真的 Claude，`--max-budget-usd 1`、`--max-turns 15`，用本機已登入的 Claude Code。
- prompt 設計成會觸發一次需求決策，例如「在 README 加一段介紹，介紹的語氣要正式還是輕鬆，先問我」。
- 把完整的終端機輸出貼進報告。如果 demo 需要人輸入，就由執行者扮演人回答，並在報告中標明回答了什麼。
- 實際花費只限這一兩次 demo。

## 限制

- 只能修改 `<repo>` 內的檔案。
- 不 commit、不 push 到任何遠端、不建立 PR。
- 不安裝全域套件；不修改 `~/.claude`、`~/.codex`、`~/.gemini` 等使用者設定。
- 網路只用在 `bun install` 與 demo 呼叫 Claude API。
- 程式碼與文件遵守 `AGENTS.md` 的名稱與設計底線；文件用台灣繁體中文。

## 交付內容

1. 修改與新增的檔案清單。
2. 怎麼執行 demo（指令）。
3. `bun test` 的結果。
4. 實際跑 demo 的完整終端機輸出。
5. 已確認與未確認的事項，至少包含：
   - `defer` 之後 resume 被延後呼叫的 API，最後用了哪個做法
   - `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` 與 `env` 白名單是否讓 agent 執行 `env` 時看不到其他變數（實測）
   - sandbox 能否只開放工作目錄
   - agent 程式讀得到自己的登入檔、但工具與指令讀不到，是否成立
6. 跟計畫不同的地方與理由。
