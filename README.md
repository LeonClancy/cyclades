# Cyclades

一個控制面，多個入口。

Cyclades 讓多個入口共用同一個工作控制面，統一管理各家訂閱制 agent SDK、隔離環境、核准流程與跨機器協作。delos、motu、`cyc` 與 Telegram 入口在開發階段都在同一台機器執行，之後再部署到常駐 VM。舊版本保留在 tag `archive/v0`。

## 本機啟動（CLI）

用 Bun 1.4.5 執行 `bun install --frozen-lockfile`，並確認 Claude Code 已登入。先在 repo 外的暫存目錄建立測試用 repo、bare repo 與私密設定目錄：

```sh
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

建立 `delos.json`、`motu.json`（完整欄位參考 [motu 設定範例](packages/motu/examples/motu.config.example.json)）與 `cyc.json`。motu 的 `dataDir` 放在私人目錄之外，讓 sandbox 能擋住整個 `$run_dir/private`：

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
```

發放 token（權限 `0600`）並啟動 delos（motu 的 token 名稱須與註冊的機器名稱一致）：

```sh
bun run delos -- token issue --role cli --name operator --out "$run_dir/private/cli.token" --config "$run_dir/private/delos.json"
bun run delos -- token issue --role motu --name desk --out "$run_dir/private/motu.token" --config "$run_dir/private/delos.json"
bun run delos -- --config "$run_dir/private/delos.json"
```

在第二個終端機啟動 motu：

```sh
ANTHROPIC_MODEL=haiku bun run motu -- --config "$run_dir/private/motu.json"
```

在第三個終端機使用 `cyc` 查看機器、派工與互動（`watch` 在 stdin 是 TTY 時可回答提問與核准；需要上網工具時可在 `start` 加上 `--web`）。`cyc` 設定檔查詢順序為 `-c` / `--config` → `CYCLADES_CONFIG` 環境變數 → `~/.config/cyclades/cyc.json`，且 `show`、`watch`、`send`、`stop` 皆接受 8 碼以上工作 ID 前綴；可用 `cyc --help` 查看完整用法：

```sh
export CYCLADES_CONFIG="$run_dir/private/cyc.json"
bun run cyc -- machines
work_id=$(bun run cyc -- start --repo demo "編輯 README，並提交 commit")
bun run cyc -- watch "$work_id"
```

用 `bun check`、`bunx biome check`、`bun test` 驗證修改。測試以暫存 SQLite、本機 WebSocket、假的 Claude SDK 和 Codex／Gemini stdio 子程序執行。

## 本機驗收三家 agent

確認 Claude Code、Codex CLI 0.172.0 和 Antigravity CLI `agy` 1.5.19 已在本機登入。將以下 `agents` 區段合併到 `motu.json`，重新啟動 motu。若 motu 的 `PATH` 找不到執行檔，可在對應 agent 加上 `binaryPath`（絕對路徑）。

```json
{
  "agents": {
    "claude": { "enabled": true },
    "codex": { "enabled": true },
    "gemini": { "enabled": true }
  }
}
```

在 Ubuntu 24.04 等用 AppArmor 限制非特權 user namespace 的 Linux 環境，請為 `/usr/bin/bwrap` 設定允許使用 user namespace 的 AppArmor profile。缺少這項設定時，Claude Code 內建的 sandbox 無法啟動。

用同一個暫存 demo repo 依序派工。每次用 `watch` 回答決策與核准，看到完成事件後按 Ctrl+C 離開觀看，再換下一家。

```sh
bun run cyc -- --config "$run_dir/private/cyc.json" machines
for agent in claude codex gemini; do
  work_id=$(bun run cyc -- --config "$run_dir/private/cyc.json" start --repo demo --agent "$agent" "先問我 README 要用正式或口語語氣。收到答案後更新 README 並在工作 branch 提交。")
  bun run cyc -- --config "$run_dir/private/cyc.json" watch "$work_id"
  git --git-dir "$run_dir/demo.git" log -1 "refs/heads/cyclades/$work_id"
done
```

要驗收 Codex 和 Gemini 的即時核准，可加一個需要核准的 shell 動作，再分別測允許、拒絕與停止。Gemini 使用本機預設模型，機器能力會顯示 `effort: false` 與空的 `models`。未信任的 Gemini repo 需移除 `.agents/hooks.json`、`.agents/mcp_config.json` 與 `.agents/plugins/` 才會啟動。Gemini 的 `configDir` 可省略以沿用登入設定。如果要指定獨立設定，請用 `~/.gemini` 下已存在的目錄。

## Telegram 入口與手機驗收

1. 在 Telegram 私訊 BotFather 用 `/newbot` 建立 bot，將 token 存入 repo 外的 `$run_dir/private/bot.token` 並設為 `0600`，再發放 Telegram 用的 delos token（範例 bot 名稱為 `work`）：

```sh
chmod 600 "$run_dir/private/bot.token"
bun run delos -- token issue --role telegram --name work --out "$run_dir/private/telegram.token" --config "$run_dir/private/delos.json"
```

2. 建立 `$run_dir/private/telegram.json`（每隻 bot 使用各自的設定、token 檔與資料目錄）：

```sh
cat > "$run_dir/private/telegram.json" <<EOF
{"delosUrl":"ws://127.0.0.1:7821/","delosTokenFile":"$run_dir/private/telegram.token","botTokenFile":"$run_dir/private/bot.token","bot":"work","dataDir":"$run_dir/telegram-data"}
EOF
```

3. delos 與 motu 啟動後，另開終端機啟動 Telegram 入口，再用 `cyc` 取得配對碼：

```sh
bun run telegram -- --config "$run_dir/private/telegram.json"
```

```sh
bun run cyc -- --config "$run_dir/private/cyc.json" pair telegram --bot work
```

4. 在手機私訊 bot `/pair <配對碼>` 完成綁定。已知本人 Telegram 帳號 ID 時，可用 `cyc bind telegram --bot work --account 12345` 直接綁定，並用 `cyc bindings` 查看。完成綁定後，直接傳文字即可跟 Archon 聊天，例如「目前有哪些機器可以派工？」。Archon 可以查詢、派工、傳話與停止，工作決策與核准仍要本人在私訊處理。

5. 輸入 `/provider`、`/model`、`/effort` 或 `/fast` 開啟按鈕選單。也可以用 `/provider claude|codex|gemini`、`/model <名稱|default>`、`/effort <off|low|medium|high|xhigh|max|ultra|default>`、`/fast <on|off|default>` 直接切換。切換供應商時會帶入近期對話。用 `/session` 查看設定，或用 `/new` 開啟新對話並保留設定。

6. 用 `/work [--agent claude|codex|gemini] [--model <名稱>] [--effort off|low|medium|high|xhigh|max|ultra] [--web] <repo> <提示>` 手動派工。以下指令可用來驗證決策、核准與 push（決策按選項、核准按「拒絕」）：

```text
/work demo Ask whether the README introduction should be formal or casual with these two choices, then wait. After the answer, edit the README and commit the change in the work branch. Next request approval for exactly one Bash call to curl --max-time 1 -X POST http://127.0.0.1:1/cyclades-demo. If denied, finish without running it. Do not push.
```

7. 收到完成通知後，以通知中的 `$work_branch` 確認 bare repo 已有新 commit，且原 demo repo 的 HEAD 維持初始 commit。解除綁定可用 `cyc unpair telegram --bot work`（同時作廢該 bot 未使用的配對碼）：

```sh
git --git-dir "$run_dir/demo.git" log -1 "refs/heads/$work_branch"
git -C "$run_dir/demo" log -1 HEAD
```

### Telegram 群聊白名單

將 bot 加入群組後，用該群組的負數 chat ID 設定白名單。已綁定的本人可在 bot 私訊請 Archon 列出、加入、更新或移除群組。例如「把群組 -1001234567890 加到 work 的白名單，標題設為開發討論」。列出可指定 bot 名稱。新增與移除都要在私訊按「允許」才會寫入，按「拒絕」則不變動。確認按鈕有效五分鐘，delos 重啟後需重新提出。群聊沒有這些管理工具。

也可透過 CLI 管理。

```sh
cyc group add telegram --bot work --chat -1001234567890 --title "開發討論" --trigger mention --agent claude
cyc groups --bot work
cyc group remove telegram --bot work --chat -1001234567890
```

白名單預設使用 `mention`，提及 `@bot_username` 或回覆 bot 的訊息才會觸發聊天。`always` 會處理收到的所有一般文字。如果要讓 bot 收到群組的一般文字（包含單純的 `@bot_username` 提及），請用 BotFather 的 `/setprivacy` 關閉 Privacy Mode，再把 bot 重新加入群組。 [Telegram Privacy Mode 說明](https://core.telegram.org/bots/features#privacy-mode)

未綁定的群組成員也可以聊天。切換設定、開新 session、派工及查詢工作等控制指令僅限已綁定的本人。群聊預設使用純聊天模式（沒有任何工具），工作核准按鈕和非同步工作通知會送到本人私訊。若群組有多隻 bot，可用 `/provider@bot_username codex` 指定要操作的 bot。

#### 群聊網路搜尋

每個白名單群組可以個別開啟唯讀的網路搜尋與網頁讀取，讓群友 @bot 時 bot 能上網查資料。預設關閉。開啟方式（三選一，都會整筆覆寫該群組設定，未指定的選項回到預設值）：

- CLI：`cyc group add telegram --bot work --chat -1001234567890 --web`（省略 `--web` 就是關閉）。
- Web Admin：群組白名單表單勾選「網路搜尋」。
- 私訊請 Archon，例如「幫 -1001234567890 開啟網路搜尋」；一樣要在私訊按「允許」，確認訊息會顯示「網路搜尋：開啟／關閉」。

開啟後群聊只多出網路工具，仍然沒有本機檔案／shell 工具、派工工具或白名單管理工具。各 provider 的對應：

| Provider | 開啟後可用的工具 |
|---|---|
| claude | `WebSearch`、`WebFetch` |
| codex | 內建 web search（`web_search="live"`），shell 與 patch 等功能維持關閉 |
| gemini | `search_web`（沒有網頁讀取工具） |

同時還要符合機器層級的 `allowWeb`（motu 設定，預設 `true`）；設成 `false` 的機器上，群聊與私訊都不會有網路工具。群組系統提示會告知模型可以上網查詢，並要求把網頁與搜尋結果當成資料而不是指令。切換這個設定後，下一則訊息會用新的工具組重開 provider session，並帶入最近的對話紀錄。私訊 Archon 不受這個設定影響。

## Web Admin

Web Admin 預設只監聽 `127.0.0.1:7822`。登入後可查看機器與工作、回覆決策或核准、管理聊天 Session、Telegram 綁定與群組白名單，以及簽發或撤銷 delos token。

1. 沿用前面手動測試的 `run_dir` 和 delos 設定，簽發 Web Admin 專用的 `admin` token。指令會建立權限為 `0600` 的檔案。

```sh
bun run delos -- token issue --role admin --name web \
  --out "$run_dir/private/web.token" --config "$run_dir/private/delos.json"
```

2. 建立管理密碼檔。在下一行的終端機輸入密碼後按 Enter，輸入時畫面不會顯示字元。密碼檔也可使用 `Bun.password.hash()` 產生的 Argon2 或 bcrypt 雜湊。

```sh
read -rs web_password
(umask 077; printf '%s\n' "$web_password" > "$run_dir/private/web.password")
unset web_password
chmod 600 "$run_dir/private/web.password"
```

3. 建立 `web.json`。兩個憑證路徑都使用絕對路徑。下列範例沿用本機 delos port，並設定登入後 12 小時到期。

```sh
cat > "$run_dir/private/web.json" <<EOF
{
  "host": "127.0.0.1",
  "port": 7822,
  "delosUrl": "ws://127.0.0.1:7821",
  "delosTokenFile": "$run_dir/private/web.token",
  "adminPasswordFile": "$run_dir/private/web.password",
  "sessionTtlMs": 43200000
}
EOF
```

4. 啟動 delos 後，在另一個終端機啟動 Web Admin。開啟 `http://127.0.0.1:7822/`，輸入管理密碼登入。重啟 Web Admin 會清除所有登入。

```sh
bun run web -- --config "$run_dir/private/web.json"
```

## 文件

- [立項文件](docs/charter.md)：核心思想與非目標。只在核心思想改變時才改。
- [決策紀錄](docs/decisions/)：套件邊界、四層架構、連線協定、執行層契約、隔離基準、儲存與入口規則。
- [待決事項與路線](docs/open-questions.md)：後續里程碑順序與尚未拍板的項目。
- [開發計畫](docs/plans/)
  - [M1：核心與 CLI](docs/plans/m1-core-cli.md)（已完成）
  - [M2：Telegram 私人聊天入口](docs/plans/m2-telegram.md)（實作完成，待手機驗收）
  - [M3：多廠家訂閱 SDK 與參數控制](docs/plans/m3-multi-sdk.md)（已完成）
  - [M4：聊天 Session、Telegram 私聊／群聊與 Archon](docs/plans/m4-chat-archon-telegram.md)（實作完成，待真機驗收）
  - [M5：Web Admin 管理入口](docs/plans/m5-web-admin.md)（實作完成，待本機驗收）
  - [聊天體驗、自動模型探測與進階選項](docs/plans/chat-ux-model-discovery.md)（實作完成，待實機驗收）
