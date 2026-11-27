# Cyclades

一個控制面，多個入口。

Cyclades 讓多個入口共用同一個工作控制面。工作可以在機器之間交接，agent 可以交辦給別家的 agent，使用者在需要做決定時收到通知。

里程碑 1 可以在同一台機器執行 delos、motu 和 `cyc`。舊版本保留在 tag `archive/v0`。

## 本機啟動

用 Bun 1.4.5 執行 `bun install --frozen-lockfile`，並確認 Claude Code 已登入。建立 repo 外的暫存目錄，把設定檔與 token 放在 `$run_dir/private`。在該目錄建立 `delos.json`，將 `dataDir` 換成要存放 SQLite 的本機絕對路徑。

```sh
run_dir=$(mktemp -d)
mkdir -m 700 "$run_dir/private"
```

```json
{
  "host": "127.0.0.1",
  "port": 7821,
  "dataDir": "/absolute/path/to/delos-data"
}
```

先發 token，再用同一份設定檔啟動服務。motu 的 token 名稱要與註冊的機器名稱相同。請選擇尚未存在的 token 檔路徑。

```sh
bun run delos -- token issue --role cli --name operator --out "$run_dir/private/cli.token" --config "$run_dir/private/delos.json"
bun run delos -- token issue --role motu --name desk --out "$run_dir/private/motu.token" --config "$run_dir/private/delos.json"
bun run delos -- --config "$run_dir/private/delos.json"
```

token 檔是純文字，權限為 `0600`。把 motu 設定範例複製到 `$run_dir/private/motu.json`，填入 motu token 的絕對路徑、已經有初始 commit 的本機 repo，以及本機 bare repo 的絕對路徑作為 push 目的地。motu 的 `dataDir` 放在私人目錄之外，例如 `$run_dir/motu-data`，讓 sandbox 能擋住整個私人目錄。用另一個終端機啟動 motu。[motu 設定範例](packages/motu/examples/motu.config.example.json)

```sh
bun run motu -- --config "$run_dir/private/motu.json"
```

在 `$run_dir/private/cyc.json` 設定 CLI 連線，把 token 路徑換成 `$run_dir/private/cli.token` 的絕對路徑。三個程序在 M1 都使用 loopback。

```json
{
  "url": "ws://127.0.0.1:7821/",
  "tokenFile": "/absolute/private/cyclades/cli.token"
}
```

```sh
bun run cyc -- --config "$run_dir/private/cyc.json" machines
work_id=$(bun run cyc -- --config "$run_dir/private/cyc.json" start --repo demo "編輯 README，並提交 commit")
bun run cyc -- --config "$run_dir/private/cyc.json" watch "$work_id"
```

`watch` 在 stdin 是 TTY 時可回答提問與核准。啟動時需要上網工具，可在 `start` 加上 `--web`。從空目錄開始的 demo 指令見交付報告。[第二步交付報告](docs/reports/m1-step2.md)

用 `bun check`、`bunx biome check`、`bun test` 驗證修改。測試以暫存 SQLite、本機 WebSocket 與假的 Claude SDK 執行。

## 文件

- [立項文件](docs/charter.md)：核心思想與非目標。只在核心思想改變時才改。
- [使用情境](docs/scenarios.md)：目前想拿它做的事，驗收參考，不是規格。
- [待決事項](docs/open-questions.md)
- [決策紀錄](docs/decisions/)
- 研究報告
  - [多機 agent 控制平面](docs/research/multi-machine-agent-control-plane.md)：業界做法、ACP 現況、多模型轉接層與認證條款
  - [TypeScript、Bun 開發規則](docs/research/typescript-bun-dev-rules.md)：tsconfig、Biome、Clean Code、Clean Architecture 與公開 skill 的評估
  - [Agent loop 與能力邊界](docs/research/agent-loop-and-capabilities.md)：agent loop 怎麼運作、agent 怎麼得知環境、誰在限制它能碰到的東西，以及對 Cyclades 的意涵
