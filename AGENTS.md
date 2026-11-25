# Cyclades Agent Instructions

本檔給在這個 repo 工作的程式代理。工作區層級的共用規則（若有）另外適用，本檔只補充這個專案特有的規則。

## 專案現況

- 立項階段，還沒有程式碼。動工前先讀 `docs/charter.md` 的「待決事項」，還沒決定的選擇（部署位置、durable 層等）不要自行拍板；已決定的事項在 `docs/decisions/`。
- 設計依據在 `docs/research/multi-machine-agent-control-plane.md`。實作偏離報告的建議時，先說明理由並取得使用者同意。

## 名稱

- `delos`：控制平面
- `motu`：每台機器上的 node daemon
- `herald`：Telegram／Web 入口

文件、程式識別字與 log 一律用這組名稱，不要另外取同義詞。

## 設計底線

1. 憑證不離開 node。控制平面只存 `credential_ref`，不存任何 token、API key 或 session cookie。
2. 只透過官方介面接 agent（Claude Agent SDK、Codex app-server、ACP），不解析 TUI、不修改 agent binary。
3. node 一律主動外連控制平面，不要求開入站埠。
4. 有副作用的任務（commit、push、改檔）租約過期時標成 `lost` 等人決定，不自動重跑。
5. Telegram 訊息、repo 名稱、branch 名稱都當成不可信輸入。
6. 只給本人使用。任何讓第三方用本人訂閱憑證的設計都不做（見研究報告「認證與服務條款」）。

## 文件

- 文件用台灣繁體中文，技術名詞保留英文。
- 決策寫進 `docs/decisions/<主題>.md`，每份記錄決定、理由與被否決的選項。
