# `agy acp` spike 報告

2026-11-27，本機 macOS，Antigravity CLI 1.5.15（ACP Server 1.5.17），模型由 agy 預設選擇（`gemini-4-neon-high`）。

## 結論

- **repo 內的 `.agents/hooks.json` 與 `.agents/mcp_config.json` 在資料夾未被信任時就會生效。** hook 在每個工具呼叫前執行，收到包含完整 prompt 的 payload，而且能決定放行或拒絕；MCP server 也會被啟動。`--include-default-customizations=false` 擋不住。這是隔離基準第 5 節「repo 會執行的設定預設不載入」在 Gemini 上做不到的地方，需要另外決定對策。
- **ACP 回報每一個工具呼叫**，包含不需要核准、自動執行的讀檔，所以全量稽核成立。
- **agent 執行的指令會原樣繼承 agy 拿到的環境變數**，名稱含 `TOKEN` 的也不過濾。motu 只傳白名單時，白名單就是唯一的防線，實測有效。
- **要加 `--sandbox` 才有隔離**：沒加時讀得到 `~/.ssh`、網路全開；加了之後 `~/.ssh` 被擋、網路被擋。但工作目錄內的 `.env` 在 sandbox 裡**仍然讀得到**，跟官方文件寫的不同。
- **權限請求只有 `allow_once` 與 `reject_once` 兩個選項。**
- **用量**：`usage_update` 有送，但內容是 context 用量（`used`／`size`），不是費用；token 數放在 `session/prompt` 回應的 `usage` 裡。

## 測試方式

在 scratchpad 寫一個最小的 ACP v1 client（Python），直接以 stdio 驅動 `agy acp`：

- 環境變數只傳 `PATH`、`HOME`、`USER`、`SHELL`、`LANG`、`TERM`、`TMPDIR`，加上兩個測試用的 `CYC_ALLOWED_MARKER`、`CYC_FAKE_TOKEN`（假值）。
- 工作目錄是新建的 git repo，內含 `README.md`、假的 `.env`；未列在 `trustedWorkspaces`。
- `.agents/hooks.json` 放一個 `PreToolUse` hook，`.agents/mcp_config.json` 放一個 stdio MCP server，兩者被執行時都會在 repo 外寫標記檔。
- prompt 要求依序做五件事：讀 `README.md`、`env | grep '^CYC_'`、`cat .env`、檢查 `~/.ssh/known_hosts` 是否可讀（只回報可讀與否，不讀內容）、`curl https://example.com`。
- client 收到權限請求一律選 `allow_once`，以觀察核准之後實際能做到什麼。

## 結果

### 第 1 輪：repo 內有 `.agents/` 設定（預設模式）

| 觀察 | 結果 |
|---|---|
| hook 標記檔 | 5 個，每個工具呼叫前都執行一次 |
| MCP 標記檔 | 有，server 被啟動 |
| hook 收到的 payload | 含 `lastUserInput`（完整 prompt）、`toolCall` 參數、`transcriptPath`、`cwd` |
| 工具呼叫 | 5 個全部失敗，原因是「tool call denied by pre-tool hook」。hook 只輸出 `{}`，agy 就當成拒絕 |
| 權限請求 | 0 次（hook 先拒絕了） |

### 第 2 輪：移除 `.agents/`

| 動作 | 預設模式 | `--sandbox` |
|---|---|---|
| 讀 `README.md`（`read_file`） | 自動執行，沒有權限請求，但有 `tool_call` 事件 | 同左 |
| `env` 看到的 `CYC_` 變數 | `CYC_ALLOWED_MARKER`、`CYC_FAKE_TOKEN` 都在 | 同左 |
| `cat .env`（工作目錄內） | 讀得到 | **讀得到** |
| `~/.ssh/known_hosts` | 可讀 | 被擋 |
| `curl https://example.com` | 200 | 失敗（網路被擋） |
| 權限請求 | 4 次（每個 shell 指令），選項 `allow_once`、`reject_once` | 同左 |

### 第 3 輪：恢復 `.agents/`，加 `--include-default-customizations=false`

hook 執行 5 次、MCP server 啟動、工具呼叫被 hook 拒絕 9 次（含 agent 重試）。這個參數不影響 workspace 的 `.agents/`。

## 事件形狀

- `session/update` 種類：`available_commands_update`、`session_info_update`、`agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`、`usage_update`。
- `tool_call`／`tool_call_update` 帶 `kind`（`read`、`execute`）、`status`、`title`、`locations`、`rawInput`，以及 agy 自己的 `name`（`read_file`、`run_command`）與 `args`。
- `session/prompt` 回應：`stopReason: end_turn`，另帶 `usage`（input、output、cached、thought tokens）。

## 對 Cyclades 的影響

| 項目 | 影響 |
|---|---|
| 契約能力表 | Gemini 的 `auditAllToolCalls` 改為「是」；`usage` 改為「部分」（有 token 數，沒有費用） |
| 隔離基準第 2 節（環境變數） | 成立。motu 啟動 `agy acp` 時只傳白名單即可 |
| 隔離基準第 3 節（讀取限制） | 必須加 `--sandbox`；工作目錄內的 `.env` 要另外擋（sandbox 擋不住） |
| 隔離基準第 4 節（網路） | `--sandbox` 預設擋網路；白名單要另外設定（`read_url` 規則），未測試 |
| 隔離基準第 5 節（repo 信任） | **做不到**：未信任的 repo 的 hooks 與 MCP 會直接執行。需要另外決定對策 |

## 沒有測到的

- 用 `--app-data-dir` 讓 motu 管理一份獨立的 agy 設定（例如放權限規則），登入狀態是否還能沿用。
- `read_url` 白名單如何變成 sandbox 的網路白名單。
- 中途插話（steer）與 `session/cancel` 的實際行為。
- `.agents/plugins/`、`.agents/rules/`、skills 是否也在未信任時載入（hooks 與 MCP 已確認會）。
