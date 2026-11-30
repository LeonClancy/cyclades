#!/bin/bash
set +x
set -euo pipefail
umask 077

LIVE_DIR=${LIVE_DIR:-/srv/cyclades/live}
STATE_DIR=${STATE_DIR:-/srv/cyclades/deploy}
DELOS_DATA_DIR=${DELOS_DATA_DIR:-/srv/cyclades/data/delos}
TELEGRAM_DATA_DIR=${TELEGRAM_DATA_DIR:-/srv/cyclades/data/telegram}
BACKUP_DIR=${BACKUP_DIR:-/srv/cyclades/backups}
LOCK_FILE=${LOCK_FILE:-/run/cyclades-deploy.lock}
DELOS_UNIT=${DELOS_UNIT:-cyclades-delos.service}
MOTU_UNIT=${MOTU_UNIT:-cyclades-motu.service}
WEB_UNIT=${WEB_UNIT:-cyclades-web.service}
TELEGRAM_UNIT=${TELEGRAM_UNIT:-cyclades-telegram.service}
SERVICE_USER=${SERVICE_USER:-ubuntu}
SERVICE_GROUP=${SERVICE_GROUP:-$SERVICE_USER}
MACHINE_NAME=${MACHINE_NAME:-hangar}
BUN_BIN=${BUN_BIN:-/usr/local/bin/bun}
CYC_BIN=${CYC_BIN:-}
CYC_CONFIG=${CYC_CONFIG:-/srv/cyclades/private/cyc.json}
BOT_TOKEN_FILE=${BOT_TOKEN_FILE:-/srv/cyclades/private/bot.token}
FALLBACK_CHAT_ID=${FALLBACK_CHAT_ID:-}
HEALTH_START_SECONDS=${HEALTH_START_SECONDS:-90}
HEALTH_OBSERVE_SECONDS=${HEALTH_OBSERVE_SECONDS:-30}

units=("$DELOS_UNIT" "$MOTU_UNIT" "$WEB_UNIT" "$TELEGRAM_UNIT")
deployment_id=
from=
to=
recovery=none
partial_backup=
backup=

as_service_user() {
  runuser -u "$SERVICE_USER" -- "$@" 9>&-
}

write_result() {
  local status=$1 result_step=$2 temporary
  temporary=$(mktemp -d -- "$STATE_DIR/.result.XXXXXX") || return
  if jq -n \
    --arg id "$deployment_id" --arg status "$status" --arg step "$result_step" \
    --arg from "$from" --arg to "$to" '
      def nullable: if . == "" then null else . end;
      { deploymentId: ($id | nullable), status: $status, step: ($step | nullable),
        from: ($from | nullable), to: ($to | nullable) }
    ' > "$temporary/result.json" &&
    chmod -- 0644 "$temporary/result.json" &&
    mv -f -- "$temporary/result.json" "$STATE_DIR/"; then
    rmdir -- "$temporary" || printf 'Could not remove result staging directory\n' >&2
    return 0
  fi
  rm -rf -- "$temporary"
  return 1
}

read_request() {
  local request="$STATE_DIR/request.json" fields
  [[ -f "$request" && ! -L "$request" ]] || return 1
  fields=$(jq -ers '
    if length != 1 then error("expected one request") else .[0] end
    | select(type == "object")
    | select(.deploymentId | strings | test("\\A([a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)\\z"; "i"))
    | select(.commit | strings | test("\\A([a-f0-9]{40}|[a-f0-9]{64})\\z"; "i"))
    | [.deploymentId, (.commit | ascii_downcase)] | @tsv
  ' "$request" 2>/dev/null) || return
  IFS=$'\t' read -r deployment_id to <<< "$fields"
}

stop_units() {
  local index
  for ((index=${#units[@]} - 1; index >= 0; index--)); do
    systemctl stop -- "${units[index]}" || return
  done
}

start_units() {
  local unit
  systemctl reset-failed -- "${units[@]}" || return
  for unit in "${units[@]}"; do
    systemctl start -- "$unit" || return
  done
}

unit_snapshot() {
  local unit properties key value active pid restarts
  for unit in "${units[@]}"; do
    properties=$(systemctl show --property=ActiveState,MainPID,NRestarts -- "$unit") || return
    active= pid= restarts=
    while IFS='=' read -r key value; do
      case "$key" in
        ActiveState) active=$value ;;
        MainPID) pid=$value ;;
        NRestarts) restarts=$value ;;
      esac
    done <<< "$properties"
    [[ $active == active && $pid =~ ^[1-9][0-9]*$ && $restarts =~ ^[0-9]+$ ]] || return 1
    printf '%s:%s\n' "$pid" "$restarts"
  done
}

health_check() {
  local deadline=$((SECONDS + HEALTH_START_SECONDS))
  local baseline snapshot machines line
  until baseline=$(unit_snapshot); do
    (( SECONDS < deadline )) || return 1
    sleep 1 || return
  done
  deadline=$((SECONDS + HEALTH_OBSERVE_SECONDS))
  while (( SECONDS < deadline )); do
    sleep 1 || return
    snapshot=$(unit_snapshot) || return
    [[ $snapshot == "$baseline" ]] || return 1
  done
  local -a cyc=("$BUN_BIN" run --cwd "$LIVE_DIR" cyc --)
  if [[ -n $CYC_BIN ]]; then cyc=("$CYC_BIN"); fi
  machines=$(as_service_user "${cyc[@]}" --config "$CYC_CONFIG" machines) || return
  snapshot=$(unit_snapshot) || return
  [[ $snapshot == "$baseline" ]] || return 1
  while IFS= read -r line; do
    if [[ $line == "$MACHINE_NAME online "* ]]; then return 0; fi
  done <<< "$machines"
  return 1
}

rollback() {
  if [[ $recovery == restore ]]; then
    step=rollback-stop-services
    stop_units || return
    step=rollback-restore-data
    rm -rf -- "$DELOS_DATA_DIR" "$TELEGRAM_DATA_DIR" || return
    cp -a -- "$backup/delos" "$DELOS_DATA_DIR" || return
    cp -a -- "$backup/telegram" "$TELEGRAM_DATA_DIR" || return
    chown -R -- "$SERVICE_USER:$SERVICE_GROUP" "$DELOS_DATA_DIR" "$TELEGRAM_DATA_DIR" || return
    step=rollback-checkout
    as_service_user git -C "$LIVE_DIR" checkout --detach "$from" || return
    step=rollback-install
    as_service_user "$BUN_BIN" install --cwd "$LIVE_DIR" --frozen-lockfile --offline || return
  fi
  step=rollback-start-services
  start_units || return
  step=rollback-health-check
  health_check
}

notify_rollback_failure() {
  local token body
  [[ $FALLBACK_CHAT_ID =~ ^-?[0-9]+$ ]] || return 1
  token=$(< "$BOT_TOKEN_FILE") || return
  [[ $token =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || return 1
  body=$(jq -n --arg chat "$FALLBACK_CHAT_ID" \
    --arg message "Cyclades 部署 $deployment_id 失敗（$1），回滾也失敗（$step）。" \
    '{chat_id: $chat, text: $message}') || return
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token" |
    curl --disable --silent --fail --max-time 15 --config - \
      --output /dev/null --header 'Content-Type: application/json' --data-binary "$body" \
      2>/dev/null
}

finish() {
  local code=$? failed_step=$step
  if (( code == 0 )); then return; fi
  trap - EXIT
  printf 'Cyclades deployment failed at %s\n' "$failed_step" >&2
  if [[ -n $partial_backup ]]; then
    rm -rf -- "$partial_backup" || printf 'Could not remove partial backup\n' >&2
  fi
  if [[ $recovery == none ]]; then
    write_result failed "$failed_step" || printf 'Could not write deployment result\n' >&2
  elif rollback; then
    local status=failed
    if [[ $recovery == restore ]]; then status=rolledBack; fi
    write_result "$status" "$failed_step" || printf 'Could not write deployment result\n' >&2
  else
    printf 'Cyclades rollback failed at %s\n' "$step" >&2
    write_result failed "$step" || printf 'Could not write deployment result\n' >&2
    notify_rollback_failure "$failed_step" || printf 'Could not send rollback notification\n' >&2
  fi
  exit "$code"
}

if ! { exec 9>>"$LOCK_FILE" && flock -n 9; }; then
  printf 'Cyclades deployment could not acquire lock: %s\n' "$LOCK_FILE" >&2
  exit 1
fi

step=validate-request
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
read_request
step=validate-arguments
allow_non_main=false
if (( $# != 0 )); then
  [[ $# == 1 && $1 == --allow-non-main ]]
  allow_non_main=true
fi

step=fetch
as_service_user git -C "$LIVE_DIR" fetch origin +refs/heads/main:refs/remotes/origin/main
step=verify-target
resolved=$(as_service_user git -C "$LIVE_DIR" rev-parse --verify "$to^{commit}")
[[ $resolved == "$to" ]]
if [[ $allow_non_main == false ]]; then
  step=verify-main
  as_service_user git -C "$LIVE_DIR" merge-base --is-ancestor "$to" refs/remotes/origin/main
fi

step=record-live
from=$(as_service_user git -C "$LIVE_DIR" rev-parse --verify HEAD)
[[ $from =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]]
for unit in "${units[@]}"; do
  restarts=$(systemctl show --property=NRestarts --value -- "$unit")
  [[ $restarts =~ ^[0-9]+$ ]]
  printf '%s before deployment: NRestarts=%s\n' "$unit" "$restarts"
done

step=stop-services
recovery=restart
stop_units

step=backup
mkdir -p -- "$BACKUP_DIR"
stamp=$(date -u +%Y%m%dT%H%M%S)
backup="$BACKUP_DIR/$stamp-$from"
mkdir -- "$backup"
partial_backup=$backup
cp -a -- "$DELOS_DATA_DIR" "$backup/delos"
cp -a -- "$TELEGRAM_DATA_DIR" "$backup/telegram"
partial_backup=

step=prune-backups
shopt -s nullglob
backups=()
for path in "$BACKUP_DIR"/????????T??????-*; do
  if [[ $path != "$backup" && -d $path && ! -L $path &&
    ${path##*/} =~ ^[0-9]{8}T[0-9]{6}-([a-f0-9]{40}|[a-f0-9]{64})$ ]]; then
    backups+=("$path")
  fi
done
for ((index=0; index<${#backups[@]}-4; index++)); do
  rm -rf -- "${backups[index]}"
done

step=checkout
recovery=restore
as_service_user git -C "$LIVE_DIR" checkout --detach "$to"
step=install
as_service_user "$BUN_BIN" install --cwd "$LIVE_DIR" --frozen-lockfile
step=start-services
start_units
step=health-check
health_check

step=write-result
write_result succeeded ""
