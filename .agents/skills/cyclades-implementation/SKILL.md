---
name: cyclades-implementation
description: Cyclades 的實作規則：Clean Code、TypeScript、Bun 與現代 JS 的 best practice。在這個 repo 寫或改任何程式碼與測試之前載入；review 程式碼時也用這份當檢查表。不處理架構與套件邊界的設計，那是 cyclades-architecture 的範圍。
---

# Cyclades 實作規則

給照開發計畫寫程式的 agent。架構、套件邊界與 API 由計畫決定；計畫沒寫到、或照計畫做會違反本檔時，停下來回報，不要自己改架構。

## 0. Best practice 的態度

1. 每個做法都要說得出依據：官方文件的建議用法、語言或 runtime 的標準功能，或本檔的規則。說不出依據的寫法不要用。
2. 以實際安裝的版本為準（看 `package.json` 與 `bun.lock`），不要憑記憶用新版或舊版的 API。不確定時查官方文件或安裝的型別定義，並在報告寫明查了什麼。
3. 先用語言標準與 Bun 內建功能，再考慮第三方套件。新增依賴前先在報告說明為什麼內建的不夠，並取得同意。

## 1. Clean Code

4. 命名說出領域意義，用 `AGENTS.md` 的名稱（delos、motu、herald、work、machine），不要縮寫成 `mgr`、`proc`、`data2`。型別不加 `I` 前綴（寫 `AgentAdapter`，不寫 `IAgentAdapter`）。
5. 用 early return 處理例外情況，讓主流程從上到下讀得完，巢狀不超過三層。
6. 函式只做一件連貫的事，以「一個畫面內讀得懂」為準，不設行數上限。不要把一段線性流程拆成好幾個只被呼叫一次的小函式。
7. 重複的邏輯出現第三次、而且確定語意相同，才抽成共用函式。只有一個實作時不要建 `Base*`、`Abstract*`、factory 或轉手一次的 wrapper。
8. 優先用 `type`、discriminated union 與純函式。只有需要管理資源生命週期或狀態時才用 `class`（例如連線、SQLite、SDK session），用組合，不用繼承。
9. 不修改傳進來的參數，回傳新值。可變狀態集中在少數明確的地方。
10. 註解只寫「為什麼」：外部限制、SDK 的怪行為、刻意的取捨。不要用註解覆述程式碼在做什麼。
11. 不留死碼、註解掉的程式碼、除錯用的 `console.log`、沒用到的參數和 export。

## 2. TypeScript

12. 不用 `any`。不知道型別的資料宣告為 `unknown`，在邊界用 zod parse 或 type guard 縮小。不用 `@ts-ignore`；`@ts-expect-error` 只在有註解說明原因時使用。不要關掉或繞過 `tsconfig` 的嚴格選項。
13. 不用 `as T` 與非空斷言 `!`。真的要用時（通常是第三方 SDK 型別有誤），只在該 adapter 內、範圍最小，並加註解說明原因。例如不寫 `const work = data as Work`，改寫 `const work = WorkSchema.parse(data)`。
14. 不用 `enum`、`const enum`、`namespace`。改用 `as const` 物件或 string literal union，例如 `type WorkState = "running" | "completed"`。
15. 讀 `array[i]`、`record[key]` 的結果可能是 `undefined`，先判斷再用，不要用 `!` 壓掉。
16. 只用 named export，不用 default export。型別一律 `import type`。
17. 跨模組傳遞的 ID（`WorkId`、`MachineId`、`ApprovalId` 等）用 contract 定義的 branded type，不傳裸 `string`。
18. discriminated union 的 `switch` 要窮舉：`default` 分支寫 `const unreachable: never = value`，契約新增事件時編譯器才會抓出漏改的地方。
19. 型別從 zod schema 推導（`z.infer`），不要另外手寫一份同形狀的 interface。

## 3. 錯誤處理

20. 預期內的失敗（驗證失敗、權限不足、狀態不符、對方離線）用回傳值表達，例如 `{ ok: true, value } | { ok: false, error }`，讓呼叫端一定要處理。
21. 程式錯誤或系統故障才 `throw`，而且只丟 `Error` 實例。包裝底層錯誤時帶上 `{ cause }`。
22. `catch` 拿到的是 `unknown`，不要假設它是 `Error`。不要吞掉錯誤；不處理就往外丟，由最外層（連線 handler、行程入口）記錄。
23. 錯誤訊息與 log 不能含 token、憑證、使用者的對話內容或 agent 的完整輸出。

## 4. 非同步與資源

24. 每個 Promise 都要 `await`、`return` 或明確處理錯誤，不能放著不管。不要把 async 函式傳給不處理 Promise 的 callback；WebSocket、子行程這類事件 handler 裡呼叫 async 函式時，自己 `catch` 並記錄錯誤，不能讓錯誤消失或讓行程崩潰。
25. 會等待 I/O 的長時間操作（連線、子行程、SDK 呼叫、重試迴圈）接受 `signal?: AbortSignal` 並往下傳。逾時用 `AbortSignal.timeout()` 與 `AbortSignal.any()`，不要自己用 `setTimeout` 加 `Promise.race`。
26. 持有外部資源的物件（子行程、socket、暫存目錄、SDK session、資料庫）實作 `[Symbol.dispose]` 或 `[Symbol.asyncDispose]`，呼叫端用 `using`、`await using` 清理。

## 5. 邊界輸入

27. 來自連線另一端、CLI 參數、環境變數、設定檔、`JSON.parse`、SQLite 的 JSON 欄位、agent SDK 的資料，一律在邊界用 zod 驗證。可能失敗的用 `safeParse`；啟動時讀設定檔用 `parse`，失敗就停止啟動。
28. 通過邊界後，內部程式信任型別，不再到處重複檢查空值。
29. 執行外部指令用參數陣列（`Bun.spawn([...])`），不經過 shell，不把外部字串拼進指令。

## 6. Bun

30. 只用 ESM，不用 `require`、`module.exports`、`__dirname`（改用 `import.meta.dir`）。
31. 優先用 Bun 內建：`bun:sqlite`、`Bun.serve`（HTTP 與 WebSocket）、全域 `WebSocket`、`Bun.file`／`Bun.write`、`Bun.spawn`、`Bun.password`、`Bun.CryptoHasher`、`bun:test`。
32. 不能 import 其他套件沒列在 `exports` 的內部檔案。
33. `bun:sqlite` 一律用 prepared statement 綁參數，不拼接 SQL；多筆寫入包在 `db.transaction()` 裡；檔案型資料庫開啟時設定 `journal_mode = WAL`、`busy_timeout`、`foreign_keys = ON`；路徑一律是絕對路徑，不依賴 `process.cwd()`。

## 7. 測試

34. 測試驗證行為與需求邊界：正常流程、失敗情境、不可信輸入。不寫只證明「某個欄位或檔案存在」的測試。
35. 純邏輯用純輸入輸出測試，不開資料庫、不起 server、不 mock。
36. 資料庫測試用 `new Database(":memory:")` 或每個測試獨立的暫存目錄，結束時 `close()`。不要 `mock.module("bun:sqlite")`。
37. 替換依賴優先用參數注入；必要時用 `spyOn()` 並在 `afterEach` 還原。避免 `mock.module()`，它會影響同一個行程裡的其他測試檔。
38. 測試不呼叫真的 Claude、Telegram 或任何收費、遠端服務，也不讀使用者的 `~/.config/cyclades/`。

## 8. 完成前

39. 依序跑過：`bun check`、`bunx biome check`、`bun test`，全部通過才算完成。失敗時回報實際輸出，不要宣稱通過。
40. diff 只包含這次任務需要的改動：不順手重構、不升級無關套件、不格式化無關檔案。
41. 報告寫明：做了什麼、偏離計畫的地方與理由、實際跑過的測試、沒有測到的部分、已知風險。
