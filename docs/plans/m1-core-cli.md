# 開發計畫：里程碑 1，核心套件加 CLI 入口

狀態：完成（2026-11-28），驗證結果見 `docs/reports/m1-step1.md`、`m1-step1.5.md`、`m1-step2.md`

## 分兩步實作

| 步驟 | 範圍（對應下方各節） | 完成條件 |
|---|---|---|
| 1. 骨架與 delos | 第 1 到 5 節：monorepo 與工具鏈、依賴方向測試、contract、連線與憑證、delos 服務與 client、`token issue` 管理指令 | 用假的 motu 與 client（測試裡直接走 WebSocket）驗證 delos 的派工、事件、回答一次、斷線重連；`bun check`、`bunx biome check`、`bun test` 通過 |
| 2. 執行層與 CLI | 第 6、7 節：motu、Claude adapter、代為 push、`cyc`；第 8、9 節的完整整合測試與手動驗收步驟 | 驗收情境整段跑通（假的 Claude SDK）；同上三項檢查通過 |

第 1 步完成後加一個第 1.5 步：訊息格式改成 JSON-RPC 2.0（見 `docs/decisions/protocol.md`），傳輸與行為不變。第 2 步在第 1.5 步 review 通過後才開始。

## 目標

從零重寫後的第一個可用版本：delos 服務、motu（只接 Claude）、CLI 入口，三個行程透過連線溝通。驗收情境：

1. 啟動 delos 服務與 motu。
2. 用 `cyc` 派一件工作給本機某個 repo 的 Claude。
3. Claude 提出需求決策與動作核准，都在終端機回答。
4. 完成後 motu 把工作 branch push 到本機 bare repo；用 `cyc` 查得到這件工作的完整事件紀錄。

## 實作前必讀

- `AGENTS.md`：名稱、設計底線、套件結構、開發規則。
- `.agents/skills/cyclades-implementation/SKILL.md`：實作規則，寫程式前載入。
- `docs/decisions/packages.md`：套件切法、delos 是服務、依賴方向。
- `docs/decisions/layers.md`：套件內的 IO、控制、邏輯、儲存四層與依賴方向。
- `docs/decisions/storage.md`：SQLite 加 Drizzle ORM、migration 的做法。
- `docs/decisions/tech-stack.md`：TypeScript 加 Bun 1.4.5，只支援 Bun。
- `docs/decisions/execution-contract.md`：指令、事件、狀態、能力宣告、需求決策與核准的規則。
- `docs/decisions/isolation-baseline.md`：環境變數、讀取限制、網路、repo 信任、push。
- `docs/decisions/execution-adapters.md`：Claude 走行程內的 Claude Agent SDK。
- tag `archive/v0` 的舊程式**只當參考**：Claude SDK 的實測細節（`defer` 後 resume 的行為、`env` 語意、sandbox 設定）可以查舊程式與 `archive/v0:docs/reports/claude-adapter-mvp.md`，但結構照本計畫重寫，不整段搬回。

## 範圍

### 1. monorepo 骨架

```
package.json            workspaces: ["packages/*", "apps/*"]
packages/contract/      @cyclades/contract
packages/delos/         @cyclades/delos
packages/motu/          @cyclades/motu
apps/cli/               @cyclades/cli（指令名稱 cyc）
```

- 根目錄 scripts：`check`（`bun check`）、`lint`（`biome check`）、`delos`、`motu`、`cyc`。
- **工具鏈**（2026-11-27 使用者決定）：
  - 新增 `@biomejs/biome@2.6.9`（devDependency，精確版本）與根目錄 `biome.jsonc`（Biome 2.6.9 的 `biome.json` 不接受註解，2026-11-28 改用 jsonc）：負責排版與 lint，至少開啟 `noFloatingPromises`、`noMisusedPromises`、禁止 `any`、禁止 default export、禁止 `enum` 與 `namespace`、未使用的變數與 import。規則對應 `cyclades-implementation` skill，設定檔裡註明哪條規則對應哪一項。
  - 新增根目錄 `tsconfig.base.json`，各套件的 `tsconfig.json` 繼承它。開啟 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`、`isolatedModules`、`erasableSyntaxOnly`、`noImplicitOverride`、`noFallthroughCasesInSwitch`。某個選項跟 Claude SDK 的型別衝突時，只在 `packages/motu` 調整，並在報告說明。
  - 型別檢查改用 Bun 內建的 `bun check`，移除 `typescript` devDependency。
- 每個套件用 `exports` 明確列出公開入口。`@cyclades/delos` 至少分成兩個入口：`@cyclades/delos/client`（給入口用）與 `@cyclades/delos/server`（啟動服務用）。
- 執行期依賴：`zod`（所有套件）、`@anthropic-ai/claude-agent-sdk`（只在 `packages/motu` 的 IO 層）、`drizzle-orm@0.45.4`（只在 `packages/delos` 的儲存層）。開發依賴：`drizzle-kit@0.31.11`、`@biomejs/biome@2.6.9`、`@types/bun`。全部鎖精確版本，不加其他依賴；真的需要時先在報告說明理由。
- 每個套件與 app 的 `src/` 照 `layers.md` 分成 `io/`、`control/`、`logic/`、`store/` 與 `main.ts`，沒有內容的層不建。

### 2. 依賴方向要有測試檢查

新增一個測試，掃描各套件與 app 的 import，違反 `packages.md` 第 3 節的依賴表就失敗。至少要抓到：

- `apps/*` import `@cyclades/motu` 或 `@cyclades/delos/server`。
- `packages/delos`、`packages/contract` import 任何 agent SDK。
- `packages/contract` import 其他 `@cyclades/*`。
- 套件內違反 `layers.md` 第 2 節的跨層 import，例如邏輯層 import 儲存層、控制層 import IO 層或 Drizzle、Drizzle 出現在儲存層以外。

### 3. contract

照 `execution-contract.md` 定義指令、事件、狀態、能力宣告與合法狀態轉換。另外定義這個里程碑需要的兩組連線訊息：

- **delos ↔ motu**：motu 註冊（機器名稱、能力宣告、可用的 repo 名稱清單）、delos 下指令、motu 回報事件。
- **delos ↔ client**：查詢、派工、傳話、回答需求決策、核准、停止、訂閱事件。

每則訊息都有 zod schema。連線另一端送來的訊息一律先驗證，驗證失敗就丟棄並記錄，不讓連線行程崩潰。只放型別、schema 與純函式，不 import 任何 SDK。

### 4. 連線與憑證

- **連線方式**：WebSocket，用 Bun 內建的 server 與 client。delos 預設只綁 `127.0.0.1`，位址與埠由設定檔決定，不寫死。
- **驗證**：連線後第一則訊息出示 token，不放在 URL 或 header 以外會被記錄的地方。驗證失敗、或幾秒內沒有出示就斷線。
- **token**：
  - 由 delos 的管理指令發給：`bun run delos -- token issue --role cli|motu --name <名稱> --out <路徑>`。token 寫到指定的檔案，權限 `0600`，不印在終端機。
  - delos 的資料庫只存 token 的雜湊，不存原文。
  - 角色 `cli`：本人的入口，能做 client 的所有操作。角色 `motu`：只能註冊機器、接收這台機器的指令、回報這台機器上的工作事件。
- **身分驗證在 delos**：判斷連線是誰、能做什麼，全部在 delos 服務裡。入口與 motu 只負責出示 token。

### 5. delos 服務

- **資料**：SQLite 加 Drizzle，照 `storage.md`：schema 寫在儲存層，migration 由 `drizzle-kit` 產生並納入 Git，啟動時用 migrator 套用。資料目錄由設定檔指定。表格至少有：token 雜湊、機器、工作、事件紀錄（每件工作依序號遞增）、待回答的需求決策與核准。
- **機器與 repo**：motu 註冊時回報 repo 名稱清單。派工時只接受已註冊機器上存在的 repo 名稱，repo 的實際路徑只存在 motu 的設定檔裡，delos 不知道也不接受路徑。
- **派工**：產生 `workId`，送 `start` 給 motu。只有一台機器時可以省略機器名稱。
- **需求決策與核准只能回答一次**：同一題第二次回答一律拒絕，並告訴回答的一方已經有人回答過。
  - client 用 `answerDecision`、`answerApproval` 回答；delos 在同一個 transaction 裡消耗 DecisionId 或 ApprovalId，成功後才對 motu 送契約的 `send` 或 `answerApproval`。work 在等需求決策時，client 的 `send` 回傳預期內的失敗，指示改用 `answerDecision`。契約本身不變，「只能回答一次」只存在 delos 與 client 之間（2026-11-28 回覆實作者的提問）。
- **事件推送**：client 訂閱時可以帶「從哪個序號之後」，delos 先補送漏掉的事件，再即時推送新事件。
- **motu 斷線與重連**：
  - 斷線期間，delos 記錄機器為離線，派到這台機器的新工作直接拒絕。
  - motu 重連並重新註冊時，回報它手上還在跑的工作。delos 紀錄中是執行中、但 motu 沒回報的工作，標記為 `failed`（原因：被中斷），不自動重跑（設計底線第 5 條）。
  - motu 端在斷線期間把還沒送出的事件留在記憶體，重連後補送。序號分兩種：motu 對每件 work 自己編 `motuSeq`，只用來去重（delos 依 `workId` 加 `motuSeq` 去重）；delos 寫入事件紀錄時另外給 `seq`，client 訂閱與補送只看 `seq`。delos 自己產生的事件（例如被中斷）只有 `seq`，不會跟 motu 的事件撞號。
  - register 帶兩份清單：還在跑的 work，以及有事件待補送的 work（附目前最大的 `motuSeq`）。motu 補送完送 `replayDone`，delos 收到後才判斷中斷；等待 `replayDone` 有逾時（設定值），逾時視同補送結束並記錄 log（2026-11-28 回覆實作者的提問）。motu 行程本身重啟時這些事件會遺失，這是已知限制，寫進報告。

### 6. motu

- **設定檔**（路徑由參數指定，附範例 `packages/motu/examples/motu.config.example.json`）：delos 位址、token 檔路徑、機器名稱、repo 清單（名稱對應本機路徑、是否信任）、額外環境變數、額外拒絕讀取路徑、shell 網路白名單、push 目的地、核准逾時（預設 30 分鐘）。
- **主動外連 delos**，斷線後自動重連（指數退避，有上限）。
- **工作目錄**：每件工作在 motu 資料目錄底下開一個 git worktree（`worktrees/<workId>`），branch 為 `cyclades/<workId>`，agent 只在這個 worktree 裡工作，不動使用者原本的工作目錄（2026-11-28 使用者決定）。拒絕寫入的 `.git` 路徑要同時涵蓋 worktree 指向的主 repo `.git`。
- **隔離基準**：照 `isolation-baseline.md` 第 2、3、5 節產生環境變數白名單、拒絕讀取清單與 repo 信任判斷，寫成純函式並有單元測試。
- **Claude adapter**（`packages/motu/src/io/adapters/claude/`，屬於 IO 層；每家 SDK 只能在自己的 provider 目錄）：照 `execution-contract.md` 與 `isolation-baseline.md`，行為與舊版相同：
  - 全量稽核（`PreToolUse` 送 `toolCall`）。
  - 需求決策用 `outputFormat` 的結束回合做法；停用 `AskUserQuestion`。
  - 動作核准優先用 `defer`，人回答後 resume。
  - 插話用 `streamInput`，回合結束後用 resume。
  - 停止用 `interrupt()`；用量從 `modelUsage` 送 `usage`。
  - Claude 的 session ID 只存在 adapter 裡，對外只用 `workId`。
  - adapter 以外的 motu 程式不能 import Claude SDK。
  - 工具照 `isolation-baseline.md` 第 7 節：`tools` 白名單、hook 再檢查並設 `onFailure: "block"`、啟動時比對實際工具清單、`dangerouslyDisableSandbox` 一律拒絕、`StructuredOutput` 不當成一般 `toolCall` 事件。
  - **實作前先實測兩件事**並寫進報告：設了 `tools` 白名單後 `outputFormat` 的結構化輸出是否仍可用；resume 同一個 session 時能不能換工具清單（用於執行中加入上網工具）。不能的話，停下來回報，不要自己改設計。
- **本里程碑不做推到其他 branch 與開 PR 的核准流程**（2026-11-28 回覆實作者）：agent 直接執行的 `git push` 一律拒絕，並告訴 agent 工作 branch 會在完成時由 motu 推送、其他需求請寫在結構化輸出交給使用者。`isolation-baseline.md` 第 6 節「推到其他 branch 要核准」留到之後的里程碑。
- **代為 push**：工作 branch 名稱固定為 `cyclades/<workId>`，嚴格驗證；用參數陣列執行 git，不經過 shell；用乾淨的 Git 設定，推到設定檔指定的目的地，不信任 repo 內的 remote 設定（照 `isolation-baseline.md` 第 6 節）。

### 6a. context 控管（2026-11-28 使用者同意）

- **`toolCall` 的 summary**：由 motu 邏輯層的純函式依固定規則產生，只放工具名稱與目標（檔案路徑，或指令的程式名稱與子指令，例如 `git commit`、`bun test`）。不放檔案內容、工具輸出與完整指令參數；長度上限 200 字。
- **`needsApproval`**：顯示完整指令，但先遮蔽秘密。遮蔽兩種一起用：常見格式（`Bearer`、`token=`、`password=`、`sk-`、`ghp_`、`AKIA`、PEM 私鑰、URL 帳密等），以及機器設定檔額外傳給 agent 的環境變數的實際值。遮蔽是邏輯層的純函式，有正向與負向單元測試。
- **shell 指令的核准判斷**：照 `isolation-baseline.md` 第 7 節的策略，寫成邏輯層的純函式：先還原引號與反斜線、拆開管線與串接，再找出對外或不可逆的指令。有單元測試，涵蓋 `g"i"t push`、`/usr/bin/git push`、`bash -c` 包裝等寫法。
- **上網工具**：`cyc start --web` 才放進白名單；agent 執行中可以在結構化輸出提出「需要上網」，motu 轉成類別為能力要求的 `needsApproval`，同意後帶著上網工具 resume（依上面的實測結果）。
- **被 Git 追蹤的 `.env`**：建好 worktree 後掃描，把實際路徑加進拒絕讀取清單。
- **長度與字元**：核准、提問與完成摘要上限約 4 KB，去掉控制字元與 ANSI escape 序列。
- **agent 寫的文字**（提問、核准理由、完成摘要）：設長度上限並遮蔽秘密後才送給 delos。
- **adapter 注入的 system prompt**：只放回合結束時的結構化輸出格式（需求決策怎麼問），以及機器脈絡（機器名稱、工作目錄、工作 branch）。不放其他機器的資訊與任何憑證位置。prompt 全文寫進報告供 review。
- **停用 subagent**：第一版不提供 Claude 的 `Agent` 工具，等驗證 hook 對 subagent 也生效後再開。
- **context window**：維持各家自己的 compaction；每件工作一定要設 `maxTurns` 與 `maxBudgetUsd`。
- **為 kybernetes 預留接口**（2026-11-28 使用者同意，kybernetes 本身不在本里程碑）：
  - 派工時帶一份工作設定（機器、agent、tool 組合、上限）。本里程碑由 `cyc start` 的參數或預設值填寫，例如 `--web` 把上網工具放進白名單；之後改由 kybernetes 填寫。
  - 執行中 agent 提出的能力要求（例如要上網）走一般的核准流程，但事件標明類別：能力要求或不可逆動作。本里程碑一律由使用者回答；之後 kybernetes 只能依政策回答能力要求。
- **motu 本機稽核紀錄**（2026-11-28 使用者決定）：motu 在自己的資料目錄下，為每件工作保留一份 JSONL 稽核檔，權限 `0600`。每次工具呼叫記錄時間、工具名稱、遮蔽秘密後的參數（長字串截斷，但每行仍是合法 JSON）、放行或擋下的判斷與理由，以及工作啟動時實際生效的工具清單。這份紀錄只留在本機，不送到 delos；保存期限與 delos 的事件紀錄相同（結束後 30 天）。

### 7. CLI 入口（`apps/cli`）

設定檔指定 delos 位址與 token 檔路徑。只依賴 `@cyclades/delos/client` 與 `@cyclades/contract` 的型別。

| 指令 | 行為 |
|---|---|
| `cyc machines` | 列出機器、是否在線、可用的 repo |
| `cyc works` | 列出工作與狀態，等你回答的工作要標出來 |
| `cyc start --repo <名稱> [--machine <名稱>] [--max-turns N] [--max-budget-usd X] "<prompt>"` | 派工，印出 `workId` |
| `cyc show <workId>` | 印出這件工作的事件紀錄 |
| `cyc watch [<workId>]` | 持續顯示事件；遇到需求決策與核准時，在終端機互動回答 |
| `cyc send <workId> "<文字>"` | 傳話 |
| `cyc stop <workId>` | 停止 |

- 回答需求決策與核准只在 `cyc watch` 的互動模式裡做，而且只在 stdin 是 TTY 時才提供。AI agent 透過 CLI 操作時能不能核准，是 `open-questions.md` 的待決事項，這個里程碑不處理。
- 事件裡來自 agent 的文字（摘要、提問、核准理由）是不可信內容，顯示前去掉控制字元，並標明來源。

### 8. 測試

- 用假的 Claude SDK，不呼叫真的 Claude。
- 整合測試：在同一個測試裡啟動 delos 服務（暫存資料目錄、隨機埠）、motu 與 client，走真的 WebSocket，涵蓋：
  - 派工、需求決策、核准、完成、push 到本機 bare repo 的完整流程。
  - 錯誤的 token、角色越權（`motu` token 嘗試派工）、未驗證就送指令。
  - 同一題回答兩次。
  - motu 斷線重連後補送事件，以及重連時沒回報的工作被標記為中斷。
  - 不合法的訊息不會讓 delos 或 motu 崩潰。
- 隔離基準與 branch 名稱驗證的單元測試。
- 第 2 節的依賴方向測試。
- `bun check`、`bunx biome check`、`bun test` 都要通過。

### 9. 手動驗收（交給使用者）

報告裡寫出一份從零開始的步驟：發 token、建 demo repo 與本機 bare repo、啟動 delos 與 motu、用 `cyc` 派工並回答。實作者用本機已登入的 Claude Code，對暫存的 demo repo 跑一次完整流程，預算上限 1 美元，費用記在報告裡（2026-11-28 使用者同意）。

## 不做

- Telegram 入口（里程碑 2）、對話 agent、Orca 入口。
- 多台實體機器的部署、TLS、跨網路連線。這個里程碑只在本機 `127.0.0.1` 跑。
- Codex、Gemini adapter。
- durable 層：delos 重啟後，進行中的工作照「被中斷」處理。
- 發布到 npm。

## 限制

- 不要讀取、印出或修改使用者的 `~/.config/cyclades/` 與任何 token；測試一律用暫存目錄。
- 不要連任何遠端服務；push 只推本機 bare repo。
- 不要 commit 或 push。
- 偏離本計畫或任何 decision 時，先停下來回報，不要自行決定。

## 交付

- 程式與測試。
- 驗證報告 `docs/reports/m1-core-cli.md`：完成項目、設計決策、實際執行的測試、沒有測試的項目、已知風險、手動驗收步驟。
- README 更新成新的啟動方式。
