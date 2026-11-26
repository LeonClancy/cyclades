import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HookJSONOutput, SDKMessage, SDKResultSuccess, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { transition, type Start, type WorkEvent } from "../src/contract";
import { ClaudeAdapter } from "../src/motu/adapters/claude";
import { resultEvent } from "../src/motu/adapters/claude/output";
import { toolPolicy } from "../src/motu/adapters/claude/policy";
import { allowedEnvironment, deniedReadPaths, isTrustedRepo, parseIsolationConfig } from "../src/motu/isolation";
import { git, isWorkBranch, pushWorkBranch, workBranch } from "../src/motu/git";

const sessionId = "38aa3baf-1462-4b45-999f-709a5f8fb515";
const result = (output: unknown): SDKResultSuccess => ({
  type: "result",
  subtype: "success",
  uuid: "b73ccc41-6c5a-48d9-b22b-1c15bc6f5648",
  session_id: sessionId,
  duration_ms: 10,
  duration_api_ms: 5,
  is_error: false,
  num_turns: 1,
  stop_reason: "end_turn",
  total_cost_usd: 0.01,
  usage: {} as SDKResultSuccess["usage"],
  modelUsage: {
    claude: {
      inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 1, cacheCreationInputTokens: 1,
      webSearchRequests: 0, costUSD: 0.01, contextWindow: 1000, maxOutputTokens: 100,
    },
  },
  permission_denials: [],
  result: "",
  structured_output: output,
});
const done = result({ status: "done", summary: "完成" });
const decision = result({ status: "needs_decision", summary: "待回答", question: "語氣？", options: ["正式", "輕鬆"] });

type SDK = NonNullable<ConstructorParameters<typeof ClaudeAdapter>[1]>;
type Request = Parameters<SDK>[0];
type Run = (request: Request) => AsyncGenerator<SDKMessage>;

function harness(run: Run, approvalTimeoutMs = 5000, pausable = true) {
  const events: WorkEvent[] = [];
  const calls: Request[] = [];
  const interrupts: boolean[] = [];
  const closed: boolean[] = [];
  const adapter = new ClaudeAdapter((event) => events.push(event), (request) => {
    calls.push(request);
    const messages = run(request);
    return {
      [Symbol.asyncIterator]: () => messages,
      async interrupt() { interrupts.push(true); return undefined; },
      close() { closed.push(true); void messages.return(undefined); },
    };
  }, pausable);
  const start: Start = {
    workId: "one", agent: "claude", cwd: process.cwd(), prompt: "開始", machineContext: "測試",
    maxTurns: 15, maxBudgetUsd: 1, isolation: parseIsolationConfig({ approvalTimeoutMs }),
  };
  return { adapter, events, calls, interrupts, closed, start };
}

function prompt(request: Request): AsyncIterator<SDKUserMessage> {
  if (typeof request.prompt === "string") throw new Error("需要 streaming input");
  return request.prompt[Symbol.asyncIterator]();
}

async function hook(request: Request, command: string, toolId = "tool"): Promise<HookJSONOutput> {
  return request.options!.hooks!.PreToolUse![0].hooks[0]({
    hook_event_name: "PreToolUse", session_id: sessionId, cwd: process.cwd(), transcript_path: "/tmp/demo",
    tool_name: "Bash", tool_input: { command, description: "測試理由" }, tool_use_id: toolId,
  }, toolId, { signal: new AbortController().signal });
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error("等待事件逾時");
}

describe("motu 純函式", () => {
  test("只選允許的環境變數，拒絕清單涵蓋登入檔、專案與額外路徑", () => {
    const config = parseIsolationConfig({ extraEnv: ["DEMO"], extraDenyRead: ["~/private", "/vault"] });
    expect(config.approvalTimeoutMs).toBe(1_800_000);
    expect(allowedEnvironment(config, { HOME: "/home/demo", PATH: "/usr/bin", DEMO: "", SECRET: "hidden" }))
      .toEqual({ HOME: "/home/demo", PATH: "/usr/bin", DEMO: "" });
    expect(deniedReadPaths(config, "/home/demo", "/repo")).toEqual([
      "/home/demo/.ssh", "/home/demo/.git-credentials", "/home/demo/.netrc", "/home/demo/.config/gh",
      "/home/demo/.aws", "/home/demo/.config/gcloud", "/home/demo/.kube", "/home/demo/.docker/config.json",
      "/home/demo/.claude", "/home/demo/.claude.json", "/home/demo/.codex/auth.json", "/home/demo/.gemini",
      "/home/demo/.config/cyclades/motu", "/repo/.env", "/repo/.env.*", "/repo/**/.env", "/repo/**/.env.*", "/home/demo/private", "/vault",
    ]);
    expect(() => parseIsolationConfig({ approvalTimeoutMs: 0 })).toThrow();
    expect(() => parseIsolationConfig({ extraEnv: ["X=1"] })).toThrow();
  });

  test("repo 信任只比對機器設定檔列出的完整路徑", () => {
    const config = parseIsolationConfig({ trustedRepos: ["/repos/trusted"] });
    expect(isTrustedRepo("/repos/trusted", config)).toBe(true);
    expect(isTrustedRepo("/repos/trusted/child", config)).toBe(false);
    expect(isTrustedRepo("/repos/trusted-other", config)).toBe(false);
  });

  test("工作 branch 拒絕非專屬分支、注入、空白與換行", async () => {
    expect(workBranch("work_123-A")).toBe("cyclades/work_123-A");
    for (const branch of ["main", "cyclades/", "cyclades/x; rm -rf ~", "cyclades/x　", "cyclades/x\n", "cyclades/--bad", "cyclades/x/y"]) {
      expect(isWorkBranch(branch)).toBe(false);
    }
    await expect(pushWorkBranch("/does-not-exist", "x; rm -rf ~", "/origin.git")).rejects.toThrow("無效的工作 branch");
  });

  test("Bash 讀取具名 .env 直接拒絕", () => {
    for (const command of ["cat .env", "head -n 1 ./dir/.env.local", "wc -c < '.env'", 'cat "/repo/.env.test"']) {
      expect(toolPolicy("Bash", { command }, "/repo")).toEqual({ kind: "deny" });
    }
    expect(toolPolicy("Bash", { command: "cat x.env" }, "/repo")).toEqual({ kind: "automatic" });
  });

  test("區分本機操作、遠端寫入、外部刪除和 git push", () => {
    expect(toolPolicy("Read", { file_path: "/repo/README.md" }, "/repo")).toEqual({ kind: "automatic" });
    expect(toolPolicy("Bash", { command: "git status --short" }, "/repo")).toEqual({ kind: "automatic" });
    expect(toolPolicy("Bash", { command: "rm -rf build" }, "/repo")).toEqual({ kind: "automatic" });
    for (const command of ["gh pr create", "gh release create v1", "npm publish", "curl -X POST https://example.org/path"]) {
      expect(toolPolicy("Bash", { command }, "/repo")).toMatchObject({ kind: "approval", action: { kind: "remoteWrite", command } });
    }
    expect(toolPolicy("Bash", { command: "rm -rf ../other" }, "/repo"))
      .toMatchObject({ kind: "approval", action: { kind: "externalDelete", path: "../other" } });
    for (const command of ["git push", "git push origin branch", "cd /repo && /usr/bin/git -C /repo push origin main", "'git' \"push\""]) {
      expect(toolPolicy("Bash", { command }, "/repo")).toEqual({ kind: "deny" });
    }
    expect(toolPolicy("Bash", { command: "env npm publish" }, "/repo")).toMatchObject({ kind: "approval" });
    expect(toolPolicy("Bash", { command: "env", dangerouslyDisableSandbox: true }, "/repo")).toEqual({ kind: "deny" });
  });

  test("轉換結構化結果並驗證狀態轉換", () => {
    expect(resultEvent(decision)).toMatchObject({ type: "needsDecision", question: "語氣？", options: ["正式", "輕鬆"] });
    expect(resultEvent(done)).toEqual({ type: "completed", summary: "完成", artifacts: {} });
    expect(resultEvent(result({ status: "needs_decision", summary: "缺問題" }))).toMatchObject({ type: "failed" });
    expect(transition("running", "awaitingApproval")).toBe("awaitingApproval");
    expect(transition("awaitingApproval", "idleWithTodo")).toBe("idleWithTodo");
    expect(transition("idleWithTodo", "running")).toBe("running");
    expect(() => transition("stopped", "running")).toThrow();
  });
});

describe("Claude adapter 假 SDK", () => {
  test("稽核、用量、需求決策與同一 session resume 的事件順序", async () => {
    const { adapter, events, calls, start } = harness(async function* (request) {
      const first = await prompt(request).next();
      expect(first.value.message.content).toBe(request.options?.resume ? "正式" : "開始");
      if (!request.options?.resume) {
        expect(request.options?.settingSources).toEqual([]);
        expect(request.options?.strictMcpConfig).toBe(true);
        expect(request.options?.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
        expect(request.options?.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
        for (const path of [".git/config", ".git/hooks", ".git/info"]) {
          const absolute = join(process.cwd(), path);
          const settings = request.options?.settings;
          if (!settings || typeof settings === "string") throw new Error("需要 inline settings");
          expect(request.options?.sandbox?.filesystem?.denyWrite).toContain(absolute);
          expect(settings.permissions?.deny).toContain(`Edit(/${absolute}/**)`);
          expect(settings.permissions?.deny).toContain(`Write(/${absolute}/**)`);
        }
        expect(request.options?.allowedTools).toContain("Edit");
        expect(request.options?.disallowedTools).toContain("AskUserQuestion");
        expect(await hook(request, "git add README.md")).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
        yield decision;
      } else {
        yield done;
      }
    });
    adapter.start(start);
    await until(() => adapter.status("one") === "awaitingDecision");
    expect(events.map(({ type }) => type)).toEqual(["started", "toolCall", "usage", "needsDecision"]);
    expect(events[2]).toMatchObject({ inputTokens: 5, outputTokens: 3, costUsd: 0.01 });
    adapter.send("one", "正式");
    await until(() => adapter.status("one") === "completed");
    expect(calls[1].options).toMatchObject({ resume: sessionId, maxTurns: 14, maxBudgetUsd: 0.99 });
    expect(events.map(({ type }) => type)).toEqual(["started", "toolCall", "usage", "needsDecision", "usage", "completed"]);
    expect(JSON.stringify(events)).not.toContain(sessionId);
  });

  test("執行中傳話沿用串流，核准只放行這筆呼叫", async () => {
    const { adapter, events, calls, start } = harness(async function* (request) {
      const messages = prompt(request);
      expect((await messages.next()).value.message.content).toBe("開始");
      expect((await messages.next()).value.message.content).toBe("補充");
      expect(await hook(request, "gh pr create")).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
      expect(await hook(request, "npm publish")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await hook(request, "git push origin main")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      yield done;
    }, 5000, false);
    adapter.start(start);
    adapter.send("one", "補充");
    await until(() => adapter.status("one") === "awaitingApproval");
    const ask = events.find((event) => event.type === "needsApproval")!;
    expect(ask).toMatchObject({ pausable: false, reason: "測試理由" });
    await adapter.answerApproval("one", ask.approvalId, "allow");
    await until(() => events.filter((event) => event.type === "needsApproval").length === 2);
    const deny = events.filter((event) => event.type === "needsApproval")[1];
    await adapter.answerApproval("one", deny.approvalId, "deny");
    await until(() => adapter.status("one") === "completed");
    expect(calls).toHaveLength(1);
    expect(events.map(({ type }) => type)).toEqual([
      "started", "toolCall", "needsApproval", "toolCall", "needsApproval", "toolCall", "usage", "completed",
    ]);
  });

  test("逾時拒絕，後續只在收到核准後開新回合", async () => {
    const { adapter, events, calls, start } = harness(async function* (request) {
      await prompt(request).next();
      const answer = await hook(request, "npm publish");
      expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: request.options?.resume ? "allow" : "deny" } });
      yield done;
    }, 50, false);
    adapter.start(start);
    await until(() => events.some((event) => event.type === "approvalExpired"));
    expect(adapter.status("one")).toBe("idleWithTodo");
    const expired = events.find((event) => event.type === "approvalExpired")!;
    expect(calls).toHaveLength(1);
    await adapter.answerApproval("one", expired.approvalId, "allow");
    await until(() => adapter.status("one") === "completed");
    expect(calls[1].options?.resume).toBe(sessionId);
    expect(events.filter((event) => event.type === "needsApproval")).toHaveLength(1);
  });

  test("停止等待中的核准會中斷串流並拒絕原呼叫", async () => {
    let resolution: HookJSONOutput | undefined;
    const { adapter, events, interrupts, start } = harness(async function* (request) {
      await prompt(request).next();
      resolution = await hook(request, "gh release create v2");
      yield done;
    }, 5000, false);
    adapter.start(start);
    await until(() => adapter.status("one") === "awaitingApproval");
    const ask = events.find((event) => event.type === "needsApproval")!;
    await adapter.answerApproval("one", ask.approvalId, "stop");
    await until(() => !!resolution);
    expect(adapter.status("one")).toBe("stopped");
    expect(interrupts).toEqual([true]);
    expect(resolution).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(events.map(({ type }) => type)).toEqual(["started", "toolCall", "needsApproval", "stopped"]);
  });

  for (const answer of ["allow", "deny", "stop"] as const) {
    test(`原生 defer 釋放 query，處理 ${answer}`, async () => {
      const command = "curl -X POST http://127.0.0.1:1/demo";
      const { adapter, events, calls, closed, interrupts, start } = harness(async function* (request) {
        if (!request.options?.resume) {
          expect(await hook(request, command)).toMatchObject({ hookSpecificOutput: { permissionDecision: "defer" } });
          yield {
            ...done, stop_reason: "tool_deferred",
            deferred_tool_use: { id: "tool", name: "Bash", input: { command } },
          };
        } else {
          expect(await hook(request, command, "wrong-id")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
          expect(await hook(request, command + "/changed")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
          expect(await hook(request, command)).toMatchObject({ hookSpecificOutput: { permissionDecision: answer } });
          expect(await hook(request, command)).toMatchObject({ hookSpecificOutput: { permissionDecision: "defer" } });
          yield done;
        }
      }, 1);
      adapter.start(start);
      await until(() => adapter.status("one") === "paused");
      expect(closed).toHaveLength(1);
      await Bun.sleep(10);
      expect(events.map(({ type }) => type)).toEqual(["started", "toolCall", "usage", "needsApproval"]);
      const approval = events.find((event) => event.type === "needsApproval")!;
      expect(approval).toMatchObject({ pausable: true, action: { command, kind: "remoteWrite" } });
      await adapter.answerApproval("one", approval.approvalId, answer);
      if (answer === "stop") {
        expect(adapter.status("one")).toBe("stopped");
        expect(calls).toHaveLength(1);
        expect(interrupts).toHaveLength(0);
      } else {
        await until(() => adapter.status("one") === "completed");
        expect(calls[1].options?.resume).toBe(sessionId);
      }
    });
  }
});

test("motu 忽略來源 repo 的 remote、URL rewrite 和核心設定，只推送指定工作 branch", async () => {
  const scratch = join(process.cwd(), ".demo");
  await mkdir(scratch, { recursive: true });
  const fixture = await mkdtemp(join(scratch, "git-test."));
  try {
    await git(fixture, ["init", "--quiet", "--initial-branch=main", "repo"]);
    await git(fixture, ["init", "--quiet", "--bare", "--initial-branch=main", "origin.git"]);
    await git(fixture, ["init", "--quiet", "--bare", "--initial-branch=main", "decoy.git"]);
    const repo = join(fixture, "repo");
    const origin = join(fixture, "origin.git");
    const decoy = join(fixture, "decoy.git");
    await git(repo, ["remote", "add", "origin", decoy]);
    await git(repo, [
      "-c", "user.name=Cyclades Test", "-c", "user.email=test@example.invalid",
      "-c", "core.hooksPath=/dev/null",
      "commit", "--allow-empty", "--no-gpg-sign", "-m", "fixture",
    ]);
    await git(repo, ["branch", workBranch("one")]);
    await git(repo, ["pack-refs", "--all"]);
    await git(repo, ["config", `url.${decoy}.insteadOf`, origin]);
    await git(repo, ["config", "remote.origin.pushurl", decoy]);
    await git(repo, ["config", "remote.origin.push", "refs/heads/main:refs/heads/main"]);
    await git(repo, ["config", "core.sshCommand", "false"]);
    await git(repo, ["config", "credential.helper", "cyclades-fixture"]);
    await pushWorkBranch(repo, "one", origin);
    expect(await git(origin, ["for-each-ref", "--format=%(refname)"])).toBe("refs/heads/cyclades/one");
    expect(await git(decoy, ["for-each-ref", "--format=%(refname)"])).toBe("");
    expect(await git(origin, ["rev-parse", "refs/heads/cyclades/one"])).toBe(await git(repo, ["rev-parse", "HEAD"]));
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
