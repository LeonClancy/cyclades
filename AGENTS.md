# Cyclades Agent Instructions

本檔給在這個 repo 工作的程式代理。工作區層級的共用規則（若有）另外適用，本檔只補充這個專案特有的規則。

## 專案現況

- 2026-11-27 程式從零重寫。舊程式保留在 tag `archive/v0`，只當參考，不直接搬回來；新程式用 `bun check`、`bunx biome check`、`bun test` 驗證。開發計畫在 `docs/plans/`。
- 文件結構：
  - `docs/charter.md`：核心思想。任何設計都不能違反；要改核心思想，先取得使用者同意。
  - `docs/decisions/`：已定案的架構與設計決策。
  - `docs/plans/`：各里程碑開發計畫。
  - `docs/open-questions.md`：還沒決定的事與後續路線，不要自行拍板。

## 套件結構

- `packages/contract`、`packages/delos`、`packages/motu` 是套件，`apps/cli`、`apps/telegram`、`apps/web` 是入口。依賴方向與理由見 `docs/decisions/packages.md`，違反時先停下來問使用者。
- 入口只能用 `@cyclades/delos` 的 client；不能 import delos 服務內部或 motu。
- 各家 SDK 只能出現在 `packages/motu` 的 adapter 內。
- 身分驗證由 delos 服務判斷，不寫在入口。
- 套件內分成 IO、控制、邏輯、儲存四層（`src/io`、`src/control`、`src/logic`、`src/store`），依賴方向見 `docs/decisions/layers.md`。資料庫用 SQLite 加 Drizzle，只寫在儲存層（`docs/decisions/storage.md`）。外部資料一律用 zod 驗證。

## 開發規則

規則依角色分成兩份 skill，放在 `.agents/skills/`（`.claude/skills` 是指向它的 symlink）：

| 角色 | skill | 什麼時候載入 |
|---|---|---|
| 規劃：寫開發計畫、切模組與套件、設計公開 API 與連線協定 | `cyclades-architecture` | 寫或 review 計畫之前 |
| 實作：照計畫寫程式與測試 | `cyclades-implementation` | 寫、改或 review 程式碼之前 |

- 實作的 agent 不自己改架構。計畫沒寫到、或照計畫做會違反規則時，停下來回報。
- 這兩份 skill 是高權限的指令。修改要經使用者 review；不從外部下載或整包引入第三方 skill。

## 名稱

- `delos`：控制平面
- `motu`：每台機器上的常駐程式
- `herald`：對話入口；預設沒有人格（人格屬於使用者個人設定，不屬於系統設計）
- `archon`：私訊聊天的調度角色（執政官），透過 delos 的 `archon` 角色權限查詢機器與工作、派工、傳話與停止；沒有本機檔案／shell 工具，也不能核准不可逆或對外的動作；例外是本人開啟自主模式的 repo，可以合併與部署（見 `docs/decisions/self-update.md`）
- 交付（`delivery`）：delos 裡由 archon 或本人發起的一條「開發、review、合併、部署」流程，由 delos 的狀態機推進（見 `docs/decisions/self-update.md`）
- `kybernetes`：進階自動化政策角色（依政策代答需求決策與能力要求，尚未實作，邊界見 `docs/open-questions.md`）
- `cyclades-tools`：獨立於本 repo 的 MCP 工具箱（尚未建立），以獨立行程掛載給各家 SDK，供聊天與開發流程共用自製工具（例如讀影片、瀏覽社群）
- Mouseion：記憶專案（另一個專案，中文暱稱「圖書館」）

文件、程式識別字與 log 一律用這組名稱，不要另外取同義詞。

## 設計底線

以下由核心思想推出，實作時一律遵守：

1. 憑證不離開各台機器。控制平面只存 `credential_ref`，不存任何 token、API key 或 session cookie。agent 也碰不到憑證：環境變數用白名單、憑證路徑擋讀取、push 由 motu 代為執行（見 `docs/decisions/isolation-baseline.md`）。
2. 只透過官方介面接 agent，不解析 TUI、不修改 agent binary。
3. 外部工具（例如 Orca、各家 SDK）都只透過 adapter 接入，它們的 ID、欄位與流程概念不進入核心資料模型。
4. 各台機器一律主動外連控制平面，不要求開入站埠。
5. 有副作用的工作（commit、push、改檔）中斷時，等人決定，不自動重跑。
6. 入口收到的訊息、repo 名稱、branch 名稱都當成不可信輸入。
7. 只有本人能核准不可逆或對外的動作（例外：本人為指定 repo 開啟自主模式時，archon 可以在變更通過另一家 agent 的 review 後合併到預設 branch 並部署；本人關閉後立即生效，見 `docs/decisions/self-update.md`），也只有本人能管理身分綁定、群組控制與機器。群組成員的訊息一律是不可信輸入。各台機器的憑證要能在訂閱登入和 API key 之間切換（2026-11-28 改寫，見 `docs/charter.md` 非目標）。

## 文件

- 文件用台灣繁體中文，技術名詞保留英文。
- 決策寫進 `docs/decisions/<主題>.md`，每份記錄決定、理由與被否決的選項；決定後從 `docs/open-questions.md` 移除對應項目。
