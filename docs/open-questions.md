# 待決事項

還沒決定的事。決定後寫成 `decisions/<主題>.md`，並從這裡移除。

已決定的事見 [decisions/](decisions/)。各項補充的依據見 [research/agent-loop-and-capabilities.md](research/agent-loop-and-capabilities.md) 的「對 Cyclades 的意涵」。

## 動工前

1. **每台機器的隔離基準**：各家預設讓 agent 讀得到家目錄與環境變數裡的憑證，sandbox 只包 shell，repo 裡的 agent 設定檔可能在信任前就生效。要先定出 motu 啟動 agent 時的基準：環境變數白名單（motu 自己連 delos 的 token 不能被 agent 讀到）、讀取限制（`~/.ssh`、雲端憑證、各 agent CLI 的登入檔）、egress allowlist、repo 信任政策（預設不載入 repo 內的 agent 設定）。
2. **Claude adapter 的最小版本**：adapter 的接入方式、順序與契約已決定（見 [decisions/execution-adapters.md](decisions/execution-adapters.md)、[decisions/execution-contract.md](decisions/execution-contract.md)）。最小版本就要鎖定 `settingSources`、`strictMcpConfig`、`CLAUDE_CONFIG_DIR`、auto memory、`env` 白名單，並設定 `maxTurns` 與 `maxBudgetUsd`（預設都是無上限）。
3. **`agy acp` spike**：握手與文件已確認的能力見 `decisions/execution-contract.md` 第 5 節。實作 Gemini adapter 前還要驗證：ACP 回報的 tool call 是否包含自動放行的呼叫、`usage_update` 是否有送、ACP 模式下設定檔 hooks 會不會執行、專案層 `.agents/` 設定（hooks、MCP）是否在信任資料夾前就生效、agent 執行的指令是否繼承環境變數。
4. **入口放在哪裡與用什麼憑證**：入口要常駐，目前傾向放在雲端 VM。它本身呼叫模型時，憑證要怎麼處理（建議用 API key；ChatGPT 登入的 token 依條款不能放在遠端環境）。

## Phase 1 前

5. **控制平面的網路**：公開 HTTPS／WSS 端點，或全部放進 Tailscale。
6. **是否直接站在現成專案上**：HAPI 的多機能力與授權、Rivet Sandbox Agent 的事件 schema。
7. **公司機器**：在公司機器上跑 motu、讓雲端的入口派工進去，要先確認公司規定。公司的 managed policy（Claude）或 `requirements.toml`（Codex）無法由 motu 關掉，motu 要在能力宣告中回報實際生效的權限上限。

## 之後

- **第三方工具的 adapter**：Orca 等第三方工具排在三家原生 agent 之後。接入前先驗證 orca CLI 能不能被程式驅動、能不能把提問與完成事件往外送、能否攔截被自動放行的工具呼叫、能否延後核准、能否設定子程序環境與 sandbox。
8. **人直接接手時的狀態同步**：工作跑到一半，人在電腦前直接打開執行層接手，入口要怎麼知道狀態變了。adapter 自己的 stream 看不到另一個行程的操作，要靠 session 檔變動或 hooks（例如 `SessionStart`）偵測。
9. **記憶專案的介面**：最少要能「查」和「寫入事件」；用 MCP 或其他形式。用 MCP 的話，寫入端也是一條對外管道（Codex 的 sandbox 不管 MCP），要列入安全分析。
10. **durable 層**：DBOS、Restate 或自建狀態機。要能處理兩類核准：可以釋放行程的，與必須維持行程的。
