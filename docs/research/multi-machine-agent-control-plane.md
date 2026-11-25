# 用外連節點與原生驅動打造多機 agent 平台

業界的多機 agent 控制平面已經收斂成同一副骨架：**節點主動向外連線、註冊時宣告能力、靠心跳與租約判斷存活、session 狀態與事件存在控制平面的資料庫**。CI runner（GitHub Actions、Buildkite、Nomad、Temporal）是這樣，Coder Agents、HAPI、OpenClaw 也是這樣。OpenClaw 以外，最值得研讀或局部重用的對象有五個：HAPI（Hub、Runner 加 Telegram Mini App）、Happy（零知識加密中繼，可接任何 ACP agent）、Orca（Run／Task／Dispatch／decision gate 編排協定與配對伺服器）、Coder Agents（聊天資料存在控制平面、工作區只往外連），以及 ACP 生態裡的 Remote Agent Server、Skylands、AcpGram、OpenACP。ACP 很適合當「驅動單一 agent session 的共同語言」：v1 已穩定，v2 在 2026-11-20 進入 Preview。但遠端傳輸、prompt steering、session fork、hooks、structured output 都還不在標準裡。官方的 `claude-agent-acp` 與 `codex-acp` 雖然建在官方 SDK 之上、覆蓋度很高，超出標準的能力都要靠 `_meta` 與 `_` 開頭的私有方法。因此建議的設計是：**線上協定採 ACP v2 的形狀；節點內部對 Claude 直接呼叫 Claude Agent SDK，對 Codex 直接呼叫 app-server，其餘長尾 agent 走 ACP stdio**。介面依能力矩陣決定顯示哪些功能，核准語義則抽象成六個值。最大的非技術風險在認證：Anthropic 不允許第三方產品提供 claude.ai 訂閱登入，OpenAI 的 Sign in with ChatGPT 條款禁止把權杖存放在遠端或受管環境。所以憑證必須留在各節點本機，控制平面只負責路由。MVP 應從「單機 Telegram 加 Claude 原生驅動」起步，再依序加入外連節點、Codex、durable 核准與跨機 handoff。

## 可直接重用的是協定與元件，不是整套產品

### CI runner 早已證明「節點外連、標籤路由」最穩

在 agent 平台出現前，CI 系統就解決過「一群不受控、躲在 NAT 後的機器如何安全領工作」這個問題。GitHub self-hosted runner 只需要「make outbound HTTPS connections over port 443」，就能接收工作與自我更新，並依 `runs-on` 標籤配對 runner；ephemeral／JIT runner 處理完一件工作就自動註銷 ([GitHub Docs](https://docs.github.com/en/actions/reference/runners/self-hosted-runners))。Buildkite 明言 agent「only make outbound HTTPS connections」([Buildkite](https://buildkite.com/docs/agent/self-hosted/security/network-requirements))。它在 3.122.0 版加入 **streaming dispatch**，由平台透過持久連線把工作推給閒置 agent；官方建議 `--ping-mode auto`，串流不健康時改回帶 jitter 的輪詢 ([Buildkite：Job dispatch](https://buildkite.com/docs/agent/self-hosted/configure/job-dispatch))。Nomad client 啟動時會對主機做 fingerprint 並回報給 server，之後靠心跳維持存活；心跳失敗時，server 會停止派工並建立替代 allocation ([Nomad](https://developer.hashicorp.com/nomad/docs/deploy/nomad-agent))。1.11 版另外加入會定期輪替的 client node identity token ([Nomad 1.11 release notes](https://developer.hashicorp.com/nomad/docs/release-notes/nomad/v1-11-x))。Temporal worker 則以 long-poll 從 Task Queue 取任務 ([Temporal Docs](https://docs.temporal.io/workers))。

把 AI coding agent 搬進這個模型最乾淨的例子是 **Coder Agents**。它的「workspace daemon always dials _out_ to the control plane, never the reverse」，而且「All chat data is stored in the control plane database」，所以工作區重建後聊天紀錄仍在 ([Coder Docs](https://coder.com/docs/ai-coder/agents/architecture))。使用者的情境有一處不同：Claude Code、Codex 這類 CLI agent 本身就是 agent loop，loop 必須留在節點上，不能像 Coder 一樣搬進控制平面。不過「session 中繼資料與事件存在控制平面」這條原則可以照搬。這樣 Telegram 端的查詢與 handoff 就不必依賴某台節點在線。

### OpenClaw 以外的參考對象各有一項專長

| 對象 | 形態 | 最值得借鏡之處 | 重用方式與風險 |
|---|---|---|---|
| **HAPI**（tiann/hapi） | Hub 加 CLI wrapper 加 Runner，含 Telegram Mini App | Hub 負責持久化與即時同步；CLI 以 Socket.IO **主動連到 Hub**；Runner 可在允許的子目錄遠端開新 session；手機一鍵核准 ([HAPI README](https://raw.githubusercontent.com/tiann/hapi/main/README.md))（[Mintlify 摘要](https://mintlify.com/tiann/hapi/introduction)） | 最接近「自架 hub 加 Telegram」的現成骨架。一個 Hub 能否管多台機器、採什麼授權，README 都沒寫，**需先確認** |
| **Happy**（slopus/happy） | CLI wrapper 加零知識中繼加 App，MIT | 中繼只轉送密文、E2E 加密；可接 Claude、Codex、Gemini 與任何 ACP agent ([Happy README](https://raw.githubusercontent.com/slopus/happy/main/README.md)) | 借它的安全模型：控制平面若託管在第三方，程式碼與 diff 可以在節點端先加密 |
| **Orca**（stablyai/orca） | 本機 ADE 加 orca host 加 Remote Orca Server，MIT | Run／Task／Dispatch 雙 ID；`worker_done`、heartbeat、escalation 回報協定；decision gate；以終端 pane 身分驗證回報來源，拒絕偽造 ([PR #23982](https://github.com/stablyai/orca/pull/23982))；`--on <server>` 顯式路由 ([Issue #45148](https://github.com/stablyai/orca/issues/45148)) | 方向是「客戶端撥入伺服器」，需要私網，也沒有 Telegram 入口。適合借用協定語義，或把 Orca 當成某台節點上的執行器 |
| **Coder Agents／AgentAPI** | 企業級控制平面 | 聊天存在控制平面 DB；Coder Tasks 以開源 **AgentAPI** 統一各家 CLI agent 的狀態與聊天介面 ([Coder Docs: Tasks](https://coder.com/docs/@v2.36.1/ai-coder/tasks)) | 對個人平台太重，而且 Tasks 自 v2.37 起只留 ESR ([Coder Docs](https://coder.com/docs/@v2.34.3/ai-coder/tasks)) |
| **Rivet Sandbox Agent** | 以 HTTP 控制多種 harness，Apache 2.0 | 一套 API 驅動 Claude Code、Codex、OpenCode、Cursor、Amp、Pi，並提供 `/v1/acp` 端點與 session 持久化 ([Rivet docs](https://rivet.dev/sandbox-agent/docs)) | 和「多模型轉接層」的目標最接近，值得評估能否直接採用。它的事件 schema 與能力旗標尚未查證 |
| **ACP 遠端與 IM 客戶端** | 社群專案 | Remote Agent Server（Task API 加 Webhook）、Skylands（管理多台機器上的 agent）、AcpGram（Telegram，含權限按鈕與稽核紀錄）、OpenACP、cc-connect、VibeAround ([ACP Clients](https://agentclientprotocol.com/get-started/clients)) | 可參考 daemon 與通道設計，但成熟度與維護狀態都未查核 |
| **Claude Code Remote Control** | 官方，本機執行 | 網頁與 App 只是通往本機 session 的視窗，需要 v2.1.51 以上 ([Claude Code Docs](https://code.claude.com/docs/en/remote-control)) | 只支援 Claude。`claude-agent-acp` 已能以 `enableRemoteControl` 把同一個 session 橋接到 claude.ai |
| **Telegram↔tmux bot** | ccgram、ductor 等 | 「一個 Telegram 主題對應一個 tmux 視窗」是極便宜的 session UX ([ccgram](https://github.com/alexei-led/ccgram)) | 解析 TUI 很脆弱，只借它的 UX |

OpenClaw 本身是很好的對照組。它每台主機跑一個 Gateway；所有客戶端與節點都以 WebSocket 連入，首框必須是 `connect`，節點在首框宣告 `role: "node"` 與能力；副作用方法需要冪等鍵，配對時要簽 `connect.challenge` nonce。但它明言「**Events are not replayed. Clients must refresh on gaps.**」([OpenClaw Docs](https://docs.openclaw.ai/concepts/architecture))。coding 任務動輒跑一小時，這個缺口必須補上。

這個賽道的產品壽命很短：Conductor 被 Meta 收購，Cloud 停止服務 ([Unite.AI](https://unite.ai/conductor-joins-meta-and-will-shut-down-its-coding-agent-cloud))；Vibe Kanban 的母公司結束營運，Terragon 也已關閉 ([mulmoterminal](https://www.mulmoterminal.com/guide/en/alternatives.html))。Omnara 承認深度包裝 Claude Code CLI 難以跟上它的更新節奏 ([Omnara README](https://github.com/omnara-ai/omnara/blob/main/README.md))。結論很明確：**自建控制平面，但只透過官方介面（SDK、app-server、ACP）接 agent，不解析 TUI，也不深綁任何一家編排產品**。

## 控制平面的七個元件都有成熟範本

### 節點註冊與外連：結合 OpenClaw 的首框與 Buildkite 的串流

建議的節點生命週期分四步。第一步，用一次性 enrollment token 換取可輪替的長期節點身分（Nomad 式）。第二步，節點連線後第一框送出能力宣告（OpenClaw 式），內容包括已安裝的 agent CLI 與版本、repo 白名單與路徑、OS、允許的權限等級，以及**本機有哪些憑證、各計入哪個額度**。第三步，節點維持一條 outbound WebSocket 收工作，串流斷掉就退回輪詢（Buildkite 式）。第四步，以心跳續約。

網路層有兩種做法。一是控制平面公開一個 HTTPS／WSS 端點，節點只往外連，Telegram 則用 `getUpdates` long polling，整個系統不開任何入站埠（設了 webhook 就不能同時用 long polling）([Telegram Bots FAQ](https://core.telegram.org/bots/faq))。二是所有機器加入 Tailscale；Go 寫的控制平面可以用 tsnet 直接成為 tailnet 節點，並用 tailnet 身分做授權 ([Tailscale tsnet](https://tailscale.com/kb/1244/tsnet))。

Orca 的 Remote Orca Server 屬於後者的變體：伺服器擁有完整 runtime，客戶端以每台獨立、可撤銷的 token 撥入，沒有中繼，並明確警告「Do not forward the Orca port directly to the public internet.」([Orca Docs](https://orca.dev/docs/remote-servers))。使用者若要「參考 orca host」，建議**保留它的編排語義，但把連線方向反轉成節點外連**。這樣沒有私網的家用機器也能接入。

### 任務佇列與租約：有副作用的任務不自動重跑

以幾台機器的規模，任務表就夠用，不需要 NATS 或 Redis。任務表的關鍵欄位是 `leased_by` 與 `lease_expires_at`，節點每次心跳順便續租。若真要上 NATS JetStream，可以用 pull consumer 加 explicit ack，再把 `MaxAckPending` 設低，讓每個節點一次只拿一件 ([NATS Docs](https://docs.nats.io/nats-concepts/jetstream/consumers))。

coding 任務和 CI 有一點根本不同：任務會 commit、push、改檔，**有副作用**。所以租約過期時應把任務標成 `lost` 並通知 Telegram，由人決定要 handoff 還是重派，不要學 Nomad 自動建替代 allocation。路由沿用 Orca 的作法：預設要寫 `--on <node>` 顯式指定節點，再逐步加入「專案對主機」表自動解析目標。Orca 自己也正沿著這條路演進 ([Issue #45148](https://github.com/stablyai/orca/issues/45148))。

### Durable workflow 與人工核准：包住控制流程，不包住 agent

Restate 的 awakeable、Inngest 的 `step.waitForEvent()`、Cloudflare Workflows 的 `waitForApproval()`、DBOS 與 Temporal，都提供「暫停等外部事件、可設逾時、當機後從斷點恢復」的原語 ([Restate](https://docs.restate.dev/ai/patterns/human-in-the-loop))（[Inngest](https://www.inngest.com/docs/reference/typescript/v4/functions/step-wait-for-event.md)）（[Cloudflare](https://developers.cloudflare.com/agents/guides/human-in-the-loop)）。小規模下以部署重量排序：**DBOS** 是函式庫，狀態存在 Postgres，不需要獨立的編排伺服器 ([DBOS Docs](https://docs.dbos.dev/explanations/comparing-temporal))；**Restate** 是單一 binary，awakeable ID 可以直接對應到 Telegram 按鈕；Temporal 最成熟，但要多維運一個叢集。

正確的切法是：durable 層只管控制平面的狀態機（派工、等待完成或核准、逾時處理），**不要把跑數十分鐘的 CLI agent 包成一個可重放的 activity**。agent 自身的恢復交給 session resume。核准還分兩類，後面的轉接層一節會說明：一類可以讓 agent 停下來之後再續（Claude hook 的 `defer`），另一類必須讓 agent 行程活著等回覆（Codex 的 `requestApproval`）。durable workflow 兩類都要能處理。

### 事件流與 session registry：補上 OpenClaw 缺的重播

建議用一張 append-only 事件表，以「`session_id` 加單調遞增的 `seq`」為鍵。Telegram 轉譯器與 Web UI 都以 `after_seq` 游標訂閱，斷線後從游標續傳。這正好補上 OpenClaw「事件不重播」的缺口，也和 ACP v2 規劃的 `Last-Event-ID` 續傳方向一致 ([ACP transport RFD](https://agentclientprotocol.com/rfds/streamable-http-websocket-transport.md))。

session registry 的欄位至少要有：`session_id`、`node_id`、`agent_kind`、`native_session_id`（Claude session ID、Codex thread ID 或 ACP sessionId）、`repo`、`branch`、`telegram_thread_id`、`status`、`last_seq`、`credential_ref`。狀態值可以借用 A2A v1.0 的 Task 狀態機：`INPUT_REQUIRED` 表示等使用者回話，`AUTH_REQUIRED` 表示等核准，另有 `COMPLETED`、`FAILED`、`CANCELED` 等終止態 ([AAIF A2A guide](https://aaif.io/blog/a2a-v1-0-a-builder-s-guide-part-1-discovery-tasks-and-clients))。日後要接外部 A2A agent 時，語義就能直接相容。

### 跨機器 handoff：可攜的單位是 git branch 加交接筆記

ACP 在 2026-04-22 把 `session/resume` 列為穩定，它可以在不重播歷史的情況下重新接上 session ([ACP](https://agentclientprotocol.com/announcements/session-resume-stabilized))。但 session 存在 agent 的本機：Codex thread 放在 `~/.codex/sessions` ([Codex TS SDK](https://github.com/openai/codex/tree/main/sdk/typescript))，Claude 也由 `persistSession` 決定要不要落地 ([Claude TS reference](https://code.claude.com/docs/en/agent-sdk/typescript.md))。2026 年還沒有跨實作的 session 可攜標準。

所以跨機器、尤其是跨廠牌（Claude 換成 Codex）的 handoff，實務做法分四步：

1. 來源節點讓 agent 寫出結構化交接筆記，內容包括目標、已完成、下一步、未決問題、關鍵檔案與驗證指令。
2. 來源節點 commit 並 push 到 WIP branch。
3. 控制平面附上事件摘要。
4. 目標節點 fetch 該 branch，讀入筆記，開一個新 session。

這是本報告根據上述限制推出的設計，目前沒有現成標準可以背書。

### Telegram：2026 年的 Bot API 對 agent 入口已相當友善

Bot API 9.3 到 10.5（2025-12 至 2026-11）大幅強化了 agent 用途 ([Bot API changelog](https://core.telegram.org/bots/api-changelog))：

| 能力 | 版本 | 在平台上的用途 |
|---|---|---|
| 私人聊天 topics；bot 可用 `createForumTopic` 自建主題 | 9.3、9.4 | 一個 session 對應一個私人聊天主題 |
| `has_topic_sidebar` 側邊欄與主題連結 `https://t.me/<bot>/<thread_id>` | 10.5 | 主題連結當成 session 深連結 |
| `sendMessageDraft` 串流 | 9.3 推出，9.5 開放所有 bot | 串流 agent 輸出 |
| `sendRichMessageDraft` | 10.1 | 帶格式的串流輸出 |
| `can_stop` 與「使用者停止生成」update | 10.3 | 對應到 interrupt |
| `DisabledButton` | 10.3 | 核准按下後把按鈕改成 disabled，防止重複點擊 |
| Ephemeral 訊息；回覆 callback 時可發 ephemeral | 10.2、10.4 | 只給特定使用者看的敏感結果 |

限制也很明確。單一聊天每秒不要超過一則，群組每分鐘 20 則，超過會收到 429；`getFile` 只能下載 20 MB，上傳上限 50 MB ([Telegram Bots FAQ](https://core.telegram.org/bots/faq))。串流輸出因此必須節流，長的 diff 改傳檔案。`callback_data` 有長度上限（確切數字請查 Bot API 參考頁），按鈕只應攜帶短代碼，由控制平面對照到核准 ID。

私人聊天 topics 是新功能，10.0 上線後有開發者回報「message thread not found」 ([tdlib #847](https://github.com/tdlib/telegram-bot-api/issues/847))，建議保留「群組加 forum topics」作為備援。需要更豐富的介面（檔案樹、diff 檢視）時，可以學 HAPI 補一個 Telegram Mini App。另外要注意，Telegram 訊息本身就是 prompt injection 的入口：除了用 user ID 白名單驗證發令者，repo 名稱、branch 名稱這類輸入也要當成不可信資料。2026 年 3 月就有研究者發現 Codex 可經由惡意 branch 名稱注入指令並竊取 token（已修補）([Wikipedia](https://en.wikipedia.org/wiki/OpenAI_Codex_(AI_agent)))。

## ACP 適合驅動單一 session，不負責編排

### 標準涵蓋的範圍：v2 讓遠端無頭情境變可行

ACP 是「編輯器或客戶端 ↔ coding agent」的 JSON-RPC 協定，定位類似 LSP。本地 agent 以 stdio 子程序執行；遠端 HTTP／WebSocket 則「仍在進行中」 ([ACP Introduction](https://agentclientprotocol.com/overview/introduction))。v1 在 2026 年陸續穩定了不少功能 ([ACP Updates](https://agentclientprotocol.com/updates.md))：Session Config Options（模型、模式、推理層級）、`session/list`、Session Resume、Session Close、`usage_update`（上下文用量與累計成本）、`$/cancel_request`、Elicitation、client 提供的 system prompt，以及 2026-11-20 的 subagent 子 session。

v2 Preview 有三項對控制平面很關鍵的變更 ([v2 Migration](https://agentclientprotocol.com/protocol/v2/migration.md))：

- **移除 client 端的 `fs/*` 與 `terminal/*`**，改由 agent 自管檔案與終端，client 的存取改經由傳入的 MCP server 提供。v1 等於要求 agent 和 client 在同一台機器，v2 則讓「client 在遠端，只負責顯示與核准」成為可行。
- `session/prompt` 的回應只代表訊息已插入，並回傳 `messageId`；回合狀態改由 `state_update`（`running`／`idle`／`requires_action`）回報，同時新增 `idempotencyKey`。這和非同步控制平面的需求完全吻合。
- 模式、模型、思考層級統一成 config options，以 `category` 區分。

治理由 Zed 與 JetBrains 共同負責，正在往獨立基金會轉移，所有 repo 採 Apache 2.0 ([Governance](https://agentclientprotocol.com/community/governance.md))。

### 編排平台需要、但標準沒給的能力

v2 Preview 公告直說：「Remote transports aren't, and neither is steering and queueing of prompts.」並強調 v2「is not frozen」([ACP v2 Preview](https://agentclientprotocol.com/announcements/acp-v2-preview.md))。Streamable HTTP／WebSocket 傳輸的 RFD 在 2026-07-02 進入 Active，採單一 `/acp` 端點。但 Goose 的參考實作還在進行中，Rust 與 TS SDK 排在第三階段 ([Transport RFD](https://agentclientprotocol.com/rfds/streamable-http-websocket-transport.md))。session fork、session status、proxy chains 都還是 RFD；規格與 RFD 清單裡完全沒有 hooks 或 structured output ([llms.txt](https://agentclientprotocol.com/llms.txt))。

換句話說，ACP 的定位是「一個人類介面 ↔ 一個 agent」。任務 DAG、重試語意、agent 間路由、成本歸屬，都要由控制平面自己建模。另一個名為 ACP 的協定，也就是 IBM BeeAI 的 Agent Communication Protocol，已在 2025-08 併入 A2A ([LF AI & Data](https://lfaidata.foundation/?p=7689))，和這裡談的 ACP 無關。

### 現有 adapter：建在官方 SDK 上，覆蓋度高，但擴充靠私有命名空間

| Adapter | 底層 | 標準內覆蓋 | 超出標準的原生能力如何暴露 | 已知限制 |
|---|---|---|---|---|
| `@agentclientprotocol/claude-agent-acp` v0.112.0 | `@anthropic-ai/claude-agent-sdk` 0.3.331，發行檔內含 `claude` CLI | 工具權限、edit review、TODO、巢狀 subagent、背景終端、slash commands、client MCP；v2 的 new／list／resume／load／fork | `session/new` 的 `_meta.claudeCode.options` 可直接傳 SDK `Options`；其中 `cwd`、`permissionMode`、`canUseTool` 等由 ACP 接管而忽略，`hooks`、`mcpServers` 會合併；`emitRawSDKMessages` 會把原始 SDK 訊息以 `_claude/sdkMessage` 送出；另外橋接 Remote Control | 只支援 stdio；steering 只在 v1；使用 `CLAUDE_CODE_EXECUTABLE` 時，MCP 的 env 與 headers 會出現在命令列上 ([claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)) |
| `@agentclientprotocol/codex-acp` v2.12.0 | 以 `@openai/codex ^0.171.0` 啟動 Codex App Server | model、reasoning effort、approval、sandbox、permission profiles；shell、file change、MCP、plan、token usage 等事件映射；subagent、`session/fork` | `_session/steering`、`_session/rewind`；JetBrains AIR 的 `_meta.jetbrains.air` 擴充 | 舊的 Rust 版 `zed-industries/codex-acp` 已停止開發 ([codex-acp](https://github.com/agentclientprotocol/codex-acp))（[舊 repo](https://github.com/zed-industries/codex-acp)） |
| Gemini CLI `gemini --acp` | 原生內建 | initialize、newSession／loadSession、prompt、cancel、setSessionMode、`unstable_setSessionModel`；檔案讀寫經 client 代理 | 官方頁面沒有說明 slash commands、subagents、hooks 是否經 ACP 提供 | 免費與 Google One 用戶自 2026-06-18 起改用 Antigravity CLI ([Gemini CLI ACP](https://geminicli.com/docs/cli/acp-mode/)) |
| 其他原生 ACP agent | OpenCode、Goose、Cursor CLI、Copilot、Kimi、Qwen 等，官方清單共 51 項 | 各自不同；OpenCode 支援 session 的建立、列出、載入、恢復、分叉、關閉與刪除 ([OpenCode ACP](https://opencode.ai/docs/cli/acp/)) | 各自不同 | 多數未逐一查核 ([ACP Agents](https://agentclientprotocol.com/get-started/agents)) |

兩個主力 adapter 的實際利用度比「ACP 只會壓成最小公約數」的印象高得多。`claude-agent-acp` 的原始碼裡有 fork、rewind、compaction、elicitation、native subagents、usage 與 quota 等模組。不過跨廠牌的可攜性並不存在：Claude 的擴充叫 `_claude/*`，Codex 的叫 `_session/*`，JetBrains 的叫 `_meta.jetbrains.air`，三者互不相通。Claude 的 hooks 是行程內的 JS callback，無法透過 JSON 的 `_meta` 傳過去；這是最難跨過的一道牆。

## 多模型轉接層：線上講 ACP，節點內直呼原生 SDK

### 為什麼不是「全用 ACP adapter」，也不是「各家各寫一套」

走純 ACP 路線最快，但會失去三樣東西：行程內 hook 攔截、非同步可延後的核准（`defer`），以及 Codex 的帳號與速率限制事件。各家各寫一套協定，則會讓 Telegram 端與控制平面爆炸成 N 套邏輯。折衷做法是在每台節點的 daemon 裡放驅動器，分三種：

- **Claude 驅動器**：直接使用 Claude Agent SDK（TS）。
- **Codex 驅動器**：直接說 Codex app-server 的 JSON-RPC。app-server 本來就是協定，還能用 `codex app-server generate-ts` 產生與版本對應的型別 ([App Server docs](https://learn.chatgpt.com/docs/app-server))，寫驅動器的成本很低。
- **通用 ACP 驅動器**：負責 Gemini、OpenCode、Goose 等長尾 agent。

daemon 對控制平面一律輸出 **ACP v2 形狀**的訊息（`session/new`、`session/prompt`、`state_update`、`session/request_permission`、`usage_update`），外面再包一層控制平面的信封（`node_id`、`task_id`、`seq`）。官方 adapter 的原始碼當作映射參考，必要時也可作為後備驅動器。這也正好避開 ACP 遠端傳輸未定案的問題：線上由我們自訂的 WebSocket 承載，等 Transports WG 定案後再換成標準的 `/acp` 端點。

### 能力矩陣：依能力顯示功能，而非取最小公約數

| 能力 | Claude Agent SDK | Codex app-server | Gemini CLI（ACP） | OpenCode server | ACP 標準 |
|---|---|---|---|---|---|
| 續接 | `resume`、`continue`、`resumeSessionAt`（從某則訊息 UUID 起） | `thread/resume` | `loadSession` | `session/resume` 等 | `session/resume`（穩定） |
| 分岔 | `forkSession` | `thread/fork` | 未見 | `/fork` | RFD |
| 回合中補充指令 | `streamInput()` | `turn/steer` | 未見 | 未查證 | 不在 v2 Preview；codex-acp 用 `_session/steering` |
| 中斷 | `interrupt()` | `turn/interrupt` | `cancel` | `/interrupt` | `session/cancel` |
| 回滾檔案 | `rewindFiles()`（需 `enableFileCheckpointing`） | `thread/revert` | 未見 | `/revert/*` | 無；codex-acp 用 `_session/rewind` |
| Hooks | 行程內，TS 約 30 種事件，可改寫輸入與輸出 | `hooks/list`（設定型） | Antigravity 保留 Hooks | 未查證 | 無 |
| 結構化輸出 | `outputFormat: json_schema` | Codex SDK 每回合的 `outputSchema` | headless JSON（無 schema） | 未查證 | 無 |
| 用量與額度 | `maxBudgetUsd`（用戶端估算） | `thread/tokenUsage/updated`、`account/rateLimits/updated` | `stats` | 未查證 | `usage_update` |
| 工具注入 | `createSdkMcpServer`（行程內） | `dynamicTools`（實驗性）或 MCP | client 在 initialize 時註冊 MCP | 自有 | `mcpServers` |
| 沙箱 | `sandbox`；以 root 執行且不在受認可沙箱時，`bypassPermissions` 拒絕啟動 | `readOnly`／`workspaceWrite`／`externalSandbox`／`dangerFullAccess` | 未查證 | 未查證 | 無 |
| 原生遠端介面 | 無（Remote Control 只連 claude.ai） | `--listen ws://`（實驗性，非回送位址預設無驗證） | 只有 stdio | HTTP server 加 `/api/pair` 配對 | stdio；HTTP／WS 為 RFD |

來源：[Claude TS reference](https://code.claude.com/docs/en/agent-sdk/typescript.md)、[Claude Hooks](https://code.claude.com/docs/en/agent-sdk/hooks.md)、[Claude Permissions](https://code.claude.com/docs/en/agent-sdk/permissions.md)、[App Server docs](https://learn.chatgpt.com/docs/app-server)、[Codex TS SDK](https://github.com/openai/codex/tree/main/sdk/typescript)、[Gemini headless](https://geminicli.com/docs/cli/headless)、[OpenCode server](https://opencode.ai/docs/server/)、[Google Developers Blog](https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)。

每個驅動器在 `initialize` 時，把這張表的對應列宣告成 `agentCapabilities._meta["com.<你的網域>/caps"]`。Telegram 端依此決定要不要顯示「分岔」「回滾」「補充指令」按鈕。Copilot SDK 已在 2026-06-02 GA，提供 `copilot-runtime --server` 以單一伺服器服務多客戶端，也支援 hooks 與 BYOK ([GitHub changelog](https://github.blog/changelog/2026-06-02-copilot-sdk-is-now-generally-available/))（[copilot-sdk README](https://raw.githubusercontent.com/github/copilot-sdk/HEAD/README.md))，適合當第四個原生驅動器。

### 核准語義：六個值、兩條軸、一個全量稽核點

各家的核准不在同一層。Claude 的權限評估分六段：hooks、deny rules、ask rules、permission mode、allow rules、`canUseTool`。**被 allow rule、`acceptEdits` 或 `bypassPermissions` 自動放行的呼叫永遠不會走到 `canUseTool`**，要稽核全部呼叫就必須用 `PreToolUse` hook ([Claude Permissions](https://code.claude.com/docs/en/agent-sdk/permissions.md))。hook 可以回傳 `defer`，讓回合以 `stop_reason: "tool_deferred"` 結束，之後再續行 ([Claude Hooks](https://code.claude.com/docs/en/agent-sdk/hooks.md))。這是「人在手機上慢慢核准」最理想的原語，等待期間不必讓行程一直佔著資源。Codex 則由伺服器向客戶端發 `item/commandExecution/requestApproval` 與 `item/fileChange/requestApproval`，然後等待回應 ([App Server docs](https://learn.chatgpt.com/docs/app-server))。

| 通用值 | Telegram 呈現 | Claude | Codex app-server | ACP |
|---|---|---|---|---|
| `allow_once` | 「允許」 | `canUseTool` 回 allow（可帶 `updatedInput`） | `accept` | `session/request_permission` 選項 |
| `allow_session` | 「本 session 都允許」 | 降級為 allow，或切換 permission mode | `acceptForSession` | 依 adapter 而定 |
| `allow_persistent_rule` | 「永久規則」，需二次確認 | allow 加 `updatedPermissions` | `acceptWithExecpolicyAmendment` | 依 adapter 而定 |
| `deny` | 「拒絕」，可附理由 | deny | `decline` | 拒絕選項 |
| `abort_turn` | 「停止這回合」 | deny 加 `interrupt()` | `cancel` | `session/cancel` |
| `defer` | 「稍後再說」 | hook 回傳 `defer` | 無原生對應，降級為等待加逾時後 `decline` | 無 |

模式不要再壓成單一列舉，應拆成兩條軸：「沙箱強度」與「核准政策」。Codex 本來就是 sandboxPolicy 乘 approvalPolicy 兩軸。Claude 的 `default`／`dontAsk`／`acceptEdits`／`plan`／`auto`／`bypassPermissions` 則是兩軸的組合，其中 `dontAsk` 會把所有需要提示的呼叫改為拒絕，最適合無人值守的節點 ([Claude Permissions](https://code.claude.com/docs/en/agent-sdk/permissions.md))。

控制平面的全量稽核在 Claude 上實作為 `PreToolUse` hook，在 Codex 上靠 `item/started` 事件；危險操作（push 到 main、`rm`、對外網路存取）一律送進核准閘道。

### `_meta` 逃生口與 hooks：命名空間化，並保留原始 payload

ACP 的擴充規則是：自訂資料放 `_meta`，根層級的 `traceparent`／`tracestate`／`baggage` 保留給 W3C trace；自訂方法以 `_` 開頭並用反向網域命名；對方不認識的請求回 `-32601`，不認識的通知直接忽略 ([ACP Extensibility](https://agentclientprotocol.com/protocol/extensibility))。轉接層因此可以把命名空間分成三組：

- `_meta["com.you/vendor"]`：放廠牌專屬參數。例如 Claude 的 `settingSources: []`，用來隔離節點上使用者自己的 `~/.claude` 設定；以及 `env`，它會取代而不是合併 `process.env` ([Claude TS reference](https://code.claude.com/docs/en/agent-sdk/typescript.md))。
- `_meta["com.you/raw"]`：保留每個事件的原始廠牌 payload，作用和 `claude-agent-acp` 的 `emitRawSDKMessages` 一樣，方便除錯與日後擴充。
- `_com.you/<vendor>/<op>`：暴露 fork、rewind、steer、rate limits 等非標準操作。

hooks 不要統一成單一系統。通用層只抽象兩個點，「pre-tool 稽核」與「工具結果後註記」；其餘直接以原生方式寫在驅動器裡。

### 認證與服務條款：憑證不離開節點

這一塊決定平台合不合規，影響可能比任何技術選擇都大。

**Anthropic**：Agent SDK 文件明言，第三方開發者未經事先核准，不得在產品裡提供 claude.ai 登入或訂閱額度，應改用 API key，產品也不得自稱「Claude Code」 ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview))。SDK 文件列出的認證方式是 `ANTHROPIC_API_KEY`、Bedrock、Claude Platform on AWS、Vertex AI 與 Microsoft Foundry ([Quickstart](https://code.claude.com/docs/en/agent-sdk/quickstart))。Legal and compliance 頁進一步劃線：OAuth「intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans」，用於 Claude Code 與 Anthropic 原生應用的一般使用；用 Agent SDK 做產品或服務的開發者應改用 API key；第三方不得提供 Claude.ai 登入、不得以訂閱憑證替他人發請求，也不得收集、保存或轉手 Claude.ai 的 credential 或 session token ([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance))。

用訂閱登入跑 SDK 本身是官方有說明的情境：Help Center 寫明「when you're signed in with your Claude plan, the Claude Agent SDK and `claude -p` still draw from your subscription limits」 ([Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540))。媒體曾報導 2026-06-15 起程式化用量改計入獨立預算池 ([The Register](https://www.theregister.com/ai-ml/2026/05/14/anthropic-tosses-agents-into-the-api-billing-pool/5240748))，但官方在同一天公告「paused the previously-announced changes to Claude Agent SDK usage」，目前 SDK、`claude -p` 與第三方 app 的用量仍計入訂閱額度。另外，2026-10-07 起 Max、Ultra、Team 方案附每月 API credits，只在以綁定的 Console API key 執行 SDK 或 `claude -p` 時使用 (同上)。

依本報告的解讀（官方沒有逐字寫明）：只供使用者本人使用、每台節點各自以本人帳號登入、控制平面不經手 token 的部署，屬於個人使用；一旦開放給其他人使用，就必須改用 API key 或雲端供應商憑證。所以 Claude 驅動器應同時支援兩種憑證：個人節點用訂閱登入，無人值守或多人使用的節點用 API key（或 Bedrock／Vertex）。官方的 Remote Control 則是另一條只限 Claude 的正當旁路。

**OpenAI**：Sign in with ChatGPT 條款（2026-11-04 生效）允許第三方 app 使用 ChatGPT 方案，但有四個條件：請求必須出自使用者本人控制的執行環境；不得以一人的訂閱處理他人請求；不得在遠端或受管環境存放權杖；app 要用自己的名稱 ([Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/))。依本報告的解讀（非法律意見），daemon 跑在使用者自己的機器上、權杖不離機，看起來相容；控制平面集中代管權杖則不相容。另外，Codex app-server 的 `clientInfo.name` 會寫進 OpenAI Compliance Logs ([App Server docs](https://learn.chatgpt.com/docs/app-server))。

**Google**：Gemini 的消費者方案已轉往 Antigravity ([Google Developers Blog](https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/))。Antigravity CLI（`agy`）支援三種認證 ([Antigravity Authenticate](https://antigravity.google/docs/install.md))：個人 Google AI 方案（Free、Pro、Ultra）的 Google OAuth，token 存在 OS keyring，SSH 下改用「印出網址、貼回 code」的流程；Gemini API key，需在 `~/.gemini/antigravity-cli/settings.json` 設 `"modelProvider": "gemini"` 並 export `GEMINI_API_KEY`（只設環境變數無效，也不讀 `.env` 與 `GOOGLE_API_KEY`），官方定位為 headless 與 CI 用途；以及 Gemini Enterprise 或自有 GCP project 的 ADC（`AGY_ADC_AUTH=true`）。Workspace 方案不含 Antigravity。該頁沒有第三方工具或程式化使用的條款，Google 服務條款本報告未查核。

**其他家**：Copilot 不用 BYOK 時需要訂閱 ([copilot-sdk README](https://raw.githubusercontent.com/github/copilot-sdk/HEAD/README.md))。

架構上的結論是：**「哪個憑證、在哪台機器、計入哪個額度」應該是節點能力宣告裡的一級欄位，控制平面只存 `credential_ref`，不存任何權杖**。

## 建議架構與四階段 MVP

```
Telegram（私人聊天 topics、inline 按鈕、sendMessageDraft）
        │ getUpdates long polling（無入站埠）
        ▼
控制平面（單一服務；Postgres 或 SQLite；DBOS 或自建狀態機）
  ├ node registry：enrollment token → 輪替身分；能力宣告；心跳與租約
  ├ session registry：session_id ↔ node ↔ native_session_id ↔ telegram_thread_id
  ├ event log：(session_id, seq) append-only，after_seq 游標續傳
  ├ approval gateway：六值核准、逾時、callback 短代碼對照
  └ router：顯式 --on <node>，之後加「專案對主機」表
        ▲ outbound WSS（或在 Tailscale 內），ACP v2 形狀的訊息加信封
        │
節點 daemon（每台機器一個；憑證只存在這裡）
  ├ Claude 驅動器：Claude Agent SDK（PreToolUse 稽核、defer、fork、rewind、outputFormat）
  ├ Codex 驅動器：codex app-server stdio（turn/steer、requestApproval、rateLimits）
  ├ 通用 ACP 驅動器：gemini --acp、opencode acp、goose 等
  └ 工作目錄：每個任務一個 git worktree，借用 Orca 的 Task／Dispatch 語義
```

| 階段 | 範圍 | 完成標準 |
|---|---|---|
| **0：單機打通** | Telegram bot 用 long polling；節點 daemon 與控制平面同一行程；只做 Claude 驅動器；一個 topic 一個 session；`canUseTool` 與 `PreToolUse` 接上按鈕；SQLite 事件表 | 在手機上開 session、看串流輸出、核准工具呼叫、中斷、resume |
| **1：多機與第二家** | 控制平面獨立；節點以 outbound WSS 接入，含 enrollment、能力宣告、心跳與租約；加入 Codex app-server 驅動器；依能力矩陣產生 UI | 兩台機器、兩家 agent，以 `--on` 派工；節點斷線時任務標成 `lost` 並通知 |
| **2：可靠性與長尾** | durable 核准（DBOS 或 Restate，含逾時）；Claude `defer` 路徑；`/handoff` 指令（WIP branch 加交接筆記）；通用 ACP 驅動器；用量與額度面板 | 跨機、跨廠牌的 handoff 可以重現；核准可以隔夜再處理 |
| **3：對外相容** | 節點對外開放標準 ACP 端點，讓 Zed、JetBrains、Orca 等 ACP client 接上同一個 session；追蹤 ACP v2 凍結與 `/acp` 遠端傳輸；跨 agent 委派改以 A2A 表達 | 同一個 session 可以同時從 Telegram 與編輯器操作 |

動手前值得花半天確認兩件事。第一，HAPI 的多機能力與授權，以及 Rivet Sandbox Agent 的事件 schema。若其中一個已經滿足「多機加能力矩陣」，階段 1 可以直接站在它上面。第二，Anthropic 程式化用量的官方條文，它決定 Claude 驅動器預設該用哪種憑證。

## 結論

這個問題真正難的地方不在控制平面。節點外連、租約、事件序號、durable 核准，都是 CI 與 workflow 引擎十年前就解決過的事，照抄即可。難處在於**三種不同時鐘的「暫停」要接得起來**：人在 Telegram 上的反應時間以小時計，agent 行程等待核准的能力以分鐘計，session 存在節點本機、無法自由搬移。由此推出三條設計紀律：優先使用可延後的核准原語（Claude 的 `defer`），讓 agent 行程不必等人；把可攜狀態外移到 git 與控制平面的事件表；憑證永遠不離開節點。

ACP 的角色也應該重新定位。它不是要替各家 SDK 磨平差異的抽象，而是一層「線上形狀」：用來統一 session、回合、核准與用量事件，讓 Telegram 端只需寫一次。真正的價值留在節點內，直接呼叫原生 SDK 取得。ACP v2 還沒凍結，遠端傳輸也還在 RFD，現在照 v2 語義設計內部模型，等標準定案時就能把自訂通道換成 `/acp` 端點，不必重寫上下兩層。
