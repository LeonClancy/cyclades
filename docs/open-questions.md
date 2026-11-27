# 待決事項

還沒決定的事。決定後寫成 `decisions/<主題>.md`，並從這裡移除。

已決定的事見 [decisions/](decisions/)。各項補充的依據見 [research/agent-loop-and-capabilities.md](research/agent-loop-and-capabilities.md) 的「對 Cyclades 的意涵」。

## 動工前

動工前的決策都已完成。

## Phase 1 前

1. **是否直接站在現成專案上**：HAPI 的多機能力與授權、Rivet Sandbox Agent 的事件 schema。
2. **公司機器**：在公司機器上跑 motu、讓雲端的入口派工進去，要先確認公司規定。公司的 managed policy（Claude）或 `requirements.toml`（Codex）無法由 motu 關掉，motu 要在能力宣告中回報實際生效的權限上限。

## 之後

- **多入口（2026-11-27 定下方向，分步實作）**：charter 第 1 條改為「一個控制面，多個入口」。實作順序：先把 Telegram 版用順，再加 CLI 入口（第一版只給本人在終端機互動使用），之後才做 Orca 入口。做到時要決定：
  - **各入口出示什麼憑證**：2026-11-27 已決定身分驗證由 delos 服務判斷、入口只是 client（見 `decisions/packages.md`）；Telegram、CLI、Orca 各自出示什麼憑證、delos 怎麼驗，在第一個里程碑的計畫裡決定。
  - **AI 從入口進來算不算本人**：Orca 或 Claude Code 裡的 agent 拿著本人的憑證操作時，查詢、派工、傳話可以允許，但核准與回答需求決策是否要另外證明「本人在場」（Telegram 按鈕可以算一種，CLI 與 Orca 要另外設計）。做 Orca 入口前決定。

- **delos 事件紀錄的保存期限清理**：`decisions/entry.md` 第 5 節定了工作結束後保留 30 天、之後只留摘要，里程碑 1 沒有實作（motu 本機稽核紀錄已會清理）。要決定在哪個里程碑做，以及「摘要」留哪些欄位。

- **kybernetes（2026-11-28 定下方向與名稱）**：替使用者做細部決定的角色，跟 CLI、對話 agent 一樣是 delos 的 client，用自己的 token 角色，由 delos 依角色擋下不允許的操作（不靠 prompt 約束）。已決定的邊界：
  - 派工時可以決定：機器、agent、tool 組合（例如要不要上網）、回合數與預算上限、是否拆成多件工作。依據只有使用者自己的話。
  - 執行中的能力要求（例如 agent 要求上網）：只能依使用者預先設定的政策處理，不依 agent 寫的理由判斷。
  - 需求決策：可以代答，並通知使用者，使用者可以推翻。
  - 不可逆或對外的動作：一律不能核准，永遠由使用者本人處理。
  - 里程碑 1 不實作，只預留接口（見 `plans/m1-core-cli.md` 第 6a 節）。還沒決定：用哪個模型、政策怎麼設定、代答的把握度怎麼判斷、使用者怎麼推翻已代答的決策。

- **記憶模組的短期記憶用 Redis（2026-11-27 使用者提出）**：使用者想在記憶功能模組裡用 Redis 管理短期記憶，跟 delos 的儲存（SQLite 加 Drizzle）是兩回事。設計記憶模組時要決定：短期記憶存什麼、保留多久；記憶模組是 Mouseion 還是 Cyclades 裡的模組，以及 Cyclades 怎麼接它（見本檔「記憶專案的介面」）；Redis 跑在哪台機器。

- **Gemini adapter 實作前補測**：用 `--app-data-dir` 讓 motu 管理獨立的 agy 設定時登入是否沿用；`read_url` 白名單如何變成 sandbox 網路白名單；steer 與 `session/cancel` 的實際行為；`.agents/rules/`、skills 是否也在未信任時載入（見 `docs/reports/agy-acp-spike.md`）。

- **第三方工具的 adapter**：Orca 等第三方工具排在三家原生 agent 之後。接入前先驗證 orca CLI 能不能被程式驅動、能不能把提問與完成事件往外送、能否攔截被自動放行的工具呼叫、能否延後核准、能否設定子程序環境與 sandbox。
3. **人直接接手時的狀態同步**：工作跑到一半，人在電腦前直接打開執行層接手，入口要怎麼知道狀態變了。adapter 自己的 stream 看不到另一個行程的操作，要靠 session 檔變動或 hooks（例如 `SessionStart`）偵測。
4. **記憶專案的介面**：最少要能「查」和「寫入事件」；用 MCP 或其他形式。用 MCP 的話，寫入端也是一條對外管道（Codex 的 sandbox 不管 MCP），要列入安全分析。
5. **durable 層**：DBOS、Restate 或自建狀態機。要能處理兩類核准：可以釋放行程的，與必須維持行程的。
