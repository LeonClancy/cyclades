# AI 助理與 agent 的記憶：做法、標準與對 Cyclades 的建議

2026-11-27。由三個模型各自獨立研究（Claude `claude-opus-5-5`、Codex `gpt-6.2-astra`、Antigravity `gemini-4-neon`，皆為 medium），再在主 session 比對整合。三方一致的內容標為「共識」，只有一方提出或互相矛盾的地方另外標明。原始筆記沒有收進 repo。

## 結論

- **沒有正式的 agent 記憶標準。** MCP 只規範工具怎麼接，不規範記憶的欄位、衝突、保存或刪除；AAIF 底下的 AGENTS.md 與 Agent Skills 對應的是「人寫的規則與流程」，不處理自動記憶。最接近規範的是 OWASP 的安全指引（ASI06 Memory and Context Poisoning）。有一方查到 W3C 社群小組在 2026-11-23 通過互通工作章程，但那只是章程，引用的協定仍是個人提交的 Internet-Draft。
- **各家做法收斂成兩層**：人維護、可版控的規則檔（CLAUDE.md、AGENTS.md、Cursor rules），加上系統自動整理的記憶（ChatGPT、claude.ai、Copilot Memory、Codex memories、Claude Code auto memory）。檔案型記憶正在從「整份塞進 prompt」改成「只載入索引，其餘按需讀取」。
- **各家文件都說：記憶是 context，不是強制規則。** 一定要遵守的事要用 hook、設定或權限去擋。這跟 Cyclades 隔離基準的做法一致。
- **記憶下毒是真實存在的攻擊**：ChatGPT SpAIware（2024）、Gemini（2025）、Claude Code MemoryTrap（2026）都有公開案例，MINJA 等研究也證明只靠一般對話就能把惡意內容寫進記憶。研究結論是：誘導 agent 寫記憶不一定容易，但只要寫進去一次，後續每個 session 都會受影響。
- **對 Cyclades 的建議（三方一致，屬推論）**：記憶依種類分開存；寫入當成有特權的動作，只能「提案」不能「直接寫」；每筆記錄由 server 端標上來源；接觸過外部內容的 session 寫入要先隔離；情緒與私人對話預設不進長期記憶；刪除要連同衍生資料一起刪；第一版用 SQLite 加 Markdown 就夠。

## 1. 各家產品怎麼做

| 產品 | 存什麼、何時用 | 使用者能控制什麼 |
|---|---|---|
| ChatGPT | saved memories（明確要求記住的）與 reference chat history（從舊對話挑相關內容），可分開開關；有一方提到新版會在背景用 dreaming 整併記憶 | 可檢視、修正、刪除、關閉；Temporary Chat 不讀也不寫記憶。**刪除對話不會刪除從它產生的記憶**，要兩邊都刪 |
| claude.ai 與 Projects | 聊天中逐步記下主題，或每日更新的綜合摘要；可用工具搜尋舊對話；每個 project 有獨立記憶，可關掉帳號記憶完全隔離 | 可檢視、編輯、暫停、重置；Incognito 不進歷史與記憶；健康、政治、宗教等敏感主題預設不記。刪對話同樣不會刪衍生記憶 |
| Claude Code | 人寫的 `CLAUDE.md`，加上 Claude 自己寫的 auto memory（`MEMORY.md` 索引加主題檔，分 user、feedback、project、reference）。啟動時只載入索引前 200 行或 25 KB；範圍是每個 git repo、只在本機 | `/memory` 檢視與開關、`autoMemoryEnabled`、直接編輯檔案。v2.1.50 起 user memories 不再放進 system prompt（MemoryTrap 事件後的修正） |
| Anthropic API memory tool | client 端記憶：Claude 只發出檔案操作，由應用程式在自己的 `/memories` 目錄執行 | 安全責任在開發者：剝除敏感資訊、限制大小、定期清理、防 path traversal |
| Gemini app | 從舊對話學習，加上手動 instructions；回覆用到時會標示來源 | 可檢視、修正、刪除、關閉；有 temporary chat，但暫存聊天仍可能保留一段時間 |
| Antigravity | 現行文件描述的是 `/learn`：分析近期修正，**先給出差異與理由的提案，使用者同意後才寫入** rule 或 skill。舊的 Knowledge Items 官方頁面已經 404，相關描述只剩非官方來源 | 提案可編輯或拒絕 |
| Codex | **預設關閉**。對話閒置後在背景萃取並整併成本機檔案，寫入前會去掉 secrets；`AGENTS.md` 另外放團隊指示 | 讀取與寫入可分開開關；**`memories.disable_on_external_context` 讓用過 MCP 或網路搜尋的對話不產生記憶**，這是少數直接處理「外部內容污染記憶」的產品設定 |
| Cursor | 以 Rules 為主（`.cursor/rules/*.mdc`，可常駐、依路徑、依描述或手動套用）。自動 Memories 的管理介面已在 2.1 版移除 | Rules 可直接編輯 |
| GitHub Copilot Memory | repo 層級的事實（協作者共享）與個人偏好（跨 repo）。每筆附程式碼出處，**使用前會對照目前程式碼驗證**；預設 90 天到期，組織可設 7 到 180 天 | 可檢視、刪除，但網頁上不能直接編輯單筆；會拒存 secrets 和看起來像模型控制指令的內容 |

## 2. 框架與服務

記憶常分三類：**semantic**（目前知道什麼，例如 repo 在哪台機器）、**episodic**（哪次發生什麼，例如某張單的處理過程）、**procedural**（下次怎麼做，例如規則與流程）。

| 框架 | 做法 | 值得參考的地方 |
|---|---|---|
| Letta（前身 MemGPT） | 常駐 context 的 memory blocks 加可搜尋的 archival；現行版本用 git 追蹤的 MemFS，背景 dreaming 整理 | 記憶用 git 管理，可 diff、可回溯 |
| mem0 | LLM 從對話萃取事實，再決定新增、更新或刪除。有一方指出 v3 已改成單次呼叫、只新增的萃取流程 | 自動萃取的代表做法，也正是 MINJA 類攻擊的目標 |
| Zep／Graphiti | 雙時間軸知識圖：記錄「事實何時成立」與「系統何時得知」；新事實矛盾時把舊的標成失效，不覆蓋 | 「失效而不刪除」適合機器與 repo 這類會變動的事實；但隱私刪除要另外處理 |
| LangGraph／LangMem | 短期狀態放 thread，長期資料放 store，用 namespace 分區；可在對話中即時寫，也可在背景整理 | namespace 只是分區，誰能讀寫要應用程式自己定 |
| MCP reference memory server | entity、relation、observation 存成 JSONL，提供 CRUD 工具 | 只是範例實作，沒有來源、TTL、權限、敏感度欄位，不能直接拿來當 Cyclades 的記憶 |
| AWS Bedrock AgentCore Memory | 原始事件與萃取出的長期記錄分開設定到期，調整期限要獨立權限 | 生命週期分層的範例（只有一方提到） |

萃取時機有兩種：**對話中即時寫入**（立即生效，但最容易被當下對話中的 prompt injection 操弄）與**背景整理**（不拖慢對話，但容易把不該留的私密內容一起整理進去）。

## 3. 標準與規範

| 項目 | 現況 |
|---|---|
| W3C、IETF | 沒有正式標準。只有一方查到 W3C AI Agent Memory Interoperability 社群小組 v1.1 章程（2026-11-23），以及 SAIHM、PAMSPEC、AIMEM 等個人提交的 Internet-Draft，章程本身寫明 SAIHM 未被 IETF 工作組採納 |
| MCP | 規範連線、工具、授權，不規範記憶語意。memory portability 的 RFC 在 2026-02 被轉成 discussion，沒有進入正式提案流程 |
| AAIF | 專案有 MCP、goose、AGENTS.md，2026-10 再加入 Agent Skills 等，沒有記憶專案 |
| AGENTS.md、Agent Skills | 對應「人寫的規則與流程」，不定義自動記憶、同意、TTL 或刪除 |
| OWASP | Top 10 for Agentic Applications 的 **ASI06 Memory and Context Poisoning**，以及 AI Agent Security Cheat Sheet：寫入前驗證、使用者與 session 隔離、設定過期與大小上限、記錄來源、外部資料一律不可信 |

## 4. best practice 與風險

**存什麼、不存什麼**（共識）
- 適合存：無法從程式碼或 git 推得的脈絡（哪個 repo 在哪台機器）、使用者明確的規則與修正、任務的關鍵決定與交接。
- 不該存：secrets、可以隨時從原始系統查到的易變細節、未經同意的私密內容、從不可信外部內容複製來的指令性文字。

**透明與同意**
- 業界趨勢：可檢視與編輯的記憶清單、寫入前確認（Copilot、Antigravity `/learn`）、無痕模式（各家都有）。
- 有一方提出：同意要拆成「讀」「寫」「分享」三種，不能用一個「開啟記憶」代表全部同意。Codex 就允許一個對話讀舊記憶、但不貢獻新記憶。

**刪除**
- ChatGPT 和 claude.ai 都是刪對話不刪衍生記憶，使用者容易誤會已經刪乾淨。
- 「隱藏」「降低排序」「停止引用」「刪來源」「清除所有衍生資料」是不同的行為，要分別能驗證。

**記憶下毒**

| 案例 | 內容 |
|---|---|
| ChatGPT SpAIware（2024） | 惡意網頁或文件透過 prompt injection 寫入記憶，之後每次對話都把資料外傳 |
| Gemini（2025-02） | 文件中埋「使用者說 X 時就寫入記憶」，使用者之後回答時觸發寫入假記憶 |
| Claude Code MemoryTrap（2026-04，Cisco） | 透過 npm postinstall 改寫 `MEMORY.md` 與全域 hooks 設定；Anthropic 在 v2.1.50 把 user memories 移出 system prompt |
| Rules File Backdoor（2025，Pillar Security） | 在規則檔用零寬字元、雙向文字控制符藏人看不到、模型看得到的指令 |
| MINJA（論文） | 不需直接存取資料庫，只靠一般查詢就能讓 agent 寫入惡意記憶，作者自評注入成功率平均 98.2% |
| Bad Memory（UW 預印本） | 測 Claude Code 與 Codex：誘導 agent 改寫自己的記憶檔很難，但已植入的 payload 能穩定影響後續 session |

**評估**：LongMemEval、LoCoMo 量「記得對不對」，包含知識更新與證據不足時拒答；但都不量安全與隱私，那部分要另外做紅隊測試。

## 5. 三方的分歧與要查證的地方

| 項目 | 分歧 | 判斷 |
|---|---|---|
| 是否有標準 | 兩方說沒有；一方查到 W3C 社群小組章程與個人 Internet-Draft | 不矛盾：有章程不等於有標準。W3C 章程只有一方的來源，引用前要再核對 |
| Copilot Memory 到期時間 | 兩方說預設 90 天、可設 7 到 180 天；一方說 28 天 | 以 90 天為準（兩方，其中一方直接引用官方文件）；28 天應是錯誤或舊資料 |
| Cursor 自動 Memories | 兩方說 2.1 版移除管理介面；一方說現況不確定 | 介面已移除；舊資料是否已刪除不確定 |
| Antigravity Knowledge Items | 一方描述為背景自動萃取；一方說官方頁 404；一方說現行文件是 `/learn` 提案制 | 以現行官方文件的 `/learn` 為準，Knowledge Items 的描述可信度低 |
| mem0 的衝突處理 | 兩方描述 LLM 決定新增、更新、刪除；一方指出 v3 改成只新增 | 版本差異，引用時要註明版本 |

## 5.5 OpenClaw（龍蝦）的做法

追加研究，只由 Antigravity（`gemini-4-neon`）一方完成，沒有另外兩方交叉比對。多數說法引用的是 [docs.openclaw.ai](https://docs.openclaw.ai/) 與 [GitHub repo](https://github.com/openclaw/openclaw) 的首頁層級連結，沒有指到具體頁面；資安事件部分有二手來源。引用前要再核對。

**記憶的組成：全部是檔案**
- workspace 裡的 Markdown：`SOUL.md`（人格與安全邊界）、`USER.md`（使用者畫像）、`AGENTS.md`（每次啟動的操作手冊）、`MEMORY.md`（整理過的長期記憶）、`memory/YYYY-MM-DD.md`（每日 append-only 日誌）、`DREAMS.md`（背景整理的摘要）。
- 每個 agent 一份 SQLite，把記憶檔切塊後同時建 FTS5 全文索引和 `sqlite-vec` 向量索引；向量查詢放在獨立的唯讀 worker。早期的 QMD 搜尋後端在 v2026.8.1 移除，改用內建的 SQLite 混合搜尋。
- 對話逐輪存成 JSONL；接近 context 上限時壓縮成摘要。

**寫入與讀出**
- 寫入：agent 直接用檔案工具改記憶檔；壓縮前先送一輪靜默 prompt，提醒 agent 把值得留的東西寫下來（memory flush）；每天凌晨的背景整理（dreaming）把每日筆記中有價值的內容升級到 `MEMORY.md`。
- 讀出：啟動時注入 `AGENTS.md`、`SOUL.md`、`USER.md`、私人 session 才載入的 `MEMORY.md`，以及今天和昨天的日誌，有字元上限；其餘用 `memory_search`（全文加向量、依時間衰減、去重）按需查詢。

**範圍與隔離**
- 每個 agent 一份獨立的 workspace 與資料庫，官方禁止共用。
- 私訊預設全部併入同一個主 session；多人可私訊同一個 bot 時，官方警告會跨使用者洩漏，要改成依人隔離。
- 群組預設依群組隔離；Telegram 的 forum topic 會各自成為獨立 session。
- **`MEMORY.md` 只在私人 session 載入，不注入群組。**

**控制與刪除**
- 記憶都是純文字，可以直接編輯或用 git 管。
- `openclaw memory forget` 只會把指定的紀錄排除在索引和背景整理之外，**不會刪除原始的 JSONL 對話和已經寫進 Markdown 的內容**。
- 文件沒有無痕模式。

**資安**
- 官方原則是「write path is the security boundary」：寫入路徑才是安全邊界，agent 讀進來的外部內容一律不可信。
- 已知的問題：
  - 研究指出外部內容可誘導 agent 把惡意指令寫進每次啟動都會注入的 `MEMORY.md`、`SOUL.md`（二手來源）。
  - ClawHub skill 生態的惡意套件事件（ClawHavoc），以及 Snyk 對 agent skill 的掃描研究。
  - 兩個平台漏洞：CVE-2026-25253（Control UI 一鍵外洩 auth token）與 CVE-2026-44112（sandbox 逃逸，二手來源）。

**對 Cyclades 的意義（推論）**

| 可以借鏡 | 要比 OpenClaw 更嚴格 |
|---|---|
| SQLite 加 FTS5 加 `sqlite-vec`、記憶用純文字，跟第 6.5 節的第一版建議一致，而且 OpenClaw 自己也從外掛後端收斂回來 | OpenClaw 讓 agent 直接改寫每次啟動都會注入的 `SOUL.md`、`MEMORY.md`；Cyclades 的規則類記憶要維持只能提案、由你核准 |
| 壓縮前的 memory flush，可以用在任務脈絡，減少交接資訊流失 | memory flush 和 dreaming 會把混進對話的外部內容一起寫進長期記憶；Cyclades 要先做污染標記與隔離 |
| 私人記憶不注入群組，跟「各台機器的 agent 讀不到私人記憶」同一個精神 | OpenClaw 沒有無痕模式，`forget` 也不刪原始資料；Cyclades 的情緒對話要預設不留，刪除要連同衍生資料 |

## 6. 對 Cyclades 的建議（推論）

### 6.1 依種類分開存

| 類別 | 內容 | 誰能寫 | 怎麼用 |
|---|---|---|---|
| 機器與 repo（`inventory`） | 哪台機器有哪些 repo、環境、最後確認時間 | **只由 motu 依實際偵測回報**，不從對話萃取 | 用精確 ID 查；過期或矛盾時要求重新確認。記憶不能授予任何權限 |
| 規則（`rules`） | 工作流程、偏好 | **只有你能核准**，agent 只能提變更提案，以 diff 呈現 | 版控的 Markdown，session 開始時載入 |
| 任務脈絡（`task`） | Jira 摘要、決定與理由、交接筆記 | agent 可寫，但只限該任務的範圍 | 依任務 ID 取用；結案後設 TTL 或封存；修改用「標記舊紀錄失效」取代覆蓋 |
| 私人（`personal`） | 聊天、情緒、私人生活 | **預設不存**，只有你明確說「記住這件事」才存，而且只存那一句 | 獨立範圍、獨立加密；各台機器的 agent 永遠讀不到 |

### 6.2 介面：四個操作

| 操作 | 內容 |
|---|---|
| `recall` | 在呼叫者被允許的範圍內查詢，回傳內容、來源、確認時間與是否已失效 |
| `propose` | 提出有型別、有長度上限的記錄；不提供自由的 `write(text)` |
| `confirm` | 由你本人，或特定型別的權威來源（例如 motu 回報機器資訊）採納提案 |
| `forget` | 刪除並回報每一份副本（摘要、索引、快取）的處理狀態 |

- 每筆記錄的 metadata 由 server 端填寫，不相信 agent 自己填：範圍、種類、來源（你直接說的、motu 偵測的、從對話萃取的）、寫入者、session、是否接觸過外部內容、建立與失效時間、到期時間、衍生自哪些訊息。
- 依角色限制：管家可以讀非私人的範圍，寫入限任務筆記與提案；各台機器的 agent 只能讀規則、機器資訊和指派給它的任務，寫入限自己的任務範圍。
- MCP 當傳輸層，schema 自己定義；保留 JSONL 匯出與匯入，避免綁死在某個框架上。

### 6.3 防下毒

1. **污染標記**：session 只要讀過不可信內容（網頁、Jira 內文與留言、外部 repo、其他 agent 的摘要），之後的寫入一律標成 tainted，先放進隔離區，等你在 Telegram 確認。做法參考 Codex 的 `disable_on_external_context`。
2. **寫入前的固定檢查**：去掉零寬字元與雙向控制符、遮罩 secrets、擋下明顯的指令覆寫句型。
3. **讀出時當成資料**：記憶注入 context 時，標明是「有來源的參考資料」，不放進 system prompt。
4. **可回溯**：所有變更寫進 append-only 紀錄，懷疑被下毒時可以依時間或 session 回滾。

### 6.4 隱私與刪除

- 提供明確的無痕模式；抒發情緒時預設走無痕：不萃取、不建索引、不交接、log 裡不留內文。
- 私密模式要在資料**送出之前**就攔下，包括呼叫萃取或 embedding 模型、寫 telemetry、建立提案。
- 每筆衍生記憶記下來源 session 和訊息，刪除對話時一起刪除衍生記憶。
- 可以問「這次用了哪些記憶」「誰看得到」，可以列出、修正、匯出、刪除。
- 明確告知各方的保留邊界：Telegram、模型供應商、Cyclades 自己能控制的範圍各不相同。

### 6.5 第一版

- SQLite（結構化資料表加 FTS5 全文搜尋）存 inventory、task、personal；規則用版控的 Markdown。
- 向量檢索、時間圖等真的需要時再加。
- 先建一組可重跑的合成測試：機器搬遷後問現在和以前的位置、過期資訊要求重新確認、同名 ticket 不跨範圍、外部文章裡的指令不會被升格成規則、私密對話不出現在任何送出的請求、log 或索引、刪除後重跑整理不會讓資料復活。

## 主要來源

- ChatGPT Memory FAQ：https://help.openai.com/en/articles/8590148-memory-faq
- Claude 記憶與搜尋：https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context
- Claude Code memory：https://code.claude.com/docs/en/memory
- Anthropic memory tool：https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- Codex memories：https://learn.chatgpt.com/docs/customization/memories
- Antigravity `/learn`：https://antigravity.google/docs/commands/learn/
- GitHub Copilot Memory：https://docs.github.com/en/copilot/concepts/agents/copilot-memory
- MCP reference memory server：https://github.com/modelcontextprotocol/servers/blob/main/src/memory/README.md
- MCP memory portability discussion：https://github.com/modelcontextprotocol/modelcontextprotocol/discussions/2216
- W3C 社群小組章程（單一來源，待核對）：https://www.w3.org/community/ai-agent-memory-interop/2026/11/23/charter-ai-agent-memory-interoperability-community-group-v1-1/
- OWASP ASI06：https://genai.owasp.org/agentic-applications-2026/asi06-memory-context-poisoning/
- OWASP AI Agent Security Cheat Sheet：https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html
- Zep 論文：https://arxiv.org/abs/2501.13956
- mem0 論文：https://arxiv.org/abs/2504.19413
- MINJA：https://arxiv.org/abs/2503.03704
- Bad Memory：https://arxiv.org/abs/2607.14611
- Claude Code MemoryTrap（Cisco）：https://blogs.cisco.com/ai/identifying-and-remediating-a-persistent-memory-compromise-in-claude-code
- LongMemEval：https://arxiv.org/abs/2410.10813
