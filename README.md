# Cyclades

一個控制面，多個入口。

Cyclades 讓多個入口共用同一個工作控制面。工作可以在機器之間交接，agent 可以交辦給別家的 agent，使用者在需要做決定時收到通知。

> 2026-11-27 起程式從零重寫。目前可啟動 delos，motu 與 `cyc` 會在里程碑 1 第二步加入。舊版本保留在 tag `archive/v0`。

## 啟動 delos

用 Bun 1.4.5 執行 `bun install --frozen-lockfile`。建立 delos 設定檔，將 `dataDir` 換成要存放 SQLite 的本機絕對路徑。

```json
{
  "host": "127.0.0.1",
  "port": 7821,
  "dataDir": "/absolute/path/to/delos-data"
}
```

先發 token，再用同一份設定檔啟動服務。motu 的 token 名稱要與註冊的機器名稱相同。請選擇尚未存在的 token 檔路徑。

```sh
bun run delos -- token issue --role cli --name operator --out ./cli.secret.json --config ./delos.json
bun run delos -- token issue --role motu --name desk --out ./motu.secret.json --config ./delos.json
bun run delos -- --config ./delos.json
```

token 檔內容是純文字，檔案權限為 `0600`。省略 `--config` 時，delos 讀取 `~/.config/cyclades/delos.config.json`。第一版請使用 loopback 位址。

用 `bun check`、`bunx biome check`、`bun test` 驗證修改。測試會用暫存 SQLite 與本機 WebSocket 啟動 delos，不需要 Claude 或 motu 行程。[第一步交付報告](docs/reports/m1-step1.md)

## 文件

- [立項文件](docs/charter.md)：核心思想與非目標。只在核心思想改變時才改。
- [使用情境](docs/scenarios.md)：目前想拿它做的事，驗收參考，不是規格。
- [待決事項](docs/open-questions.md)
- [決策紀錄](docs/decisions/)
- 研究報告
  - [多機 agent 控制平面](docs/research/multi-machine-agent-control-plane.md)：業界做法、ACP 現況、多模型轉接層與認證條款
  - [TypeScript、Bun 開發規則](docs/research/typescript-bun-dev-rules.md)：tsconfig、Biome、Clean Code、Clean Architecture 與公開 skill 的評估
  - [Agent loop 與能力邊界](docs/research/agent-loop-and-capabilities.md)：agent loop 怎麼運作、agent 怎麼得知環境、誰在限制它能碰到的東西，以及對 Cyclades 的意涵
