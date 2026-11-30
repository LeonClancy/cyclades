# 每台機器的隔離基準

狀態：accepted，2026-11-27。

## 背景

核心思想第 5、6 條要求內容與憑證留在原地。前期查證顯示，各家在預設設定下都做不到：sandbox 只包 shell，子程序繼承環境變數，家目錄可讀，repo 內會執行的設定可能在信任前就生效。這份決策定出 motu 啟動 agent 時一律套用的基準。內容依 2026-11-27 與使用者逐題確認的六個選擇。

原則：**先把能給的東西限制住，需要時再一項一項放寬**，放寬的設定寫在每台機器自己的設定檔，不寫在 repo 裡。

## 決定

### 1. 隔離邊界：各家內建 sandbox 加補強

- 第一版用 Claude、Codex、Gemini 各自的 sandbox，再由 motu 補上第 2 到 5 節的設定。
- 能力宣告加一個「隔離方式」欄位，第一版只有一種值：`builtin-sandbox`。之後某台機器改用容器時，只要多一種值，不用改契約。
- 已知縫隙：Claude 的 Read、WebFetch、MCP 與 Codex 的 MCP 不在 sandbox 內，所以第 3 節的讀取限制要同時設在權限規則與 sandbox 兩層。

### 2. 環境變數：白名單

- 預設只傳：`PATH`、`HOME`、`USER`、`SHELL`、`LANG`、`TERM`、`TMPDIR`。
- 每台機器的設定檔可以列出要額外傳的變數，例如某個專案需要的 `DATABASE_URL`。repo 不能自己要求更多變數。
- motu 連 delos 的 token 不放在環境變數，存在 motu 自己的設定目錄，由第 3 節擋住。
- 各家的實作方式：
  - Claude（TS SDK）：用 `env` 只傳白名單（TS 的 `env` 會整個取代環境），再加 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`。
  - Codex：`shell_environment_policy` 設成只傳白名單，並關掉 `ignore_default_excludes`。
  - Gemini：agent 執行的指令原樣繼承 agy 拿到的環境變數，不過濾 `TOKEN` 類名稱（2026-11-27 spike 確認）。motu 啟動 `agy acp` 時只傳白名單，實測有效。

### 3. 讀取限制：固定拒絕清單，目標是只開放工作目錄

第一版三家一律擋下列路徑，權限的拒絕規則與 sandbox 讀取限制兩層都設：

| 類別 | 路徑 |
|---|---|
| SSH 與 git 憑證 | `~/.ssh`、`~/.git-credentials`、`~/.netrc`、`~/.config/gh` |
| 雲端與容器憑證 | `~/.aws`、`~/.config/gcloud`、`~/.kube`、`~/.docker/config.json` |
| 各家 agent 的登入檔 | `~/.claude` 內的憑證、`~/.claude.json`、`~/.codex/auth.json`、`~/.gemini` 內的憑證 |
| Cyclades 自己 | motu 的設定目錄 |
| 專案機密 | 所有 `.env`、`.env.*` |

- 每台機器的設定檔可以再補路徑。
- agent 程式本身要讀得到自己的登入檔才能登入；擋的是 agent 執行的指令與讀檔工具。各家怎麼做到這個區分，要在 adapter 實作時逐一確認。
- **目標**：改成只開放這件工作的 repo、系統目錄與暫存目錄，其他一律看不到（Gemini 的 sandbox 預設已接近這個狀態）。Claude 與 Codex 的 sandbox 能不能這樣設定，列入 adapter 的 spike 驗證，可行就升級。

### 4. 網路

| 層 | 預設 | 公司機器可改成 |
|---|---|---|
| shell（sandbox 管的指令連線） | 白名單：常用套件來源（npm、PyPI、Packagist、crates.io 等）與 git 主機 | 同左 |
| agent 的網頁工具（WebFetch、web search、`read_url`） | 開放 | 白名單，只能連列出來的網域 |

- 實際白名單在實作時依常用工具調整。
- 公司機器是否要改，依公司規定決定（見 `open-questions.md` 的公司機器項目）。

### 5. repo 信任：白名單

| repo 內的檔案 | 預設 | 列在機器設定檔白名單裡的 repo |
|---|---|---|
| 會執行的設定：hooks、MCP 設定、環境變數覆寫（`.claude/settings.json`、`.mcp.json`、`.codex/config.toml`、`.agents/hooks.json`、`.agents/mcp_config.json` 等） | **不載入** | 載入 |
| 純文字指令：AGENTS.md、CLAUDE.md、GEMINI.md、`.agents/rules/`、skills | 讀，但當成不可信內容 | 讀 |

- Claude：`settingSources` 不含 `project`；白名單內的 repo 才加回。
- Codex：專案維持未信任，專案層 config、hooks、rules 不生效。
- Gemini：**未信任資料夾的 `.agents/hooks.json` 與 `.agents/mcp_config.json` 會直接執行**，`--include-default-customizations=false` 擋不住（2026-11-27 實測確認）。對策（2026-11-27 與使用者確認）：由 motu 在派發時用程式掃描，不交給派發的 agent 判斷：
  - 派發前：repo 不在信任白名單時，只要有 `.agents/hooks.json`、`.agents/mcp_config.json` 或 `.agents/plugins/`，就拒絕啟動 Gemini，並把原因回報給派發的一方，由它改派其他 agent。
  - 每回合結束後：重新掃描；發現新出現的上述設定（agent 自己寫入），停止工作並送出 `failed`，不再 resume。
  - 派發的 agent 可以參考掃描結果，但安全判斷以 motu 的掃描為準，因為派發的 agent 本身也會讀到 repo 內容，可能被 prompt injection 影響。
- Gemini 一律加 `--sandbox`，才會擋 `~/.ssh` 與網路；工作目錄內的 `.env` 在 sandbox 裡仍讀得到，由 motu 的政策另外擋。

### 6. git push：由 motu 代為執行

- agent 只在本機 commit，碰不到任何 push 憑證（第 2、3 節已擋）。
- push 由 motu 用自己保管的憑證執行：
  - 推到這件工作的專屬 branch（例如 `cyclades/<workId>`）：自動放行。用途是 handoff 與開 PR 前的準備，新 branch 不影響任何人，也容易撤回。
  - 推到其他 branch、開 PR、merge：送出 `needsApproval`，由人核准。
- motu 執行 push 前要檢查 branch 名稱，只接受符合工作 branch 規則的名稱，不把 agent 提供的字串直接放進 shell。
- push 的目的地由 motu 的設定指定，不信任 repo 內的 `origin`、`pushurl`、`insteadOf` 等設定；push 時用乾淨的 Git 設定（停用 system／global config、hooks、credential helper、fsmonitor、ext protocol），只從 repo 取工作 branch 的 commit 與 objects。
- agent 不能寫 `.git/config`、`.git/config.worktree`、`.git/hooks`、`.git/info`、`.git/objects/info`，權限規則與 sandbox 兩層都擋；`git add`、`git commit` 照常可用。
- 因為停用 credential helper，HTTPS push 沒有憑證來源。推到 GitHub 時，motu 用每個 repo 設定的 SSH deploy key 與 known_hosts（放在 motu 的私人設定目錄，agent 讀不到），只在連 GitHub 的那一步允許 `ssh` protocol；合併只做 fast-forward（2026-11-30，見 [self-update.md](self-update.md) 第 2、3 節）。

### 7. 工具：白名單、核准策略與流出內容（2026-11-28 補充）

依據各家 SDK 行為查證與 2026-11-28 工具設計調查，與使用者逐題確認。

- **執行工作的 agent 使用各家內建工具**；自製的跨廠家工具統一放在獨立 repo（`cyclades-tools`），以獨立行程的 MCP server 掛載給 SDK，工具所需的外部憑證（例如社群平台 cookie、API key）留在工具箱行程內，不進入 agent 環境。需求決策用回合結束的結構化輸出，核准用 hook，push 由 motu 代為執行。自訂控制面工具只留給之後的對話與 kybernetes 角色，且工具清單不放核准工具，delos 也依 token 角色拒絕。
- **工具用白名單開放**：Claude 用 `tools` 選項明確列出，預設 `Read`、`Edit`、`Write`、`Glob`、`Grep`、`Bash`（2026-11-28 實測 SDK 0.3.332 不會提供明確傳入的 `TodoWrite`，先從預設移除）。有設結構化輸出時，SDK 會多提供 `StructuredOutput`，啟動比對時只允許多出這一個。SDK 改版新增的工具預設不開。`PreToolUse` hook 再檢查一次，不在白名單上的工具一律拒絕；hook 設 `onFailure: "block"`，hook 出錯時不放行。工作啟動時比對 SDK 回報的實際工具清單，跟白名單不一致就不啟動，回報 `failed`。
- **上網工具**（`WebFetch`、`WebSearch`）預設不放進白名單，任務需要時才放：派工時明確指定（之後由 kybernetes 判斷），或 agent 執行中提出能力要求、經同意後加入。機器設定檔可以整台或針對單一 repo 關掉。
- **工具開關只寫在每台機器的設定檔**，可針對單一 repo 調整；repo 自己不能放寬。
- **shell 指令的核准策略：sandbox 為主**。在隔離範圍內預設自動執行；只有對外或不可逆的指令要核准，例如推到工作 branch 以外、`gh`、`ssh`、`scp`、`curl`、`wget`、`docker`、雲端 CLI、`sudo`、刪除工作目錄以外的路徑。判斷前先還原引號與反斜線；含 `eval`、命令替換等無法靜態判斷的寫法且涉及上述指令時，一律要核准。`dangerouslyDisableSandbox` 一律拒絕。真正的防線是 kernel 層的 sandbox、環境變數白名單、拒絕讀取清單與代為 push，指令判斷只用來找出對外與不可逆的動作。
- **被 Git 追蹤的 `.env`**：motu 建好 worktree 後掃描被追蹤的 `.env`、`.env.*`（範例檔除外），把實際路徑加進拒絕讀取清單。
- **流到 delos 的內容**：`toolCall` 只放工具名稱與目標，上限 200 字；核准、提問與完成摘要遮蔽秘密、去掉控制字元與 ANSI escape 序列後上限約 4 KB。遮蔽兩種一起用：常見格式（`Bearer`、`sk-`、`ghp_`、`AKIA`、PEM 私鑰、URL 帳密等），以及機器設定檔額外傳給 agent 的環境變數的實際值。
- **motu 本機稽核紀錄**：每次工具呼叫的完整判斷留在本機，不送 delos（見 `docs/plans/m1-core-cli.md` 第 6a 節）。
- **能力宣告只放中立的欄位**（例如是否允許上網），各家的工具名稱不進入契約，只記在 motu 本機的稽核紀錄。

## 理由

- 白名單漏掉的後果是「指令失敗，補一行設定」；黑名單漏掉的後果是「機密外洩」。前者容易發現、容易修。
- 放寬的設定一律放在機器設定檔，陌生 repo 沒辦法自己替自己放寬權限，對應研究報告中「repo 設定檔在信任前生效」那一類漏洞。
- 憑證完全不進 agent 的範圍，branch 名稱注入偷 token 這類攻擊就沒有東西可偷。
- 網頁工具開放是為了讓 agent 能查文件；憑證已被擋，剩下的風險是程式碼外洩，個人專案可以接受，公司機器可以收緊。

## 被否決的選項

- **一律用容器**：隔離最完整，但第一版要處理登入憑證進容器、映像檔與 repo 掛載，工作量大很多。保留為之後的隔離方式。
- **環境變數黑名單**：名字不像機密的機密會漏掉，例如帶密碼的 `DATABASE_URL`。
- **照各家預設的讀取範圍**：Claude 與 Codex 都讀得到憑證。
- **網路全開**：agent 同時具備讀私人資料、接觸不可信內容、往外送資料三種能力。
- **repo 設定全部照載**：就是研究報告列出的 CVE 情境。
- **repo 指令檔也不讀**：agent 不知道專案規則，公司 repo 的 AGENTS.md 會失效。
- **給 agent 受限的 GitHub token**：token 沒辦法限制只能推到某個 branch，被偷走就能推到任何 branch。
- **每次 push 都問人**：handoff 與開 PR 前都要等人，「出門前丟一句話」會被卡住。

## 之後要驗證

- Claude 與 Codex 的 sandbox 能否只開放工作目錄。
- 各家如何讓 agent 程式本身讀得到登入檔、但工具與指令讀不到。
- `agy acp` 啟動時只傳白名單環境變數後，agent 執行的指令實際看到什麼。
- Gemini 未信任資料夾的 `.agents/hooks.json`、`.agents/mcp_config.json` 會不會生效。
