# 里程碑 1 第一步交付報告

## 完成項目

- 建立 Bun workspaces，包含 `@cyclades/contract` 與 `@cyclades/delos`。delos 提供 `./client`、`./server` 兩個公開入口。根目錄與套件使用共用的嚴格型別設定，由 Bun 1.4.5 原生 `bun check` 檢查。
- contract 提供 branded ID、zod schema、指令、事件、能力、狀態轉換及 WebSocket 訊息。依賴方向測試掃描 workspace 的原始碼，也用反例測試未建立的 `packages/motu` 和 `apps/*` 路徑。每家 agent SDK 只能由 motu 自己的 provider adapter 匯入。
- delos 依 IO、控制、邏輯、儲存四層實作。支援 token 發放和身分驗證、機器註冊、派工、查詢、傳話、回答、停止、事件補送與即時推送。README 提供本機啟動方式。
- SQLite 使用 `drizzle-orm@0.45.4`。初始 migration 由 `drizzle-kit@0.31.11` 產生，SQL、snapshot 與 journal 隨程式交付。服務與管理指令開啟資料庫時會自動套用 migration。檔案型資料庫使用 WAL、5 秒的 busy timeout 和 foreign keys。

## 設計決策

- 設定檔指定絕對路徑 `dataDir`，SQLite 檔保存在該目錄的 `delos.sqlite`。服務預設綁定 `127.0.0.1:7821`，第一則 WebSocket 訊息要在 5 秒內送出 token。發放時以 32 bytes 亂數產生 token，SQLite 只存 SHA-256 雜湊與角色、名稱。token 檔以 `0600` 建立，使用既有路徑會失敗。motu token 綁定發放時的機器名稱，派工只接受該機器註冊的 repo 名稱。
- 依確認後的重連協定，`motuSeq` 從 1 開始，由 motu 逐件 work 連續編號，delos 依 `(workId, motuSeq)` 去重。delos 寫入事件時另給全域遞增的 `seq`，client 用它當補送游標。delos 自己產生的事件只分配 `seq`。
- motu 註冊時送 `activeWorkIds` 與 `pendingReplay: [{ workId, motuSeq }]`。收到 `registered` 後依序補送 `report`，每次註冊都要送 `replayDone`。delos 確認已收到宣告的序號後，才把未列為仍在執行且補送後仍未終止的工作標為 `failed`（`interrupted`）。等待的預設上限為 30 秒，可用 `replayTimeoutMs` 設定。逾時會記錄 log 並用當下的資料判斷。delos 回傳 `ready` 後機器才可接新的派工。
- 需求決策使用 `answerDecision`。work 在 `awaitingDecision` 時，`send` 回傳 `useAnswerDecision`。delos 在同一個 SQLite transaction 內消耗問題 ID 與更新 work，再送 motu `send` 或 `answerApproval`。第二次回答回傳 `alreadyAnswered`，不會重送指令。
- 以安裝的 Biome configuration schema 核對 lint 規則，以 Bun 型別查核 WebSocket、`bun check` 與 subprocess API，並實際用 Drizzle Kit CLI 產生 migration，再用 Drizzle Bun SQLite migrator 套用。Bun 的 import 掃描省略 type-only import，依賴方向測試另行辨識字面值的 type-only specifier。

## 偏離初版計畫

- Biome 2.6.9 實測無法載入含註解的 `biome.json`。依協調者確認，改用單一 `biome.jsonc`，保留 lint 規則對照 skill 的註解。Biome 檢查程式、測試和工具設定，Drizzle 產生的 migration 保留原格式。
- `motu`、`cyc` 套件與啟動 scripts 延至第二步一起加入，第一步可直接執行 `bun run delos`。

## 第二步使用的 delos client API

從 `@cyclades/delos/client` 匯入 `connectDelos`，同一入口也匯出 `DelosClient` 和 `DelosConnectionOptions` 型別。相關 work ID、事件及結果型別從 `@cyclades/contract` 取得。

| API | 行為 |
| --- | --- |
| `connectDelos({ url, tokenFile, signal? })` | 讀純文字 token 檔，連到 WebSocket 並以 `cli` 角色驗證。回傳成功的 `DelosClient` 或失敗結果。 |
| `client.request(command, signal?)` | 送出指令物件，回傳 `Promise<Result>`。成功結果的 `value.type` 為 `ok`、`machines`、`works`、`work` 或 `events`。 |
| `client.subscribe({ workId?, afterSeq? }, onEvent, signal?)` | 同步 callback 收到 `{ seq, event }`，先補送再推送新資料，可能在 Promise resolve 前收到補送。省略 `workId` 會訂閱所有 work，`afterSeq` 預設為 0。成功回傳訂閱 ID。 |
| `client.unsubscribe(subscriptionId, signal?)` | 取消該訂閱，回傳 `Promise<Result>`。 |
| `client.closed`、`using client = connected.value` | `closed` 在連線關閉時 resolve。離開 `using` scope 會關閉連線。 |

`request` 接受以下 `type` 與欄位。

| 指令 | 欄位 |
| --- | --- |
| `machines`、`works` | 無 |
| `start` | `repo`、`prompt`，可選 `machine`、`agent`（預設 `claude`）、`limits: { maxTurns?, maxBudgetUsd? }` |
| `status`、`stop` | `workId` |
| `events` | `workId`，可選 `afterSeq` |
| `send` | `workId`、`text` |
| `answerDecision` | `workId`、事件上的 `decisionId`、`text` |
| `answerApproval` | `workId`、事件上的 `approvalId`、`answer`（`allow`、`deny` 或 `stop`） |

預期內失敗一律回傳 `{ ok: false, error: { code, message } }`。連線與 request 等回覆的預設上限都是 5 秒。client 自己重連時，可以用上次收到的 `seq` 重新訂閱。

## 實際驗證

```text
$ bun check
✓ No type errors in 18 files [79.41ms]

$ bunx biome check
Checked 26 files in 68ms. No fixes applied.

$ bun test
12 pass
0 fail
163 expect() calls
Ran 12 tests across 5 files. [975.00ms]
```

- WebSocket 整合測試使用假 motu、假 client 及公開的 delos client。涵蓋派工與 repo 拒絕、歷史補送與即時推送、需求決策與核准只接受一次、事件去重、錯誤 token、驗證逾時、未驗證的指令、角色越權、無效訊息、斷線與離線拒絕、重連及補送逾時、delos 重啟後的中斷紀錄。
- SQLite 測試在 `:memory:` 套用 migration，驗證機器識別碼、事件序號、去重與回答交易。另用實際 `token issue` 指令驗證暫存 token 檔的權限及終端機輸出。
- 邏輯測試驗證狀態轉換、角色、派工目標、回覆條件及重連判斷。依賴方向測試涵蓋實際原始碼與越權匯入的反例。

## 未驗證與已知限制

- 第二步才會驗證 Claude adapter、實際 motu、`cyc` 的終端機互動與本機 bare repo push。這次只使用隔離的測試資料、臨時 token 和 loopback WebSocket。跨機連線、TLS 與長時間高流量尚未驗證。
- `motu` 行程重啟後，記憶體內尚未補送的事件會遺失。delos 重啟會把未終止的 work 標成中斷。回答已寫入 SQLite 後若 socket 送出失敗，會記成中斷，答案不會重新開放或自動重送。
- 匯入掃描涵蓋靜態 import、re-export 與字面值的 dynamic import。無法從靜態原始碼辨識執行時拼出的模組路徑。
