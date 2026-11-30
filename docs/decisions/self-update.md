# 自我更新：透過 Cyclades 開發、review、合併並部署 Cyclades

狀態：accepted，2026-11-30。第 1、5、6 節由使用者逐題確認；其餘依這些選擇、VM 現況與 2026-11-30 的計畫 review 推出。第 2 節的 deploy key 由使用者同意整體設計時一併確認。

## 背景

Cyclades 已部署在 Hangar 的 `cyclades` VM（Ubuntu 24.04），四個服務由 systemd 管理，程式從 `/srv/cyclades/live` 直接以 `bun run` 執行。cyclades 自己也註冊成 motu 的 repo，所以從 Telegram 派工改 Cyclades 已經可行；缺的是 review、合併、部署到正在跑的服務，以及新版本壞掉時的回滾。

2026-11-30 檢查 VM 時的現況：

- `live/` 從 GitHub（public repo）clone，停在 `main`。
- motu 的 repo 來源 `repos/cyclades/` 落後 `live/`；`pushDestination` 是 VM 上的 bare repo，跟 GitHub 與 `live/` 都沒有連結。
- 沒有任何資料備份或排程。
- `ubuntu` 帳號有免密碼 sudo，四個服務與 motu 啟動的 agent 都以 `ubuntu` 執行。

## 決定

### 1. GitHub 是唯一的來源

- motu 從 GitHub 取得最新的預設 branch 來開 worktree，工作 branch 推到 GitHub，合併後的 `main` 也在 GitHub。
- `live/` 只從 GitHub 的 `main` 部署。VM 上的 bare repo 不再使用。
- 不開 GitHub PR：工作 branch 就是待 review 的變更，review 由另一件工作完成（第 4 節）。

### 2. motu 用 deploy key 推到 GitHub

- 補上隔離基準第 6 節留下的「motu 的憑證來源」：每個 repo 在 motu 設定檔指定一把 SSH deploy key 與 known_hosts 檔，放在 motu 的私人設定目錄，agent 讀不到（隔離基準第 3 節）。
- deploy key 只對單一 repo 有效。branch 層級的限制由 motu 檢查，GitHub 端另外對 `main` 開啟「禁止 force push 與刪除」。
- 只有連 GitHub 的那一步允許 `ssh` protocol；本機的 fetch 維持只允許 `file`。

### 3. 合併：只做 fast-forward

- 由 motu 先抓最新的 `main`，確認工作的 commit 可以 fast-forward 才推送；不能時回報失敗，不做 rebase、merge commit 或 force push。
- 合併指令帶著 commit，motu 比對 GitHub 上工作 branch 的 tip 是否等於這個 commit，不依賴記憶體裡的工作紀錄。
- 誰可以下合併指令見第 5 節。

### 4. review：另一家 agent 的唯讀工作

- archon 沒有本機檔案工具，review 由 delos 派一件唯讀的 review 工作完成：從待 review 的 commit 開 worktree，交給跟開發工作不同家的 agent，可以讀檔與跑測試，不能改檔；review 工作即使 commit 也不會被推送。
- review 結論是結構化輸出：`approve` 或 `changes`（附意見）。不支援結構化輸出、或解析失敗時，一律當成需要本人判斷。
- 程式碼留在 VM 上，不經過 delos（核心思想第 5 條）。

### 5. 自主模式

使用者決定（2026-11-30），對應 charter 非目標與 `AGENTS.md` 設計底線第 7 條的例外：

- 本人可以為指定的 repo 開啟自主模式。開啟時，archon 可以發起「交付」：開發工作完成後，由 delos 自動派 review 工作；review `approve` 就合併並部署；`changes` 就把意見送回開發工作修改，最多 3 輪，超過就停下來通知本人。
- 自主模式要兩層都開才生效：
  - motu 設定檔的 repo 設定 `autonomous: true`（機器設定，repo 自己改不了）。
  - delos 裡由本人切換的開關（`/autonomy on|off`）。關閉後 delos 立即拒絕 archon 的合併與部署，進行中的交付停在合併或部署之前，改成等本人按按鈕。
- delos 在合併前檢查：同一個 commit 有一件「跟開發工作不同家的 agent」完成的 review 工作，結論是 `approve`。這是程式檢查，不靠 archon 判斷。
- 自主模式不改變其他權限：archon 仍然不能回答需求決策、核准動作或能力要求。開發工作過程中的提問與核准照常送到本人私訊。
- 每一次合併與部署都通知本人，附上 diff 統計、review 結論與 commit。
- 自主模式關閉時，本人仍然可以用按鈕合併與部署。

### 6. 部署：由服務以外的 oneshot unit 執行

- 部署與回滾由 `cyclades-deploy.service`（systemd oneshot）執行，不是 motu 的子行程；重啟 motu 不會殺掉部署流程。
- 部署腳本是 bash，VM 上執行的是手動安裝的副本，不會隨部署自動換成新版。被更新的程式壞掉時，負責回滾的東西不能跟著壞。
- 只部署 GitHub `main` 上的 commit。手動驗收時可以在 VM 的 root shell 用參數部署其他 commit，部署請求檔不能要求這件事。
- 停服務後、切換版本前，先備份 delos 與 telegram 的資料目錄（服務停下後才複製，避免拿到不一致的 SQLite 與 WAL）；health check 不通過就自動還原備份與上一個 commit。
- 腳本在任何一步失敗都寫結果檔。重新啟動的 motu（新版或回滾後的舊版）讀結果檔回報 delos；腳本在停服務前就失敗時，還活著的 motu 直接回報。回滾也失敗時，腳本直接呼叫 Telegram Bot API 通知本人。
- 部署結果在 delos 持久保存，等發起部署的入口重新連上後才送出並標記已送達。
- 部署期間 delos 對這台機器拒絕新的派工與會喚醒工作的傳話。只有在沒有進行中的工作時才開始部署；聊天回合會被中斷。
- 使用者決定（2026-11-30）：archon 在自主模式下可以直接部署。部署只會部署 `main` 上的 commit 並且會自動回滾，視為可逆的內部動作。

## 理由

- **GitHub 為準**：本人在電腦前可以用 GitHub 看 diff 與歷史；VM 壞掉或重建時，程式碼不會跟著消失。
- **fast-forward only**：合併的結果就是開發與 review 時測過的那個 commit。
- **review 交給不同家的 agent**：同一家的模型容易犯同一種錯；也對應核心思想第 3 條「廠牌不是邊界」。
- **交付由 delos 的狀態機推進**：archon 只在聊天回合內才能呼叫工具，沒辦法等工作跑完；而且由程式推進時，「review 通過才合併」是確定性的檢查，archon 讀到的不可信內容影響不了流程。
- **兩層開關**：機器設定擋住「repo 自己替自己開自主模式」；delos 開關讓本人從手機一鍵關閉。
- **部署器在服務之外**：新版本把 Telegram 入口或 motu 弄壞時，沒有入口可以叫它回滾，所以回滾不能依賴被更新的程式。

## 被否決的選項

- **以 VM 上的 bare repo 為準**：本人在電腦前看 diff 不方便，資料也只有一份。
- **開 GitHub PR，用 token 呼叫 API 合併與留 review**：token 的權限範圍比 deploy key 大；PR 的概念會進入核心流程。
- **由 archon 自己讀 diff 做 review**：archon 沒有本機檔案工具；把 diff 送進 delos 違反核心思想第 5 條。
- **由 archon 逐步呼叫工具推進交付**：archon 只在回合內才能行動，而且每一步都要由會讀到不可信內容的模型做決定。
- **由 motu 直接執行部署腳本**：motu 重啟時會殺掉自己的子行程，部署做到一半就中斷。
- **在服務啟動時自己 `git pull` 更新**：每次重啟都可能換版本，失敗時沒有可以回去的版本。

## 風險

- archon 與 review 工作都會讀到不可信內容。被 prompt injection 誘導時，有可能把惡意程式碼合併到 public 的 `main` 並部署到 `ubuntu` 有 sudo 的 VM。防線是第 5 節的程式檢查、兩層開關與每次通知；之後應把服務改成專用使用者（見 `docs/open-questions.md`）。
- 回滾會丟掉部署之後到回滾之前寫入的資料。

## 之後要驗證

- deploy key 加上 `main` 禁止 force push 之後，motu 推到工作 branch 與 fast-forward 推到 `main` 是否都正常。
- 在 VM 上，Claude、Codex、Gemini 的 sandbox 裡能否跑完 `bun install`、`bun check`、`bun test`（測試會在 localhost 開 WebSocket）。
