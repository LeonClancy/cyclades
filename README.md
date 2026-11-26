# Cyclades

一個入口，用上所有的 AI。

單機的 agent fleet 工具已經證明多 agent 協作很強，但能力止於一台機器。Cyclades 要把機器之間、廠牌之間的邊界拿掉：人只面對一個對話入口，工作可以在機器之間交接，agent 可以交辦給別家的 agent，人只在需要判斷時被找。

> 目前可在本機透過 Telegram 或終端機派發 Claude 工作。

## herald 加 delos MVP

需要 Bun 1.4.5、Git、本機已登入的 Claude Code，以及自己的 Telegram bot。把 [設定範例](examples/herald.config.example.json) 複製到 repo 外，填入 bot token、自己的 Telegram user ID 和本機路徑。

```sh
bun install --frozen-lockfile
bun run cyclades -- --config /absolute/path/to/herald.config.json
```

從 Telegram 私訊 Navarch 派工或查詢進度。要回答某件工作的提問，請直接回覆那則訊息。動作核准請用訊息上的按鈕。可用 `/incognito on` 和 `/incognito off` 切換 Navarch 的無痕對話。

- [herald 加 delos 開發計畫](docs/plans/herald-delos-mvp.md)
- [設定步驟與驗證報告](docs/reports/herald-delos-mvp.md)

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
