# 待決事項

還沒決定的事。決定後寫成 `decisions/<主題>.md`，並從這裡移除。

已決定的事見 [decisions/](decisions/)。各項補充的依據見 [research/agent-loop-and-capabilities.md](research/agent-loop-and-capabilities.md) 的「對 Cyclades 的意涵」。

## 動工前

1. **執行層契約**：Cyclades 與執行層之間的最小契約（開始一件工作、傳話、收到「需要人」「做完了」「失敗了」事件、查狀態、停止）。契約要從入口的需求往下推，不要從任何一個工具的功能往上抽。
   - 「需要人」拆成兩種事件：需求決策（選擇題、簡答題）與動作核准。兩者的回答方式、可等待的時間與逾時行為都不同。
   - 每個事件帶「可否暫停後續跑」的旗標，終止狀態加上「暫停中」。Claude 的 `defer` 可以釋放行程，Codex 與 ACP 的核准要求行程一直活著。
   - Claude 的權限請求與提問發生在 loop 內，「需要人」要從 callback 內發出，不能等回合結束才判斷。
   - 契約定下來後，評估 motu 是否還需要在行程內接 SDK。契約只要要求「可延後的核准」或「全量工具稽核」其中一項，Claude 路徑就需要 TS 或 Python 行程；兩項都不需要的話，motu 有機會改用 Rust（見 `decisions/tech-stack.md` 最後一節）。
2. **每台機器的隔離基準**：各家預設讓 agent 讀得到家目錄與環境變數裡的憑證，sandbox 只包 shell，repo 裡的 agent 設定檔可能在信任前就生效。要先定出 motu 啟動 agent 時的基準：環境變數白名單（motu 自己連 delos 的 token 不能被 agent 讀到）、讀取限制（`~/.ssh`、雲端憑證、各 agent CLI 的登入檔）、egress allowlist、repo 信任政策（預設不載入 repo 內的 agent 設定）。
3. **Orca adapter 是否可行**：orca CLI 能不能被程式驅動，能不能把 agent 的提問與完成事件往外送。要做一個 spike 驗證，驗證項目包括：能否攔截被自動放行的工具呼叫、能否延後核准、能否設定子程序環境與 sandbox。
4. **第二個 adapter**：早一點用 Claude Agent SDK 直接跑一個最小版本，用來驗證契約沒有漏掉 Orca 專屬的東西。最小版本就要鎖定 `settingSources`、`strictMcpConfig`、`CLAUDE_CONFIG_DIR`、auto memory、`env` 白名單，並設定 `maxTurns` 與 `maxBudgetUsd`（預設都是無上限）。
5. **入口放在哪裡與用什麼憑證**：入口要常駐，目前傾向放在雲端 VM。它本身呼叫模型時，憑證要怎麼處理（建議用 API key；ChatGPT 登入的 token 依條款不能放在遠端環境）。

## Phase 1 前

6. **控制平面的網路**：公開 HTTPS／WSS 端點，或全部放進 Tailscale。
7. **是否直接站在現成專案上**：HAPI 的多機能力與授權、Rivet Sandbox Agent 的事件 schema。
8. **公司機器**：在公司機器上跑 motu、讓雲端的入口派工進去，要先確認公司規定。公司的 managed policy（Claude）或 `requirements.toml`（Codex）無法由 motu 關掉，motu 要在能力宣告中回報實際生效的權限上限。

## 之後

9. **人直接接手時的狀態同步**：工作跑到一半，人在電腦前直接打開執行層接手，入口要怎麼知道狀態變了。adapter 自己的 stream 看不到另一個行程的操作，要靠 session 檔變動或 hooks（例如 `SessionStart`）偵測。
10. **記憶專案的介面**：最少要能「查」和「寫入事件」；用 MCP 或其他形式。用 MCP 的話，寫入端也是一條對外管道（Codex 的 sandbox 不管 MCP），要列入安全分析。
11. **durable 層**：DBOS、Restate 或自建狀態機。要能處理兩類核准：可以釋放行程的，與必須維持行程的。
