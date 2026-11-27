# 里程碑 1 第 1.5 步交付報告

delos、client 和 motu 沿用 WebSocket，訊息改為 JSON-RPC 2.0。contract 用 zod 定義信封和參數。第一則訊息必須是 `auth.login` request，驗證逾時會關閉連線。工作狀態、角色權限、事件序號、回答一次及重連補送規則照第一步執行。[連線協定決策](../decisions/protocol.md)

## Methods

每個 frame 傳一個 JSON-RPC 物件。request 的 `id` 可用字串、數字或 `null`，response 帶回相同的值。notification 省略 `id`。無參數的 method 可省略 `params` 或傳空物件。

| 方向 | Method | 種類 | 參數與回覆 |
| --- | --- | --- | --- |
| client 或 motu → delos | `auth.login` | Request | `{ token }`，成功回覆 `{ role }` |
| client → delos | `machines.list`、`works.list` | Request | 無參數，回覆機器或工作清單 |
| client → delos | `work.start` | Request | `repo`、`prompt`，可選 `machine`、`agent`、`limits`，回覆新 work |
| client → delos | `work.status` | Request | `workId`，回覆單件 work |
| client → delos | `work.send`、`work.stop` | Request | `workId`，`work.send` 另帶 `text` |
| client → delos | `work.answerDecision` | Request | `workId`、`decisionId`、`text` |
| client → delos | `work.answerApproval` | Request | `workId`、`approvalId`、`answer` |
| client → delos | `events.list` | Request | `workId`、可選 `afterSeq`，回覆事件紀錄 |
| client → delos | `events.subscribe` | Request | `subscriptionId`（client 提供的 UUID）、可選 `workId`、`afterSeq`，補送後回覆成功 |
| client → delos | `events.unsubscribe` | Request | `subscriptionId` |
| motu → delos | `motu.register` | Request | `name`、`repos`、`capabilities`、`activeWorkIds`、`pendingReplay`，回覆 `{ machineId }` |
| motu → delos | `motu.report` | Request | `motuSeq`、`event`，接受事件或去重後回覆成功 |
| motu → delos | `motu.replayDone` | Notification | 無參數。補送完成後送出，沒有 JSON-RPC response |
| delos → motu | `motu.ready` | Notification | 無參數。完成重連判斷或補送逾時後送出 |
| delos → motu | `exec.start`、`exec.send`、`exec.answerApproval`、`exec.stop` | Notification | 帶原 motu 指令的欄位，指令種類由 method 表示 |
| delos → client | `events.push` | Notification | `{ subscriptionId, record: { seq, event } }`，用於補送與即時推送 |

client request 的成功 response 將原本 `Result.value` 放進 `result`，保留 `type` 欄位。只需確認成功的操作回覆 `{ type: "ok" }`，包括 `motu.report`。

第二步的 motu 收到無法執行的 `exec.*` 指令時，例如 repo 不存在或 workId 不認得，必須用 `motu.report` 回報該工作的 `failed` 事件。delos 發出 `exec.*` 後會透過工作事件得知執行結果。

## 錯誤碼

| `error.code` | 情境 |
| --- | --- |
| `-32700` | frame 無法解析成 JSON，回覆 `id: null` |
| `-32600` | 信封不合法時回覆 `id: null`。用 request 呼叫只接受 notification 的 method 時，回覆原 request ID |
| `-32601` | 找不到 method |
| `-32602` | method 的參數未通過 schema 驗證 |
| `-32000` | 預期內的應用失敗。原字串代碼放在 `error.data.code`，例如 `forbidden`、`offline`、`alreadyAnswered`、`conflict` 或 `useAnswerDecision` |

合法的 notification 沒有 response，method 不明或參數無效時也只記錄固定訊息與代碼。

## Client API 與分層

`@cyclades/delos/client` 的 `connectDelos`、`request`、`subscribe`、`unsubscribe`、`closed` 與 `Result` 用法維持第一步的公開 API。client 會在 IO 層將領域錯誤還原成原本的 `Result.error`，收到標準協定錯誤時回傳 `invalid`。訂閱仍回傳 UUID，補送的事件一樣可能在 `subscribe` resolve 前送達 callback。[第一步 API 說明](m1-step1.md)

控制層的 peer 改用 `sendEvent` 與 `sendCommand`，訂閱使用明確的 `subscriptionId`。因此 JSON-RPC request ID 可以用數字或其他字串，控制層只處理訂閱的 UUID 與領域資料。邏輯層和儲存層未修改，沒有新增依賴或 migration。

## 驗證

```text
$ bun check
✓ No type errors in 19 files [100.07ms]

$ bunx biome check
Checked 27 files in 84ms. No fixes applied.

$ bun test
13 pass
0 fail
231 expect() calls
Ran 13 tests across 5 files. [1134.00ms]
```

原有本機 WebSocket 測試改用 JSON-RPC。另測試 JSON 解析失敗、信封不合法、未知 method、參數錯誤、數字及 `null` ID 的回覆關聯，以及無 ID 的通知沒有回覆。測試使用假 motu 與臨時 token，實際 motu 和 `cyc` 留待第二步驗證。這一步支援單一訊息 frame，批次 request 不在本次範圍。
