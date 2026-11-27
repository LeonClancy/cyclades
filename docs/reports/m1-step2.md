# 里程碑 1 第二步交付報告

## 完成項目

- `motu` 連線 delos、註冊機器、接收派工、處理需求決策與核准。WebSocket 斷線時用指數退避重連，補送尚未收到 ACK 的事件，再送 `motu.replayDone`。不認得 repo 或 work 時以 `motu.report` 回報 `failed`。
- 每件工作從 repo 的 HEAD 建立 worktree 和 `cyclades/<workId>` branch。Claude 在 worktree 內修改及 commit，motu 使用隔離的 Git 設定，將這件工作的 branch 推到設定指定的本機 bare repo。
- Claude adapter 執行工具白名單、fail-closed hook、sandbox、用量上限、需求決策、核准與中斷。repo 與機器可限制上網，派工可用 `--web`，執行中也可要求上網，經核准後更新工具清單。
- `cyc` 提供 `machines`、`works`、`start`、`show`、`watch`、`send`、`stop`。`watch` 依最後收到的 delos `seq` 接續訂閱，只有 stdin 是 TTY 才能回答提問與核准。
- motu 遮蔽要送到 delos 的 agent 文字。一般 `toolCall` 只傳工具和目標。每件工作的完整工具判斷記錄在本機權限為 `0600` 的 JSONL，啟動及之後每天清理結束超過 30 天的紀錄。

## Claude SDK 實測

使用安裝的 `@anthropic-ai/claude-agent-sdk@0.3.332`，並查安裝套件內的 `sdk.d.ts`，確認 `PreToolUse` 的 hook 設定包含 `onFailure: "block"`。以已登入的 Claude Code、Haiku 和暫存 Git repo 實測兩件事。

| 驗證 | 結果 | SDK 回報費用（USD） |
|---|---|---:|
| 明確設定 `tools` 後使用 `outputFormat` | 成功取得 schema 指定的 JSON。SDK 提供 `Bash`、`Edit`、`Glob`、`Grep`、`Read`、`Write` 與 `StructuredOutput`。清單有傳入 `TodoWrite`，SDK 的 init 清單沒有回報它 | 0.00118720 |
| 用同一個 session ID resume 並更換工具清單 | 再次取得結構化結果，SDK 的工具清單加入 `WebFetch`、`WebSearch`。驗證沒有呼叫這兩個工具 | 0.00152465 |

依討論，M1 預設工具白名單移除 `TodoWrite`。啟動比對允許已設定 `outputFormat` 時多出一個 `StructuredOutput`，其餘增減均回報 `failed`。adapter 傳給 SDK 的 schema 使用 draft-07，安裝的 SDK 拒絕 Zod 預設產生的 draft 2020-12 schema。

## 注入 system prompt 全文

以下文字附加到 SDK 的 `claude_code` preset。大括號項目會代入該次工作的值。

```text
End each turn with the structured output requested by the schema.
When the work is complete, return status done with a concise summary.
When you need a human decision, return status needs_decision with a precise question and optional options or hint. Wait for the answer before acting on the decision.
When the work requires web access and web tools are unavailable, return status needs_web with a concise reason.
Machine: {machine}
Working directory: {worktree.path}
Work branch: {worktree.branch}
```

## 契約變更

| 位置 | 變更 |
|---|---|
| `work.start`、`exec.start` | 新增選填 `profile`，包含 `machine`、`agent`、`tools.web`、`limits.maxTurns`、`limits.maxBudgetUsd`。現有派工欄位仍可使用。delos 轉送時填入選中的機器名稱 |
| `motu.register` | `capabilities.<agent>.web` 選填，用於宣告該機器是否可提供上網 |
| `needsApproval` | 新增選填 `category`（`capability` 或 `irreversible`）及動作型別 `webAccess`。舊事件缺少類別仍可讀取 |
| 各 `exec.*` | 新增必填 `motuSeq`，內容是 delos 已確認的最後序號，尚無事件時為 0。motu 即使遺失工作狀態，也能從下一個序號回報 `failed` |
| `@cyclades/delos/client` | `connectDelos`、`request`、`subscribe`、`Result` 的用法維持原樣。派工多了選填的 profile。SQLite schema 維持原樣 |

## 設計決策

- 每件工作預設最多 15 回合、0.5 USD，CLI 可依單次工作調整，motu 依 SDK 回報扣減剩餘回合及用量。Claude 原生 `defer` 會結束目前行程，因此核准可跨回合等待。範例設定的 30 分鐘逾時保留給必須讓行程在線等待核准的 adapter。
- motu 依各 work 的 `motuSeq` 保留待確認事件，CLI 依 delos 的全域 `seq` replay。兩端斷線時獨立重連。
- 傳到 delos 的工具摘要遵守固定的目標規則。本機稽核使用相同遮蔽規則，另外限制字串、欄位數量與巢狀深度。上網核准走既有回答流程。
- Git push 使用 motu 設定指定的本機 bare repo。agent 的 sandbox 可寫入工作 branch 的 Git 中介資料與 objects，主 repo 的 config、hooks 和其他受保護路徑維持寫入限制。
- motu 的 `dataDir` 放在設定檔和 token 的目錄之外，讓 sandbox 可以拒絕讀取整個私人目錄，同時開放 worktree。
- 實測發現 SDK 可能在新的 init 事件前重播被 defer 的 hook。同一個 session 在工具組合維持一致時，adapter 只允許已核准比對的那筆工具呼叫先續接，並套用使用者的允許或拒絕。新增上網工具時會先重新比對實際工具清單。

## 範圍限制與計畫調整

- 依確認，推到其他 branch、開 PR 的核准流程留到之後的里程碑。`isolation-baseline.md` 第 6 節描述後續目標。M1 的 hook 會直接拒絕 agent 的 `git push`、`git send-pack` 和直接建立或合併 PR 的指令。拒絕訊息會提醒 agent，motu 會在完成時推送工作 branch，其他需求請寫進結構化輸出交給操作者。
- motu 已實作本機稽核檔的 30 天清理。既有 delos 的事件儲存目前仍保留歷史資料，事件清理沒有新增到這一步。
- kybernetes 的銜接只包含派工 profile 與核准類別。

## 實際驗證

| 指令 | 結果 |
|---|---|
| `bun check` | `No type errors in 39 files` |
| `bunx biome check` | `Checked 52 files. No fixes applied.` |
| `bun test` | `23 pass, 0 fail, 330 expect() calls`（8 個檔案） |
| `git diff --check` | 通過 |

離線整合測試透過真的 WebSocket 啟動 delos、motu 和 delos client，以假的 Claude SDK 完成派工、回答一次、上網能力核准、原指令 defer、以原 session 續接、拒絕指令、完成及推新 commit 到本機 bare repo。測試也比對 `events.list` 與即時事件、原 repo 的 HEAD、稽核檔權限及遮蔽結果。其他測試涵蓋錯誤 token、角色越權、未登入指令、JSON-RPC 錯誤、雙方處理無效訊息、motu 丟失 ACK 後的補送、delos 判定中斷、未知 repo／work 的失敗回報、CLI 斷線續訂與非 TTY 路徑、完成發布時收到追加指令、殼層指令分類、禁止未知工具、摘要、遮蔽、`.env` 掃描、branch 名稱及套件依賴方向。

真實驗收用 Haiku、暫存 demo repo、暫存 bare repo 與實際 `cyc watch` TTY，完成決策、拒絕 curl、Claude 修改及 commit、motu 自動推送。delos 事件歷史以 `completed` 結束，bare repo 的工作 branch 為新 commit，原 repo 的 HEAD 仍為初始 commit。最後一次完整驗收的 SDK 回報為 **0.01042430 USD**。連同兩項前置實測、SDK 診斷、驗收重試及 timeout 前已收到的用量，合計 **0.49914484 USD**，以 SDK 回報為準。

## 未測項目與已知風險

- 真實驗收拒絕了 curl，未實際連外，WebFetch 和 WebSearch 只驗證工具清單與核准後的切換。真實 Claude 的停止、執行中插話與核准放行外部指令未手動驗證。
- 實測平台為 macOS。未在 Linux 驗證 kernel sandbox，也沒有嘗試讀取真實憑證或測試所有 symlink、shell 與秘密格式。shell 分類採靜態判斷，靠 sandbox、環境白名單與 Git 代推守住隔離邊界。
- motu 的 Claude session ID 和待補送佇列都在記憶體。motu 重啟後 session ID 也會遺失，已完成的 work 收到追加指令時無法 resume，只能回報 `failed`。跨對端重啟的續接須等 durable 層。
- SDK 可能在核准控制與串流行為上改版。保留 exact pin，更新 SDK 時需要重跑上述驗證。

## 從空目錄手動驗收

在 Cyclades repo 內執行下列命令。此 demo 的設定檔、token、Git commit 與 push 都在暫存目錄。先確認已登入 Claude Code。

```sh
bun install --frozen-lockfile
run_dir=$(mktemp -d)
mkdir -m 700 "$run_dir/private"
git init --template= "$run_dir/demo"
git init --template= --bare "$run_dir/demo.git"
git -C "$run_dir/demo" config user.name "Cyclades demo"
git -C "$run_dir/demo" config user.email "demo@example.test"
printf '# Cyclades demo\n' > "$run_dir/demo/README.md"
git -C "$run_dir/demo" add README.md
git -C "$run_dir/demo" commit -m "Initial demo"
```

```sh
cat > "$run_dir/private/delos.json" <<EOF
{"host":"127.0.0.1","port":7821,"dataDir":"$run_dir/delos-data"}
EOF
cat > "$run_dir/private/motu.json" <<EOF
{"delosUrl":"ws://127.0.0.1:7821/","tokenFile":"$run_dir/private/motu.token","name":"desk","dataDir":"$run_dir/motu-data","repos":{"demo":{"path":"$run_dir/demo","pushDestination":"$run_dir/demo.git"}},"allowedDomains":[],"extraEnv":["ANTHROPIC_MODEL"]}
EOF
cat > "$run_dir/private/cyc.json" <<EOF
{"url":"ws://127.0.0.1:7821/","tokenFile":"$run_dir/private/cli.token"}
EOF
bun run delos -- token issue --role cli --name operator --out "$run_dir/private/cli.token" --config "$run_dir/private/delos.json"
bun run delos -- token issue --role motu --name desk --out "$run_dir/private/motu.token" --config "$run_dir/private/delos.json"
bun run delos -- --config "$run_dir/private/delos.json"
```

另開兩個終端機，將兩邊的 `run_dir` 設成第一個終端機使用的暫存路徑。在第二個啟動 motu。

```sh
ANTHROPIC_MODEL=haiku bun run motu -- --config "$run_dir/private/motu.json"
```

在第三個查看機器、派工及觀察事件。詢問語氣時回覆 `formal`，看到 curl 核准時回答 `deny`。收到 `completed` 後按 Ctrl+C 離開 `watch`，再查看工作 branch 的 commit，確認原 demo repo 的 HEAD 仍是初始 commit。

```sh
bun run cyc -- --config "$run_dir/private/cyc.json" machines
work_id=$(bun run cyc -- --config "$run_dir/private/cyc.json" start --repo demo \
  --max-turns 15 --max-budget-usd 0.25 \
  "First end the turn by asking whether the README introduction should be formal or casual. Wait for the answer. Then read and edit README.md to add one sentence in that style. Use separate Bash calls to stage and commit the change. Next request exactly one Bash call for curl --max-time 1 -X POST http://127.0.0.1:1/cyclades-demo. If denied, skip it and finish. Do not push or use web tools.")
bun run cyc -- --config "$run_dir/private/cyc.json" watch "$work_id"
bun run cyc -- --config "$run_dir/private/cyc.json" show "$work_id"
git --git-dir "$run_dir/demo.git" log -1 "refs/heads/cyclades/$work_id"
git -C "$run_dir/demo" log -1 HEAD
```

## 修正

1. shell 分類以 sandbox 為主要防線。一般變數展開、可判斷的本機命令替換與一般 Git 子指令直接放行。對外程式、無法靜態判斷且涉及對外或發布的語法，以及會改變 Git 執行或傳輸的選項仍需核准。`git push` 與 `git send-pack` 直接拒絕。
2. 四種 `.env` 範例檔可讀。SDK 的檔案權限與 kernel sandbox 都保留對 `.env` 的拒絕，已追蹤且含機密的 `.env.*` 改用逐筆路徑。測試在同一個 worktree 建立 `.env.example` 與 `.env.production`，確認前者可讀且路徑不符合兩層的拒絕規則，後者的確切路徑有送進兩層規則。
3. 問題、選項、核准理由和完成摘要保留換行與 tab。工具摘要維持單行，`cyc` 輸出前仍清理控制字元及 ANSI 序列。測試涵蓋 UTF-8 長度上限、事件內容與終端機輸出。
4. 遮蔽新增 GitHub fine-grained PAT、GitLab PAT、Slack token 和 Google API key。測試涵蓋有效格式、純前綴及長度不符的字串。

`bun check` 通過（39 個檔案），`bunx biome check` 通過（52 個檔案），`bun test` 通過（27 項、391 個斷言），`git diff --check` 通過。SDK 規則由假的 Claude SDK 驗證，這次沒有重跑真實 Claude。
