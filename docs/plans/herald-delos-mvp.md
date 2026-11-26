# 開發計畫：herald 加 delos 最小版本

狀態：完成（2026-11-27），驗證結果見 `docs/reports/herald-delos-mvp.md`；真實 Telegram 實測待使用者執行

## 目標

在一台機器上，從 Telegram 跟 Navarch 對話、派一件工作給現有的 Claude adapter、在手機上回答需求決策與按按鈕核准。三個元件（herald、delos、motu）先跑在同一個行程裡，但彼此只透過介面溝通，之後才能拆開、讓 motu 走網路連 delos。

## 依據的決策（實作前必讀）

- `docs/decisions/entry.md`：herald 能碰什麼、Telegram 對話方式、保存、核准只能按按鈕、開發階段在哪裡都能跑。
- `docs/decisions/execution-contract.md`：指令、事件、狀態。
- `docs/decisions/isolation-baseline.md`：環境變數、讀取限制、push 由 motu 代為執行。
- `docs/decisions/tech-stack.md`：TypeScript 加 Bun。
- `docs/reports/claude-adapter-mvp.md`：現有 Claude adapter 的行為與限制。
- `AGENTS.md`：名稱（delos、motu、herald、Navarch）與設計底線。

## 範圍

### 1. delos（`src/delos/`）

- **工作登記**：`workId`、執行的機器、agent 種類、repo、狀態、最後一個事件序號。
- **事件紀錄**：`bun:sqlite`，以 `(workId, seq)` 為鍵、只增不改。提供「從某個 seq 之後」的讀取，供 herald 斷線後續傳。
- **核准路由**：收到 `needsApproval` 時轉給 herald；只接受來自 herald 按鈕的回覆（`allow`／`deny`／`stop`），同一筆核准只能回覆一次。
- **需求決策路由**：收到 `needsDecision` 時轉給 herald；只接受來自 herald「回覆」路徑的答案。
- **保存**：工作結束 30 天後只留摘要，第一版只要把保留期限記在資料上，清理可以先手動觸發。
- 資料目錄由設定決定，不寫死路徑。

### 2. motu 本機連線（`src/motu/`）

- 包住現有的 `ClaudeAdapter`，把契約事件交給 delos，並接收 delos 的指令。
- 第一版 delos 與 motu 在同一個行程，但要透過一個明確的介面（例如 `MotuLink`）溝通，之後可以換成 WSS 加節點 token，不必改 delos 或 adapter。
- push 照現有做法由 motu 代為執行。

### 3. herald（`src/herald/`）

**Telegram**
- Bot API 用 `getUpdates` long polling，不設 webhook、不需要入站埠。
- 只接受設定檔裡指定的 Telegram user ID；其他人的訊息與按鈕一律忽略並記錄（不記內文）。
- 只處理私人聊天。

**路由規則**

| 你在 Telegram 做的事 | 去哪裡 |
|---|---|
| 回覆某件工作的提問訊息 | 直接以 `send` 送到那件工作（不經過 Navarch） |
| 按核准按鈕 | 直接送 delos 的核准回覆；回覆後把按鈕改成已處理，不能再按 |
| 其他訊息 | 交給 Navarch |
| `/incognito on`、`/incognito off` | 切換無痕模式 |

- 每則提問與核准訊息都標明是哪一件工作（簡短標籤加 `workId` 前幾碼）。
- 長的輸出（例如 diff）改用檔案傳送或截斷，並遵守 Telegram 的速率限制（單一聊天每秒不超過一則）。

**Navarch**
- 用 Claude Agent SDK 執行，用本機的 Claude 登入（訂閱）。
- **不給任何內建工具**（沒有 Bash、Read、Write、WebFetch 等），`settingSources: []`，環境變數只傳白名單。
- 只透過行程內的 MCP 工具使用 delos：
  - `list_works`：列出工作與狀態
  - `get_work`：讀某件工作的摘要與最近事件
  - `start_work`：在設定檔列出的 repo 上派一件 Claude 工作（repo 用設定檔裡的名稱選，不接受任意路徑）
  - `send_to_work`：只能在工作「正在跑」時插話；工作在等需求決策時拒絕，答案必須由人經「回覆」路徑給
- **沒有回覆核准、也沒有回答需求決策的工具。**
- 跨訊息的對話用同一個 Navarch session 接續。
- 無痕模式開啟時：事件紀錄與 log 不存 Navarch 對話的內文，只存事件種類與時間。

**設定檔**（JSON，路徑用參數指定，放在 repo 外；repo 只附不含秘密的範例 `examples/herald.config.example.json`）
- Telegram bot token、允許的 Telegram user ID
- 機器名稱、可派工的 repo 清單（名稱對路徑）、每件工作的預設上限
- delos 資料目錄
- 隔離基準設定檔的路徑

bot token 只由 herald 讀取，不進任何 agent 的環境變數、不寫進 log 或事件紀錄。

### 4. 執行方式

- `bun run cyclades -- --config <path>`：一個行程裡啟動 delos、motu、herald。

## 測試

`bun test`，不呼叫真正的 Claude 或 Telegram：

- 假的 Telegram API（模擬 `getUpdates`、`sendMessage`、`answerCallbackQuery`、修改按鈕）與假的 SDK。
- 路由：回覆提問會送到正確的工作；沒有回覆的訊息交給 Navarch；別人的訊息與按鈕被忽略；核准按鈕只能按一次；別人按的按鈕不生效。
- Navarch 的工具清單裡沒有回覆核准與回答需求決策的工具；`send_to_work` 在等需求決策時被拒絕；`start_work` 不接受設定檔以外的 repo。
- 事件紀錄：序號遞增、可從某個 seq 之後續讀。
- 無痕模式：開啟後事件紀錄與 log 裡沒有對話內文。
- bot token 不出現在 log、事件紀錄與 agent 的環境變數。
- `bun run typecheck` 通過。

## 不在這次範圍

- 真實的 Telegram 實測：需要使用者自己建立 bot 並提供 token，由使用者與 coordinator 之後執行。執行者不要索取或讀取任何真實 token。
- motu 走網路連 delos、節點 token。
- 行程重啟後恢復進行中的工作。
- Mouseion 記憶；Codex 與 Gemini adapter。

## 限制

- 只能修改 `<repo>` 內的檔案；不 commit、不 push、不建立 PR。
- 不安裝全域套件；新增依賴前先在報告說明理由，並鎖定精確版本。Telegram 優先直接用 Bot API 的 HTTP 呼叫，不一定要加套件。
- 不修改 `~/.claude`、`~/.codex`、`~/.gemini` 等使用者設定。
- 可以用真正的 Claude 跑一次 Navarch 的離線測試（不經 Telegram，用假的 Telegram 介面餵一則訊息，例如請 Navarch 列出工作），上限 1 美元。
- 文件用台灣繁體中文；遵守 `AGENTS.md` 的名稱與設計底線。

## 交付內容

1. 修改與新增的檔案清單。
2. 執行方式，以及使用者要做哪些準備才能實測（建立 bot、取得自己的 Telegram user ID、填設定檔）。
3. `bun run typecheck` 與 `bun test` 的結果。
4. 若有跑真正的 Claude，附完整輸出。
5. 跟計畫不同的地方與理由；已確認與未確認的事項。
6. 報告寫在 `docs/reports/herald-delos-mvp.md`。
