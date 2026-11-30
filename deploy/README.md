# Cyclades 部署器

部署器由獨立的 root oneshot unit 執行。Git、Bun 和 `cyc` 以 `ubuntu` 執行。部署器安裝在 `live` 之外，每次更新部署器都要手動安裝。

## 安裝或更新

在 VM 上從已確認的原始碼目錄執行。更新前先確認 `cyclades-deploy.service` 已結束。

```sh
sudo install -o root -g root -m 0755 deploy/cyclades-deploy.sh /usr/local/sbin/cyclades-deploy
sudo install -o root -g root -m 0644 deploy/cyclades-deploy.service /etc/systemd/system/cyclades-deploy.service
sudo install -d -o root -g ubuntu -m 1770 /srv/cyclades/deploy
sudo install -d -o root -g root -m 0700 /srv/cyclades/backups
sudo systemctl edit cyclades-deploy.service
```

在 drop-in 填入本人的數字私訊 chat ID，並讓 bot 先收到一則本人的私訊。從 `/srv/cyclades/private/telegram.json` 的 `botTokenFile` 確認 token 檔路徑。如有不同，一併在 drop-in 覆寫 `BOT_TOKEN_FILE`。

```ini
[Service]
Environment=FALLBACK_CHAT_ID=REPLACE_WITH_PRIVATE_CHAT_ID
Environment=BOT_TOKEN_FILE=/srv/cyclades/private/bot.token
```

用 `sudo visudo -f /etc/sudoers.d/cyclades-deploy` 加入一行，讓 `ubuntu` 能免密碼啟動 unit。用 `command -v systemctl` 確認指令路徑。

```sudoers
ubuntu ALL=(root) NOPASSWD: /usr/bin/systemctl start --no-block cyclades-deploy.service
```

執行 `sudo systemctl daemon-reload`。安裝檔案和 drop-in 由 root 管理。請保留狀態目錄的 sticky bit，並確認 `/srv/cyclades`、`/srv/cyclades/data` 等上層目錄只有 root 能寫入，讓 `ubuntu` 可以寫部署請求，且無法替換 root 的結果暫存檔或改動部署器操作的目錄路徑。

預設使用 `/srv/cyclades/live`、`/srv/cyclades/data/{delos,telegram}` 和 `/run/cyclades-deploy.lock`。可用 drop-in 的 `Environment=` 覆寫 `LIVE_DIR`、`STATE_DIR`、`DELOS_DATA_DIR`、`TELEGRAM_DATA_DIR`、`BACKUP_DIR`、`LOCK_FILE`。四個 unit 對應 `DELOS_UNIT`、`MOTU_UNIT`、`WEB_UNIT`、`TELEGRAM_UNIT`。健康檢查以 `SERVICE_USER`（預設 `ubuntu`）執行 `/usr/local/bin/bun run cyc -- --config /srv/cyclades/private/cyc.json machines`，確認 `MACHINE_NAME`（預設 `hangar`）在線。可設定 `BUN_BIN`、`CYC_CONFIG`，或用 `CYC_BIN` 指定直接執行的 CLI。回滾的資料擁有者取自 `SERVICE_USER` 和 `SERVICE_GROUP`。等待服務啟動與觀察的秒數預設為 90 和 30，可透過 `HEALTH_START_SECONDS` 和 `HEALTH_OBSERVE_SECONDS` 覆寫。

## 手動驗收

在維護時段執行。部署會重啟四個服務。回滾會還原切換版本前的 delos 和 Telegram 資料，切換後的寫入會被還原覆蓋。確認 VM 上的 Bun 支援 `install --offline`，且 `ubuntu` 的本機 Bun 快取已包含目前版本的依賴。

在 `ubuntu` 的 shell 中，用已確認的完整目標 commit SHA 建立請求，並啟動 unit。同一時間只提交一筆請求。

```sh
target='<已確認的 main commit SHA>'
deployment_id=$(cat /proc/sys/kernel/random/uuid)
request=$(mktemp /srv/cyclades/deploy/.request.XXXXXX)
jq -n --arg id "$deployment_id" --arg commit "$target" \
  '{deploymentId: $id, commit: $commit}' > "$request"
mv -f "$request" /srv/cyclades/deploy/request.json
sudo -n /usr/bin/systemctl start --no-block cyclades-deploy.service
```

用 `sudo journalctl -u cyclades-deploy.service -n 80` 查看步驟，並在 unit 結束後讀 `/srv/cyclades/deploy/result.json`。比對本次 `deploymentId`，確認結果為 `succeeded` 且 `to` 為目標 commit。

演練回滾時，在專用的測試分支準備一個會讓 delos 啟動失敗的 commit，先以 `ubuntu` 將測試分支 fetch 到 `live` 的 Git 物件庫。以該 commit 的完整 SHA 重做上述請求。省略啟動 unit 的指令，改在 VM 的 root shell 執行以下命令。

```sh
/usr/local/sbin/cyclades-deploy --allow-non-main
```

如果要在手動演練中驗證 Telegram 通知，也要在 root shell 傳入 `FALLBACK_CHAT_ID` 和 `BOT_TOKEN_FILE` 的設定。

確認結果為 `rolledBack` 且 `from` 為演練前的 commit，再確認四個服務已恢復、`live` 的 HEAD 回到 `from` 且機器在線。即使回滾成功，部署器仍以非零狀態結束，表示目標版本部署失敗。回滾也失敗時，結果記下回滾失敗的步驟，journal 保留原始失敗步驟，部署器會嘗試發送 Telegram 通知。
