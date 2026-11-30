import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "cyclades-deploy.sh");
const deploymentId = "edc55b3d-828d-436c-94f0-0ea4a27742e0";
const botToken = "12345:fake-deploy-token";
const units = ["test-delos", "test-motu", "test-web", "test-telegram"];

const fakeCommands = String.raw`set -euo pipefail
printf '%s %s\n' "$command_name" "$*" >> "$STATE_DIR/commands"
case "$command_name" in
  runuser)
    [[ $1 == -u && $2 == test-ubuntu && $3 == -- ]]
    shift 3
    exec "$@"
    ;;
  git)
    if [[ $SCENARIO == fetch-failure && $3 == fetch ]]; then exit 9; fi
    exec "$REAL_GIT" "$@"
    ;;
  systemctl)
    case "$1" in
      show)
        if [[ $2 == --property=NRestarts ]]; then
          printf '3\n'
          exit
        fi
        restarts=0
        if [[ $SCENARIO == unstable && $4 == test-delos && $(cat "$STATE_DIR/attempt") == 1 ]]; then
          if [[ -f $STATE_DIR/snapshot ]]; then restarts=1; fi
          touch "$STATE_DIR/snapshot"
        fi
        printf 'ActiveState=active\nMainPID=101\nNRestarts=%s\n' "$restarts"
        ;;
      start)
        if [[ $3 != test-delos ]]; then exit; fi
        if [[ -f $STATE_DIR/attempt ]]; then
          printf '2\n' > "$STATE_DIR/attempt"
        else
          printf '1\n' > "$STATE_DIR/attempt"
          case "$SCENARIO" in
            offline|rollback-failure)
              printf 'new database' > "$DELOS_DATA_DIR/delos.sqlite"
              touch "$DELOS_DATA_DIR/delos.sqlite-wal" "$DELOS_DATA_DIR/delos.sqlite-shm"
              printf 'new telegram data' > "$TELEGRAM_DATA_DIR/state"
              ;;
          esac
        fi
        ;;
      stop|reset-failed) ;;
      *) exit 99 ;;
    esac
    ;;
  bun)
    if [[ $1 == run ]]; then
      [[ $2 == --cwd && $3 == "$LIVE_DIR" && $4 == cyc && $5 == -- ]]
      shift 5
      exec cyc "$@"
    fi
    [[ $1 == install && $2 == --cwd && $3 == "$LIVE_DIR" && $4 == --frozen-lockfile ]]
    ;;
  cyc)
    [[ $1 == --config && $2 == "$CYC_CONFIG" && $3 == machines ]]
    if [[ $SCENARIO == rollback-failure || ( $SCENARIO == offline && $(cat "$STATE_DIR/attempt") == 1 ) ]]; then
      printf '%s-suffix online cyclades\n%s offline cyclades\n' "$MACHINE_NAME" "$MACHINE_NAME"
    else
      printf '%s online cyclades\n' "$MACHINE_NAME"
    fi
    ;;
  chown) ;;
  curl)
    cat > "$STATE_DIR/curl-stdin"
    cat "$STATE_DIR/curl-stdin" >&2
    ;;
  *) exit 99 ;;
esac
`;

// macOS has flock(2) but does not ship the flock CLI.
const fakeFlock = `#!/usr/bin/env python3
import fcntl, sys
assert sys.argv[1] == "-n"
try:
    fcntl.flock(int(sys.argv[2]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
`;

const lockHolder = `
import fcntl, os, subprocess, sys
with open(os.environ["LOCK_FILE"], "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    sys.exit(subprocess.call(sys.argv[1:]))
`;

class DeploymentFixture {
  readonly path = mkdtempSync(join(tmpdir(), "cyclades-deploy-"));
  readonly bin = join(this.path, "bin");
  readonly live = join(this.path, "live");
  readonly origin = join(this.path, "origin");
  readonly state = join(this.path, "state");
  readonly delos = join(this.path, "delos");
  readonly telegram = join(this.path, "telegram");
  readonly backups = join(this.path, "backups");
  readonly env = {
    PATH: `${this.bin}:${process.env.PATH}`,
    HOME: this.path,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C",
    LIVE_DIR: this.live,
    STATE_DIR: this.state,
    DELOS_DATA_DIR: this.delos,
    TELEGRAM_DATA_DIR: this.telegram,
    BACKUP_DIR: this.backups,
    LOCK_FILE: join(this.path, "deploy.lock"),
    DELOS_UNIT: "test-delos",
    MOTU_UNIT: "test-motu",
    WEB_UNIT: "test-web",
    TELEGRAM_UNIT: "test-telegram",
    SERVICE_USER: "test-ubuntu",
    SERVICE_GROUP: "test-group",
    MACHINE_NAME: "test-hangar",
    BUN_BIN: "bun",
    CYC_CONFIG: join(this.path, "cyc config.json"),
    BOT_TOKEN_FILE: join(this.path, "bot.token"),
    FALLBACK_CHAT_ID: "-123456",
    HEALTH_START_SECONDS: "0",
    HEALTH_OBSERVE_SECONDS: "0",
    REAL_GIT: Bun.which("git") ?? "git",
  };

  [Symbol.dispose]() {
    rmSync(this.path, { recursive: true, force: true });
  }

  git(...args: string[]) {
    const result = Bun.spawnSync(
      [
        this.env.REAL_GIT,
        "-c",
        "user.name=Deploy Test",
        "-c",
        "user.email=test@example.test",
        ...args,
      ],
      { env: this.env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  prepare() {
    for (const path of [
      this.bin,
      this.state,
      this.delos,
      this.telegram,
      this.backups,
    ]) {
      mkdirSync(path);
    }
    writeFileSync(join(this.delos, "delos.sqlite"), "old database");
    writeFileSync(join(this.telegram, "state"), "old telegram data");
    writeFileSync(this.env.BOT_TOKEN_FILE, `${botToken}\n`);
    for (const name of [
      "runuser",
      "git",
      "systemctl",
      "bun",
      "cyc",
      "chown",
      "curl",
    ]) {
      writeFileSync(
        join(this.bin, name),
        `#!/bin/bash\ncommand_name=${name}\n${fakeCommands}`,
        { mode: 0o755 },
      );
    }
    if (!Bun.which("flock")) {
      const path = join(this.bin, "flock");
      writeFileSync(path, fakeFlock);
      chmodSync(path, 0o755);
    }
  }

  setup() {
    this.prepare();
    this.git("init", "--initial-branch=main", this.origin);
    this.git("-C", this.origin, "commit", "--allow-empty", "-m", "live");
    this.git("clone", "--no-local", this.origin, this.live);
    this.git("-C", this.origin, "commit", "--allow-empty", "-m", "main update");
    return {
      from: this.git("-C", this.live, "rev-parse", "HEAD"),
      to: this.git("-C", this.origin, "rev-parse", "HEAD"),
    };
  }

  rehearsalCommit() {
    const from = this.git("-C", this.live, "rev-parse", "HEAD");
    this.git("-C", this.live, "commit", "--allow-empty", "-m", "rehearsal");
    const target = this.git("-C", this.live, "rev-parse", "HEAD");
    this.git("-C", this.live, "checkout", "--detach", from);
    return target;
  }

  request(commit: string, extra: Record<string, unknown> = {}) {
    writeFileSync(
      join(this.state, "request.json"),
      JSON.stringify({ deploymentId, commit, ...extra }),
    );
  }

  run(scenario: string, args: string[] = []) {
    const command = ["bash", script, ...args];
    const result = Bun.spawnSync(
      scenario === "locked"
        ? ["python3", "-c", lockHolder, ...command]
        : command,
      {
        cwd: this.path,
        env: {
          ...this.env,
          SCENARIO: scenario,
          HEALTH_OBSERVE_SECONDS: scenario === "unstable" ? "1" : "0",
          CYC_BIN: scenario === "success" ? "" : "cyc",
        },
      },
    );
    const journal = result.stdout.toString() + result.stderr.toString();
    const resultPath = join(this.state, "result.json");
    if (!existsSync(resultPath))
      throw new Error(`Missing result.json\n${journal}`);
    const record: unknown = JSON.parse(readFileSync(resultPath, "utf8"));
    const logPath = join(this.state, "commands");
    const commands = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    return { exitCode: result.exitCode, record, commands, journal };
  }
}

test("部署 main 的最新 commit，按順序重啟服務並保留最近五份備份", () => {
  using fixture = new DeploymentFixture();
  const { from, to } = fixture.setup();
  for (let day = 1; day <= 6; day++) {
    mkdirSync(join(fixture.backups, `2022010${day}T000000-${from}`));
  }
  fixture.request(to.toUpperCase());

  const result = fixture.run("success");

  expect(result.exitCode).toBe(0);
  expect(result.record).toEqual({
    deploymentId,
    status: "succeeded",
    step: null,
    from,
    to,
  });
  expect(fixture.git("-C", fixture.live, "rev-parse", "HEAD")).toBe(to);
  expect(
    result.commands
      .split("\n")
      .filter((line) => line.startsWith("systemctl stop")),
  ).toEqual([...units].reverse().map((unit) => `systemctl stop -- ${unit}`));
  expect(
    result.commands
      .split("\n")
      .filter((line) => line.startsWith("systemctl start")),
  ).toEqual(units.map((unit) => `systemctl start -- ${unit}`));
  expect(result.commands).toContain("systemctl reset-failed");
  expect(result.commands).toContain("runuser -u test-ubuntu -- bun run");
  expect(result.commands).toContain("--frozen-lockfile");
  const backups = readdirSync(fixture.backups).sort();
  expect(backups).toHaveLength(5);
  expect(backups[0]).toBe(`20220103T000000-${from}`);
  const latest = backups.at(-1);
  if (!latest) throw new Error("Missing backup");
  expect(
    readFileSync(
      join(fixture.backups, latest, "delos", "delos.sqlite"),
      "utf8",
    ),
  ).toBe("old database");
});

test("目標機器離線時回滾 commit、資料與擁有者，清除新 WAL 和 shm", () => {
  using fixture = new DeploymentFixture();
  const { from, to } = fixture.setup();
  fixture.request(to);

  const result = fixture.run("offline");

  expect(result.exitCode).not.toBe(0);
  expect(result.record).toEqual({
    deploymentId,
    status: "rolledBack",
    step: "health-check",
    from,
    to,
  });
  expect(fixture.git("-C", fixture.live, "rev-parse", "HEAD")).toBe(from);
  expect(readdirSync(fixture.delos)).toEqual(["delos.sqlite"]);
  expect(readFileSync(join(fixture.delos, "delos.sqlite"), "utf8")).toBe(
    "old database",
  );
  expect(readFileSync(join(fixture.telegram, "state"), "utf8")).toBe(
    "old telegram data",
  );
  expect(result.commands).toContain(
    `chown -R -- test-ubuntu:test-group ${fixture.delos} ${fixture.telegram}`,
  );
  expect(result.commands).toContain("--frozen-lockfile --offline");
  expect(result.commands).not.toContain("curl ");
});

test("觀察期內 NRestarts 增加時回滾", () => {
  using fixture = new DeploymentFixture();
  const { from, to } = fixture.setup();
  fixture.request(to);

  const result = fixture.run("unstable");

  expect(result.record).toEqual({
    deploymentId,
    status: "rolledBack",
    step: "health-check",
    from,
    to,
  });
});

test("回滾健康檢查失敗時通知，token 只透過 curl stdin 傳入", () => {
  using fixture = new DeploymentFixture();
  const { from, to } = fixture.setup();
  fixture.request(to);

  const result = fixture.run("rollback-failure");

  expect(result.exitCode).not.toBe(0);
  expect(result.record).toEqual({
    deploymentId,
    status: "failed",
    step: "rollback-health-check",
    from,
    to,
  });
  expect(result.commands).toContain("--silent --fail --max-time 15 --config -");
  expect(result.commands).toContain('"chat_id": "-123456"');
  expect(result.commands).not.toContain(botToken);
  expect(result.journal).not.toContain(botToken);
  expect(readFileSync(join(fixture.state, "curl-stdin"), "utf8")).toContain(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
  );
});

test.each([
  ["ID 格式錯誤", { deploymentId: "not-a-uuid" }],
  ["commit 格式錯誤", { commit: "--help" }],
  ["commit 結尾有換行", { commit: `${"a".repeat(40)}\n` }],
])("拒絕格式不合法的請求（%s）", (_, extra) => {
  using fixture = new DeploymentFixture();
  fixture.prepare();
  fixture.request("a".repeat(40), extra);

  const result = fixture.run("invalid");

  expect(result.exitCode).not.toBe(0);
  expect(result.record).toEqual({
    deploymentId: null,
    status: "failed",
    step: "validate-request",
    from: null,
    to: null,
  });
  expect(result.commands).toBe("");
});

test("拒絕不在 origin/main 的 commit，即使請求檔要求放行", () => {
  using fixture = new DeploymentFixture();
  fixture.setup();
  const to = fixture.rehearsalCommit();
  fixture.request(to, { allowNonMain: true });

  const result = fixture.run("reject");

  expect(result.exitCode).not.toBe(0);
  expect(result.record).toEqual({
    deploymentId,
    status: "failed",
    step: "verify-main",
    from: null,
    to,
  });
  expect(result.commands).not.toContain("systemctl stop");
});

test("--allow-non-main 可部署已抓到本機的測試 commit", () => {
  using fixture = new DeploymentFixture();
  const { from } = fixture.setup();
  const to = fixture.rehearsalCommit();
  fixture.request(to);

  const result = fixture.run("allow", ["--allow-non-main"]);

  expect(result.exitCode).toBe(0);
  expect(result.record).toEqual({
    deploymentId,
    status: "succeeded",
    step: null,
    from,
    to,
  });
  expect(fixture.git("-C", fixture.live, "rev-parse", "HEAD")).toBe(to);
});

test("fetch 失敗時在停服務前寫結果", () => {
  using fixture = new DeploymentFixture();
  fixture.prepare();
  const to = "a".repeat(64);
  fixture.request(to);

  const result = fixture.run("fetch-failure");

  expect(result.exitCode).not.toBe(0);
  expect(result.record).toEqual({
    deploymentId,
    status: "failed",
    step: "fetch",
    from: null,
    to,
  });
  expect(result.commands).not.toContain("systemctl");
});

test("無法完成備份時啟動原服務並保留原資料", () => {
  using fixture = new DeploymentFixture();
  const { from, to } = fixture.setup();
  fixture.request(to);
  rmSync(fixture.telegram, { recursive: true });

  const result = fixture.run("backup-failure");

  expect(result.exitCode).not.toBe(0);
  expect(result.record).toEqual({
    deploymentId,
    status: "failed",
    step: "backup",
    from,
    to,
  });
  expect(readdirSync(fixture.backups)).toEqual([]);
  expect(readFileSync(join(fixture.delos, "delos.sqlite"), "utf8")).toBe(
    "old database",
  );
  expect(result.commands).toContain("systemctl start -- test-delos");
  expect(result.commands).not.toContain("checkout --detach");
});

test("鎖被佔用時保留原有結果", () => {
  using fixture = new DeploymentFixture();
  fixture.prepare();
  const to = "a".repeat(40);
  fixture.request(to);
  const resultPath = join(fixture.state, "result.json");
  const previousResult = JSON.stringify({
    deploymentId: "00000000-0000-4000-8000-000000000000",
    status: "succeeded",
    step: null,
    from: "b".repeat(40),
    to: "c".repeat(40),
  });
  writeFileSync(resultPath, previousResult);

  const result = fixture.run("locked");

  expect(result.exitCode).not.toBe(0);
  expect(result.journal).toBe(
    `Cyclades deployment could not acquire lock: ${fixture.env.LOCK_FILE}\n`,
  );
  expect(readFileSync(resultPath, "utf8")).toBe(previousResult);
  expect(result.commands).toBe("");
});
