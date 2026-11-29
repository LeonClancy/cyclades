# 待決事項與後續路線

還沒決定的事。決定後寫成 `decisions/<主題>.md`，並從這裡移除。已決定的架構與規範見 [decisions/](decisions/)。

## 後續路線（2026-11-29 調整）

現階段先沿用 Claude、Codex、Antigravity（agy）三家訂閱制 SDK 自帶的 agent loop，把工程重心放在統一管理 SDK、隔離邊界與跨廠家切換；開發期 delos 與 motu 都在本機執行，之後再先上單一台常駐 VM。

1. **M2／M3 真機驗收**：照 [README.md](../README.md) 步驟完成 Telegram 手機驗收與本機三家（Claude、Codex、Gemini）實機驗收。
2. **M3：多廠家訂閱 SDK 管理與參數控制**（實作完成，見 [plans/m3-multi-sdk.md](plans/m3-multi-sdk.md)）：已接入 Claude、Codex（`codex app-server`）與 Gemini（`agy acp` 薄 JSON-RPC stdio client，無新增依賴），並補齊 `model`、`effort`、不可暫停核准的無限等待與子程序清理。
3. **M4：聊天 Session、跨廠家交接與群組閒聊**：在 delos 與 motu 加上不綁 repo、關閉本機檔案與 shell 工具的聊天模式，保存中立對話紀錄以支援 `/provider`、`/model`、`/effort`、`/new` 與跨廠家 handoff；Telegram 放行指定群組白名單，一般成員只進聊天 Session，控制指令與發起開發 Work 僅限本人。
4. **M5：自我擴充 MCP 工具箱**：建立獨立 repo `cyclades-tools` 與獨立 MCP 服務行程，掛載給各家 SDK 共用；由開發 Work 撰寫新工具（例如讀取 YouTube 影片、瀏覽社群平台）並跑測試，經本人審核 merge 後 reload 上線。外部憑證留在工具箱行程內，不進入 agent 環境。
5. **M6：雲端 VM 部署與多機擴充**：先將 delos、motu、Telegram 入口與工具箱部署到單一台常駐 VM（加 TLS），之後視需要把其他 PC、MacBook 與 VM 的 motu 連上來。

## M3 實機驗收待確認

- **Gemini（`agy 1.5.19`）實機行為**：隔離握手已確認 ACP v1、resume 與 `systemPrompt.append`，且無可驗證的 `model`/`effort` 設定能力（delos 會在派工前拒絕）。實機登入回合仍須確認：`--app-data-dir` 獨立目錄是否沿用登入、`.agents/rules/` 與 skills 在未信任目錄的載入行為、以及實際工具欄位形狀。
- **Codex（`codex-cli 0.172.0`）實機行為**：已透過 `generate-ts` 與空 `CODEX_HOME` 驗證 `outputSchema`、`effort`、granular 核准與 `features.default_mode_request_user_input=false`。仍須實機確認真實訂閱回合與本機既有 Codex exec rules 的互動。

## M4 / M5 / M6 設計前待決

- **聊天 Session 的脈絡壓縮與跨廠家交接格式**：切換供應商時，中立對話紀錄要全量注入還是超過上限就壓成摘要；群組多人對話怎麼標記發言者並切分話題。
- **群組觸發方式**：群組成員在白名單群組裡如何呼叫 bot（`@bot` 提及、回覆 bot 訊息或指令）。
- **MCP 工具箱規格（`cyclades-tools`）**：每個工具的目錄結構與 manifest 格式、MCP 傳輸選 stdio 還是本機 Streamable HTTP、merge 後手動或自動 reload、外部網站 cookie 與憑證的存放與輪替方式。
- **無頭 Linux VM 上的訂閱登入**：在 VM 上同時完成 Claude、Codex、agy 三家訂閱登入的實務流程與憑證續期方式。

## 之後（尚未排入里程碑）

- **delos 事件紀錄與配對碼的清理**：`decisions/entry.md` 第 1.6 節定了工作結束後保留 30 天、之後只留摘要（motu 本機稽核紀錄已會清理）。要決定在哪個里程碑實作，以及摘要保留哪些欄位，同時清理已用過或過期的配對碼雜湊。
- **Orca 入口與 AI 代理人邊界**：Orca 入口出示什麼憑證；AI agent 透過 CLI 或 Orca 拿著本人憑證操作時，核准與回答需求決策是否要另外證明本人在場。
- **kybernetes**：替使用者做細部決定的角色（派工設定、依政策處理能力要求、代答需求決策），不能核准不可逆或對外動作。尚未決定使用的模型、政策設定方式、代答把握度判斷與推翻機制。
- **記憶模組（Mouseion）與短期記憶 Redis**：短期記憶存什麼與保留多久、Redis 跑在哪台機器、Cyclades 與 Mouseion 的查詢與寫入介面（若用 MCP 須列入安全分析）。
- **人直接接手時的狀態同步**：工作跑到一半，人在電腦前直接打開執行層接手時，如何偵測 session 檔變動或透過 hooks 同步回 delos。
- **durable 層**：DBOS、Restate 或自建狀態機，以處理 motu 或 delos 重啟後的續跑。
- **公司機器合規**：若未來要在公司機器跑 motu，需確認公司規定與 managed policy 權限上限回報。
- **第三方工具 adapter**：Orca、OpenCode 等排在三家原生訂閱 SDK 之後。
