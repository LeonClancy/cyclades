# Cyclades

一個控制面，多個入口。

Cyclades 讓多個入口共用同一個工作控制面。工作可以在機器之間交接，agent 可以交辦給別家的 agent，使用者在需要做決定時收到通知。

> 目前可在本機透過 Telegram 或終端機派發 Claude 工作。

## herald 加 delos MVP

需要 Bun 1.4.5、Git、本機已登入的 Claude Code，以及至少一隻自己的 Telegram bot。把 [設定範例](examples/herald.config.example.json) 複製到 repo 外，填入共用的 `telegram.userId`、`telegram.bots` 和本機路徑。每隻 bot 要有自己的 token 和唯一名稱，名稱只可用英數、底線和連字號。

```sh
bun install --frozen-lockfile
bun run cyclades -- --config /absolute/path/to/herald.config.json
```

從任何一隻 bot 的私人聊天都能派工、查詢所有工作的進度。工作通知只送回派工的 bot。請在收到提問的同一個聊天回覆或按選項，動作核准使用通知上的按鈕。用 `/incognito on` 和 `/incognito off` 切換目前這隻 bot 的無痕對話。

既有設定請把原本的 token 搬到 `telegram.bots[0].botToken`，並給這隻 bot 一個固定的 `name`。SQLite 啟動時會自動新增來源欄位，沒有來源的工作後續由第一隻 bot 通知。bot 改名後，舊工作仍會保留原名稱。

- [herald 加 delos 開發計畫](docs/plans/herald-delos-mvp.md)
- [多 bot 設定與驗證報告](docs/reports/clean-agent-multi-bot.md)

## Claude adapter demo

需要 Bun 1.4.5、Git，以及本機已登入的 Claude Code。先執行 `bun install`。建立 demo 的指令會印出工作目錄，並在同一層建立本機 bare repo。

```sh
demo_repo="$(bun run demo:setup)"
bun run demo -- --config examples/motu.config.example.json --repo "$demo_repo" \
  --push-remote "$demo_repo/../origin.git" \
  --prompt '請在 README 加一段介紹。先問我要正式還是輕鬆的語氣，再依我的回答修改。' \
  --max-budget-usd 1 --max-turns 15
```

終端機會顯示需求決策與動作核准。需求決策可直接輸入答案。動作核准會暫停 Claude，接受 `allow`、`deny` 或 `stop`。完成後，motu 會把有新 commit 的工作 branch 推到 `--push-remote` 指定的本機 bare repo。fixture 和 bare repo 放在 Git 忽略的 `.demo/`。

`bun run typecheck` 檢查 TypeScript 型別。`bun test` 使用假的 Claude SDK 和 Telegram API，並以本機 bare repo 驗證 Git push。

- [Claude adapter 開發計畫](docs/plans/claude-adapter-mvp.md)
- [Claude adapter 驗證報告](docs/reports/claude-adapter-mvp.md)

## 文件

- [立項文件](docs/charter.md)：核心思想與非目標。只在核心思想改變時才改。
- [使用情境](docs/scenarios.md)：目前想拿它做的事，驗收參考，不是規格。
- [待決事項](docs/open-questions.md)
- [決策紀錄](docs/decisions/)
- 研究報告
  - [多機 agent 控制平面](docs/research/multi-machine-agent-control-plane.md)：業界做法、ACP 現況、多模型轉接層與認證條款
  - [Agent loop 與能力邊界](docs/research/agent-loop-and-capabilities.md)：agent loop 怎麼運作、agent 怎麼得知環境、誰在限制它能碰到的東西，以及對 Cyclades 的意涵
