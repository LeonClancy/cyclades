# 開發計畫：自我更新（從 Telegram 開發、review、合併並部署 Cyclades）

狀態：計畫第 2 版，使用者同意設計（2026-11-30）。第 1 版經 agy review，修正項目已併入。

## 目標與驗收情境

本人在 Telegram 私訊跟 archon 說一句話，就能完成「開發 → 另一家 agent review → 合併到 GitHub `main` → 部署到 VM」；新版本壞掉時自動回到上一版。自主模式關閉時，同一條路改成每一步等本人按按鈕。決策見 [decisions/self-update.md](../decisions/self-update.md)。

驗收情境（在 Hangar 的 `cyclades` VM 上執行）：

1. **派工推到 GitHub**：私訊 `/work cyclades <prompt>` 或請 archon 派工。worktree 從 GitHub 最新的 `main` 開出；完成訊息顯示工作 branch、commit 與 motu 算出的 diff 統計；GitHub 上看得到 `cyclades/<workId>`。
2. **按鈕合併**：自主模式關閉時，完成訊息帶「合併到 main」按鈕；按下後 GitHub `main` 前進到該 commit。按舊訊息的按鈕（commit 已經不是最新）被拒絕。
3. **不能 fast-forward**：先在 GitHub 合併另一個 commit，再按合併，收到「`main` 已前進」。對工作 `send`「rebase 到最新的 main」後重新完成，再合併成功。
4. **按鈕部署**：私訊 `/deploy`，看到上線 commit、目標 commit、中間的 commit 標題與進行中的工作；按「部署」後四個服務重啟，Telegram 入口重新連上後收到「已部署 `<short sha>`」。
5. **自主交付**：`/autonomy cyclades on` 後，跟 archon 說「幫 cyclades 加上 X，好了就部署」。依序收到：開發完成、review 結論、合併、部署結果，中間不用按任何按鈕。
6. **review 退回**：review 結論是 `changes` 時，意見自動送回開發工作；第 3 輪仍是 `changes` 時停下並通知本人，不合併。
7. **總開關**：交付進行到 review 時 `/autonomy cyclades off`，review `approve` 之後停在合併前，改成出現合併按鈕。
8. **回滾**：在 VM 的 root shell 用手動參數部署一個 delos 啟動就失敗的測試 commit（不在 `main` 上），腳本自動回滾，回滾後的舊版本送出「部署失敗，已回滾，失敗步驟：health check」。
9. **部署前就失敗**：讓 `git fetch` 失敗（例如暫時改壞 known_hosts），motu 回報失敗、delos 解除「部署中」，可以正常派工。
10. **權限**：自主模式關閉時要求 archon 合併或部署、群組成員按按鈕、在 Telegram 打字要求合併，一律被拒絕；自主模式開啟時 archon 想合併一個沒有 review `approve` 的 commit，也被 delos 拒絕。

## 實作前必讀

- `AGENTS.md`、`.agents/skills/cyclades-architecture/SKILL.md`、`.agents/skills/cyclades-implementation/SKILL.md`（實作照 `cyclades-implementation` skill）。
- `docs/decisions/self-update.md`、`docs/decisions/isolation-baseline.md`（第 3、6、7 節）、`docs/decisions/execution-contract.md`、`docs/decisions/protocol.md`（第 5 點）、`docs/decisions/entry.md`（第 1.3、1.4、2.4 節）、`docs/decisions/layers.md`。
- 現有程式：`packages/motu/src/io/git.ts`、`packages/motu/src/io/delos.ts`、`packages/motu/src/io/archon-mcp.ts`、`packages/motu/src/control/motu.ts`、`packages/delos/src/control/delos.ts`（`report`、`archonCall`、聊天的 pending 補送）、`packages/delos/src/logic/routing.ts`。

## 分五步實作

| 步驟 | 範圍 | 完成條件 |
|---|---|---|
| 0. VM 與 GitHub 設定（本人手動） | 第 1 節 | deploy key、ruleset、known_hosts 就緒；sandbox 內跑完三項檢查的結果記錄下來 |
| 1. 從 GitHub 開 worktree、推到 GitHub | 第 2 節 | 驗收情境 1；三項檢查通過 |
| 2. 按鈕合併 | 第 3 節 | 驗收情境 2、3；三項檢查通過 |
| 3. 部署與回滾 | 第 4 節 | 驗收情境 4、8、9；三項檢查與部署腳本測試通過 |
| 4. review 工作、交付與自主模式 | 第 5 節 | 驗收情境 5、6、7、10；三項檢查通過 |

每一步都在前一步 review 通過後才開始。第 1 步完成後，第 2 到 4 步可以從 Telegram 派工開發；第 3 步完成後，之後的步驟可以用按鈕自己部署自己。

## 範圍

### 1. VM 與 GitHub 設定（第 0 步）

| 項目 | 內容 |
|---|---|
| deploy key | 在 VM 上產生 ed25519 key，放在 `/srv/cyclades/private/`（`0600`，路徑只含 `[A-Za-z0-9._/-]`），公鑰加到 GitHub repo 的 deploy keys 並允許寫入 |
| known_hosts | 用 GitHub 公告的 host key 建立 `/srv/cyclades/private/github_known_hosts`，不直接信任 `ssh-keyscan` 的結果 |
| GitHub ruleset | `main` 禁止 force push 與刪除 |
| motu 設定 | `repos.cyclades` 改用第 2 節的 `remote`；第 3 步補 `deploy`，第 4 步補 `autonomous` |
| sandbox 驗證 | 派一件只跑 `bun install --frozen-lockfile && bun check && bunx biome check && bun test` 的工作，三家各一次。不通過時先回報，不在這個計畫裡放寬隔離基準 |

### 2. 從 GitHub 開 worktree、推到 GitHub（第 1 步）

**contract**（可依賴：無）

| 變更 | 內容 | 相容性 |
|---|---|---|
| `OidSchema` | 從 `motu/src/io/git.ts` 搬到 contract，接受 40 或 64 碼 hex | 純搬移 |
| `completed.output` | 加 `diffStat?: { files, insertions, deletions }`（非負整數） | 選填，舊事件照常解析 |

**motu**（可依賴：`contract`）

| 層 | 檔案 | 職責 |
|---|---|---|
| io | `src/io/config.ts`（擴充） | repo 設定加 `remote?: { url, baseBranch, sshKeyFile, knownHostsFile }`。`url` 只接受 `git@<host>:<owner>/<repo>.git`；兩個檔案路徑必須是絕對路徑且只含 `[A-Za-z0-9._/-]`，經 `realpath` 後加進拒絕讀取清單。有 `remote` 時 `pushDestination` 改為選填，兩者至少要有一個 |
| logic | `src/logic/git-remote.ts`（新增） | 純函式：從 `remote` 設定產生 `GIT_SSH_COMMAND` 字串（`ssh -F /dev/null -i <key> -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<file>`，路徑字元已由 config 限制）；解析 `git diff --shortstat` 的輸出。branch 名稱驗證沿用 `src/logic/shell.ts` 的 `validWorkBranch` |
| control | `src/control/ports.ts`（擴充） | `Repo` 加 `remote?`；`MotuPorts` 加 `refreshBase(repo, signal)`，回傳 `{ ok: true, base } \| { ok: false, reason: "network" \| "rejected" }` |
| control | `src/control/motu.ts`（擴充） | 開工作前呼叫 `refreshBase`，失敗時回報 `failed`（工作尚未開始，沒有副作用）。對已完成的工作 `send` 前也呼叫；失敗時照常送出（沿用舊的 base ref），只在本機稽核紀錄寫一筆警告，不改工作狀態、不新增事件（base 過期最壞只會讓合併回報 `notFastForward`）。`Worktree` 加選填的 `baseRef`，由 `prepareWorktree` 填入 |
| io | `src/io/git.ts`（擴充） | `refreshBase`：用乾淨 git 設定，只在這一步允許 `ssh` protocol，抓 `baseBranch` 到 `refs/cyclades/base/<baseBranch>`，不動 repo 的工作目錄與使用者的 branch。`prepareWorktree` 在有 `remote` 時以這個 ref 為 base。`pushWorktree` 有 `remote` 時：本機 fetch 到暫存 bare repo 維持只允許 `file`，推到 GitHub 那一步才允許 `ssh`；回傳以目前 base ref 計算的 `diffStat`。連 GitHub 的指令 timeout 120 秒，失敗時保留遮蔽後的 stderr 寫進本機稽核紀錄，不送 delos |
| main | `src/main.ts`（擴充） | 把 `logic/git-remote.ts` 的函式注入 `io/git.ts`（IO 層不能 import 邏輯層，見 `layers.md`） |
| io | 各家 adapter `session.ts`（擴充） | 組工作提示、印出 Work branch 的地方，有 `baseRef` 時多印一行最新 base ref |

- `refs/cyclades/base/*` 只由 motu 寫入；agent 的 sandbox 寫入範圍不變，只能讀這個 ref。
- Telegram（`apps/telegram/src/logic/messages.ts`）：完成訊息有 commit 時顯示短 commit，有 `diffStat` 時顯示檔案數與增減行數。
- 公開 API 不變。

### 3. 按鈕合併（第 2 步）

**contract**

| 變更 | 內容 | 相容性 |
|---|---|---|
| `MachineSchema` | 加 `repoFeatures: Record<RepoName, { merge: boolean; deploy: boolean; autonomous: boolean }>`，預設 `{}` | delos `machines` 表加 JSON 欄位，migration 預設 `{}`；舊 motu 不帶時視為全部 `false` |
| `register` | 加選填的 `repoFeatures` | 同上 |
| client 指令 | `merge`：`{ workId, commit }` | 新增 |
| delos 到 motu | `exec.merge`（notification）：`{ mergeId, workId, branch, commit }` | 新增。delos 只對 `repoFeatures[repo].merge` 為 `true` 的 motu 送出，舊 motu 收不到 |
| motu 到 delos | `motu.mergeReport`（request）：`{ mergeId, result: "merged" \| "notFastForward" \| "commitMismatch" \| "pushFailed" }` | 新增。不走 `motu.report`，因為它只接受執行層事件並會轉換工作狀態 |
| 推給入口的事件 | `merge.update`：`{ mergeId, workId, commit, state, reason? }` | 新增 |

**delos**（可依賴：`contract`）

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/routing.ts`（擴充） | `merge` 允許 `cli`、`telegram`、`admin`；`archon` 的權限在第 5 節加上 |
| logic | `src/logic/merge.ts`（新增） | 純函式：能不能合併（工作是 `completed`；`commit` 等於工作最新一次 `completed` 的 commit；repo 開了 `merge`；同一件工作沒有進行中或已成功的合併） |
| store | `src/store/schema.ts`、`store.ts`（擴充） | `merges` 表：`id`、`workId`、`commit`、`state`（`requested`／`merged`／`failed`）、`reason`、`notifiedAt`、時間戳；`machines` 加 `repo_features`；drizzle-kit 產生 migration |
| control | `src/control/delos.ts`（擴充） | 收到 `merge` 時記錄並送 `exec.merge`；收到 `motu.mergeReport` 時更新並推送；motu 斷線時把該機器 `requested` 的合併標成 `failed`（`interrupted`），本人可以重按；結果持久保存，比照聊天的 pending 補送，入口重新訂閱後才標記 `notifiedAt` |
| io | `src/io/server.ts`、`src/io/client.ts`（擴充） | 新 method 的收發與 zod 驗證；`DelosClient` 加 `merge(workId, commit)` 與 `merge.update` 事件 |

**motu**

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/merge.ts`（新增） | 純函式：依 GitHub 上工作 branch 的 tip、收到的 commit 與 ancestor 檢查結果，決定要推還是回報哪種失敗 |
| control | `src/control/motu.ts`、`ports.ts`（擴充） | 處理 `exec.merge`，`MotuPorts` 加 `fastForwardBase`；不依賴記憶體裡的 `works`，motu 重啟後照樣能合併 |
| io | `src/io/git.ts`（擴充） | `fastForwardBase`：抓 `baseBranch` 與工作 branch，檢查 `merge-base --is-ancestor`，以不帶 force 的 `push <commit>:refs/heads/<baseBranch>` 推送 |
| io | `src/io/delos.ts`（擴充） | 解析 `exec.merge`；送 `motu.mergeReport` |

**入口**

| 入口 | 檔案 | 內容 |
|---|---|---|
| Telegram | `src/logic/messages.ts`、`src/logic/callback.ts`、`src/control/telegram.ts` | `completed` 訊息在 repo 開了 `merge` 時加「合併到 main」按鈕，只出現在本人私訊；`callback_data` 的短代碼對應 `workId` 與 `commit`；合併結果訊息。不接受打字合併 |
| `cyc` | `src/io/options.ts`、`src/control/cyc.ts` | `cyc merge <work>`，TTY 互動模式下確認 |
| Web Admin | 工作詳細頁 | 合併按鈕 |

### 4. 部署與回滾（第 3 步）

部署是 delos 裡的一筆記錄，不是 Work。狀態：`preparing` → `ready` → `deploying` → `succeeded`／`rolledBack`／`failed`；`ready` 可以 `cancelled`；同一台機器同時只能有一筆未結束的部署，新的 `deployPrepare` 會取消舊的 `ready`，遇到 `deploying` 則拒絕。

**contract**

| 變更 | 內容 |
|---|---|
| ID | `DeploymentIdSchema`（uuid brand） |
| client 指令 | `deployPrepare`：`{ machine, repo }`；`deployConfirm`：`{ deploymentId }`（部署 `prepared` 時鎖定的目標 commit，不重抓）；`deployCancel`：`{ deploymentId }`；`deployReset`：`{ deploymentId }`（本人手動解除卡住的部署） |
| delos 到 motu | `exec.deployPrepare`、`exec.deploy`（notification），帶 `deploymentId`；`exec.deploy` 另帶目標 commit |
| motu 到 delos | `motu.deployReport`（request）：`{ deploymentId, event }`；`event` 是 `prepared`（上線 commit、目標 commit、commit 標題最多 20 則、進行中工作 ID）、`started`、`finished`（`succeeded`／`rolledBack`／`failed` 與失敗步驟名稱） |
| 推給入口的事件 | `deploy.update` |

**delos**

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/deploy.ts`（新增） | 部署狀態轉換 |
| logic | `src/logic/routing.ts`（擴充） | 部署指令只允許 `cli`、`telegram`、`admin`（`archon` 在第 5 節加上）；機器有 `deploying` 時拒絕 `start` 與對已完成工作的 `send` |
| store | `schema.ts`、`store.ts`（擴充） | `deployments` 表（含 `notifiedAt`）與 migration；`confirmDeployment` 在同一個 transaction 內檢查沒有進行中的工作並把 `ready` 改成 `deploying` |
| control | `src/control/delos.ts`（擴充） | 串起 prepare、confirm、report；結果持久保存並在入口重新訂閱後補送 |
| io | `src/io/server.ts`、`src/io/client.ts`（擴充） | 新 method；`DelosClient` 加 `deployPrepare`、`deployConfirm`、`deployCancel`、`deployReset` 與 `deploy.update` 事件 |

**motu**

| 層 | 檔案 | 職責 |
|---|---|---|
| io | `src/io/config.ts`（擴充） | repo 設定加 `deploy?: { livePath, unit, stateDir }`；`unit` 只接受 `^[a-z0-9-]+\.service$` |
| control | `src/control/ports.ts`、`motu.ts`（擴充） | `MotuPorts` 加 `readLive`、`requestDeploy`、`readDeployResult`、`markDeployReported`。處理兩個 `exec.deploy*`；`requestDeploy` 之後每 5 秒檢查結果檔，直到出現（停服務前就失敗）或 motu 被停止；啟動並連上 delos 後，若有未回報的結果檔，送出 `finished` 再標記 |
| io | `src/io/deploy.ts`（新增） | 讀 `livePath` 的 HEAD 與 commit 標題；把請求檔原子寫入 `stateDir/request.json`；以固定參數陣列執行 `sudo -n systemctl start --no-block <unit>`；用 zod 讀結果檔 |

**部署腳本**（repo 新增 `deploy/` 目錄，不是套件）

| 檔案 | 內容 |
|---|---|
| `deploy/cyclades-deploy.sh` | bash，`set -euo pipefail`；所有路徑由環境變數傳入，方便測試 |
| `deploy/cyclades-deploy.service` | `Type=oneshot`，以 root 執行；`Environment=` 指定 `BOT_TOKEN_FILE`（Telegram 入口設定檔裡的 token 檔）與 `FALLBACK_CHAT_ID`（本人的私訊 chat ID）；git 與 bun 步驟用 `runuser -u ubuntu` 執行 |
| `deploy/README.md` | 手動安裝與更新部署器的步驟；部署器不會隨部署自動更新 |

腳本流程：

1. `flock /run/cyclades-deploy.lock`；用 `jq` 讀請求檔，驗證 `deploymentId` 是 uuid、commit 是 40 或 64 碼 hex。之後任何一步失敗都寫結果檔（`failed` 與步驟名稱）；請求檔本身不合法時，結果檔只寫失敗、不帶 ID。
2. `git fetch origin main`，確認目標是 `origin/main` 的祖先或就是它。只有命令列參數 `--allow-non-main` 能跳過，請求檔不能。
3. 記下目前的 commit 與四個 unit 的 `NRestarts`；依序停止 telegram、web、motu、delos。
4. 用 `cp -a` 複製 `data/delos`、`data/telegram` 到 `/srv/cyclades/backups/<時間>-<舊 commit>/`，只保留最近 5 份。
5. `git checkout --detach <目標>`、`bun install --frozen-lockfile`；`systemctl reset-failed` 後依序啟動四個服務（delos 啟動時套用 migration）。
6. health check：90 秒內四個 unit 都是 `active`；接下來 30 秒的觀察期間 `MainPID` 不變、`NRestarts` 沒有增加；以 `ubuntu` 執行 `cyc machines --json`（`cyc` 沒有 `--json` 時在這一步新增），確認這台機器的名稱在線上。
7. 成功：寫入結果檔 `succeeded`。
8. 失敗：停止服務；刪除 `data/delos`、`data/telegram` 後從備份 `cp -a` 還原（連同 `-wal`、`-shm`），`chown -R ubuntu:ubuntu`；切回舊 commit，`bun install --frozen-lockfile --offline`；啟動並再做一次 health check。成功時寫入 `rolledBack` 與失敗步驟。
9. 回滾也失敗：寫入 `failed`。驗證 `FALLBACK_CHAT_ID` 符合 `^-?[0-9]+$`，用 `jq -n` 組 body，以 `curl --silent --config -` 從 stdin 傳入含 token 的 URL，bot token 不出現在行程參數與 journal。
10. log 只留在 journal，不送 delos（核心思想第 5 條）。

**入口**

- Telegram：`/deploy [repo]`，只限本人私訊；顯示 `prepared` 的內容與「部署」「取消」按鈕，有進行中的工作時不顯示「部署」；`/deploy reset` 解除卡住的部署。
- `cyc deploy <machine> <repo>`：TTY 互動模式下確認。
- Web Admin：機器頁加部署區塊。

### 5. review 工作、交付與自主模式（第 4 步）

**交付（delivery）**：delos 裡的一筆記錄，由 archon 或本人發起，由 delos 的狀態機推進：

```
developing ─開發工作 completed─▶ reviewing ─approve─▶ merging ─merged─▶ deploying ─▶ delivered
     ▲                              │                    │
     └──── changes 且未滿 3 輪 ──────┘                    └─ 自主模式關閉 ─▶ awaitingOwner（出現按鈕）
                                    │
                                    └─ changes 滿 3 輪、結論無法解析、任一工作 failed ─▶ awaitingOwner
```

- 發起時可以選擇合併後要不要部署（`deploy: boolean`）。
- `developing` 期間開發工作的提問與核准照常推到本人私訊，archon 不能代答。
- `reviewing`：delos 派一件 review 工作，agent 選「跟開發工作不同家、而且支援結構化輸出」的那一家；沒有符合的 agent 時進入 `awaitingOwner`。
- `changes`：delos 用 `send` 把 review 意見（motu 已遮蔽、限制長度）送給開發工作。
- 自主模式在合併與部署前各檢查一次；關閉時進入 `awaitingOwner`，改用第 3、4 節的按鈕。

**contract**

| 變更 | 內容 | 相容性 |
|---|---|---|
| 工作種類 | `StartWorkSchema` 加 `kind?: "develop" \| "review"`（預設 `develop`）與 `review?: { commit, baseCommit }` | 選填 |
| review 結論 | `completed.output` 加 `review?: { verdict: "approve" \| "changes", comments: string }` | 選填 |
| ID | `DeliveryIdSchema`（uuid brand） | 新增 |
| client 指令 | `deliveryStart`：`{ repo, machine?, agent?, prompt, deploy }`；`deliveryStatus`；`autonomySet`：`{ machine, repo, enabled }` | 新增 |
| archon 指令 | `ArchonCommandSchema` 加 `deliveryStart`、`deliveryStatus`、`merge`、`deployPrepare`、`deployConfirm` | 新增 |
| 推給入口的事件 | `delivery.update` | 新增 |

**delos**

| 層 | 檔案 | 職責 |
|---|---|---|
| logic | `src/logic/delivery.ts`（新增） | 交付狀態轉換；由工作事件決定下一個動作（派 review、送意見、合併、部署、交給本人） |
| logic | `src/logic/routing.ts`（擴充） | `autonomySet` 只允許 `cli`、`telegram`、`admin`；`archon` 的 `merge`、`deployPrepare`、`deployConfirm` 只在兩層自主模式都開啟時允許 |
| logic | `src/logic/merge.ts`（擴充） | `archon` 或交付發起的合併，另外要求同一個 commit 有不同家的 review 工作以 `approve` 完成 |
| store | `schema.ts`、`store.ts`（擴充） | `deliveries` 表（狀態、開發工作、review 工作清單、輪數、`deploy`、`notifiedAt`）；`autonomy` 表（機器、repo、開關、切換時間）；migration |
| control | `src/control/delos.ts`（擴充） | 工作事件進來時推進交付；delos 重啟後從儲存層接回進行中的交付 |

**motu**

| 層 | 檔案 | 職責 |
|---|---|---|
| io | `src/io/config.ts`（擴充） | repo 設定加 `autonomous: boolean`（預設 `false`），經 `repoFeatures` 回報 |
| logic | `src/logic/tools.ts`、`isolation.ts`（擴充） | review 工作的工具白名單只有 `Read`、`Glob`、`Grep`、`Bash`；push 一律跳過 |
| logic | `src/logic/review.ts`（新增） | review 工作的指令與結構化輸出 schema |
| io | `src/io/git.ts`（擴充） | review 工作的 worktree 從指定 commit 開出（`cyclades/<reviewWorkId>`） |
| io | 各家 adapter `session.ts`（擴充） | Claude 用 `outputFormat`、Codex 用 `outputSchema` 產生 review 結論；Gemini 不支援結構化輸出，不會被選為 reviewer |
| io | `src/io/archon-mcp.ts`（擴充） | 新增 `cyclades_start_delivery`、`cyclades_show_delivery`、`cyclades_merge_work`、`cyclades_prepare_deploy`、`cyclades_confirm_deploy` 五個工具 |

**入口**

- Telegram：`/autonomy <repo> on|off`，只限本人私訊；交付每一步的通知（開發完成、review 結論與意見摘要、合併、部署結果），附 diff 統計與 commit。
- `cyc autonomy <machine> <repo> on|off`；Web Admin 機器頁顯示並切換開關。

## 邊界檢查

- 既有的 import 掃描測試（`test/dependency-direction.test.ts`）涵蓋所有新檔案：IO 層只能 import IO 層、控制層與 contract；控制層不 import IO 層；邏輯層只 import contract。`logic/git-remote.ts` 由 `main.ts` 注入 IO 層。
- 入口不 import delos 服務內部或 motu；`deploy/` 目錄不被任何套件 import。
- 外部輸入的驗證點：motu 設定檔（`config.ts`）、部署結果檔（`io/deploy.ts`）、git 輸出（`OidSchema`、`--shortstat` 解析）、review 結構化輸出（adapter 內用 zod 驗證，失敗視為無法解析）、所有新連線訊息（contract schema）。部署腳本用 `jq` 讀請求檔並以正規表示式驗證每個欄位。

## 測試

- 邏輯層：SSH 指令與 shortstat 解析、合併可行性（含 commit 比對與 review 前提）、部署與交付的狀態轉換、角色與自主模式權限表。
- 儲存層：`merges`、`deployments`、`deliveries`、`autonomy` 的查詢；`confirmDeployment` 的 transaction 在有進行中工作時不會轉成 `deploying`。
- 控制層：假的 motu 連線，跑完合併成功、不能 fast-forward、按舊按鈕、motu 斷線時的合併、部署進行中拒絕派工與傳話、停服務前就失敗、入口晚連上的補送、交付的 approve／changes／滿 3 輪／結論無法解析／中途關閉自主模式、delos 重啟後接回交付。
- IO 層：用本機 bare repo 模擬 GitHub（`file` protocol），測 `refreshBase`、`fastForwardBase`、`diffStat` 與 review worktree；SSH 只測參數產生，不連 GitHub；結果檔的解析。
- 部署腳本：用 `bun test` 在暫存目錄執行，`PATH` 放假的 `systemctl`、`runuser`、`bun`、`curl`、`cyc`，測成功、health check 失敗後回滾（含 WAL 檔清除與擁有者）、回滾失敗後通知（token 不出現在參數）、請求檔不合法、非 `main` commit 被拒絕、fetch 失敗寫結果檔。
- Telegram：合併、部署、自主模式的按鈕與指令只在本人私訊有效，群組與打字一律拒絕。

## 不做

- 敏感路徑的額外關卡（開發期放寬，見 `open-questions.md`）。
- GitHub PR、compare 連結、完整 diff 顯示。
- 自動 rebase 與 merge commit。
- 部署器自己的自動更新。
- 多台機器的部署，以及以專用使用者取代 `ubuntu` 執行服務。
- archon 在回合之外主動行動（交付由 delos 推進，archon 只發起與查詢）。

## 限制與風險

- **repo 是 public**：工作 branch 一推上 GitHub 就公開，commit 內容不會經過秘密掃描。
- **prompt injection**：archon 與 review 工作會讀到不可信內容，被誘導時可能讓惡意程式碼通過 review 並部署。防線是 delos 的確定性檢查、兩層開關與每次通知，沒有辦法完全排除。
- **`ubuntu` 有免密碼 sudo**：目前靠 sandbox 擋住 agent 的 `sudo`。
- **回滾會丟掉部署之後寫入的資料**。
- **部署會中斷聊天回合**。
- **`live/` 從 public repo 用 https 抓**：改成 private repo 時，`live/` 也要改用 deploy key。

## 交付

每一步交付時列出：修改的檔案、三項檢查（`bun check`、`bunx biome check`、`bun test`）的結果、在 VM 上實際跑過的驗收情境，以及沒跑的驗收情境與原因。
