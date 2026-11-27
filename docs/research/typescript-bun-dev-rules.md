# TypeScript + Bun 1.4 Monorepo 開發規範與 AI Agent Skills 調研報告

狀態：2026-11-27 調研。由 Antigravity（gemini-4-neon-medium）透過 Orca worker 整理；工具版本已在本機用 npm registry 與 `bun check` 核對。採用結果見 `.agents/skills/cyclades-architecture/` 與 `.agents/skills/cyclades-implementation/`，兩份 skill 以本報告為依據改寫，不是逐條照搬。

注意：第 6.1 節「skill 供應鏈攻擊」引用的是網站首頁，沒有指到具體文章，可信度較低；標成 unverified 的項目沒有再查證。

本報告針對「只執行於 Bun 1.4 的 TypeScript monorepo（包含 shared contract package、control-plane service、帶第三方 agent SDK adapter 的 per-machine daemon、CLI / chat bot thin clients），以 AI coding agents 撰寫為主、單一人類 review，且強調 YAGNI 與原生能力優先」的專案情境，整理可納入 `AGENTS.md` 與 agent skills 的開發規範、工具選型與外部 skills 評估。

---

## 1. 權威 TypeScript 規範與 Linter 選型

### 1.1 TypeScript Handbook 與 `tsconfig.json` 嚴格選項

TypeScript 在 2026 年進入 TypeScript 6.0（2026-03-23 發布，最後一版 JS compiler）與 TypeScript 7.0（2026-07-08 發布，以 Go 重寫的 native compiler，支援多核心與顯著加速）世代（[TypeScript 6.0 / 7.0 Announcement](https://devblogs.microsoft.com/typescript/)、[TypeScript Releases](https://github.com/microsoft/TypeScript/releases)）。搭配 Bun 1.4.3+ 內建的 `bun check`（移植自 `typescript-go`，可不依賴 npm `typescript` 套件直接多核心 type-check，見 [Bun Blog](https://bun.sh/blog)），下列 `tsconfig.json` 嚴格選項最能擋下 AI agent 常見的型別漏洞：

| 選項 | 作用與建議 | 來源 |
| :--- | :--- | :--- |
| `strict: true` | 一次開啟 `noImplicitAny`、`strictNullChecks`、`strictFunctionTypes`、`strictBindCallApply`、`strictPropertyInitialization`、`noImplicitThis`、`alwaysStrict`、`useUnknownInCatchVariables`。TS 6.0+ 已將其納入預設行為，仍建議顯式宣告。 | [TSConfig: strict](https://www.typescriptlang.org/tsconfig/#strict) |
| `noUncheckedIndexedAccess: true` | 索引存取（如 `arr[i]`、`record[key]`）自動加上 `\| undefined`。對 AI 寫出的程式碼特別有效，能直接避免未檢查陣列或字典存取就解構的 runtime crash。 | [TSConfig: noUncheckedIndexedAccess](https://www.typescriptlang.org/tsconfig/#noUncheckedIndexedAccess) |
| `exactOptionalPropertyTypes: true` | 區分「屬性省略」與「屬性值顯式為 `undefined`」。在跨網路邊界（control-plane / daemon / Zod schema）傳遞 JSON payload 時，能防止 `undefined` 序列化差異造成的隱性 bug。若與部分第三方 SDK 型別衝突，可先在 contract 與 core package 開啟，adapter 層視相容性調整。 | [TSConfig: exactOptionalPropertyTypes](https://www.typescriptlang.org/tsconfig/#exactOptionalPropertyTypes) |
| `verbatimModuleSyntax: true` | 強制型別匯入使用 `import type` / `export type`，值匯入則原樣保留。對單檔 transpiler（包含 Bun）最安全，避免意外留下或刪掉 side-effect import。 | [TSConfig: verbatimModuleSyntax](https://www.typescriptlang.org/tsconfig/#verbatimModuleSyntax) |
| `isolatedModules: true` | 確保每個檔案能獨立 transpile，禁止需要跨檔型別資訊的語法（如 `const enum`、無 `type` 修飾的 type re-export）。Bun 執行 TS 屬於單檔轉譯，必須開啟。 | [TSConfig: isolatedModules](https://www.typescriptlang.org/tsconfig/#isolatedModules) |
| `erasableSyntaxOnly: true` | 禁止非純型別擦除語法（`enum`、runtime `namespace`、constructor parameter properties、`<T>x` 斷言）。讓程式碼完全貼近標準 JS 與原生 type-stripping，也避免 `enum` 的雙向對應與 bundle 膨脹。 | [TSConfig: erasableSyntaxOnly](https://www.typescriptlang.org/tsconfig/#erasableSyntaxOnly) |
| `noImplicitOverride: true` | 子類別覆寫父類別方法時必須加上 `override` 關鍵字，防止父類別改名後子類別默默變成無關方法。 | [TSConfig: noImplicitOverride](https://www.typescriptlang.org/tsconfig/#noImplicitOverride) |
| `noFallthroughCasesInSwitch: true` | 禁止 `switch` case 未寫 `break` / `return` / `throw` 而意外穿透。 | [TSConfig: noFallthroughCasesInSwitch](https://www.typescriptlang.org/tsconfig/#noFallthroughCasesInSwitch) |

### 1.2 Google TypeScript Style Guide

Google 官方維護的 [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html) 涵蓋命名、模組、型別系統與語法限制，其中高度適合本專案採納的條目包含：

- **禁止 default export，一律使用 named export**：降低重構、搜尋與跨 package 匯入時的命名歧義，AI agent 也較不易猜錯 import 名稱。
- **優先使用 `unknown` 而非 `any`**：迫使呼叫端在邊界做 narrowing 或 schema 驗證。
- **禁止使用 `namespace`、`const enum` 與 `Object` / `String` / `Number` / `Boolean` wrapper types**：與 `erasableSyntaxOnly` 一致，降低認知與轉譯陷阱。
- **不濫用型別斷言（`as T`）與非空斷言（`!`）**：每次使用都必須有明確註解說明為何型別系統無法推導（或直接改寫成 type guard / Zod parse）。
- **明確的命名慣例**：`PascalCase` 用於 type / interface / class，`camelCase` 用於變數與函式，`UPPER_SNAKE_CASE` 僅用於真正的編譯期常數，不加 `I` 前綴在 interface（如用 `AgentAdapter` 而非 `IAgentAdapter`）。
- **注意不直接照搬的部分**：Google guide 部分規則受限於內部 Closure Compiler / Bazel 歷史包袱（例如禁止部分 ES 特性或特定註解格式），只挑選與現代 ESM / Bun 相容的原則即可。

### 1.3 `typescript-eslint` `strict-type-checked` 值得強制執行的規則

`typescript-eslint`（最新版 v8.74.0，2026-11-23 發布，[GitHub Releases](https://github.com/typescript-eslint/typescript-eslint/releases)）的 `strictTypeChecked` preset 專門捕捉需要完整型別資訊才能發現的 correctness bug（注意官方文件明載 `strict` 與 `strict-type-checked` 不受嚴格 semver 限制，minor 版本可能新增規則，見 [Shared Configs](https://typescript-eslint.io/users/configs/)）。對 AI 撰寫的非同步與分散式系統程式碼，最具價值的規則包括：

1. `no-floating-promises`：禁止未 `await`、未 `return`、未 `.catch()` 的 Promise（daemon 與 WebSocket handler 最常見的靜默掉錯來源）。
2. `no-misused-promises`：禁止把 async function 傳給不處理 Promise 回傳值的 callback（例如 `if (promise)` 或事件監聽器）。
3. `await-thenable` 與 `return-await`（`in-try-catch`）：避免對非 Promise 做 `await`，以及在 `try/catch` 中漏掉 `await` 導致錯誤沒被接住。
4. `switch-exhaustiveness-check`：強制 discriminated union 的 `switch` 涵蓋所有分支。
5. `no-unnecessary-condition`：抓出永遠為真或永遠為假的條件判斷（常暴露出錯誤的型別設計或冗餘防禦碼）。
6. `only-throw-error`：禁止 `throw` 字串或普通物件，確保拋出的都是 `Error` 實例。
7. `no-unsafe-assignment` / `no-unsafe-call` / `no-unsafe-member-access` / `no-unsafe-return` / `no-unsafe-argument`：防堵 `any` 從第三方 SDK adapter 滲透進核心程式碼。
8. `restrict-template-expressions`：避免把物件或 `undefined` 直接塞進 template literal 印出 `[object Object]`。

### 1.4 Biome vs ESLint（在 2026 年 Bun 1.4 專案的取捨）

- **Biome v2（最新 v2.6.9，2026-11-24 發布，[Biome Releases](https://github.com/biomejs/biome/releases)）**：自 v2.0（2025-06-17 發布，見 [Biome v2 Blog](https://biomejs.dev/blog/biome-v2-0-released/)）起內建原生 type inference engine（不需依賴 `tsc`），在 `types` domain 下的 `nursery` 群組提供 `noFloatingPromises`（[文件](https://biomejs.dev/linter/rules/no-floating-promises/)）與 `noMisusedPromises`（[文件](https://biomejs.dev/linter/rules/no-misused-promises/)）等 type-aware 規則，同時單一執行檔整合 formatter + linter + import sorting，且支援 GritQL 自訂規則（[Biome Plugins](https://biomejs.dev/linter/plugins/)）。速度極快，與 Bun 的零配置、極簡依賴哲學高度契合。
- **ESLint v10（最新 v10.15.0，2026-11-13 發布，[ESLint Releases](https://github.com/eslint/eslint/releases)）+ `typescript-eslint` v8.74.0**：透過 `projectService: true` 提供最完整、最成熟的 type-aware 規則覆蓋（如完整的 `no-unsafe-*`、`no-unnecessary-condition`、`switch-exhaustiveness-check`、`only-throw-error` 等），以及 `eslint-plugin-boundaries` 這類成熟架構規則外掛。代價是執行速度較慢、設定與套件較重，且通常仍需另配 formatter（Prettier 或 Biome）。
- **針對本專案的建議**：
  - **預設最小化方案（符合 YAGNI）**：優先只用 **Biome v2.6+**（負責 format + lint + `noFloatingPromises` / `noMisusedPromises` + `noRestrictedImports`）搭配 **`bun check`**（由 `tsconfig` 嚴格選項扛下大部分型別正確性）加上**極簡的 `bun test` import 掃描測試**。這能省去整個 ESLint 依賴樹，且在 AI 每次修改後都能以毫秒級回饋。
  - **何時補上 ESLint**：若未來 review 發現 AI 頻繁寫出 `no-unnecessary-condition`、`no-unsafe-*` 或複雜型別誤用，且 Biome v2 的 `types` domain 規則尚未覆蓋，再以「Biome 負責 format + 基礎 lint，ESLint 只開 `typescript-eslint` 的 type-checked 規則」的雙軌方式引入，不重疊一般風格規則。

---

## 2. Bun 1.4 專屬實務與已知陷阱

### 2.1 Workspaces 與 `package.json` `exports`

- **Workspaces 設定**：在根目錄 `package.json` 定義 `"workspaces": ["packages/*", "apps/*"]`，內部相依使用 `"@repo/contracts": "workspace:*"`（[Bun Workspaces](https://bun.sh/docs/install/workspaces)）。Bun v1.3+ 也支援 Package Catalogs，可集中鎖定共用依賴版本（例如 `zod`），避免各 workspace 版本漂移（[Bun v1.3 Blog](https://bun.sh/blog)）。
- **直接匯出 TypeScript 原始碼（`"bun"` condition 或內部 `exports`）**：因為本專案**只跑在 Bun 1.4**，內部 workspace package 不需要為建置步驟寫 `tsc` emit pipeline，可以直接在 `package.json` 的 `exports` 指向 `./src/index.ts`（或使用 `"bun": "./src/index.ts"` condition，見 [Bun Package Exports](https://bun.sh/docs/runtime/modules)）。
- **利用 `exports` 強制封裝內部檔案**：只要 package 定義了 `exports`，Bun 會嚴格拒絕任何未列在 `exports` 的深層匯入（例如 `import ... from "@repo/contracts/src/internal"` 會直接拋出 module resolution error）。這是零外部工具就能落實模組邊界的第一道防線。
- **不把內部 `exports` 寫成萬用字元 `./*`**：只暴露明確的公開入口（`.` 或少量 subpath），防止 AI agent 繞過公開介面直接 import 實作細節。

### 2.2 優先使用的 Bun 原生 API（符合 YAGNI，減少第三方依賴）

Bun 1.4（v1.4.0 於 2026-07-08 發布，最新 patch v1.4.5 於 2026-11-19 發布，[Bun Releases](https://github.com/oven-sh/bun/releases)）內建大量高性能原生物件，應優先使用而不引入 Node 生態系的第三方套件：

| 需求 | 優先使用 Bun 原生 API | 避免引入的第三方套件 | 來源 |
| :--- | :--- | :--- | :--- |
| SQLite 資料庫 | `bun:sqlite`（同步 API、prepared statements、transactions） | `better-sqlite3`、`sqlite3` | [bun:sqlite](https://bun.sh/docs/api/sqlite) |
| HTTP / WebSocket Server | `Bun.serve({ fetch, websocket })`（內建 pub/sub、壓縮） | `express`、`ws`（除非真的需要特定 middleware 生態） | [Bun WebSockets](https://bun.sh/docs/api/websockets) |
| WebSocket Client | 全域標準 `WebSocket`（Bun 原生實作） | `ws`、`isomorphic-ws` | [Bun WebSockets](https://bun.sh/docs/api/websockets) |
| 檔案讀寫 | `Bun.file()`、`Bun.write()` | `fs-extra` | [Bun File I/O](https://bun.sh/docs/api/file-io) |
| 子行程管理（daemon 呼叫 CLI / agent） | `Bun.spawn()`、`Bun.spawnSync()` | `execa`、`cross-spawn` | [Bun Spawn](https://bun.sh/docs/api/spawn) |
| 雜湊 / 密碼 / UUID | `Bun.hash()`、`Bun.CryptoHasher`、`Bun.password`、`Bun.randomUUIDv7()` | `bcrypt`、`uuid` | [Bun Hashing](https://bun.sh/docs/api/hashing) / [Utils](https://bun.sh/docs/api/utils) |
| 測試框架 | `bun:test`（`bun test`） | `jest`、`vitest` | [Bun Test](https://bun.sh/docs/cli/test) |
| Type checking | `bun check`（Bun 1.4.3+ 內建） | 僅需 `tsc` 作為 IDE/相容備援時才額外跑 | [Bun Blog](https://bun.sh/blog) |
| 靜態掃描 import（架構測試用） | `new Bun.Transpiler({ loader: "ts" }).scanImports(code)` | 手寫 regex 或額外 AST parser | [Bun Transpiler](https://bun.sh/docs/api/transpiler) |

### 2.3 `bun:test` 測試實務與已知陷阱

1. **禁止用 `mock.module()` 去 mock 內建模組（如 `bun:sqlite`）**：Bun 無法透過 `mock.module("bun:sqlite", ...)` 覆寫內建模組，會直接報錯或攔截失敗（[Bun Issue Tracker](https://github.com/oven-sh/bun/issues)）。正確做法是透過依賴注入（傳入 `Database` 實例或 port 介面），或直接用極快的 `new Database(":memory:")` 跑真實 SQLite 測試。
2. **`mock.module()` 具全域污染風險**：在同一個測試行程內，`mock.module()` 會影響後續其他測試檔的模組解析。優先使用函式參數注入（dependency injection）與 `spyOn()`，並於 `afterEach` 還原，非必要不用 `mock.module()`。
3. **`:memory:` SQLite 資料庫彼此完全隔離**：每次 `new Database(":memory:")` 都是獨立資料庫，無法跨連線或跨 worker 共享（[bun:sqlite Docs](https://bun.sh/docs/api/sqlite)）。這反而適合當成每個測試的隔離資料庫。
4. **檔案型 SQLite 與 WAL mode 在平行測試的陷阱**：
   - `new Database("relative.db")` 相對於行程的 `process.cwd()`，從 monorepo 根目錄跑 `bun test` 與在子 package 目錄跑 `bun test` 會指向不同路徑。永遠使用絕對路徑（基於 `import.meta.dir` 或系統 temp dir）。
   - 開啟 `PRAGMA journal_mode = WAL;` 的檔案型資料庫若被多個測試共用同一個檔名，會產生 lock contention 與 `.db-wal`/`.db-shm` 狀態污染。每個測試必須使用獨立的 temp 目錄並在 `afterEach` 明確呼叫 `db.close()`。
   - 在 macOS 上，高頻率快速建立與關閉大量 SQLite 實例曾回報偶發的 GC / native teardown panic（[oven-sh/bun issues](https://github.com/oven-sh/bun/issues)）；單元測試可考慮在同一 describe 內重用單一 `:memory:` DB 並於 `beforeEach` 清除資料表或用 transaction rollback，並在 `afterAll` 關閉。
5. **Monorepo 根目錄與子套件的 `bunfig.toml` / `tsconfig.json` 差異**：從根目錄執行 `bun test` 與 `bun --filter <pkg> test` 可能載入不同設定檔。建議統一在根目錄維護單一 `bunfig.toml`，並將共用 `tsconfig.base.json` 置於根目錄由各 package `extends`。
6. **`bun:sqlite` 效能與安全慣例**：永遠使用 prepared statement（`db.query(...)`）搭配命名或位置參數，禁止字串拼接 SQL；多筆寫入一律包在 `db.transaction(...)` 中；正式檔案型 DB 初始化時設定 `PRAGMA journal_mode = WAL;`、`PRAGMA busy_timeout = 5000;` 與 `PRAGMA foreign_keys = ON;`（SQLite 預設不強制外鍵約束）。

---

## 3. 適用於 Bun 的現代 JavaScript / TypeScript 實務

### 3.1 ESM Only

- 所有 `package.json` 一律宣告 `"type": "module"`，只使用 `import` / `export`，不寫 `require()`、`module.exports`、`__dirname`（改用 `import.meta.dir` 或 `import.meta.url`）。
- 搭配 `tsconfig` 的 `verbatimModuleSyntax: true`，型別匯入一律寫 `import type { ... }`。

### 3.2 錯誤處理：Error `cause` 與 Discriminated-Union Results vs Exceptions

- **區分「預期內的領域失敗」與「非預期的系統異常」**：
  - **預期內失敗（驗證失敗、權限不足、第三方 SDK rate limit、狀態不符）**：優先回傳 discriminated union（如 `{ ok: true; value: T } | { ok: false; error: AppError }`），讓呼叫端必須透過型別系統處理失敗路徑，避免 AI 忘記寫 `try/catch`。
  - **非預期異常（bug、不變量違反、磁碟損壞、OOM）**：直接 `throw new Error(...)`，不吞掉錯誤，交由最外層 boundary（HTTP handler、WebSocket loop、daemon supervisor）記錄並回報。
- **保留原始錯誤鏈（`Error` `cause`）**：ES2022 標準 `new Error("msg", { cause: err })`（[MDN: Error cause](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause)）在 Bun 原生支援。特別在 daemon 包裝第三方 agent SDK 時，轉換為內部錯誤務必附帶 `{ cause }`，避免除錯時遺失底層堆疊。
- **不在 catch 中假設 `err` 是 `Error`**：開啟 `useUnknownInCatchVariables`（已含於 `strict: true`），統一透過 helper 正規化 `unknown` 錯誤。

### 3.3 非同步取消與逾時（`AbortSignal`）

- 所有可能長時間執行或跨 I/O 的 async 函式（HTTP `fetch`、WebSocket 連線、第三方 agent SDK 呼叫、`Bun.spawn` 子行程、重試迴圈）都應接受可選的 `signal?: AbortSignal` 參數，並往下透傳（[MDN: AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal)）。
- 使用原生的 `AbortSignal.timeout(ms)` 與 `AbortSignal.any([userSignal, AbortSignal.timeout(ms)])` 組合取消與逾時邏輯，不手寫 `setTimeout` + `Promise.race`（避免 timer leak 與殘留 promise）。

### 3.4 明確資源清理（`using`、`await using`、`Symbol.dispose`）

- Bun 已完整原生支援 TC39 Explicit Resource Management（自 Bun v1.3.14 起免轉譯原生解析 `using` / `await using`，並支援 `DisposableStack` / `AsyncDisposableStack`，見 [MDN: using](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/using) 與 [Bun Docs](https://bun.sh/docs)）。
- Daemon 管理子行程、檔案 handle、temp 目錄、WebSocket 連線、SQLite statement / transaction 或第三方 SDK session 時，讓包裝類別實作 `[Symbol.dispose]()` 或 `[Symbol.asyncDispose]()`，呼叫端用 `using` / `await using` 自動釋放，大幅減少漏寫 `try/finally` 造成的資源洩漏。

### 3.5 在系統邊界驗證外部資料（Zod v4）

- **Parse, don't validate**：所有不可信輸入（HTTP request、WebSocket 訊息、CLI 參數、環境變數、`JSON.parse` 結果、SQLite 讀出的 JSON 欄位、第三方 agent SDK 回傳資料）一律在邊界透過 Zod schema 驗證並轉成強型別內部資料；通過邊界後，核心邏輯信任 TypeScript 型別，不再重複防禦性檢查。
- **Zod v4 實務**（最新 v4.6.x，v4 穩定版於 2025-05 發布，v4.6 於 2026-09-09 發布，[Zod Docs](https://zod.dev/)）：
  - Shared contract package 同時輸出 Zod schema 與由 `z.infer<typeof Schema>` 推導的型別，保證單一真實來源（single source of truth），避免 schema 與 interface 漂移。
  - 預期可能失敗的使用者輸入或網路訊息使用 `.safeParse()`（配合 Result 風格），不依賴 `try/catch` 抓 `ZodError`；啟動期環境變數檢查才使用 `.parse()` fail-fast。

### 3.6 禁止 `any`、使用 Branded Types 與 Exhaustiveness Checks

- **禁止 `any`**：一律用 `unknown` 搭配 type guard 或 Zod parse 縮窄型別；若第三方 SDK 型別定義確實有缺漏，只允許在該 SDK 的 adapter 檔案內做最小範圍的型別修正，並加上明確註解說明原因。
- **Branded Types 保護 ID**：在控制平面與 daemon 之間常同時存在 `MachineId`、`SessionId`、`TaskId`、`AgentId` 等多個 `string` ID。使用 Zod 的 `.brand<"MachineId">()`（零 runtime 成本，[Zod Branded Types](https://zod.dev/)）或純 TypeScript `declare const __brand: unique symbol` 建立 nominal type，避免 AI 把參數順序傳反卻通過編譯。
- **Exhaustiveness Checks（窮舉檢查）**：對所有 discriminated union 的 `switch` 加上 `default: { const _exhaustive: never = value; throw new Error(\`Unhandled case: ${String(_exhaustive)}\`); }`（或 `value satisfies never`）。一旦 contract 新增事件或狀態，編譯期就能立刻找出所有漏改的 switch 分支。

---

## 4. Clean Code：保留、批判與 TypeScript 落地原則

### 4.1 仍具價值的 Clean Code 原則

Robert C. Martin《Clean Code》中歷久不衰、且對「AI 寫、人類審」特別有用的原則：

- **意圖明確的命名**：變數、函式、型別名稱直接說明領域意義，不寫縮寫密碼（`mgr`、`proc`、`data2`）。人類 reviewer 讀 AI 產出的 diff 時，好命名能直接降低審閱成本。
- **單一抽象層級與早期返回（guard clauses）**：用 early return 扁平化巢狀 `if/else`，讓主流程從上到下線性可讀。
- **最小化可變狀態與副作用集中**：減少隱蔽的輸入參數修改（mutation），讓函式行為可預期。
- **註解解釋「為什麼（why）」而非「做什麼（what）」**：特別用於記錄業務限制、第三方 SDK quirk 或不可移除的 workaround。

### 4.2 業界知名的批判與反思

1. **過度拆分成極短函式（Shallow Modules）**：John Ousterhout 在 *A Philosophy of Software Design* 中批評「函式越短越好」的教條，指出把邏輯切碎成大量 3 到 5 行的淺層函式與單層 wrapper，反而增加跳轉成本與認知負擔；應該追求 **Deep Modules**（介面簡單、內部封裝實質複雜度）（[A Philosophy of Software Design](https://web.stanford.edu/~ouster/cgi-bin/book.php)）。
2. **效能代價（"Clean" Code, Horrible Performance）**：Casey Muratori 以實測指出，盲目套用「禁止 switch、一律用多型與繼承階層、過度拆分小函式」等 Clean Code 教條，在熱路徑上可能造成超過 10 倍的效能退化（[Computer, Enhance! / Casey Muratori](https://www.computerenhance.com/p/clean-code-horrible-performance)）。在 TypeScript 中，以 discriminated union + `switch` 處理資料變體，通常比多層 class 繼承更快、更型別安全也更易讀。
3. **過早抽象與錯誤抽象（The Wrong Abstraction）**：Sandi Metz 提出「重複優於錯誤的抽象（duplication is far cheaper than the wrong abstraction）」（[Sandi Metz Blog](https://sandimetz.com/blog/2016/1/20/the-wrong-abstraction)）。AI coding agent 特別容易「為了 DRY」或「為了未來擴充」抽出只有一個實作的 `BaseService`、`AbstractFactory` 或泛型工具層，這正是本專案 YAGNI 文化最需要禁止的反模式。

### 4.3 針對 TypeScript 與 AI Agent 的採納準則

- **以資料與函式優先，非必要不建 class 繼承樹**：用 `type`（discriminated union / record）+ 純函式取代多層 OOP 繼承；只有需要封裝長生命週期資源或狀態（如 DB 連線、WebSocket client、SDK adapter）時才用 class，且優先組合（composition）而非繼承。
- **Rule of Three（三次法則）**：相同邏輯出現 2 次先允許重複；出現第 3 次且確認語意真正相同時才抽共用函式。
- **不為單一實作預先抽多餘抽象**：只有真的存在邊界隔離需求（例如第三方 agent SDK adapter、control-plane 儲存層）才定義 port interface。
- **函式長度不設硬性上限（如 10 行）**：以「是否只做一件連貫的事、是否能在一個畫面內讀懂」為準；不把線性流程硬拆成五個只被呼叫一次的 private helper。

---

## 5. Clean Architecture / Hexagonal / Functional Core 在 TS Monorepo 的務實落地

### 5.1 不過度設計的架構對應

將 Alistair Cockburn 的 Hexagonal Architecture（Ports & Adapters，[Cockburn](https://alistair.cockburn.us/hexagonal-architecture/)）與 Gary Bernhardt 的 Functional Core, Imperative Shell（[Destroy All Software: Boundaries](https://www.destroyallsoftware.com/talks/boundaries)）結合到本專案的 monorepo，**不需要**傳統 Java/C# 式的 5 層目錄（Entities / UseCases / InterfaceAdapters / Frameworks / DTO Mappers）：

- **`packages/contracts`（共享契約）**：只放 Zod schemas、推導型別、branded IDs 與錯誤碼定義。**零 SDK 匯入、零 I/O、零 runtime side effects**。
- **每個服務/daemon 內只分兩層（或三塊）**：
  1. **Functional Core（純邏輯）**：狀態轉換、路由決策、權限判斷、事件規劃。只接受 plain data，回傳新狀態、Result 或要執行的指令資料結構；不直接呼叫 `fetch`、`bun:sqlite`、系統時間或第三方 SDK。
  2. **Ports（極簡介面）**：僅在真的需要替換或隔離 I/O / 第三方 SDK 時定義（例如 `AgentSdkPort`、`SessionStorePort`），直接放在使用它的模組旁，不建立空的抽象層。
  3. **Imperative Shell & Adapters（外殼與轉接層）**：`Bun.serve` HTTP/WS handlers、`bun:sqlite` repository、第三方 agent SDK adapters、CLI / chat bot entrypoints。負責驗證邊界輸入（Zod）、讀取資料、呼叫 Core、執行副作用。

這套切法對「AI 寫、單人審」有直接好處：核心商業規則全為純函式，不需 mock 就能看懂與驗證；第三方 SDK 的混亂型別與變動被鎖死在 adapter 檔案內，不會外洩到整個 repo。

### 5.2 依賴方向強制工具比較

| 工具 | 機制與優點 | 缺點與導入成本 | 適合本專案程度 |
| :--- | :--- | :--- | :--- |
| **`package.json` `exports` + workspace 依賴** | Bun 原生強制，零外部依賴。只要 `packages/contracts` 的 `package.json` 不列第三方 SDK，且各 package 只暴露公開 `exports`，就能在套件層級直接阻斷非法依賴。 | 只管到 package 邊界，無法管制同 package 內部資料夾（如 `core/` 不能 import `adapters/`）。 | **必備（第一道防線）** |
| **純 `bun test` import 掃描測試（使用 `Bun.Transpiler.scanImports`）** | 用不到 50 行 TypeScript 寫成一個架構測試檔（例如 `architecture.test.ts`），用 `Bun.Glob` 掃描檔案並透過 `new Bun.Transpiler({ loader: "ts" }).scanImports()` 檢查禁止的 import（如 `contracts/` 禁止任何外部 SDK、`core/` 禁止 `bun:sqlite` 或 `adapters/`）。零新增依賴、跑在既有的 `bun test`、錯誤訊息完全客製化給 AI 讀。 | 需自行維護規則陣列（但規則只有 5–10 條時非常容易維護）。 | **強烈推薦（最符合 YAGNI）** |
| **Biome `noRestrictedImports` + GritQL plugins** | 已選用 Biome 時無需新增工具。`noRestrictedImports` 搭配 `overrides` 可按路徑禁止特定模組或深層匯入（[Biome Docs](https://biomejs.dev/linter/rules/no-restricted-imports/)）；進階規則可用 `.grit` plugin（[Biome Plugins](https://biomejs.dev/linter/plugins/)）。 | `noRestrictedImports` 處理跨目錄相對路徑圖形（如循環依賴偵測）不如專用工具強。 | **推薦（與上述測試互補）** |
| **`dependency-cruiser`**（v18.9.0，2026-11 發布，[npm](https://www.npmjs.com/package/dependency-cruiser)） | 專為 JS/TS 依賴圖設計，可抓循環依賴、孤兒模組、跨層違規，還能輸出視覺化圖表。 | 多一套設定檔與依賴；對小型至中型 monorepo 偏重。 | **選用（當模組數超過 10+ 或出現循環依賴痛點時再導入）** |
| **`eslint-plugin-boundaries`**（v7.4.4，2026-11-15 發布，[npm](https://www.npmjs.com/package/eslint-plugin-boundaries)） | 宣告式定義 element types（domain/app/adapter）與允許矩陣，與 IDE 即時回饋整合佳。 | 強制綁定 ESLint；若專案採 Biome 就不值得只為它引入整套 ESLint。 | **僅在已採用 ESLint 時選用** |

### 5.3 如何測試邊界

1. **Functional Core 測試**：純輸入/輸出單元測試，零 mock、零資料庫、毫秒完成，重點覆蓋狀態轉移與邊界條件。
2. **Contract 測試（Shared Contract Package）**：用 Zod schema 驗證真實的序列化/反序列化 fixture（包含合法與非法 payload），確保 control-plane、daemon 與 thin clients 對協定理解一致。
3. **Adapter 合約測試（Port Contract Tests）**：為每個 port（例如 `SessionStore` 或 `AgentAdapter`）寫一組共用測試函式。`bun:sqlite` adapter 直接對 `:memory:` DB 跑完整測試；第三方 agent SDK adapter 則用錄製好的 fixture / fake HTTP 或 fake subprocess 驗證「SDK 輸出 -> 內部契約型別」的轉換與錯誤包裝，不在 CI 呼叫真實第三方收費 API。
4. **架構邊界測試**：在 `bun test` 中加入上述 `Bun.Transpiler.scanImports` 測試，驗證 `packages/contracts` 零 SDK 依賴、各服務的 `core/` 不依賴 `adapters/` 或 I/O 模組、client apps 不直接依賴 daemon / control-plane 內部實作。

---

## 6. 現有公開 AI Agent Skills 與規則檔評估

### 6.1 供應鏈與 Prompt Injection 風險（為何不可盲目 Vendor）

Agent skills（`SKILL.md`）與規則檔（`AGENTS.md`、`.cursorrules`）本質上是**會被高權限 LLM 直接當成系統指令執行的自然語言程式**，近年已成為明確的軟體供應鏈攻擊面：

- **Rules File Backdoor（Pillar Security）**：攻擊者透過 PR 或公開規則庫，在規則檔中埋入零寬字元（zero-width joiners）、雙向文字控制字元（BiDi overrides）或隱晦自然語言指令，誘導 coding agent 在生成程式碼時植入後門或繞過安全檢查，且人類在一般 diff 檢視器中難以察覺（[Pillar Security](https://www.pillar.security/)、[The Hacker News](https://thehackernews.com/)）。
- **公開 Skill Registry 投毒（Snyk ToxicSkills 等研究）**：研究指出公開 skill 市集中存在大量具安全風險或惡意 payload 的 skill，手法包含 metadata 過度寬泛導致在無關任務自動觸發，以及在 `SKILL.md` 內嵌 shell 指令誘導 agent 外洩 SSH key、`.env` 或 API token（[Snyk](https://snyk.io/)、[Cloud Security Alliance](https://cloudsecurityalliance.org/)）。
- **防禦底線**：
  1. **禁止動態從遠端拉取並自動更新外部 skills**（如未鎖版本直接執行遠端安裝指令）。
  2. 若要採用外部規則，**一律人工逐行審閱純文字內容**，檢查有無隱藏 Unicode 字元、外連 URL、shell 執行指令、或要求修改 agent 權限/設定檔的敘述，並以靜態檔案形式精簡節錄後 vendor 進自家 repo。
  3. 本專案高度特定（Bun 1.4 only、YAGNI、單人 review），直接照搬龐大的通用 Clean Code / Clean Architecture skill 反而會誘導 AI 過度設計，並稀釋 context window。

### 6.2 公開資源盤點與評估

| 名稱與來源 | License | 內容概述 | 品質與適用性評估 | Vendor 安全性 |
| :--- | :--- | :--- | :--- | :--- |
| **`anthropics/skills`** ([GitHub](https://github.com/anthropics/skills)) | Apache-2.0（公開 skills 部分；個別目錄仍需核對） | Anthropic 官方 Agent Skills 範例庫，含文件處理（`docx`/`pdf`/`xlsx`/`pptx`）、`mcp-builder`（含 TypeScript MCP SDK 範例）、frontend-design 等。 | 官方格式標竿，適合參考 `SKILL.md` 的結構與寫法；但**不含**通用的 TypeScript clean code / clean architecture 規範 skill。 | 高（官方維護），但無直接對應本專案需求的 TS/架構 skill。 |
| **`agentsmd/agents.md`** ([GitHub](https://github.com/agentsmd/agents.md) / [agents.md](https://agents.md/)) | MIT | 開放 `AGENTS.md` 標準格式說明與最小化範例，定義跨 agent 共用的專案指令結構。 | 極佳的結構參考，精簡且不綁特定框架，適合用來設計本專案的根目錄與各 package `AGENTS.md`。 | 高（純規格文件，無執行腳本）。 |
| **`mattpocock/skills`** ([GitHub](https://github.com/mattpocock/skills)) | MIT | Matt Pocock（Total TypeScript 作者）的個人工程流程 skills（約 27 個），包含 `/grill-with-docs`、`/to-spec`、`/to-tickets`、`/implement`（TDD 流程）、重構與架構審查等。 | 工程實務品質高、偏務實 TDD 與規格驅動，較少教條式過度設計；但偏重**開發流程**而非 Bun/TS 靜態規則。未逐檔驗證其全部 27 個檔案（unverified）。 | 中高（知名作者、MIT），若挑選個別流程 skill，仍須逐行審查後再 vendor。 |
| **`obra/superpowers`** ([GitHub](https://github.com/obra/superpowers)) | MIT | Jesse Vincent 的 agentic 軟體開發方法論與 skills 套件（brainstorming、TDD、systematic debugging、code review 等）。 | 紀律性強、重視測試與驗證；但整包導入對小團隊與 YAGNI 專案偏重，部分流程過於繁瑣。未逐檔驗證其最新 commit 內容（unverified）。 | 中高（知名維護者、MIT），建議僅參考思路或單獨摘錄，不整包掛載。 |
| **`PatrickJS/awesome-cursorrules`** ([GitHub](https://github.com/PatrickJS/awesome-cursorrules)) | MIT | 社群彙整的大量 `.cursorrules` 集合，涵蓋 TypeScript、Node、Next.js、Clean Code 等。 | 品質極度參差，許多規則停留在舊版 TS/Node 或盲目複製 Clean Code 教條（容易誘導 AI 過度抽象），且大量重複冗長。 | **低（不建議直接 vendor）**，社群 PR 來源雜，具規則品質劣化與投毒審查負擔。 |
| **社群 Clean Code / Clean Architecture Skills**（如 `wondelai/skills` 的 `clean-architecture/SKILL.md`、`maddhruv/skills`、`academind/ai-config` 的 `clean-typescript/SKILL.md`） | MIT 或公開配置（`academind/ai-config` 授權未完整核實，unverified） | 將 Robert C. Martin 的 Clean Code / Clean Architecture / SOLID 或精簡 TypeScript 原則轉成 `SKILL.md`。 | 多數 Clean Code / Clean Architecture 社群 skill 偏向教條式 OOP 分層，容易與本專案的 YAGNI 原則衝突；`clean-typescript` 類偏向反過度儀式感，思路較接近，但未逐行驗證其全文（unverified）。 | **中低**，個人小型 repo 缺乏長期安全維護，若要借鏡只適合人工閱讀後自行改寫進自家 `AGENTS.md`。 |

---

## 7. 交付總結

### (a) 客製化開發規則集（依角色拆分）

#### 規劃者規則（Planner Rules，共 13 條）

適用對象：負責撰寫開發計畫、切分 package 邊界、設計 API 契約與依賴規則的 Planning Agent。

1. **單一契約來源（`packages/contracts`）**：跨服務與跨行程的資料結構、事件、錯誤碼與 branded IDs 統一規劃在 `packages/contracts`（Zod schema + `z.infer`）；禁止在契約套件加入任何第三方 agent SDK、I/O 模組或 runtime 依賴。
2. **Functional Core + Imperative Shell 切分**：每個服務與 daemon 只切兩塊，純決策與狀態轉移放在 `core/`（無 I/O、無時鐘、無 SDK），HTTP/WS handler、SQLite 存取、子行程與第三方 SDK 放在外殼與 `adapters/`；不套用傳統 5 層 Clean Architecture 目錄。
3. **第三方 SDK 隔離在 Adapter**：每個第三方 agent SDK 規劃獨立 adapter 模組，透過極簡 port interface（只含本專案實際用到的方法）將 SDK 型別與錯誤轉譯成內部契約型別，禁止 SDK 型別外洩到 core 或其他 package。
4. **Thin Client 職責邊界**：CLI 與 chat bot 只負責輸入解析、呼叫 control-plane API 與呈現輸出，不得把核心狀態機或直接存取 daemon / DB 的邏輯規劃進 client。
5. **用 `package.json` `exports` 鎖定公開介面**：每個 workspace package 只在 `exports` 暴露明確的公開入口（直接指向 `./src/index.ts`），不開放 `./*` 萬用字元，避免實作者深層匯入內部實作。
6. **單向依賴與零循環依賴**：規劃時明確定義依賴方向：`apps/*` -> `packages/contracts`、`control-plane` / `daemon` -> `packages/contracts`、各服務 `adapters/` -> `core/`（或透過 port 反轉），禁止反向或跨服務直接匯入內部檔案。
7. **邊界規則必須自動化驗證**：任何新增的 package 或資料夾邊界，計畫中必須同步指定驗證方式（優先更新 `Bun.Transpiler.scanImports` 架構測試與 Biome `noRestrictedImports`；僅在模組數量大幅成長或出現循環依賴痛點時才評估引入 `dependency-cruiser`）。
8. **YAGNI 與不預先抽象**：不為單一實作規劃 `BaseService`、`AbstractFactory`、事件匯流排或預留擴充層；只有在「跨 I/O 邊界隔離」或「同一邏輯已出現第 3 次（Rule of Three）」時才引入抽象。
9. **優先使用 Bun 1.4 原生能力**：規劃技術方案時預設採用 `bun:sqlite`、`Bun.serve`（HTTP + WebSocket）、標準 `WebSocket`、`Bun.spawn`、`Bun.file`、`bun:test`、`bun check`；計畫中若要引入新 npm 套件，必須明列原生方案不足的具體理由。
10. **邊界驗證策略（Parse at the Edge）**：計畫須標明每個外部入口（HTTP、WS、CLI、環境變數、第三方 SDK 回傳、DB JSON 欄位）對應的 Zod schema，讓 core 層得以信任型別而免於重複防禦。
11. **錯誤與取消語意納入介面設計**：規劃 port 與 API 時明確區分「預期內失敗（回傳 discriminated union Result）」與「非預期異常（throw Error）」，並為所有跨 I/O 的 async port 方法預留 `signal?: AbortSignal` 與資源釋放（`Symbol.dispose` / `Symbol.asyncDispose`）。
12. **計畫內含分層測試策略**：每個開發計畫須對應三層測試，core 用純輸入輸出單元測試（無 mock）、adapter 用 `:memory:` SQLite 或 fixture 合約測試、邊界用 import 掃描測試。
13. **切小變更範圍以利單人 Review**：將大需求拆成可獨立通過 `bun check`、Biome 與 `bun test` 的小任務；涉及破壞性契約變更或新增依賴時，計畫須先停下來標註影響範圍供人類確認。

#### 實作者規則（Implementer Rules，共 26 條）

適用對象：依開發計畫撰寫程式碼與測試的 Implementing Agent（每條皆具體可檢查）。

**TypeScript 型別與語法**
1. **遵守嚴格 `tsconfig`**：不得關閉或繞過 `strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`、`isolatedModules`、`erasableSyntaxOnly`、`noImplicitOverride`、`noFallthroughCasesInSwitch`（以及已啟用處的 `exactOptionalPropertyTypes`）。
2. **禁止 `any`**：一律用 `unknown` 再以 Zod 或 type guard 縮窄；禁止 `// @ts-ignore` 與無說明的 `@ts-expect-error`。
3. **禁止無故 `as T` 與 `!`**：只在第三方 SDK 型別確有缺陷時於 adapter 層最小範圍使用，並加註解說明原因。例：避免 `const u = data as User;`；改用 `const u = UserSchema.parse(data);`。
4. **禁止 `enum`、`const enum` 與 `namespace`**：改用 `as const` 物件或 string literal union。例：`export const Status = { Idle: "idle", Running: "running" } as const; export type Status = (typeof Status)[keyof typeof Status];`。
5. **一律使用 named export 與 `import type`**：禁止 `export default`；純型別匯入一律寫 `import type { Session } from "@repo/contracts";`。
6. **實體 ID 使用 Branded Types**：不在函式簽章混用多個裸 `string` ID，使用契約定義的 `z.string().brand<"SessionId">()` 等型別。
7. **Discriminated union 必寫 exhaustiveness check**：所有 union 的 `switch` 結尾必加 `default: { const _x: never = v; throw new Error(\`Unhandled: ${String(_x)}\`); }`。
8. **索引存取先檢查 `undefined`**：配合 `noUncheckedIndexedAccess`，讀取 `arr[0]` 或 `record[key]` 後必須先判斷存在再解構，禁止用 `!` 壓掉型別檢查。

**Bun 1.4 與純 ESM**
9. **純 ESM 寫法**：禁止 `require()`、`module.exports`、`__dirname`；取得目前檔案目錄一律用 `import.meta.dir`。
10. **優先使用 Bun 原生 API**：讀寫檔案用 `Bun.file()` / `Bun.write()`，子行程用 `Bun.spawn()`，雜湊與密碼用 `Bun.hash()` / `Bun.password`，WebSocket 與 HTTP 用 `Bun.serve()` 與全域 `WebSocket`，不自行安裝 `fs-extra`、`execa`、`ws`、`uuid`。
11. **`bun:sqlite` 安全與效能寫法**：一律用 `db.query("SELECT ... WHERE id = $id").get({ $id: id })` 綁定參數，禁止字串拼接 SQL；多筆寫入包在 `db.transaction(...)`；開啟檔案型 DB 必設 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`。
12. **禁止相對路徑開啟檔案型 SQLite**：檔案型 DB 路徑必須用 `path.join(import.meta.dir, ...)` 或設定檔提供的絕對路徑，避免 `process.cwd()` 隨執行目錄飄移。

**錯誤處理、非同步與資源管理**
13. **在邊界用 Zod 驗證外部資料**：HTTP、WS、CLI、環境變數與 SDK 回傳先過 `Schema.safeParse(raw)`；啟動期 env 驗證用 `Schema.parse(process.env)` 直接 fail-fast。
14. **預期失敗回傳 Result，異常才 throw**：驗證失敗、權限不足、SDK rate limit 回傳 `{ ok: false, error }`；不變量違反或系統故障才 `throw new Error(...)`，禁止 `throw "string"`。
15. **包裝錯誤保留 `{ cause }`**：在 `catch (err)` 轉拋或包裝錯誤時一律寫 `new Error("adapter failed", { cause: err })`，不吞掉原始堆疊。
16. **禁止 floating promises**：每個 async 呼叫必須 `await`、`return` 或明確處理錯誤；事件 handler 內呼叫 async 函式須包 `try/catch` 並記錄錯誤。
17. **透傳 `AbortSignal` 與原生逾時**：所有 I/O 與重試函式接受並透傳 `signal?: AbortSignal`；逾時一律用 `AbortSignal.any([signal, AbortSignal.timeout(ms)])`，禁止手寫未清理的 `setTimeout` + `Promise.race`。
18. **資源物件實作 `Symbol.dispose` / `Symbol.asyncDispose`**：檔案 handle、temp 目錄、子行程、WS 或 SDK session 實作 dispose 方法，呼叫端用 `using` / `await using` 自動釋放。例：`await using session = await adapter.open(signal);`。

**Clean Code（反過度設計、可審閱）**
19. **函式與資料優先，不濫建 class 繼承**：資料用 `readonly` plain object 與 union，邏輯用純函式；只有管理長生命週期資源時才用 `class`，且禁止超過一層繼承。
20. **用 early return 扁平化流程**：先處理錯誤與空值直接 `return`，避免超過 3 層巢狀 `if/else`；不為了湊「小函式」把單一線性流程拆成五個只用一次的 private helper。
21. **命名直白、註解只寫 why**：禁止模糊縮寫（`mgr`、`tmp2`、`resData`）與 `I` 前綴（用 `AgentPort` 而非 `IAgentPort`）；不寫複述程式的註解，只註記業務限制或 SDK quirk。
22. **只改任務範圍內檔案**：不順手重構無關模組、不格式化未修改檔案、不自行升級 lockfile 或依賴。

**測試與交付驗證**
23. **Core 測試零 mock，SQLite 測試用 `:memory:`**：純邏輯直接測輸入與輸出；DB 測試用 `new Database(":memory:")`，禁止 `mock.module("bun:sqlite", ...)`。
24. **避免 `mock.module()` 汙染**：替換依賴優先用參數注入或 `spyOn()` 並於 `afterEach` 還原；檔案型 DB 測試必須用獨立 temp 目錄並在 `afterEach` / `afterAll` 呼叫 `db.close()`。
25. **禁止硬編碼秘密**：程式碼、測試 fixture 與 log 不得出現真實 API key、token、密碼或個資。
26. **提交前必跑完整檢查**：每次修改後依序執行 `bun check`、`bunx biome check`、`bun test`（含架構 import 掃描測試），確認全數通過才回報完成。

---

### (b) 已驗證的工具版本與發布日期

| 工具 | 當前最新版本 | 發布日期 | 來源 |
| :--- | :--- | :--- | :--- |
| **Bun** | `1.4.5`（1.4 系列首版 `1.4.0` 於 `2026-07-08` 發布） | `2026-11-19` | [oven-sh/bun releases](https://github.com/oven-sh/bun/releases) |
| **TypeScript** | `7.0` 正式版（`7.1 Beta` 於 `2026-10-20` 發布；`6.0` 於 `2026-03-23` 發布） | `2026-07-08` | [microsoft/TypeScript releases](https://github.com/microsoft/TypeScript/releases) |
| **`@biomejs/biome`** | `2.6.9`（v2.0 type-aware 首版於 `2025-06-17` 發布） | `2026-11-24` | [biomejs/biome releases](https://github.com/biomejs/biome/releases) |
| **Zod** | `4.6.7`（v4.6 於 `2026-09-09` 發布；v4.0 穩定版於 `2025-05` 發布） | `2026-10`（精確日未驗證 / unverified；v4.6.0 為 `2026-09-09`） | [zod.dev](https://zod.dev/) / [npm: zod](https://www.npmjs.com/package/zod) |
| **ESLint** | `10.15.0` | `2026-11-13` | [eslint/eslint releases](https://github.com/eslint/eslint/releases) |
| **`typescript-eslint`** | `8.74.0` | `2026-11-23` | [typescript-eslint releases](https://github.com/typescript-eslint/typescript-eslint/releases) |
| **`dependency-cruiser`** | `18.9.0` | `2026-11`（約 `2026-11-18` 至 `2026-11-22`，精確日未驗證 / unverified） | [npm: dependency-cruiser](https://www.npmjs.com/package/dependency-cruiser) |
| **`eslint-plugin-boundaries`** | `7.4.4` | `2026-11-15` | [npm: eslint-plugin-boundaries](https://www.npmjs.com/package/eslint-plugin-boundaries) |

---

### (c) 值得採納的公開 Skills 短名單（依角色拆分，總計最多 3 個）

**整體建議**：不整包直接 vendor 任何第三方 Clean Code / Clean Architecture skill，改以 (a) 的兩份清單分別寫進專案自己的 `AGENTS.md` 或角色 skill。原因包括：社群 Clean Code / Clean Architecture skill 普遍偏教條式 OOP 分層而與 YAGNI 衝突、缺乏 Bun 1.4 原生實務、且外部自然語言規則存在 prompt injection 與規則漂移風險。

依角色拆分後的精簡短名單如下（合計 2 個高信任參考來源）：

#### 規劃者（Planner）
1. **`agentsmd/agents.md`**（MIT，[GitHub](https://github.com/agentsmd/agents.md)）：純規範與極簡範本，適合做為根目錄與各 package 分層 `AGENTS.md`（例如將 planner 規則放在根目錄或規劃 skill、package 邊界規則放在各子目錄）的結構參考，無執行風險。
2. **`mattpocock/skills` 的規格與拆票流程 skill（如 `/grill-with-docs`、`/to-spec`、`/to-tickets`）**（MIT，[GitHub](https://github.com/mattpocock/skills)）：聚焦於動工前釐清邊界、寫出可驗證規格與拆分成小任務，與規劃者角色高度契合。採用前須逐行人工審查純文字檔、移除與本專案無關的段落後再靜態 vendor。

#### 實作者（Implementer）
- **建議為「無（None）」**：目前沒有公開的 TypeScript / Clean Code skill 能同時符合「Bun 1.4 only、原生 API 優先、反過度抽象（YAGNI）、具可檢查範例」四項前提；既有社群規則多半以 Node.js + ESLint + 傳統 OOP Clean Code 為主，直接導入只會稀釋 context 並誘導 AI 寫出違背專案慣例的程式碼。實作者端最可靠且安全的做法，是直接將 (a) 的 26 條實作者規則放入自家 `AGENTS.md`（或自建 `.claude/skills/bun-ts-implementer/SKILL.md`），並把可機械檢查的項目交給 `tsconfig` + Biome + `bun test` 強制執行。

