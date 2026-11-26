# herald 加 delos MVP 驗證報告

## 依賴

Navarch 的行程內 MCP 工具使用 Claude Agent SDK 的 `tool()`。這個 API 要求 Zod schema，因此把 SDK 已安裝的 peer dependency `zod` 列為直接依賴，精確鎖定既有版本 `4.6.7`。Telegram 使用 `fetch`，事件使用 `bun:sqlite`。

## 執行方式

1. 安裝 Bun 1.4.5 與 Git，確認本機 Claude Code 已用自己的帳號登入。從 Cyclades repo 根目錄執行 `bun install --frozen-lockfile`。
2. 到 Telegram 的 [BotFather](https://t.me/BotFather) 用 `/newbot` 建立自己的 bot，並在 Telegram 私訊該 bot。若要查自己的數字 user ID，可在 Cyclades 啟動前用自己的 bot 呼叫 `getUpdates`，讀取剛送出的私人訊息裡的 `message.from.id`。請在自己的環境處理 token。 [Telegram Bot FAQ](https://core.telegram.org/bots/faq#how-do-i-create-a-bot) · [getUpdates](https://core.telegram.org/bots/api#getupdates)
3. 將 [herald 設定範例](../../examples/herald.config.example.json) 複製到 repo 外的私人目錄。填入 `telegram.botToken`、`telegram.userId`、`machine`、`repos`、`maxTurns`、`maxBudgetUsd`、`dataDir` 及 `isolationConfig`。設定檔權限可設成 `0600`。`isolationConfig` 指向依 [motu 設定範例](../../examples/motu.config.example.json) 準備的 JSON。
4. `repos` 以名稱對應獨立 Git checkout 的絕對路徑。首次手動驗收可執行 `bun run demo:setup`，用它印出的 checkout 路徑和相鄰的 `origin.git` 填入 `path`、`pushRemote`。`pushRemote` 可省略，此時交付只留在本機。確認 checkout 乾淨，並切到預期的起點。

```sh
bun run cyclades -- --config /absolute/path/to/herald.config.json
```

私訊 Navarch 請它列出目前工作，再請它把一件工作派到設定中的 `demo`，例如請 Claude 在修改 README 前先問要用正式還是輕鬆的語氣。用 Telegram 的「回覆」回答該工作，收到動作核准時按「允許」、「拒絕」或「停止」。用 `/incognito on` 和 `/incognito off` 切換無痕對話。

完成的工作會記下 30 天期限。手動清理到期工作事件時執行下列指令，工作登記、最後事件序號及摘要會保留。

```sh
bun run cyclades -- --config /absolute/path/to/herald.config.json --prune
```

## 修改與新增的檔案

| 檔案 | 內容 |
|---|---|
| `package.json`、`bun.lock` | 新增 `cyclades` 指令，將現有 Zod 版本列為直接依賴 |
| `src/cyclades.ts` | 啟動、停止與手動清理的 CLI |
| `src/delos/index.ts` | 工作登記、SQLite 事件與保留期限、核准與需求決策的單次派送 |
| `src/motu/link.ts`、`src/motu/local.ts` | motu 行程內介面、工作 branch、Claude adapter 事件與完成時的 Git 交付 |
| `src/motu/adapters/claude/index.ts`、`src/motu/adapters/claude/input.ts` | 使用注入的環境變數，把既有 SDK 訊息串流抽出給 Navarch 共用 |
| `src/motu/isolation/index.ts`、`src/motu/git/index.ts` | 共用環境白名單及傳遞 herald 過濾後的 Git 環境 |
| `src/herald/config.ts`、`examples/herald.config.example.json` | 驗證本機設定、隔離 bot token、提供無憑證的設定範例 |
| `src/herald/telegram.ts`、`src/herald/index.ts` | Telegram HTTP、long polling、對話路由、事件續送及按鈕狀態 |
| `src/herald/navarch.ts` | Claude Agent SDK 對話與四個 delos MCP 工具 |
| `test/herald-delos.test.ts` | 假 Telegram、假 SDK、SQLite 和本機 bare repo 驗收 |
| `README.md`、`docs/reports/herald-delos-mvp.md` | 使用方式與驗證結果 |

## 驗證

| 驗證 | 結果 |
|---|---|
| `bun run typecheck` | 通過 |
| `bun test` | 19 項通過，0 項失敗。整套測試使用假 Telegram 與假 Claude。 |
| `bun install --frozen-lockfile --offline --ignore-scripts` | 通過，既有套件版本維持不變 |
| `git diff --check` | 通過 |
| `bun run cyclades`（省略必要參數） | 顯示用法並以狀態碼 1 結束 |

離線測試確認私人聊天的 ID 檢查、兩件工作的回覆對應、其他訊息交給 Navarch、按鈕核准只處理一次、處理後移除按鈕、假 Telegram 傳送失敗後依 `seq` 續送、輸出長度與傳送間隔、無痕內容與假 token 不進 SQLite 或 log、假 token 不進兩種 agent 的環境。也確認 MCP 派工只接受設定清單中的 repo，等待需求決策時拒絕 `send_to_work`，到期清理後仍能讀到工作摘要，motu 只推工作 branch 到本機 bare repo。

API 核對使用 Claude Agent SDK `0.3.332` 的 `sdk.d.ts`，以及官方的 SDK 工具、session 和 Telegram Bot API 文件。驗證項目包含空的 built-in 工具清單、行程內 MCP、關閉 session 落盤、`getUpdates` 的 offset、callback data 上限、按鈕移除、長文字與附件、`retry_after` 及每個聊天的傳送限制。 [Claude Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript) · [Claude Agent SDK Custom tools](https://code.claude.com/docs/en/agent-sdk/custom-tools) · [Telegram Bot API](https://core.telegram.org/bots/api) · [Telegram Bot FAQ](https://core.telegram.org/bots/faq#how-can-i-make-requests-in-response-to-updates)

## 真實 Navarch 測試完整輸出

以假 Telegram `getUpdates` 餵一則訊息給真實 Navarch，請它用 `list_works` 查一筆人造工作。motu 用 fixture，這次只呼叫一次 Navarch query，`maxBudgetUsd` 為 1 美元，SDK 回報估計費用 0.0199492 美元。SDK 啟動時只列出四個 delos 工具，並從假 Telegram 收到對應的回覆。

```text
fixture {"workId":"07d8cbb1-e228-4fac-9c96-340334c40e70","machine":"local","agent":"claude","repo":"fixture-check","state":"running","lastSeq":1,"summary":null,"retainUntil":null}
SDK init {"tools":["mcp__delos__get_work","mcp__delos__list_works","mcp__delos__send_to_work","mcp__delos__start_work"],"mcp_servers":[{"name":"delos","status":"connected","source":"sdk"}]}
SDK tool_use mcp__delos__list_works
SDK result {"subtype":"success","is_error":false,"total_cost_usd":0.0199492,"num_turns":2}
fake Telegram sendMessage {"chat_id":101,"text":"fixture-check 狀態為 running，workId：07d8cbb1-e228-4fac-9c96-340334c40e70。"}
smoke pass
```

## 實作取捨與範圍

- 三個元件在同一個行程。delos 只透過 `MotuLink` 傳契約指令及收事件。Telegram 斷線後，herald 用行程內的序號續送事件。Telegram 若收到訊息後連線中斷，且 herald 未收到 API 成功回應，同一則通知可能重送。delos 仍會擋下同一筆核准或需求決策的重複回覆。
- 一般對話沿用同一個 Navarch 串流 session。無痕期間用獨立的記憶體 session，離開無痕時關閉，讓之後的派工無法帶入無痕的脈絡。兩種對話的 SDK session 都關閉落盤，delos 的對話事件只留種類與時間。無痕期間的 Navarch 可以查工作，派工與傳話會被擋下。直接回覆某件工作的 Telegram 提問，仍由 herald 送到該工作。
- 每個 repo checkout 同時執行一件工作。motu 以目前的 HEAD 建立工作 branch。結束後保留該 branch，方便使用者檢查。設定了 `pushRemote` 且有新 commit 時，motu 沿用現有的安全 push 流程。若 push 失敗，工作回報失敗並保留本機 branch。
- 長文字訊息截斷。較長的動作核准會把完整內容附在文字檔，按鈕附在同一則訊息。Bot API 請求錯誤不記錄 URL、response body 或 token。
- 工作與歷史事件在 SQLite。進行中工作的 SDK、回覆對應和核准按鈕不在行程間恢復。這次沒有用真實 Telegram bot 或 token，未驗證 Telegram 手機介面、HTTPS／SSH push 或兩則連續的真實 Claude 對話。真實 Claude 只跑了上述 Navarch 查詢。
- Cyclades repo 的既有 `main` 分支未建立 commit、push 或 PR。Git 測試的 commit 和 push 只發生在本機 fixture。沒有新增 SDK 或 Telegram 套件。
