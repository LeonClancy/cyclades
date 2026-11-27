# 里程碑 2 第一步交付報告

delos 已支援 Telegram 角色、一次性配對、帳號綁定、解除綁定，以及依派工來源訂閱事件。CLI 可以發配對碼或解除綁定。已綁定的 Telegram 帳號可以查詢、操作及回答 CLI 派出的工作。使用 `origin: "self"` 訂閱時，CLI 派出的工作不會補送或即時推送到 Telegram。

## 契約變更與相容性

| 位置 | 變更與相容性 |
| --- | --- |
| `RoleSchema`、`auth.login` | 新增 `telegram` 角色。原有 `cli`、`motu` token 與登入流程照舊。 |
| Client request | JSON-RPC 的 `params` 新增選填 `actor: { channel: "telegram", account: string }`，其中 `account` 是正整數格式的 Telegram user ID。delos 只接受 Telegram 角色傳入 `actor`。Telegram 登入後，每個 client 操作都需要已綁定的操作者，首次配對的 `pairing.redeem` 可帶尚未綁定的帳號。原有 CLI request 可照舊省略。 |
| `pairing.create` | 新增 CLI 專用 method。參數為 `{ channel: "telegram", bot }`，成功回傳 `{ type: "pairing", code, expiresAt }`，時間為 UTC ISO 8601。 |
| `pairing.redeem` | 新增 Telegram 專用 method。參數為 `{ code, actor }`，bot 名稱從已驗證的 token 取得。成功回傳 `{ type: "ok" }`。格式可解析的配對請求遇到未知、過期、已使用或 bot 不符的配對碼，一律回傳 domain error `invalid` 與 `Pairing failed.`。 |
| `pairing.revoke` | 新增 CLI 專用 method。參數為 `{ channel: "telegram", bot, account? }`。省略帳號會解除該 bot 的所有綁定。操作可重複呼叫，成功均回傳 `{ type: "ok" }`。 |
| `Work.origin` | `work.start`、`work.status`、`works.list` 回傳的 work 多了 `origin: { role, name } \| null`。舊 work 在 migration 後是 `null`，新版 client 讀取省略此欄位的舊回應時也會補成 `null`。M1 client 用 strict schema，會拒絕新版 delos 帶有 `origin` 的 work 回應。部署時應一起更新 delos 和 CLI。 |
| `events.subscribe` | 新增選填 `origin: "self"`。歷史補送與即時推送都以登入 token 的角色和名稱篩選，舊 work 的 `null` 來源不會匹配。省略時保留跨來源訂閱，既有 `workId` 與 `afterSeq` 仍可同時使用。事件格式、全域 `seq` 與 `events.list` 查詢照舊。 |
| `@cyclades/delos/client` | `connectDelos` 新增選填 `role`，預設為 `cli`。原有操作的參數順序照舊，`request` 與 `subscribe` 可帶 `actor`，`unsubscribe` 在原有 `signal` 後面新增第三個選填參數 `actor`。三個新 method 分別對應 `createPairing`、`redeemPairing`、`revokePairing`。 |

## 實作細節

- 配對碼用 Bun 的 Web Crypto 取 64 位元亂數，顯示為四組四碼的十六進位字元。輸入時接受大小寫和省略連字號。SQLite 只存正規化後的 SHA-256 雜湊、bot 名稱、到期時間與使用狀態。10 分鐘是從 delos 產生配對碼時開始算，到期當下就失效。消耗配對碼和建立綁定在同一個交易內完成。
- 綁定使用 `(channel, bot, account)`。解除綁定後，delos 會拒絕該帳號的後續工作操作並移除已開啟的訂閱。要重新取得權限須兌換另一組有效配對碼。第一步的角色表允許已綁定 Telegram 帳號發送核准，按鈕與私人聊天的限制由第二步入口執行。
- `0001_smooth_swarm.sql` 由 repo 現有的 `drizzle-kit@0.31.11` 產生。delos 開啟 SQLite 時自動套用。測試使用原本的 migration 建立含 token、工作和事件的 M1 資料庫，再以新版 store 開啟。版本依據為 `package.json`、`bun.lock` 及本機 Bun 1.4.5。
- 依賴方向測試已涵蓋 `apps/telegram` 的路徑。Cyclades 套件只可匯入 delos client 和 contract。Drizzle、SQLite 限儲存層，靜態掃描也會攔截 `io/bot-api.ts` 外直接寫的 `fetch(...)` 呼叫。
- 第一步按計畫交付。沿用既有 token 發放程式，Telegram 角色與名稱驗證加在 delos 的啟動參數 schema。第二步的 Telegram app、README 啟動說明與手機驗收仍待第二步。

## 第二步的 delos client API

| 呼叫 | 用法 |
| --- | --- |
| `connectDelos({ url, tokenFile, role: "telegram", signal? })` | 用該 bot 的 **delos** token 檔登入。以 `using` 管理連線，`client.closed` 在 WebSocket 關閉時 resolve。 |
| `client.request({ type: "redeemPairing", code, actor }, signal?)` | 用私人 chat update 的 Telegram `from.id` 字串組成 `actor`，成功後可用該帳號呼叫其他 method。 |
| `client.request({ type, actor, ...fields }, signal?)` | `machines`、`works`、`status`、`start`、`events`、`send`、`stop`、`answerDecision`、`answerApproval` 的業務欄位延用 M1。可用 `works` 查詢跨入口工作，用 `events` 讀取該工作的提問或核准 ID。第二次回答同一題會得到 `alreadyAnswered`。 |
| `client.subscribe({ actor, origin: "self", afterSeq?, workId? }, onEvent, signal?)` | 傳入已綁定帳號，省略 `afterSeq` 會從 0 開始。callback 收到 `{ seq, event }`，歷史資料可能在訂閱 Promise resolve 前送達。重連後可帶最後處理完成的 `seq` 接續。 |
| `client.unsubscribe(subscriptionId, signal, actor)` | 取消訂閱。沒有取消 signal 時，第二個參數傳 `undefined`。 |

每個操作回傳 `{ ok: true, value }` 或 `{ ok: false, error: { code, message } }`。Telegram 在第一次配對前還不能訂閱。第二步重啟補送時需要已知的綁定帳號和已處理的游標，delos 會在訂閱時重新檢查該帳號。

## 驗證

| 指令 | 結果 |
| --- | --- |
| `bun check` | 通過，39 個檔案。 |
| `bunx biome check` | 通過，52 個檔案。 |
| `bun test` | 32 項通過，0 項失敗，506 個斷言。 |
| `git diff --check` | 通過。 |

新測試透過本機 WebSocket 跑實際 delos、假的 Telegram client 與假的 motu。驗證實際 token 發放、`cyc pair`／`cyc unpair`、權限表、配對碼有效期、重複兌換、不同 bot、依帳號與依 bot 解除綁定、來源補送與即時推送、跨入口查詢與回答、既有 DB 升級。測試均使用暫存資料和測試 token。

如需本機重跑第一步的配對流程，可執行 `bun test packages/delos/test/delos.test.ts -t "cyc and Telegram pair"`。以本機暫存設定手動啟動 delos 時，可用下列指令驗證 CLI。

```sh
bun run delos -- token issue --role telegram --name work --out "$run_dir/private/telegram.token" --config "$run_dir/private/delos.json"
bun run cyc -- --config "$run_dir/private/cyc.json" pair telegram --bot work
bun run cyc -- --config "$run_dir/private/cyc.json" unpair telegram --bot work
```

## 未驗證與已知風險

- Telegram Bot API、真機私人聊天、按鈕、重啟後從本機游標補送及跨機 TLS 留待後續驗收。本次未呼叫遠端服務或讀取真實 token。
- 來源與配對以角色和 token 名稱識別入口。不同 bot 要使用不同名稱，以相同名稱重新發 token 會沿用該 bot 的綁定和工作來源。
- 解除綁定會停止事件推送，目前沒有額外的取消通知。解除綁定只移除已建立的綁定，仍在有效期內且尚未使用的配對碼可以重新建立綁定。
- 配對碼目前依賴高熵亂數、10 分鐘時效及 Telegram 角色驗證。SQLite 會保留已使用或到期的雜湊；目前沒有自動清理或額外的嘗試速率限制。
