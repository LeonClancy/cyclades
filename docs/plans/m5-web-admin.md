# 開發計畫：里程碑 5，Web Admin 管理入口（`apps/web`）

狀態：實作完成，待本機驗收（2026-11-29）

## 目標與驗收情境

提供一個輕量、預設僅綁本機 loopback 的 Web Admin 入口（`apps/web`），讓本人透過瀏覽器一目了然檢視機器與三家 agent 能力、監控開發 Work 並線上回答決策與核准、查看與切換聊天 Session、管理 Telegram 本人綁定與群組白名單，以及簽發與撤銷 delos token。

驗收情境：

1. **安全登入與未認證防護**：未登入存取任何受保護 API 一律回 `401`；以設定檔指定的管理密碼登入後取得 `HttpOnly; SameSite=Strict` session cookie，登出後立刻失效；跨站 `Origin` 的寫入請求被 CSRF 檢查擋下。
2. **機器與工作監控＋核准**：在頁面上看到線上機器與三家能力表、點開進行中的 Work 即時看到事件流（SSE），並在網頁上直接回答需求決策、按下核准（允許／拒絕／停止）或停止工作。
3. **Telegram 綁定與群組管理**：在頁面上新增／移除 Telegram 群組白名單、調整群組觸發模式（`mention` / `always`）與預設 `agent`/`model`/`effort`；查看已綁定帳號、直接綁定數字 ID、解除綁定或一鍵產生一次性配對碼。
4. **聊天 Session 檢視與控制**：在頁面上檢視私訊與群組的聊天 Session 與對話紀錄，可直接切換該 Session 的 `agent`/`model`/`effort` 或開新 Session。
5. **Token 管理**：在頁面上列出所有 delos token（只顯示 ID、角色、名稱與建立時間，絕不顯示原文或雜湊）、簽發新 token（僅在簽發當下顯示一次供複製）、撤銷指定 token（禁止撤銷當前 Web Admin 正在使用的 token）。

## 實作前必讀

- `AGENTS.md`、`.agents/skills/cyclades-architecture/SKILL.md`、`.agents/skills/cyclades-implementation/SKILL.md`（實作照 `cyclades-implementation` skill）。
- `docs/decisions/packages.md`、`docs/decisions/layers.md`、`docs/decisions/storage.md`、`docs/decisions/protocol.md`、`docs/decisions/entry.md`。
- `docs/plans/m4-chat-archon-telegram.md`（M5 建立在 M4 的聊天 Session、群組與綁定 API 之上）。

## 分兩步實作

| 步驟 | 範圍 | 完成條件 |
|---|---|---|
| 1. contract 與 delos：`admin` 角色與 Token 管理 API | 第 1、2 節 | 新增 `admin` 角色、`tokens` 表補上可查詢 ID 與建立時間的 migration，實作 `tokens.list`/`tokens.issue`/`tokens.revoke` 與權限防護測試；三項檢查通過 |
| 2. `apps/web` 四層實作、介面與整合測試 | 第 3 節 | 完成 `apps/web` 設定、認證、CSRF、HTTP/SSE API、無依賴輕量 UI 與全套整合測試（含 XSS／CSRF／認證／核准／群組／token）；依賴方向與三項檢查通過 |

每一步都在前一步 review 通過後才開始。

## 範圍

### 1. contract（`packages/contract`）

可依賴：無。

| 變更 | 內容 | 相容性 |
|---|---|---|
| 角色擴充 | `RoleSchema` 加入 `"admin"` | 既有 token 不受影響 |
| Token 管理型別 | `TokenIdSchema`（uuid brand）；`TokenSummarySchema`（`id`、`role`、`name`、`createdAt`，嚴格不含 `hash` 或明文） | 新增型別 |
| client methods | `tokens.list`、`tokens.issue`（參數 `role`、`name`，回傳 `summary` 與一次性 `token`）、`tokens.revoke`（參數 `tokenId`） | 新增 method |

公開 API：由 `packages/contract/src/main.ts` 匯出 `TokenIdSchema`、`TokenId`、`TokenSummarySchema`、`TokenSummary` 與新增 `ClientMethods`。

### 2. delos（`packages/delos`）

可依賴：`@cyclades/contract`（儲存層加 Drizzle）。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/routing.ts`（擴充） | `admin` 角色權限對齊 `entry.md`（含查詢、操作工作、決策與核准、配對與綁定、群組、聊天管理、`tokens.*`）；`cli` 亦允許 `tokens.*`；`telegram`、`archon`、`motu` 一律禁止 `tokens.*` |
| store | `src/store/schema.ts`、`src/store/store.ts`、新 migration | `tokens` 表新增 `id`（unique text）與 `created_at`（integer），舊資料升級自動補值（migration 由 `drizzle-kit` 產生，測從 M4 資料庫升級）；查詢列表絕不回傳 `hash`；撤銷時同步斷開或拒絕後續驗證 |
| control | `src/control/delos.ts`（擴充） | 實作 `tokens.list`、`tokens.issue`（與 CLI `token issue` 共用密碼學亂數與 SHA-256 雜湊）、`tokens.revoke`（禁止撤銷當前連線正在使用的 token，避免把自己鎖死；撤銷後立即關閉該 token 對應的訂閱與連線） |
| io | `src/io/credentials.ts`、`src/io/server.ts` | 支援 `delos token issue --role admin --name <名稱>`；連線驗證記錄 `tokenId` 以供自我撤銷防護 |

### 3. Web Admin 入口（`apps/web`，新增 workspace app）

可依賴：`@cyclades/delos/client`、`@cyclades/contract`、`zod`（不新增任何前端框架或第三方套件）。

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/auth.ts` | 純函式：常數時間密碼雜湊／比對輸入整理、session 過期判斷、CSRF `Origin`／`Host`／`Sec-Fetch-Site` 驗證、HTML 特殊字元跳脫 |
| control | `src/control/web.ts` | 管理與 delos 的長連線與自動重連、記憶體內 session 表（隨機 256-bit session ID、過期與登出清理）、將管理 API 轉發給 `@cyclades/delos/client`、將 delos 事件訂閱轉送給線上 SSE client |
| io | `src/io/config.ts` | 讀取並 zod 驗證 `web.json`（`host` 預設 `127.0.0.1`、`port` 預設 `7822`、`delosUrl`、`delosTokenFile`、`adminPasswordFile`、`sessionTtlMs`）。強制檢查 `delosTokenFile` 與 `adminPasswordFile` 權限為 `0600` |
| io | `src/io/http.ts` | `Bun.serve` HTTP 伺服器：`/api/login`、`/api/logout`、`/api/me`、`/api/machines`、`/api/works`、`/api/works/:id`、`/api/works/:id/events`（SSE）、`/api/works/:id/decision`、`/api/works/:id/approval`、`/api/works/:id/stop`、`/api/sessions`、`/api/sessions/:id/messages`、`/api/sessions/switch`、`/api/sessions/new`、`/api/bindings`、`/api/pairings`、`/api/groups`、`/api/tokens`；所有入站 JSON 用 zod 驗證；設定安全標頭（`Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`） |
| io | `src/io/ui.ts` | 內建輕量單頁 HTML／CSS／JS（純原生 DOM API，所有外部與 agent 文字一律使用 `textContent`，嚴禁把不可信字串寫入 `innerHTML`；不載入任何外部 CDN） |
| main | `src/main.ts` | 組裝各層、註冊 `SIGINT`/`SIGTERM` 優雅關閉 |

資料與憑證位置：
- `adminPasswordFile`（`0600`，存明文或 `Bun.password` 雜湊，由 `web.json` 指向）與 `delosTokenFile`（`0600`，`admin` 角色）只留在執行 `apps/web` 的本機私密目錄，不進 delos、不進 repo。
- Web session 僅存於 `apps/web` 記憶體（行程重啟自動全部登出，不需額外 SQLite）。

## 邊界檢查

- 依賴方向掃描測試（`test/dependency-direction.test.ts`）加入 `apps/web` 規則：
  - `apps/web` 只能 import `@cyclades/delos/client`、`@cyclades/contract`、`zod` 與 Bun／Node 內建模組；禁止 import `delos` 服務內部、`motu`、Drizzle 或任何 AI SDK。
  - `apps/web/src/logic/` 必須純淨無 I/O；`apps/web/src/control/` 不可 import `io/`。
- 邊界驗證點：
  - `apps/web/src/io/config.ts`：`web.json` 與憑證檔 `0600` 檢查。
  - `apps/web/src/io/http.ts`：所有 API request body、路徑參數（UUID、chatId）、cookie 與 CSRF header 驗證。
  - `apps/web/src/io/ui.ts`：CSP 禁止 inline external scripts，所有動態文字僅透過 `textContent` 渲染。

## 測試

- **logic**：
  - `delos/logic/routing.ts`：`admin` 角色權限與非授權角色呼叫 `tokens.*` 被拒。
  - `apps/web/src/logic/auth.ts`：CSRF `Origin` 與 `Sec-Fetch-Site` 檢查、session 過期判斷、HTML 跳脫。
- **store**：
  - `delos/store`（`:memory:` SQLite）：`tokens` migration 升級保留舊 token、`tokens.list` 不含 hash、`tokens.revoke` 立即失效。
- **整合（真 delos + 真 `apps/web` `Bun.serve` + 假 motu）**：
  - `adminPasswordFile` 權限非 `0600` 時拒絕啟動。
  - 未登入存取受保護 API 回 `401`；登入、取得 `HttpOnly; SameSite=Strict` cookie、登出失效；跨站 `Origin` POST 回 `403`。
  - 透過 HTTP API 走完：查機器、查工作與 SSE 事件流、回答決策與核准、新增與刪除 Telegram 群組白名單、直接綁定與產生配對碼、查看與切換聊天 Session、簽發新 token 與撤銷 token（含禁止自我撤銷測試）。
  - 確認錯誤回應與 log 不含管理密碼、session cookie 或 delos token。

## 不做

- 多管理員帳號、RBAC 子角色、OAuth／SSO 登入。
- 直接從 Web Admin 修改 `motu.json` 或遠端執行本機 shell。
- 公網直接暴露與 TLS 終止（留待 M7 上雲端 VM 時以反向代理或 TLS 統一處理）。
- 重型前端框架（React／Next／Vite）與前端 build pipeline。

## 限制

- 不新增任何第三方依賴（沿用 `zod` 與 Bun 內建 `Bun.serve`、`Bun.password`、`Bun.CryptoHasher`）。
- 根目錄 `package.json` 新增 `"web": "bun apps/web/src/main.ts"` script，不改無關套件與 lockfile 版本。
- 測試只用暫存目錄與假資料，不讀真實憑證檔；每步完成須通過 `bun check`、`bunx biome check`、`bun test`、`git diff --check`，未經確認不 commit、不 push。

## 交付

- 分兩步交付程式與測試，每步各自通過完整檢查與 review。
- 更新 `README.md` 補上 Web Admin 設定檔範例、`admin` token 簽發與本機啟動步驟。
