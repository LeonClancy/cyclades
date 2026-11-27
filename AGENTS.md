# Cyclades Agent Instructions

本檔給在這個 repo 工作的程式代理。工作區層級的共用規則（若有）另外適用，本檔只補充這個專案特有的規則。

## 專案現況

- 已有 Claude adapter 最小版本（`src/`），用 `bun run typecheck`、`bun test` 驗證；開發計畫與驗證報告在 `docs/plans/`、`docs/reports/`。
- 文件分三層，用途不同：
  - `docs/charter.md`：核心思想。任何設計都不能違反；要改核心思想，先取得使用者同意。
  - `docs/scenarios.md`：使用情境，是驗收參考，不是規格。不要把情境裡的具體形式（例如副艦長、Telegram、Orca）當成必須實作的需求。
  - `docs/research/`、`docs/decisions/`：怎麼做。
- 還沒決定的事在 `docs/open-questions.md`，不要自行拍板。實作偏離研究報告的建議時，先說明理由並取得使用者同意。

## 名稱

- `delos`：控制平面
- `motu`：每台機器上的常駐程式
- `herald`：對話入口；其中負責理解與派工的是「對話 agent」，預設沒有人格（人格是使用者個人的設定，不屬於系統設計，見 `docs/plans/persona-extraction.md`）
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
7. 只給本人使用。任何讓第三方用本人訂閱憑證的設計都不做（見研究報告「認證與服務條款」）。

## 文件

- 文件用台灣繁體中文，技術名詞保留英文。
- 決策寫進 `docs/decisions/<主題>.md`，每份記錄決定、理由與被否決的選項；決定後從 `docs/open-questions.md` 移除對應項目。
