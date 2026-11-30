# 待決事項與後續路線

還沒決定的事。決定後寫成 `decisions/<主題>.md`，並從這裡移除。已決定的架構與規範見 [decisions/](decisions/)。

## 後續路線（2026-11-29 調整）

現階段先沿用 Claude、Codex、Antigravity（agy）三家訂閱制 SDK 自帶的 agent loop，把工程重心放在統一管理 SDK、隔離邊界與跨廠家切換；delos、motu、Telegram 入口與 Web Admin 已部署在 Hangar 上的單一台常駐 VM（`cyclades`，2026-11-29），以 systemd 管理。

1. **M1–M3（已完成）**：核心控制面、CLI、Telegram 私訊基礎、三家訂閱 SDK（Claude、Codex、Gemini）接入與 `model`/`effort` 參數控制。
2. **M4：聊天 Session、Telegram 私聊／群聊與 Archon**（計畫見 [plans/m4-chat-archon-telegram.md](plans/m4-chat-archon-telegram.md)）：無 repo 的純聊天與 Archon 模式、中立對話史與跨廠家 handoff、`/provider`／`/model`／`/effort`／`/new`／`/work`、白名單群組閒聊、以及私訊 Archon 透過本機 loopback MCP 調度開發工作。
3. **M5：Web Admin 管理入口（`apps/web`）**（計畫見 [plans/m5-web-admin.md](plans/m5-web-admin.md)）：獨立入口監控機器與工作（含回答決策與核准）、管理 Telegram 帳號綁定與群組白名單、查看聊天 Session、簽發與撤銷 delos token。
4. **自我更新與自主模式**（計畫見 [plans/self-update.md](plans/self-update.md)，決策見 [decisions/self-update.md](decisions/self-update.md)）：從 Telegram 派工改 Cyclades，由另一家 agent review，fast-forward 合併到 GitHub `main`，再由服務以外的 oneshot unit 部署到 Hangar 上的 `cyclades` VM，失敗時自動回滾。本人開啟自主模式的 repo，由 archon 發起、delos 推進，不用逐步按按鈕。M6 工具箱的「merge 後 reload 上線」沿用同一套流程。
5. **M6：自我擴充 MCP 工具箱（`cyclades-tools`）**：建立獨立 repo 與獨立 MCP 服務行程，掛載給各家 SDK 共用；由開發 Work 撰寫新工具（例如讀取 YouTube 影片、瀏覽社群平台）並跑測試，經本人審核 merge 後 reload 上線。外部憑證留在工具箱行程內，不進入 agent 環境。
6. **M7：雲端 VM 部署與多機擴充**：先將 delos、motu、Telegram 入口、Web Admin 與工具箱部署到單一台常駐 VM（加 TLS），之後視需要把其他 PC、MacBook 與 VM 的 motu 連上來。

## M6 / M7 設計前待決

- **MCP 工具箱規格（`cyclades-tools`）**：每個工具的目錄結構與 manifest 格式、MCP 傳輸選 stdio 還是本機 Streamable HTTP、merge 後手動或自動 reload、外部網站 cookie 與憑證的存放與輪替方式。
- **無頭 Linux VM 上的訂閱登入**：在 VM 上同時完成 Claude、Codex、agy 三家訂閱登入的實務流程與憑證續期方式。
- **長對話壓縮策略**：M4 第一版採「最近 N 則加字元上限」做跨廠家 handoff 注入；長期累積大量對話時，是否由背景摘要模型壓成摘要再注入。

## 之後（尚未排入里程碑）

- **自我更新的敏感路徑關卡**：開發期允許 agent 修改隔離、權限、shell 政策、skills 與 `AGENTS.md`，合併與部署不另外加關卡（2026-11-30 使用者決定）。之後要收緊時，要決定：由 motu 用固定路徑清單判斷、在核准訊息上標出，或規定這類改動只能在 `cyc` 的 TTY 核准。
- **服務改用專用使用者**：VM 上的服務與 agent 目前以有免密碼 sudo 的 `ubuntu` 執行，要改成專用使用者，只開放啟動部署 unit 的 sudoers 規則。

- **delos 事件紀錄與配對碼的清理**：`decisions/entry.md` 第 1.6 節定了工作結束後保留 30 天、之後只留摘要（motu 本機稽核紀錄已會清理）。要決定在哪個里程碑實作，以及摘要保留哪些欄位，同時清理已用過或過期的配對碼雜湊。
- **Orca 入口與 AI 代理人邊界**：Orca 入口出示什麼憑證；AI agent 透過 CLI 或 Orca 拿著本人憑證操作時，核准與回答需求決策是否要另外證明本人在場。
- **kybernetes**：替使用者做細部決定的角色（派工設定、依政策處理能力要求、代答需求決策），不能核准不可逆或對外動作。尚未決定使用的模型、政策設定方式、代答把握度判斷與推翻機制。
- **記憶模組（Mouseion）與短期記憶 Redis**：短期記憶存什麼與保留多久、Redis 跑在哪台機器、Cyclades 與 Mouseion 的查詢與寫入介面（若用 MCP 須列入安全分析）。
- **人直接接手時的狀態同步**：工作跑到一半，人在電腦前直接打開執行層接手時，如何偵測 session 檔變動或透過 hooks 同步回 delos。
- **durable 層**：DBOS、Restate 或自建狀態機，以處理 motu 或 delos 重啟後的續跑。
- **公司機器合規**：若未來要在公司機器跑 motu，需確認公司規定與 managed policy 權限上限回報。
- **第三方工具 adapter**：Orca、OpenCode 等排在三家原生訂閱 SDK 之後。
