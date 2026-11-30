import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  type ChatNotification,
  type ChatToolCall,
  ChatTurnIdSchema,
  DeploymentIdSchema,
  type EventRecord,
  type ExecutionEvent,
  type MotuChatReportParams,
  MotuRegisterParamsSchema,
  MotuReportParamsSchema,
  RpcNotificationSchema,
  RpcRequestSchema,
  SessionIdSchema,
  WorkIdSchema,
} from "@cyclades/contract";
import { z } from "zod";
import { connectDelos } from "../../delos/src/io/client";
import { startDelos } from "../../delos/src/main";
import { createMotuChats } from "../src/control/chat";
import { createMotu } from "../src/control/motu";
import type {
  AdapterFactory,
  ArchonMcpEndpoint,
  MotuPorts,
  MotuSettings,
} from "../src/control/ports";
import {
  claudeCapabilities,
  createClaudeChatSession,
  createClaudeSession,
  probeClaudeCapabilities,
} from "../src/io/adapters/claude/session";
import {
  codexCapabilities,
  createCodexSession,
  probeCodexCapabilities,
} from "../src/io/adapters/codex/session";
import {
  createGeminiChatSession,
  createGeminiSession,
  geminiCapabilities,
  probeGeminiCapabilities,
} from "../src/io/adapters/gemini/session";
import { readMotuConfig } from "../src/io/config";
import { linkDelos } from "../src/io/delos";
import {
  fastForwardBase,
  prepareWorktree,
  pushWorktree,
  refreshBase,
} from "../src/io/git";
import { parseGeminiOutput } from "../src/logic/gemini";
import { parseShortstat } from "../src/logic/git-remote";
import {
  claudeEffortOptions,
  codexEffort,
  isSecretEnvName,
  untrustedAgentFiles,
} from "../src/logic/isolation";
import { mergeFailure } from "../src/logic/merge";
import { shellPathWords } from "../src/logic/shell";
import { startMotu } from "../src/main";

const claudeSession = createClaudeSession.bind(undefined, claudeEffortOptions);

const root = resolve(import.meta.dir, "../../..");

async function unexpectedMerge(): Promise<never> {
  throw new Error("Unexpected merge request.");
}

function fixture() {
  const path = mkdtempSync(join(root, "node_modules", "motu-test-"));
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Motu Test",
      "-c",
      "user.email=motu@example.test",
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stderr: "pipe",
    },
  );
  if (!result.success) throw new Error("Fixture Git command failed.");
  return result.stdout.toString().trim();
}

async function until<T>(
  read: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = AbortSignal.timeout(3_000);
  while (!deadline.aborted) {
    const result = await read();
    if (result !== undefined) return result;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for the test state.");
}

async function token(
  path: string,
  dataDir: string,
  role: "cli" | "motu" | "telegram",
  name: string,
) {
  const config = join(path, "delos.json");
  await Bun.write(config, JSON.stringify({ dataDir }));
  const out = join(path, `${role}.token`);
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      "delos",
      "--",
      "token",
      "issue",
      "--role",
      role,
      "--name",
      name,
      "--out",
      out,
      "--config",
      config,
    ],
    {
      cwd: root,
      stdout: "ignore",
      stderr: "ignore",
      signal: AbortSignal.timeout(5_000),
    },
  );
  expect(await child.exited).toBe(0);
  return out;
}

function config(path: string): MotuSettings {
  return {
    name: "desk",
    dataDir: join(path, "motu"),
    environment: { HOME: path, EXTRA: "private-fixture" },
    home: path,
    extraEnv: ["EXTRA"],
    deniedPaths: [],
    readablePaths: [],
    privatePaths: [],
    allowedDomains: [],
    allowWeb: true,
    repos: {
      demo: {
        path: join(path, "demo"),
        trusted: false,
        allowWeb: true,
        disabledTools: [],
        pushDestination: join(path, "origin.git"),
      },
    },
  };
}

const unusedDeployment = {
  readLive: unexpectedDeployment,
  requestDeploy: unexpectedDeployment,
  readDeployResult: unexpectedDeployment,
  markDeployReported: unexpectedDeployment,
};

async function unexpectedDeployment(): Promise<never> {
  throw new Error("Unexpected deployment I/O.");
}

function mockClaude(create: AdapterFactory): MotuPorts["adapters"] {
  return {
    claude: { capabilities: claudeCapabilities, create },
    codex: undefined,
    gemini: undefined,
  };
}

test("motu reports failed for unknown repos and unknown work using the delos cursor", async () => {
  await using motu = createMotu(config("/temporary"), {
    ...unusedDeployment,
    fastForwardBase: unexpectedMerge,
    async refreshBase() {
      throw new Error("Must not refresh a local repo.");
    },
    async prepare() {
      throw new Error("Must not prepare.");
    },
    async publish() {
      throw new Error("Must not publish.");
    },
    async audit() {},
    adapters: { claude: undefined, codex: undefined, gemini: undefined },
  });
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  motu.command({
    jsonrpc: "2.0",
    method: "exec.start",
    params: {
      workId,
      agent: "claude",
      motuSeq: 0,
      repo: "missing",
      prompt: "fixture",
    },
  });
  const first = motu.peek();
  if (first === undefined) throw new Error("Missing failure report.");
  expect(first).toEqual({
    motuSeq: 1,
    event: { type: "failed", workId, reason: "executionError" },
  });
  motu.acknowledge(first, true);
  motu.command({
    jsonrpc: "2.0",
    method: "exec.send",
    params: { workId, motuSeq: 7, text: "fixture" },
  });
  expect(motu.peek()).toEqual({
    motuSeq: 8,
    event: { type: "failed", workId, reason: "executionError" },
  });
});

test.each(["/temporary/work", "/temporary/git"])(
  "motu blocks readable paths that overlap writable work paths under %s",
  async (path) => {
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    let startedAdapter = false;
    await using motu = createMotu(
      { ...config("/temporary"), readablePaths: [path] },
      {
        ...unusedDeployment,
        fastForwardBase: unexpectedMerge,
        async refreshBase() {
          throw new Error("Must not refresh a local repo.");
        },
        async prepare() {
          return {
            path: "/temporary/work",
            cacheDir: "/temporary/work-cache",
            branch: `cyclades/${workId}/work`,
            base: "fixture",
            gitCommonDir: "/temporary/git",
            gitMetadata: [],
            gitWritable: ["/temporary/git/objects"],
            tracked: [],
          };
        },
        async publish() {
          throw new Error("Must not publish.");
        },
        async audit() {},
        adapters: mockClaude(() => {
          startedAdapter = true;
          throw new Error("Must not start the adapter.");
        }),
      },
    );
    motu.command({
      jsonrpc: "2.0",
      method: "exec.start",
      params: {
        workId,
        motuSeq: 0,
        repo: "demo",
        agent: "claude",
        prompt: "fixture",
      },
    });
    expect((await until(() => motu.peek())).event).toEqual({
      type: "failed",
      workId,
      reason: "executionError",
    });
    expect(startedAdapter).toBe(false);
  },
);

test("motu reports failed when a previous worktree still uses the old branch layout", async () => {
  using temp = fixture();
  const settings = config(temp.path);
  const repo = settings.repos.demo;
  if (repo === undefined) throw new Error("Missing fixture repo.");
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const oldBranch = `cyclades/${workId}`;
  git(temp.path, "init", "-b", "main", repo.path);
  git(repo.path, "commit", "--allow-empty", "-m", "Base");
  const oldPath = join(settings.dataDir, "worktrees", workId);
  git(repo.path, "worktree", "add", "-b", oldBranch, "--", oldPath);
  let started = false;
  await using motu = createMotu(settings, {
    ...unusedDeployment,
    fastForwardBase: unexpectedMerge,
    async refreshBase() {
      throw new Error("Must not refresh a local repo.");
    },
    prepare(selected, id, signal) {
      return prepareWorktree(settings.dataDir, selected, id, signal);
    },
    async publish() {
      throw new Error("Must not publish an old worktree.");
    },
    async audit() {},
    adapters: mockClaude(() => {
      started = true;
      throw new Error("Must not start an agent on an old worktree.");
    }),
  });
  motu.command({
    jsonrpc: "2.0",
    method: "exec.start",
    params: {
      workId,
      agent: "claude",
      motuSeq: 0,
      repo: "demo",
      prompt: "fixture",
    },
  });
  expect((await until(() => motu.peek())).event).toEqual({
    type: "failed",
    workId,
    reason: "executionError",
  });
  expect(started).toBe(false);
  expect(git(oldPath, "branch", "--show-current")).toBe(oldBranch);
});

test("motu resumes with a message received while the prior completion is publishing", async () => {
  const publishing = Promise.withResolvers<void>();
  const donePublishing = Promise.withResolvers<void>();
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const messages: (string | undefined)[] = [];
  await using motu = createMotu(config("/temporary"), {
    ...unusedDeployment,
    fastForwardBase: unexpectedMerge,
    async refreshBase() {
      throw new Error("Must not refresh a local repo.");
    },
    async prepare() {
      return {
        path: "/temporary/work",
        cacheDir: "/temporary/work-cache",
        branch: `cyclades/${workId}/work`,
        base: "fixture",
        gitCommonDir: "/temporary/git",
        gitMetadata: [],
        gitWritable: [],
        tracked: [],
      };
    },
    async publish() {
      publishing.resolve();
      await donePublishing.promise;
      return { branch: `cyclades/${workId}` };
    },
    async audit() {},
    adapters: mockClaude(() => {
      return {
        async run({ onTools, text }) {
          messages.push(text);
          await onTools(["Read", "Edit", "Write", "Glob", "Grep", "Bash"]);
          return { type: "completed", summary: "Done." };
        },
        steer() {
          return false;
        },
        async interrupt() {},
        [Symbol.dispose]() {},
      };
    }),
  });
  motu.command({
    jsonrpc: "2.0",
    method: "exec.start",
    params: {
      workId,
      motuSeq: 0,
      repo: "demo",
      agent: "claude",
      prompt: "First request",
    },
  });
  await publishing.promise;
  const started = motu.peek();
  if (started === undefined) throw new Error("Work did not start.");
  motu.acknowledge(started, true);
  motu.command({
    jsonrpc: "2.0",
    method: "exec.send",
    params: {
      workId,
      motuSeq: started.motuSeq,
      text: "Second request",
    },
  });
  donePublishing.resolve();
  const completed = await until(() => motu.peek());
  expect(completed.event.type).toBe("completed");
  expect(messages).toEqual(["First request", "Second request"]);
});

test.each(["allow", "deny", "exit", "stop", "answer-stop", "dispose"] as const)(
  "a live approval remains pending until %s",
  async (ending) => {
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    const exited = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    const events: ExecutionEvent[] = [];
    let runs = 0;
    let interrupts = 0;
    let disposals = 0;
    let answer: string | undefined;
    await using motu = createMotu(
      {
        ...config("/temporary"),
        agents: {
          codex: { enabled: true, model: "vendor/default", effort: "low" },
        },
      },
      {
        ...unusedDeployment,
        fastForwardBase: unexpectedMerge,
        async refreshBase() {
          throw new Error("Must not refresh a local repo.");
        },
        async prepare() {
          return {
            path: "/temporary/work",
            cacheDir: "/temporary/work-cache",
            branch: `cyclades/${workId}/work`,
            base: "fixture",
            gitCommonDir: "/temporary/git",
            gitMetadata: [],
            gitWritable: [],
            tracked: [],
          };
        },
        async publish() {
          return { branch: `cyclades/${workId}` };
        },
        async audit() {},
        adapters: {
          claude: {
            capabilities: claudeCapabilities,
            create() {
              throw new Error("Wrong adapter.");
            },
          },
          gemini: undefined,
          codex: {
            capabilities: { ...claudeCapabilities, pausableApproval: false },
            create(settings) {
              expect(settings.model).toBe("vendor/selected");
              expect(settings.effort).toBe("low");
              return {
                exited: exited.promise,
                async run(turn) {
                  runs++;
                  expect(turn.model).toBe(settings.model);
                  expect(turn.effort).toBe(settings.effort);
                  await turn.onTools(turn.tools);
                  try {
                    answer = await turn.onApproval(
                      { kind: "network", domain: "example.test" },
                      "Fixture approval",
                    );
                    return { type: "completed", summary: "Fixture finished." };
                  } finally {
                    returned.resolve();
                  }
                },
                steer() {
                  return false;
                },
                async interrupt() {
                  interrupts++;
                },
                [Symbol.dispose]() {
                  disposals++;
                },
              };
            },
          },
        },
      },
    );
    motu.onReport(() => {
      const report = motu.peek();
      if (report === undefined) return;
      events.push(report.event);
      motu.acknowledge(report, true);
    });
    expect(motu.registration().capabilities).toMatchObject({
      claude: { pausableApproval: true },
      codex: { pausableApproval: false },
    });
    motu.command({
      jsonrpc: "2.0",
      method: "exec.start",
      params: {
        workId,
        agent: "codex",
        model: "vendor/selected",
        motuSeq: 0,
        repo: "demo",
        prompt: "fixture",
      },
    });
    const approval = await until(() =>
      events.find((event) => event.type === "needsApproval"),
    );
    expect(approval).toMatchObject({
      pausable: false,
      action: { kind: "network", domain: "example.test" },
    });
    await Bun.sleep(30);
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "needsApproval",
    ]);
    expect(motu.registration().activeWorkIds).toEqual([workId]);
    expect(answer).toBeUndefined();
    if (ending === "exit") {
      exited.resolve();
    } else if (ending === "stop") {
      motu.command({
        jsonrpc: "2.0",
        method: "exec.stop",
        params: { workId, motuSeq: 2 },
      });
    } else if (ending === "dispose") {
      await motu[Symbol.asyncDispose]();
    } else {
      motu.command({
        jsonrpc: "2.0",
        method: "exec.answerApproval",
        params: {
          workId,
          motuSeq: 2,
          approvalId: approval.approvalId,
          answer: ending === "answer-stop" ? "stop" : ending,
        },
      });
    }
    await returned.promise;
    expect(runs).toBe(1);
    if (ending === "allow" || ending === "deny") {
      expect(answer).toBe(ending);
      await until(() => events.find((event) => event.type === "completed"));
      expect(disposals).toBe(0);
    } else {
      expect(answer).toBeUndefined();
      if (ending === "exit") {
        expect(
          await until(() => events.find((event) => event.type === "failed")),
        ).toMatchObject({
          reason: "interrupted",
        });
      } else if (ending !== "dispose") {
        expect(events.at(-1)?.type).toBe("stopped");
      }
      await until(() => (disposals === 1 ? true : undefined));
      expect(disposals).toBe(1);
      expect(interrupts).toBe(ending === "exit" ? 0 : 1);
    }
    expect(motu.registration().activeWorkIds).toEqual([]);
  },
);

test("Motu config defaults to Claude and accepts validated per-agent settings", async () => {
  using temp = fixture();
  const file = join(temp.path, "config", "motu.json");
  const token = join(temp.path, "config", "motu.token");
  const configDir = join(temp.path, "config");
  await Bun.write(token, "0".repeat(64));
  const raw = {
    delosUrl: "ws://127.0.0.1/",
    tokenFile: token,
    name: "desk",
    dataDir: join(temp.path, "data"),
    repos: {},
  };
  const args = ["--config", file];
  await Bun.write(file, JSON.stringify({ ...raw, approvalTimeoutMs: 100 }));
  const legacy = await readMotuConfig(args);
  expect(legacy.settings.agents).toEqual({ claude: { enabled: true } });
  expect(legacy.settings.readablePaths).toEqual([]);
  expect(legacy).not.toHaveProperty("approvalTimeoutMs");
  await Bun.write(
    file,
    JSON.stringify({
      ...raw,
      agents: {
        claude: { enabled: false },
        codex: { model: "vendor/model", effort: "high", configDir },
      },
    }),
  );
  const updated = await readMotuConfig(args);
  expect(updated.settings.agents).toEqual({
    claude: { enabled: false },
    codex: { enabled: true, model: "vendor/model", effort: "high", configDir },
  });
  await Bun.write(
    file,
    JSON.stringify({ ...raw, agents: { claude: { effort: "highest" } } }),
  );
  await expect(readMotuConfig(args)).rejects.toThrow();
});

test("Motu resolves machine readable paths and rejects overlap with protected paths", async () => {
  using temp = fixture();
  const file = join(temp.path, "config", "motu.json");
  const token = join(temp.path, "token", "motu.token");
  const tool = join(temp.path, "tools", "bin", "bun");
  const toolLink = join(temp.path, "bun-link");
  const blocked = join(temp.path, "protected", "file");
  const blockedLink = join(temp.path, "blocked-link");
  const agentDir = join(temp.path, "login");
  const login = join(agentDir, "auth.json");
  const dataDir = join(temp.path, "data");
  await Bun.write(token, "0".repeat(64));
  await Bun.write(tool, "fixture");
  await Bun.write(blocked, "fixture");
  await Bun.write(login, "fixture");
  await Bun.write(join(dataDir, "audit", "work.jsonl"), "fixture");
  symlinkSync(tool, toolLink);
  symlinkSync(blocked, blockedLink);
  const raw = {
    delosUrl: "ws://127.0.0.1/",
    tokenFile: token,
    name: "desk",
    dataDir,
    repos: {},
    agents: { codex: { enabled: false, configDir: agentDir } },
    deniedPaths: [blockedLink],
  };
  const args = ["--config", file];
  await Bun.write(file, JSON.stringify({ ...raw, readablePaths: [toolLink] }));
  expect((await readMotuConfig(args)).settings.readablePaths).toEqual([tool]);

  for (const path of [
    blocked,
    join(temp.path, "protected"),
    login,
    join(temp.path, "config"),
    join(temp.path, "token"),
    join(dataDir, "audit"),
  ]) {
    await Bun.write(file, JSON.stringify({ ...raw, readablePaths: [path] }));
    await expect(readMotuConfig(args)).rejects.toThrow(
      /outside protected paths/,
    );
  }

  for (const invalid of [
    { readablePaths: ["tools/bin/bun"] },
    { readablePaths: [join(temp.path, "missing")] },
    {
      repos: {
        demo: {
          path: temp.path,
          pushDestination: temp.path,
          readablePaths: [tool],
        },
      },
    },
  ]) {
    await Bun.write(file, JSON.stringify({ ...raw, ...invalid }));
    await expect(readMotuConfig(args)).rejects.toThrow();
  }
});

test("Motu validates remote settings and denies both SSH path aliases and real paths", async () => {
  using temp = fixture();
  const file = join(temp.path, "config", "motu.json");
  const token = join(temp.path, "config", "motu.token");
  const key = join(temp.path, "key");
  const knownHosts = join(temp.path, "hosts");
  const keyLink = join(temp.path, "key-link");
  await Bun.write(token, "0".repeat(64));
  await Bun.write(key, "fixture");
  await Bun.write(knownHosts, "fixture");
  symlinkSync(key, keyLink);
  const raw = {
    delosUrl: "ws://127.0.0.1/",
    tokenFile: token,
    name: "desk",
    dataDir: join(temp.path, "data"),
  };
  const remote = {
    url: "git@github.com:example/demo.git",
    baseBranch: "release/main",
    sshKeyFile: keyLink,
    knownHostsFile: knownHosts,
  };
  const args = ["--config", file];
  await Bun.write(
    file,
    JSON.stringify({ ...raw, repos: { demo: { path: temp.path, remote } } }),
  );
  const { settings } = await readMotuConfig(args);
  expect(settings.repos.demo?.remote?.sshKeyFile).toBe(key);
  expect(settings.privatePaths).toEqual(
    expect.arrayContaining([key, keyLink, knownHosts]),
  );

  const invalid = [
    { path: temp.path },
    {
      path: temp.path,
      remote: { ...remote, url: "https://github.com/example/demo.git" },
    },
    { path: temp.path, remote: { ...remote, baseBranch: "main..old" } },
    { path: temp.path, remote: { ...remote, sshKeyFile: `${key} bad` } },
    { path: temp.path, remote: { ...remote, knownHostsFile: "relative" } },
  ];
  for (const demo of invalid) {
    await Bun.write(file, JSON.stringify({ ...raw, repos: { demo } }));
    await expect(readMotuConfig(args)).rejects.toThrow();
  }
});

test("Motu publishes and updates a rebased work branch against the refreshed base", async () => {
  using temp = fixture();
  const upstream = join(temp.path, "upstream");
  const local = join(temp.path, "local");
  const bare = join(temp.path, "remote.git");
  git(temp.path, "init", "--bare", bare);
  git(temp.path, "init", "-b", "main", upstream);
  await Bun.write(join(upstream, "README"), "original\n");
  git(upstream, "add", "README");
  git(upstream, "commit", "-m", "Original");
  git(temp.path, "clone", "--", upstream, local);
  const original = git(local, "rev-parse", "HEAD");
  git(local, "config", "core.logAllRefUpdates", "false");
  await Bun.write(join(upstream, "README"), "original\nfrom remote\n");
  git(upstream, "commit", "-am", "Remote base");
  const base = git(upstream, "rev-parse", "HEAD");
  git(upstream, "push", "--", bare, "main");

  const repo = {
    path: local,
    trusted: false,
    allowWeb: true,
    disabledTools: [],
    pushDestination: join(temp.path, "unused"),
    remote: {
      url: bare,
      baseBranch: "main",
      sshKeyFile: "/fixture/key",
      knownHostsFile: "/fixture/known_hosts",
    },
  };
  const environment = () => ({ GIT_ALLOW_PROTOCOL: "file" }) as const;
  const signal = AbortSignal.timeout(10_000);
  expect(await refreshBase(temp.path, environment, repo, signal)).toEqual({
    ok: true,
    base,
  });
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const worktree = await prepareWorktree(temp.path, repo, workId, signal);
  const localBranch = `cyclades/${workId}/work`;
  expect(git(worktree.path, "branch", "--show-current")).toBe(localBranch);
  expect(worktree.branch).toBe(localBranch);
  const common = git(
    worktree.path,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const workGit = git(worktree.path, "rev-parse", "--absolute-git-dir");
  expect(worktree.gitWritable).toEqual([
    workGit,
    join(common, "objects"),
    join(common, "refs", "heads", "cyclades", workId),
    join(common, "logs", "refs", "heads", "cyclades", workId),
  ]);
  expect(
    worktree.gitWritable.every((path) => statSync(path).isDirectory()),
  ).toBe(true);
  expect(statSync(join(workGit, "objects", "info")).isDirectory()).toBe(true);
  expect(worktree.cacheDir).toBe(join(workGit, "cyclades-cache"));
  expect(statSync(worktree.cacheDir).isDirectory()).toBe(true);
  expect(git(worktree.path, "status", "--porcelain")).toBe("");
  expect(worktree.base).toBe(base);
  expect(worktree.baseRef).toBe("refs/cyclades/base/main");
  expect(git(worktree.path, "rev-parse", "HEAD")).toBe(base);
  await Bun.write(
    join(worktree.path, "README"),
    "original\nfrom remote\nfrom work\n",
  );
  git(worktree.path, "commit", "-am", "Work");
  const commit = git(worktree.path, "rev-parse", "HEAD");
  await Bun.write(join(upstream, "upstream-only"), "another change\n");
  git(upstream, "add", "upstream-only");
  git(upstream, "commit", "-m", "Advance upstream");
  const advanced = git(upstream, "rev-parse", "HEAD");
  git(upstream, "push", "--", bare, "main");
  expect(await refreshBase(temp.path, environment, repo, signal)).toEqual({
    ok: true,
    base: advanced,
  });
  expect(
    await pushWorktree(
      temp.path,
      { environment, parseShortstat },
      repo,
      worktree,
      signal,
    ),
  ).toEqual({
    branch: `cyclades/${workId}`,
    commit,
    diffStat: { files: 2, insertions: 1, deletions: 1 },
  });
  const workRef = `refs/heads/cyclades/${workId}`;
  const merge = (commit: string) =>
    fastForwardBase(
      temp.path,
      environment,
      mergeFailure,
      repo,
      { branch: `cyclades/${workId}`, commit },
      signal,
    );
  expect(git(bare, "rev-parse", workRef)).toBe(commit);
  expect(git(bare, "branch", "--list", localBranch)).toBe("");
  expect(await merge(commit)).toBe("notFastForward");
  expect(git(bare, "rev-parse", "refs/heads/main")).toBe(advanced);
  expect(git(local, "rev-parse", "HEAD")).toBe(original);
  expect(await Bun.file(join(local, "README")).text()).toBe("original\n");

  git(worktree.path, "rebase", "refs/cyclades/base/main");
  const rebased = git(worktree.path, "rev-parse", "HEAD");
  expect(rebased).not.toBe(commit);
  expect(git(worktree.path, "merge-base", commit, rebased)).toBe(base);
  expect(
    await pushWorktree(
      temp.path,
      { environment, parseShortstat },
      repo,
      worktree,
      signal,
    ),
  ).toEqual({
    branch: `cyclades/${workId}`,
    commit: rebased,
    diffStat: { files: 1, insertions: 1, deletions: 0 },
  });
  expect(git(bare, "rev-parse", workRef)).toBe(rebased);
  expect(git(bare, "rev-parse", "refs/heads/main")).toBe(advanced);
  expect(await merge(commit)).toBe("commitMismatch");
  expect(await merge(rebased)).toBe("merged");
  expect(git(bare, "rev-parse", "refs/heads/main")).toBe(rebased);
  expect(git(local, "rev-parse", "HEAD")).toBe(original);

  const diagnostics: string[] = [];
  const capture = async (stderr: string) => {
    diagnostics.push(stderr);
  };
  git(bare, "update-ref", "-d", "refs/heads/main");
  const failed = await refreshBase(
    temp.path,
    environment,
    repo,
    signal,
    capture,
  );
  expect(failed).toEqual({ ok: false, reason: "rejected" });
  expect(diagnostics[0]).toContain("couldn't find remote ref");
  expect(git(local, "rev-parse", "refs/cyclades/base/main")).toBe(advanced);
});

test("Motu leaves the remote unchanged when the worktree still points to its original base", async () => {
  using temp = fixture();
  const local = join(temp.path, "local");
  const bare = join(temp.path, "remote.git");
  git(temp.path, "init", "--bare", bare);
  git(temp.path, "init", "-b", "main", local);
  git(local, "commit", "--allow-empty", "-m", "Original base");
  git(local, "push", "--", bare, "main");
  const repo = {
    path: local,
    trusted: false,
    allowWeb: true,
    disabledTools: [],
    remote: {
      url: bare,
      baseBranch: "main",
      sshKeyFile: "/fixture/key",
      knownHostsFile: "/fixture/known_hosts",
    },
  };
  const environment = () => ({ GIT_ALLOW_PROTOCOL: "file" }) as const;
  const signal = AbortSignal.timeout(10_000);
  await refreshBase(temp.path, environment, repo, signal);
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const worktree = await prepareWorktree(temp.path, repo, workId, signal);

  await Bun.write(join(local, "README"), "new upstream change\n");
  git(local, "add", "README");
  git(local, "commit", "-m", "Advance upstream");
  git(local, "push", "--", bare, "main");
  await refreshBase(temp.path, environment, repo, signal);

  expect(
    await pushWorktree(
      temp.path,
      { environment, parseShortstat },
      repo,
      worktree,
      signal,
    ),
  ).toEqual({ branch: `cyclades/${workId}` });
  expect(git(bare, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe(
    "refs/heads/main",
  );
});

test.each(["start", "send"] as const)(
  "Motu handles a remote refresh failure during %s",
  async (stage) => {
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    const settings = config("/temporary");
    const events: ExecutionEvent[] = [];
    const audits: string[] = [];
    const prompts: (string | undefined)[] = [];
    let refreshes = 0;
    const key = "/fixture/key";
    const repo = settings.repos.demo;
    if (repo === undefined) throw new Error("Missing fixture repo.");
    repo.remote = {
      url: "git@github.com:example/demo.git",
      baseBranch: "main",
      sshKeyFile: key,
      knownHostsFile: "/fixture/known_hosts",
    };
    await using motu = createMotu(settings, {
      ...unusedDeployment,
      fastForwardBase: unexpectedMerge,
      async refreshBase(_repo, _signal, onFailure) {
        refreshes++;
        if (stage === "send" && refreshes === 1)
          return { ok: true, base: "fixture" };
        await onFailure?.(`Git error for ${key} and private-fixture`);
        return { ok: false, reason: "network" };
      },
      async prepare() {
        return {
          path: "/temporary/work",
          cacheDir: "/temporary/work-cache",
          branch: `cyclades/${workId}/work`,
          base: "fixture",
          baseRef: "refs/cyclades/base/main",
          gitCommonDir: "/temporary/git",
          gitMetadata: [],
          gitWritable: [],
          tracked: [],
        };
      },
      async publish() {
        return { branch: `cyclades/${workId}` };
      },
      async audit(_workId, entry) {
        if (entry.reason !== undefined) audits.push(entry.reason);
      },
      adapters: mockClaude(() => ({
        async run({ text }) {
          prompts.push(text);
          return { type: "completed", summary: "Done." };
        },
        steer: () => false,
        async interrupt() {},
        [Symbol.dispose]() {},
      })),
    });
    motu.onReport(() => {
      const report = motu.peek();
      if (report === undefined) return;
      events.push(report.event);
      motu.acknowledge(report, true);
    });
    motu.command({
      jsonrpc: "2.0",
      method: "exec.start",
      params: {
        workId,
        agent: "claude",
        motuSeq: 0,
        repo: "demo",
        prompt: "Start",
      },
    });
    if (stage === "start") {
      expect(
        await until(() => events.find(({ type }) => type === "failed")),
      ).toEqual({ workId, type: "failed", reason: "executionError" });
      expect(prompts).toEqual([]);
    } else {
      await until(() => events.find(({ type }) => type === "completed"));
      motu.command({
        jsonrpc: "2.0",
        method: "exec.send",
        params: { workId, motuSeq: 2, text: "Continue" },
      });
      await until(() =>
        events.filter(({ type }) => type === "completed").length === 2
          ? true
          : undefined,
      );
      expect(events.some(({ type }) => type === "failed")).toBe(false);
      expect(prompts).toEqual(["Start", "Continue"]);
    }
    expect(audits).toEqual(["Git error for [redacted] and [redacted]"]);
  },
);

test("motu ignores malformed frames and replays the same event after a lost acknowledgement", async () => {
  await using motu = createMotu(config("/temporary"), {
    ...unusedDeployment,
    fastForwardBase: unexpectedMerge,
    async refreshBase() {
      throw new Error("Must not refresh a local repo.");
    },
    async prepare() {
      throw new Error("Must not prepare.");
    },
    async publish() {
      throw new Error("Must not publish.");
    },
    async audit() {},
    adapters: { claude: undefined, codex: undefined, gemini: undefined },
  });
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const machineId = crypto.randomUUID();
  const reports: ReturnType<typeof MotuReportParamsSchema.parse>[] = [];
  const registrations: ReturnType<typeof MotuRegisterParamsSchema.parse>[] = [];
  const replayed = Promise.withResolvers<void>();
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return undefined;
      return new Response(null, { status: 400 });
    },
    websocket: {
      message(socket, message) {
        const value: unknown = JSON.parse(message.toString());
        const request = RpcRequestSchema.safeParse(value);
        const push = (body: object) =>
          socket.send(JSON.stringify({ jsonrpc: "2.0", ...body }));
        if (!request.success) {
          if (
            RpcNotificationSchema.safeParse(value).data?.method !==
            "motu.replayDone"
          )
            return;
          push({ method: "motu.ready" });
          if (registrations.length === 1) {
            socket.send("{");
            push({ method: "exec.start", params: { workId } });
            push({
              method: "exec.start",
              params: {
                workId,
                repo: "missing",
                agent: "claude",
                motuSeq: 0,
                prompt: "fixture",
              },
            });
          } else replayed.resolve();
          return;
        }
        const { id, method, params } = request.data;
        if (method === "auth.login") push({ id, result: { role: "motu" } });
        if (method === "motu.register") {
          registrations.push(MotuRegisterParamsSchema.parse(params));
          push({ id, result: { machineId } });
        }
        if (method === "motu.report") {
          reports.push(MotuReportParamsSchema.parse(params));
          if (reports.length === 1) socket.close();
          else push({ id, result: { type: "ok" } });
        }
      },
    },
  });
  const stop = new AbortController();
  const linked = linkDelos(
    `ws://127.0.0.1:${server.port}`,
    "0".repeat(64),
    motu,
    stop.signal,
  );
  try {
    await until(() =>
      Promise.race([replayed.promise.then(() => true), Bun.sleep(10)]),
    );
    expect(registrations).toHaveLength(2);
    expect(registrations[1]?.pendingReplay).toEqual([{ workId, motuSeq: 1 }]);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toEqual(reports[0]);
  } finally {
    stop.abort();
    await linked;
  }
});

test("delos, motu and client drive fake Claude through decision, web approval, defer, resume and local push", async () => {
  using temp = fixture();
  const dataDir = join(temp.path, "delos");
  const cliPath = await token(temp.path, dataDir, "cli", "operator");
  const motuPath = await token(temp.path, dataDir, "motu", "desk");
  const settings = config(temp.path);
  const readablePath = join(temp.path, "tools", "bin");
  settings.readablePaths = [readablePath];
  const repo = settings.repos.demo;
  if (repo?.pushDestination === undefined)
    throw new Error("Fixture push destination is required.");
  git(temp.path, "init", "--template=", "--quiet", repo.path);
  git(
    temp.path,
    "init",
    "--bare",
    "--template=",
    "--quiet",
    repo.pushDestination,
  );
  await Bun.write(join(repo.path, "README.md"), "# Fixture\n");
  await Bun.write(join(repo.path, ".env"), "synthetic=value\n");
  await Bun.write(join(repo.path, ".env.example"), "demo=example\n");
  await Bun.write(join(repo.path, ".env.production"), "synthetic=production\n");
  git(repo.path, "add", ".");
  git(repo.path, "commit", "-m", "Fixture");
  const original = git(repo.path, "rev-parse", "HEAD");

  await using server = startDelos({ dataDir, port: 0 });
  let round = 0;
  const resumeSession = "fake-session";
  const toolCall = {
    tool_name: "Bash",
    tool_use_id: "tool-1",
    tool_input: {
      command:
        "curl -X POST http://127.0.0.1:1/example -H 'Authorization: Bearer clandestine'",
      description: "private-fixture",
    },
    hook_event_name: "PreToolUse",
    session_id: resumeSession,
    transcript_path: "",
    cwd: repo.path,
  } as const;

  await using _motu = await startMotu(
    settings,
    server.url,
    (await Bun.file(motuPath).text()).trim(),
    (session) => {
      expect(session.deniedPaths).toContain(
        join(session.worktree.path, ".env"),
      );
      return claudeSession(session, ({ options }) => {
        const turn = ++round;
        return {
          async interrupt() {},
          close() {},
          async *[Symbol.asyncIterator]() {
            expect(options?.model).toBe("claude-test");
            expect(options?.thinking).toEqual({ type: "disabled" });
            expect(options?.effort).toBeUndefined();
            const tools = options?.tools;
            if (!Array.isArray(tools))
              throw new Error("Missing tool allowlist.");
            if (turn < 4) {
              yield {
                type: "system",
                subtype: "init",
                tools: [...tools, "StructuredOutput"],
              };
            }
            const report = {
              type: "result",
              subtype: "success",
              session_id: resumeSession,
              is_error: false,
              modelUsage: {
                fake: { inputTokens: 1, outputTokens: 1, costUSD: 0.001 },
              },
              total_cost_usd: 0.001,
              num_turns: 1,
            };
            if (turn === 1) {
              const example = join(session.worktree.path, ".env.example");
              const production = join(session.worktree.path, ".env.production");
              const sandboxDeny = options?.sandbox?.filesystem?.denyRead ?? [];
              expect(options?.sandbox?.filesystem?.allowRead).toEqual([
                readablePath,
              ]);
              expect(options?.sandbox?.filesystem?.allowWrite).not.toContain(
                readablePath,
              );
              expect(options?.sandbox?.filesystem?.denyWrite).toContain(
                readablePath,
              );
              expect(options?.additionalDirectories ?? []).not.toContain(
                readablePath,
              );
              expect(options?.settings).toMatchObject({
                permissions: {
                  blockReadsOutsideWorkingDirectories: true,
                  blockReadsExemptPaths: [readablePath],
                  blockWritesOutsideWorkingDirectories: true,
                  allow: [
                    `Read(/${readablePath})`,
                    `Read(/${readablePath}/**)`,
                  ],
                },
              });
              const fileDeny =
                typeof options?.settings === "object"
                  ? (options.settings.permissions?.deny ?? [])
                  : [];
              for (const tool of ["Edit", "Write"]) {
                expect(fileDeny).toContain(`${tool}(/${readablePath})`);
                expect(fileDeny).toContain(`${tool}(/${readablePath}/**)`);
              }
              const readPaths = fileDeny
                .filter((rule) => rule.startsWith("Read(/"))
                .map((rule) => rule.slice("Read(/".length, -1));
              expect(sandboxDeny).toContain(production);
              expect(readPaths).toContain(production);
              expect(sandboxDeny).toContain(
                join(session.worktree.path, "**/.env"),
              );
              expect(readPaths).toContain(
                join(session.worktree.path, "**/.env"),
              );
              expect(
                sandboxDeny.some((path) => new Bun.Glob(path).match(example)),
              ).toBe(false);
              expect(
                readPaths.some((path) => new Bun.Glob(path).match(example)),
              ).toBe(false);
              expect(options?.allowedTools).toContain("Read");
              expect(await Bun.file(example).text()).toBe("demo=example\n");
              expect(options?.resume).toBeUndefined();
              yield {
                ...report,
                structured_output: {
                  status: "needs_decision",
                  question: "\tFormal or casual?\nChoose one.\n",
                  options: ["formal\n\tFormal tone", "casual"],
                },
              };
              return;
            }
            expect(options?.resume).toBe(resumeSession);
            if (turn === 2) {
              expect(tools).not.toContain("WebFetch");
              yield {
                ...report,
                structured_output: {
                  status: "needs_web",
                  reason: "Check public documentation.",
                },
              };
              return;
            }
            expect(tools).toContain("WebFetch");
            expect(tools).toContain("WebSearch");
            const hook = options?.hooks?.PreToolUse?.[0];
            const callback = hook?.hooks[0];
            if (callback === undefined) throw new Error("Missing tool hook.");
            expect(hook?.onFailure).toBe("block");
            const result = await callback(toolCall, toolCall.tool_use_id, {
              signal: new AbortController().signal,
            });
            expect(result).toMatchObject({
              hookSpecificOutput: {
                permissionDecision: turn === 3 ? "defer" : "deny",
              },
            });
            if (turn === 3) {
              yield {
                ...report,
                stop_reason: "tool_deferred",
                deferred_tool_use: {
                  id: toolCall.tool_use_id,
                  name: "Bash",
                  input: toolCall.tool_input,
                },
              };
              return;
            }
            yield {
              type: "system",
              subtype: "init",
              tools: [...tools, "StructuredOutput"],
            };
            await Bun.write(
              join(session.worktree.path, "README.md"),
              "# Fixture\n\nNew work.\n",
            );
            git(session.worktree.path, "add", "README.md");
            git(session.worktree.path, "commit", "-m", "Work result");
            yield {
              ...report,
              structured_output: {
                status: "done",
                summary: "Published private-fixture",
              },
            };
          },
        };
      });
    },
  );
  const connected = await connectDelos({ url: server.url, tokenFile: cliPath });
  if (!connected.ok) throw new Error("Client authentication failed.");
  using cli = connected.value;
  await until(async () => {
    const result = await cli.request({ type: "machines" });
    if (!result.ok || result.value.type !== "machines")
      throw new Error("Machine list failed.");
    return result.value.machines.find((machine) => machine.online);
  });
  const result = await cli.request({
    type: "start",
    repo: "demo",
    prompt: "fixture",
    effort: "off",
    profile: {
      agent: "claude",
      model: "claude-test",
      effort: "low",
      tools: { web: false },
      limits: { maxTurns: 10, maxBudgetUsd: 0.25 },
    },
  });
  if (!result.ok || result.value.type !== "work")
    throw new Error("Dispatch failed.");
  expect(result.value.work).toMatchObject({
    model: "claude-test",
    effort: "off",
  });
  const workId = result.value.work.id;
  const records: EventRecord[] = [];
  expect(
    (
      await cli.subscribe({ workId }, (record) => {
        records.push(record);
      })
    ).ok,
  ).toBe(true);

  const decision = await until(
    () => records.find(({ event }) => event.type === "needsDecision")?.event,
  );
  if (decision.type !== "needsDecision") throw new Error("Missing decision.");
  expect(decision.question).toBe("\tFormal or casual?\nChoose one.\n");
  expect(decision.options).toEqual(["formal\n\tFormal tone", "casual"]);
  const answer = {
    type: "answerDecision",
    workId,
    decisionId: decision.decisionId,
    text: "formal",
  } as const;
  expect(await cli.request(answer)).toMatchObject({ ok: true });
  expect(await cli.request(answer)).toMatchObject({
    ok: false,
    error: { code: "alreadyAnswered" },
  });
  const web = await until(
    () =>
      records.find(
        ({ event }) =>
          event.type === "needsApproval" && event.category === "capability",
      )?.event,
  );
  if (web.type !== "needsApproval")
    throw new Error("Missing capability approval.");
  expect(web.action).toEqual({ kind: "webAccess" });
  expect(
    await cli.request({
      type: "answerApproval",
      workId,
      approvalId: web.approvalId,
      answer: "allow",
    }),
  ).toMatchObject({ ok: true });
  const approval = await until(
    () =>
      records.find(
        ({ event }) =>
          event.type === "needsApproval" && event.category === "irreversible",
      )?.event,
  );
  if (approval.type !== "needsApproval") throw new Error("Missing approval.");
  expect(approval.category).toBe("irreversible");
  expect(approval.pausable).toBe(true);
  expect(approval.action.command ?? "").not.toContain("clandestine");
  expect(approval.reason).not.toContain("private-fixture");
  expect(
    await cli.request({
      type: "answerApproval",
      workId,
      approvalId: approval.approvalId,
      answer: "deny",
    }),
  ).toMatchObject({ ok: true });

  const completed = await until(
    () => records.find(({ event }) => event.type === "completed")?.event,
  );
  if (completed.type !== "completed") throw new Error("Missing completion.");
  expect(completed.summary).toBe("Published [redacted]");
  const tip = git(
    temp.path,
    "--git-dir",
    repo.pushDestination,
    "rev-parse",
    `refs/heads/cyclades/${workId}`,
  );
  expect(completed.output.commit).toBe(tip);
  expect(tip).not.toBe(original);
  expect(git(repo.path, "rev-parse", "HEAD")).toBe(original);
  expect(await Bun.file(join(repo.path, "README.md")).text()).toBe(
    "# Fixture\n",
  );
  const history = await cli.request({ type: "events", workId });
  expect(history).toMatchObject({
    ok: true,
    value: { type: "events", events: records },
  });
  expect(
    records
      .filter(({ event }) => event.type === "toolCall")
      .map(({ event }) => event),
  ).toEqual([
    { type: "toolCall", workId, tool: "Bash", summary: "curl" },
    { type: "toolCall", workId, tool: "Bash", summary: "curl" },
  ]);
  const audit = join(settings.dataDir, "audit", `${workId}.jsonl`);
  expect(statSync(audit).mode & 0o777).toBe(0o600);
  const log = await Bun.file(audit).text();
  expect(log).not.toContain("clandestine");
  expect(log).not.toContain("private-fixture");
  expect(log).toContain('"decision":"approval"');
  expect(log).toContain('"decision":"deny"');
});

async function codexSettings(
  path: string,
  mode: string,
): Promise<MotuSettings> {
  const binaryPath = join(path, "codex-fixture");
  await Bun.write(
    binaryPath,
    `#!${process.execPath}\nimport ${JSON.stringify(join(import.meta.dir, "fake-codex.ts"))};\n`,
  );
  chmodSync(binaryPath, 0o700);
  const configDir = join(path, "codex-home");
  mkdirSync(configDir);
  return {
    ...config(path),
    agents: { codex: { enabled: true, binaryPath, configDir } },
    extraEnv: ["CYC_CODEX_FIXTURE", "CYC_CODEX_MODE", "OPENAI_API_KEY"],
    deniedPaths: ["/fixture/protected"],
    readablePaths: ["/fixture/read-only"],
    environment: {
      HOME: path,
      PATH: process.env.PATH,
      CYC_CODEX_FIXTURE: path,
      CYC_CODEX_MODE: mode,
      OPENAI_API_KEY: "fixture-api-key",
      CYC_ENV_NOT_WHITELISTED: "do not pass",
    },
  };
}

async function deadChild(path: string) {
  const pid = Number(await Bun.file(path).text());
  expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  await until(() => {
    try {
      process.kill(pid, 0);
      return undefined;
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ESRCH")
      )
        throw error;
      return true;
    }
  });
}

test("Codex stdio resumes one thread, handles live approval and steering, and publishes locally", async () => {
  using temp = fixture();
  const settings = await codexSettings(temp.path, "flow");
  const repo = settings.repos.demo;
  if (repo?.pushDestination === undefined)
    throw new Error("Fixture push destination is required.");
  const dataDir = join(temp.path, "delos");
  const cliPath = await token(temp.path, dataDir, "cli", "operator");
  const motuPath = await token(temp.path, dataDir, "motu", "desk");
  git(temp.path, "init", "--template=", "--quiet", repo.path);
  git(
    temp.path,
    "init",
    "--bare",
    "--template=",
    "--quiet",
    repo.pushDestination,
  );
  await Bun.write(join(repo.path, "README.md"), "# Fixture\n");
  git(repo.path, "add", ".");
  git(repo.path, "commit", "-m", "Initial");
  const original = git(repo.path, "rev-parse", "HEAD");

  await using server = startDelos({ dataDir, port: 0 });
  await using motu = await startMotu(
    settings,
    server.url,
    (await Bun.file(motuPath).text()).trim(),
  );
  const connected = await connectDelos({ url: server.url, tokenFile: cliPath });
  if (!connected.ok) throw new Error("Client authentication failed.");
  using cli = connected.value;
  const machine = await until(async () => {
    const result = await cli.request({ type: "machines" });
    if (result.ok && result.value.type === "machines")
      return result.value.machines.find((machine) => machine.online);
  });
  expect(machine.capabilities).toEqual({ codex: codexCapabilities });
  const started = await cli.request({
    type: "start",
    repo: "demo",
    prompt: "fixture",
    agent: "codex",
    model: "fixture-model",
    effort: "off",
  });
  if (!started.ok || started.value.type !== "work")
    throw new Error("Fixture dispatch failed.");
  const workId = started.value.work.id;
  const records: EventRecord[] = [];
  expect(
    (
      await cli.subscribe({ workId }, (record) => {
        records.push(record);
      })
    ).ok,
  ).toBe(true);
  const decision = await until(
    () => records.find(({ event }) => event.type === "needsDecision")?.event,
  );
  if (decision.type !== "needsDecision") throw new Error("Missing decision.");
  expect(decision.question).toBe("Tone?");
  expect(
    await cli.request({
      type: "answerDecision",
      workId,
      decisionId: decision.decisionId,
      text: "Formal",
    }),
  ).toMatchObject({ ok: true });
  for (const [index, answer] of (["allow", "deny"] as const).entries()) {
    const approval = await until(
      () =>
        records.filter(({ event }) => event.type === "needsApproval")[index]
          ?.event,
    );
    if (approval.type !== "needsApproval") throw new Error("Missing approval.");
    expect(approval.pausable).toBe(false);
    expect(approval.action.kind).toBe(index === 0 ? "shell" : "network");
    expect(
      await cli.request({
        type: "answerApproval",
        workId,
        approvalId: approval.approvalId,
        answer,
      }),
    ).toMatchObject({ ok: true });
  }
  await until(async () =>
    (await Bun.file(join(temp.path, "ready")).exists()) ? true : undefined,
  );
  expect(
    await cli.request({ type: "send", workId, text: "final steer" }),
  ).toMatchObject({ ok: true });
  const completed = await until(
    () => records.find(({ event }) => event.type === "completed")?.event,
  );
  if (completed.type !== "completed") throw new Error("Missing completion.");
  const branch = `refs/heads/cyclades/${workId}`;
  const commit = git(
    temp.path,
    "--git-dir",
    repo.pushDestination,
    "rev-parse",
    branch,
  );
  expect(completed.output.commit).toBe(commit);
  expect(completed.output.branch).toBe(`cyclades/${workId}`);
  expect(commit).not.toBe(original);
  expect(git(repo.path, "rev-parse", "HEAD")).toBe(original);
  expect(records.filter(({ event }) => event.type === "started")).toHaveLength(
    1,
  );
  expect(
    records
      .filter(({ event }) => event.type === "toolCall")
      .map(({ event }) => event),
  ).toContainEqual({
    type: "toolCall",
    workId,
    tool: "Bash",
    summary: "git status",
  });
  expect(
    records
      .filter(({ event }) => event.type === "usage")
      .map(({ event }) => event),
  ).toContainEqual({ type: "usage", workId, inputTokens: 10, outputTokens: 2 });
  const log = await Bun.file(
    join(settings.dataDir, "audit", `${workId}.jsonl`),
  ).text();
  expect(log).toContain('"decision":"approval"');
  expect(log).not.toContain('"fixture-api-key"');
  await motu[Symbol.asyncDispose]();
  await deadChild(join(temp.path, "pid"));
});

test.each([
  "exit",
  "stop",
  "dispose",
  "kill",
  "bad-json",
  "bad-event",
  "bad-approval",
] as const)("Codex stdio cleans up after %s", async (mode) => {
  using temp = fixture();
  const settings = await codexSettings(temp.path, mode);
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const events: ExecutionEvent[] = [];
  await using motu = createMotu(settings, {
    ...unusedDeployment,
    fastForwardBase: unexpectedMerge,
    async refreshBase() {
      throw new Error("Must not refresh a local repo.");
    },
    async prepare() {
      return {
        path: temp.path,
        cacheDir: join(temp.path, "work-cache"),
        branch: `cyclades/${workId}/work`,
        base: "fixture",
        gitCommonDir: "/temporary/git",
        gitMetadata: [],
        gitWritable: [],
        tracked: [],
      };
    },
    async publish() {
      throw new Error("Interrupted work must never publish.");
    },
    async audit() {},
    adapters: {
      claude: undefined,
      gemini: undefined,
      codex: {
        capabilities: codexCapabilities,
        create: createCodexSession.bind(undefined, codexEffort),
      },
    },
  });
  motu.onReport(() => {
    const report = motu.peek();
    if (report === undefined) return;
    events.push(report.event);
    motu.acknowledge(report, true);
  });
  motu.command({
    jsonrpc: "2.0",
    method: "exec.start",
    params: {
      workId,
      agent: "codex",
      model: "fixture-model",
      effort: "off",
      repo: "demo",
      prompt: "fixture",
      motuSeq: 0,
    },
  });
  if (mode.startsWith("bad-")) {
    expect(
      await until(() => events.find((event) => event.type === "failed")),
    ).toMatchObject({
      reason: "executionError",
    });
  } else {
    expect(
      await until(() => events.find((event) => event.type === "needsApproval")),
    ).toMatchObject({ pausable: false });
    if (mode === "exit") {
      await Bun.write(join(temp.path, "exit"), "exit");
      expect(
        await until(() => events.find((event) => event.type === "failed")),
      ).toMatchObject({
        reason: "interrupted",
      });
    } else {
      if (mode === "dispose") await motu[Symbol.asyncDispose]();
      else {
        motu.command({
          jsonrpc: "2.0",
          method: "exec.stop",
          params: { workId, motuSeq: 2 },
        });
        expect(events.at(-1)?.type).toBe("stopped");
      }
    }
  }
  await deadChild(join(temp.path, "pid"));
  if (mode === "stop" || mode === "dispose" || mode === "kill")
    expect(await Bun.file(join(temp.path, "interrupt")).text()).toBe(
      "fixture-turn-1",
    );
  if (mode === "kill")
    expect(await Bun.file(join(temp.path, "term")).text()).toBe("seen");
});

async function geminiSettings(
  path: string,
  mode: string,
): Promise<MotuSettings> {
  const binaryPath = join(path, "gemini-fixture");
  await Bun.write(
    binaryPath,
    `#!${process.execPath}\nimport ${JSON.stringify(join(import.meta.dir, "fake-gemini.ts"))};\n`,
  );
  chmodSync(binaryPath, 0o700);
  return {
    ...config(path),
    readablePaths: ["/fixture/read-only"],
    agents: {
      gemini: {
        enabled: true,
        binaryPath,
        configDir: join(path, ".gemini", "fixture"),
      },
    },
    extraEnv: ["CYC_GEMINI_FIXTURE", "CYC_GEMINI_MODE", "GEMINI_API_KEY"],
    environment: {
      HOME: path,
      PATH: process.env.PATH,
      CYC_GEMINI_FIXTURE: path,
      CYC_GEMINI_MODE: mode,
      GEMINI_API_KEY: "synthetic-key",
      CYC_OUTSIDE_ENV: "exclude",
    },
  };
}

test("Gemini ACP resumes one session, handles live approvals, queues steering, and publishes locally", async () => {
  using temp = fixture();
  const settings = await geminiSettings(temp.path, "flow");
  const repo = settings.repos.demo;
  if (repo?.pushDestination === undefined)
    throw new Error("Fixture push destination is required.");
  const dataDir = join(temp.path, "delos");
  const cliPath = await token(temp.path, dataDir, "cli", "operator");
  const motuPath = await token(temp.path, dataDir, "motu", "desk");
  git(temp.path, "init", "--template=", "--quiet", repo.path);
  git(
    temp.path,
    "init",
    "--bare",
    "--template=",
    "--quiet",
    repo.pushDestination,
  );
  await Bun.write(join(repo.path, "README.md"), "# Fixture\n");
  await Bun.write(join(repo.path, ".env"), "secret=fixture\n");
  git(repo.path, "add", ".");
  git(repo.path, "commit", "-m", "Initial");
  const original = git(repo.path, "rev-parse", "HEAD");

  await using server = startDelos({ dataDir, port: 0 });
  await using motu = await startMotu(
    settings,
    server.url,
    (await Bun.file(motuPath).text()).trim(),
  );
  const connected = await connectDelos({ url: server.url, tokenFile: cliPath });
  if (!connected.ok) throw new Error("Client authentication failed.");
  using cli = connected.value;
  expect(
    (
      await until(async () => {
        const result = await cli.request({ type: "machines" });
        if (result.ok && result.value.type === "machines")
          return result.value.machines.find((machine) => machine.online);
      })
    ).capabilities,
  ).toMatchObject({
    gemini: {
      models: ["fixture-default", "fixture-model"],
      effort: true,
      modelCatalog: [
        { id: "fixture-default", isDefault: true, efforts: ["low"] },
        { id: "fixture-model", efforts: ["high"] },
      ],
    },
  });
  const dispatch = {
    type: "start",
    agent: "gemini",
    repo: "demo",
    prompt: "fixture",
  } as const;
  expect(await cli.request({ ...dispatch, effort: "high" })).toMatchObject({
    ok: false,
    error: { code: "invalid" },
  });
  expect(await cli.request({ ...dispatch, model: "fixture" })).toMatchObject({
    ok: false,
    error: { code: "invalid" },
  });
  const started = await cli.request({
    ...dispatch,
    model: "fixture-model",
    effort: "high",
  });
  if (!started.ok || started.value.type !== "work")
    throw new Error("Fixture dispatch failed.");
  const workId = started.value.work.id;
  const events: EventRecord["event"][] = [];
  expect(
    (
      await cli.subscribe({ workId }, ({ event }) => {
        events.push(event);
      })
    ).ok,
  ).toBe(true);
  for (const [index, [question, text]] of (
    [
      ["First choice?", "A"],
      ["How should I continue?", "go"],
    ] as const
  ).entries()) {
    const decision = await until(
      () => events.filter((event) => event.type === "needsDecision")[index],
    );
    if (decision.type !== "needsDecision")
      throw new Error("Missing Gemini decision.");
    expect(decision.question).toBe(question);
    expect(
      await cli.request({
        type: "answerDecision",
        workId,
        decisionId: decision.decisionId,
        text,
      }),
    ).toMatchObject({ ok: true });
  }
  for (const [index, answer] of (["allow", "deny"] as const).entries()) {
    const approval = await until(
      () => events.filter((event) => event.type === "needsApproval")[index],
    );
    if (approval.type !== "needsApproval")
      throw new Error("Missing Gemini approval.");
    expect(approval).toMatchObject({
      pausable: false,
      action: { kind: "shell", command: expect.stringContaining("curl") },
    });
    expect(
      await cli.request({
        type: "answerApproval",
        workId,
        approvalId: approval.approvalId,
        answer,
      }),
    ).toMatchObject({ ok: true });
  }
  await until(async () =>
    (await Bun.file(join(temp.path, "gemini-ready")).exists())
      ? true
      : undefined,
  );
  expect(
    await cli.request({ type: "send", workId, text: "queued steer" }),
  ).toMatchObject({ ok: true });
  await Bun.write(join(temp.path, "gemini-steer"), "go");
  const completed = await until(() =>
    events.find((event) => event.type === "completed"),
  );
  if (completed.type !== "completed")
    throw new Error("Missing Gemini completion.");
  const commit = git(
    temp.path,
    "--git-dir",
    repo.pushDestination,
    "rev-parse",
    `refs/heads/cyclades/${workId}`,
  );
  expect(completed.output.commit).toBe(commit);
  expect(commit).not.toBe(original);
  expect(git(repo.path, "rev-parse", "HEAD")).toBe(original);
  expect(events.filter((event) => event.type === "needsApproval")).toHaveLength(
    2,
  );
  expect(events).toContainEqual({
    type: "toolCall",
    workId,
    tool: "Read",
    summary: "Read README.md",
  });
  expect(events).toContainEqual({
    type: "usage",
    workId,
    inputTokens: 7,
    outputTokens: 4,
  });
  expect(events.filter((event) => event.type === "started")).toHaveLength(1);
  await motu[Symbol.asyncDispose]();
  await deadChild(join(temp.path, "gemini-pid"));
});

test.each([
  "pre-hook",
  "pre-mcp",
  "pre-plugins",
  "mutate",
  "exit",
  "stop",
  "dispose",
  "kill",
  "bad-json",
  "bad-frame",
  "bad-tool",
] as const)(
  "Gemini ACP handles %s without publishing or leaking its child",
  async (mode) => {
    using temp = fixture();
    const settings = await geminiSettings(temp.path, mode);
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    const events: ExecutionEvent[] = [];
    const preflight = mode.startsWith("pre-");
    const blocked =
      mode === "pre-hook"
        ? "hooks.json"
        : mode === "pre-mcp"
          ? "mcp_config.json"
          : "plugins/fixture";
    if (preflight) await Bun.write(join(temp.path, ".agents", blocked), "{}");
    let attemptedPublish = false;
    const reasons: (string | undefined)[] = [];
    await using motu = createMotu(settings, {
      ...unusedDeployment,
      fastForwardBase: unexpectedMerge,
      async refreshBase() {
        throw new Error("Must not refresh a local repo.");
      },
      async prepare() {
        return {
          path: temp.path,
          cacheDir: "/temporary/work-cache",
          branch: `cyclades/${workId}/work`,
          base: "fixture",
          gitCommonDir: "/temporary/git",
          gitMetadata: [],
          gitWritable: [],
          tracked: [],
        };
      },
      async publish() {
        attemptedPublish = true;
        throw new Error("Blocked work must never publish.");
      },
      async audit(_workId, entry) {
        reasons.push(entry.reason);
      },
      adapters: {
        claude: undefined,
        codex: undefined,
        gemini: {
          capabilities: geminiCapabilities,
          create: createGeminiSession.bind(undefined, {
            untrustedAgentFiles,
            isSecretEnvName,
            shellPathWords,
            parseOutput: parseGeminiOutput,
          }),
        },
      },
    });
    motu.onReport(() => {
      const report = motu.peek();
      if (report === undefined) return;
      events.push(report.event);
      motu.acknowledge(report, true);
    });
    motu.command({
      jsonrpc: "2.0",
      method: "exec.start",
      params: {
        workId,
        agent: "gemini",
        repo: "demo",
        prompt: "fixture",
        motuSeq: 0,
      },
    });
    if (preflight || mode === "mutate" || mode.startsWith("bad-")) {
      expect(
        await until(() => events.find((event) => event.type === "failed")),
      ).toMatchObject({ reason: "executionError" });
      expect(events.every((event) => event.type !== "needsApproval")).toBe(
        true,
      );
      if (preflight || mode === "mutate")
        expect(reasons).toContain(
          "Untrusted Gemini workspace contains executable agent configuration.",
        );
      if (preflight) {
        expect(await Bun.file(join(temp.path, "gemini-pid")).exists()).toBe(
          false,
        );
        expect(events.every((event) => event.type !== "started")).toBe(true);
      } else await deadChild(join(temp.path, "gemini-pid"));
    } else {
      expect(
        await until(() =>
          events.find((event) => event.type === "needsApproval"),
        ),
      ).toMatchObject({ pausable: false });
      if (mode === "exit") {
        await Bun.write(join(temp.path, "gemini-exit"), "go");
        expect(
          await until(() => events.find((event) => event.type === "failed")),
        ).toMatchObject({ reason: "interrupted" });
      } else if (mode === "dispose") {
        await motu[Symbol.asyncDispose]();
      } else {
        motu.command({
          jsonrpc: "2.0",
          method: "exec.stop",
          params: { workId, motuSeq: 2 },
        });
        expect(events.at(-1)?.type).toBe("stopped");
      }
      await deadChild(join(temp.path, "gemini-pid"));
      if (mode !== "exit") {
        expect(await Bun.file(join(temp.path, "gemini-cancel")).text()).toBe(
          "seen",
        );
        expect(
          await Bun.file(join(temp.path, "gemini-cancelled-approval")).text(),
        ).toBe("seen");
      }
      if (mode === "kill")
        expect(await Bun.file(join(temp.path, "gemini-term")).text()).toBe(
          "seen",
        );
    }
    expect(attemptedPublish).toBe(false);
  },
);

async function fakeChatBinary(path: string) {
  const binaryPath = join(path, "chat-fixture");
  await Bun.write(
    binaryPath,
    `#!${process.execPath}\nimport ${JSON.stringify(join(import.meta.dir, "fake-chat.ts"))};\n`,
  );
  chmodSync(binaryPath, 0o700);
  return binaryPath;
}

test("Claude discovery maps default aliases and closes the SDK after a response or timeout", async () => {
  using temp = fixture();
  const settings = {
    cwd: temp.path,
    environment: { HOME: temp.path },
    signal: AbortSignal.timeout(1_000),
  };
  let closed = 0;
  const model = {
    value: "alias",
    resolvedModel: "wire",
    displayName: "Claude Alias",
    description: "Fixture",
    supportsThinkingOff: true,
    supportsFastMode: true,
    supportedEffortLevels: ["xhigh", "unsupported", "max"],
  };
  const defaultOption = {
    value: "default",
    displayName: "Default",
    resolvedModel: "wire",
  };
  const capabilities = await probeClaudeCapabilities(
    settings,
    ({ options, prompt }) => {
      expect(typeof prompt).not.toBe("string");
      expect(options).toMatchObject({
        settingSources: [],
        persistSession: false,
        tools: [],
      });
      return {
        supportedModels: async () => [defaultOption, model],
        close: () => {
          closed++;
        },
      };
    },
  );
  expect(capabilities).toEqual({
    models: ["alias"],
    fast: true,
    modelCatalog: [
      {
        id: "alias",
        name: "Claude Alias",
        description: "Fixture",
        isDefault: true,
        efforts: ["off", "xhigh", "max"],
        supportsFast: true,
      },
    ],
  });
  expect(
    await probeClaudeCapabilities(settings, () => ({
      supportedModels: async () => [defaultOption],
      close: () => {
        closed++;
      },
    })),
  ).toMatchObject({ models: ["default"], modelCatalog: [{ isDefault: true }] });
  await expect(
    probeClaudeCapabilities(
      { ...settings, signal: AbortSignal.timeout(15) },
      () => ({
        supportedModels: () => new Promise<unknown>(() => {}),
        close: () => {
          closed++;
        },
      }),
    ),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  expect(closed).toBe(3);
});

test("stdio discovery maps model options and disposes probes after success, error or timeout", async () => {
  using temp = fixture();
  const binaryPath = await fakeChatBinary(temp.path);
  const options = (mode: string, timeout = 1_000) => ({
    binaryPath,
    cwd: temp.path,
    environment: { HOME: temp.path, PROBE_FIXTURE: mode },
    signal: AbortSignal.timeout(timeout),
  });
  async function verifyCleanup(agent: "codex" | "gemini") {
    const { cwd, pid } = z
      .object({ cwd: z.string(), pid: z.int().positive() })
      .parse(await Bun.file(join(temp.path, `${agent}-probe.json`)).json());
    await deadChatChild(pid);
    if (agent === "gemini") expect(existsSync(cwd)).toBe(false);
  }

  expect(await probeCodexCapabilities(options("success"))).toMatchObject({
    models: ["fixture-default", "priority"],
    fast: true,
    modelCatalog: [
      {
        id: "fixture-default",
        isDefault: true,
        efforts: ["ultra"],
        supportsFast: true,
      },
      { id: "priority", supportsFast: true },
    ],
  });
  await verifyCleanup("codex");
  for (const mode of ["success", "old"]) {
    expect(await probeGeminiCapabilities(options(mode))).toMatchObject({
      models: ["gemini-default", "gemini-alt"],
      effort: true,
      fast: false,
      modelCatalog: [
        {
          id: "gemini-default",
          isDefault: true,
          efforts: mode === "old" ? ["low", "high"] : ["low"],
        },
        { id: "gemini-alt", isDefault: false, efforts: ["low", "high"] },
      ],
    });
    await verifyCleanup("gemini");
  }
  await expect(probeCodexCapabilities(options("error"))).rejects.toThrow(
    "Codex RPC request failed",
  );
  await verifyCleanup("codex");
  await expect(probeGeminiCapabilities(options("unavailable"))).rejects.toThrow(
    "No Gemini model options found",
  );
  await verifyCleanup("gemini");
  await expect(
    probeGeminiCapabilities(options("timeout", 400)),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  await verifyCleanup("gemini");
});

test.each([
  {
    subtype: "error_during_execution",
    is_error: true,
    errors: ["Sandbox required: private-fixture"],
    expected: "Sandbox required: [redacted]",
  },
  {
    subtype: "error_during_execution",
    is_error: false,
    result: "Sandbox unavailable",
    expected: "Sandbox unavailable",
  },
  {
    subtype: "success",
    is_error: true,
    result: "Provider rejected the request",
    expected: "Provider rejected the request",
  },
  {
    subtype: "success",
    is_error: false,
    result: "Unverified reply",
    expected: "Claude did not verify its chat tools.",
  },
])(
  "Claude pre-init result is reported as $expected",
  async ({ expected, ...result }) => {
    using temp = fixture();
    const chats = createMotuChats(
      config(temp.path),
      {
        adapters: {
          claude: (session) =>
            createClaudeChatSession(claudeEffortOptions, session, () => ({
              close() {},
              async setModel() {},
              async setMaxThinkingTokens() {},
              async applyFlagSettings() {},
              async *[Symbol.asyncIterator]() {
                yield { type: "result", ...result };
              },
            })),
        },
        async prepare() {
          return { path: temp.path, async [Symbol.asyncDispose]() {} };
        },
        createArchonMcp() {
          throw new Error("Unexpected Archon MCP.");
        },
      },
      ["private-fixture"],
    );
    const report = Promise.withResolvers<MotuChatReportParams>();
    try {
      chats.command(
        {
          jsonrpc: "2.0",
          method: "exec.chat",
          params: {
            sessionId: SessionIdSchema.parse(crypto.randomUUID()),
            turnId: ChatTurnIdSchema.parse(crypto.randomUUID()),
            agent: "claude",
            mode: "chat",
            text: "Hello",
            resetNativeSession: false,
          },
        },
        {
          async reportChat(params) {
            report.resolve(params);
          },
          async archonCall() {
            throw new Error("Unexpected Archon call.");
          },
        },
      );
      expect((await report.promise).event).toMatchObject({
        type: "failed",
        reason: "executionError",
        trace: { error: expected },
      });
    } finally {
      await chats.closeAll();
    }
  },
);

test.each([
  "mcp_cyclades_shell",
  "mcp_other_cyclades_list_machines",
  "run_command",
])("Gemini Archon rejects the disabled tool %s", async (name) => {
  using temp = fixture();
  await using session = createGeminiChatSession({
    cwd: join(temp.path, "workspace"),
    mode: "archon",
    instructions: "Test chat",
    environment: { HOME: temp.path, CHAT_FIXTURE_TOOL: name },
    deniedPaths: [],
    allowWeb: true,
    archonMcp: { url: "http://127.0.0.1:1", token: "fixture" },
    binaryPath: await fakeChatBinary(temp.path),
  });
  const calls: ChatToolCall[] = [];
  const signal = AbortSignal.timeout(3_000);
  await expect(
    session.run({
      text: "Hello",
      signal,
      onCall: (call) => calls.push(call),
    }),
  ).rejects.toThrow();
  expect(signal.aborted).toBe(false);
  expect(calls).toMatchObject([{ name, status: "error" }]);
});

test("real delos and motu resume three fake chat adapters, hand off history and close Archon resources", async () => {
  using temp = fixture();
  const dataDir = join(temp.path, "delos");
  const cliPath = await token(temp.path, dataDir, "cli", "operator");
  const motuPath = await token(temp.path, dataDir, "motu", "desk");
  const telegramPath = await token(temp.path, dataDir, "telegram", "work");
  const binaryPath = await fakeChatBinary(temp.path);
  const settings: MotuSettings = {
    ...config(temp.path),
    agents: {
      claude: { enabled: true },
      codex: { enabled: true, binaryPath },
      gemini: { enabled: true, binaryPath },
    },
    environment: {
      HOME: temp.path,
      EXTRA: "private-fixture",
      PATH: process.env.PATH,
    },
  };
  const reports: ChatNotification[] = [];
  const claudePrompts: string[] = [];
  const claudeEfforts: (string | null)[] = [];
  const claudeFastChanges: (boolean | null)[] = [];
  let claudeLaunches = 0;
  let claudeClosed = 0;
  let claudeMcp: ArchonMcpEndpoint | undefined;
  let finalPid = 0;
  let finalUrl: string | undefined;
  let finalPath: string | undefined;

  await using server = startDelos({ dataDir, port: 0 });
  {
    await using _motu = await startMotu(
      settings,
      server.url,
      (await Bun.file(motuPath).text()).trim(),
      {
        claude: {
          capabilities: { ...claudeCapabilities, fast: true },
          create() {
            throw new Error("Fixture work has no provider.");
          },
        },
      },
      {
        claude: (session) =>
          createClaudeChatSession(
            claudeEffortOptions,
            session,
            ({ options, prompt }) => {
              if (typeof prompt === "string")
                throw new Error("Expected Claude streaming input.");
              claudeLaunches++;
              const endpoint = session.archonMcp;
              const localCwd = z.string().parse(options?.cwd);
              expect(readdirSync(localCwd)).toEqual([]);
              expect(options?.tools).toEqual(["WebSearch", "WebFetch"]);
              expect(options?.strictMcpConfig).toBe(true);
              expect(options?.persistSession).toBe(false);
              expect(options?.settings).toMatchObject({ fastMode: false });
              expect(options?.outputFormat).toBeUndefined();
              expect(options?.env?.EXTRA).toBeUndefined();
              expect(options?.mcpServers).toEqual(
                endpoint === undefined
                  ? {}
                  : {
                      cyclades: {
                        type: "http",
                        url: endpoint.url,
                        headers: { Authorization: `Bearer ${endpoint.token}` },
                      },
                    },
              );
              expect(options?.mcpServersDelivery).toBe("initialize");
              claudeMcp = endpoint;
              return {
                close() {
                  claudeClosed++;
                },
                async setModel() {},
                async setMaxThinkingTokens() {},
                async applyFlagSettings({ effortLevel, fastMode }) {
                  if (effortLevel !== undefined)
                    claudeEfforts.push(effortLevel);
                  if (fastMode !== undefined) claudeFastChanges.push(fastMode);
                },
                async *[Symbol.asyncIterator]() {
                  yield {
                    type: "system",
                    subtype: "init",
                    tools:
                      endpoint === undefined
                        ? ["WebSearch", "WebFetch"]
                        : [
                            "WebSearch",
                            "WebFetch",
                            "mcp__cyclades__cyclades_list_machines",
                          ],
                  };
                  let round = 0;
                  for await (const input of prompt) {
                    round++;
                    claudePrompts.push(z.string().parse(input.message.content));
                    if (endpoint !== undefined) {
                      expect(
                        await callArchonTool(
                          endpoint,
                          "cyclades_list_machines",
                        ),
                      ).toMatchObject({ result: { isError: false } });
                      expect(
                        await callArchonTool(endpoint, "cyclades_start_work", {
                          repo: "demo",
                          prompt: "Fixture work",
                        }),
                      ).toMatchObject({
                        result: { isError: false },
                      });
                    }
                    if (round === 1) {
                      const hook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0];
                      if (hook) {
                        await hook(
                          {
                            session_id: "fixture",
                            transcript_path: "",
                            cwd: localCwd,
                            hook_event_name: "PreToolUse",
                            tool_name: "WebSearch",
                            tool_use_id: "call-web-1",
                            tool_input: { query: "status private-fixture" },
                          },
                          "call-web-1",
                          { signal: new AbortController().signal },
                        );
                      }
                      yield {
                        type: "user",
                        message: {
                          content: [
                            {
                              type: "tool_result",
                              tool_use_id: "call-web-1",
                              is_error: false,
                            },
                          ],
                        },
                      };
                    }
                    yield {
                      type: "result",
                      subtype: "success",
                      is_error: false,
                      result: `claude reply ${round}\x1b[31m private-fixture`,
                      num_turns: round,
                      total_cost_usd: 0.001 * round,
                      modelUsage: {
                        "claude-sonnet-4-5": {
                          inputTokens: 100 * round,
                          outputTokens: 25 * round,
                          costUSD: 0.001 * round,
                        },
                      },
                    };
                  }
                },
              };
            },
          ),
      },
    );
    const operator = await connectDelos({
      url: server.url,
      tokenFile: cliPath,
    });
    const entry = await connectDelos({
      url: server.url,
      tokenFile: telegramPath,
      role: "telegram",
    });
    if (!operator.ok || !entry.ok)
      throw new Error("Could not connect test clients.");
    using cli = operator.value;
    using telegram = entry.value;
    const machine = await until(async () => {
      const snapshot = await cli.request({ type: "machines" });
      if (snapshot.ok && snapshot.value.type === "machines")
        return snapshot.value.machines.find(({ online }) => online);
    });
    expect(machine.capabilities).toMatchObject({
      claude: { fast: true },
      codex: { models: ["fixture-default", "priority"], fast: true },
      gemini: {
        models: ["gemini-default", "gemini-alt"],
        effort: true,
        fast: false,
      },
    });
    expect(machine.capabilities.claude?.modelCatalog).toBeUndefined();
    const owner = { channel: "telegram", account: "123" } as const;
    const group = {
      channel: "telegram",
      bot: "work",
      chatId: "-987",
      kind: "group",
    } as const;
    const direct = {
      channel: "telegram",
      bot: "work",
      chatId: owner.account,
      kind: "private",
    } as const;
    expect(
      await cli.request({ type: "createBinding", ...owner, bot: "work" }),
    ).toMatchObject({ ok: true });
    const { kind: _kind, ...groupKey } = group;
    expect(
      await cli.request({
        type: "upsertGroup",
        ...groupKey,
        trigger: "mention",
        defaultAgent: "claude",
        // The fake adapters check that every provider gets web tools here.
        webSearch: true,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await telegram.subscribeChat((reply) => {
        reports.push(reply);
      }),
    ).toMatchObject({ ok: true });

    async function begin(scope: typeof group | typeof direct, text: string) {
      const result = await telegram.request({
        type: "chatSend",
        scope,
        actor: owner,
        text,
      });
      if (!result.ok || result.value.type !== "chatTurn")
        throw new Error("Test chat was rejected.");
      return result.value;
    }
    async function say(
      scope: typeof group | typeof direct,
      text: string,
      reply: string,
    ) {
      const turn = await begin(scope, text);
      expect(
        await until(() =>
          reports.find((result) => result.turnId === turn.turnId),
        ),
      ).toMatchObject({ text: reply });
      return turn;
    }
    const change = (
      scope: typeof group | typeof direct,
      agent: "claude" | "codex" | "gemini",
    ) => telegram.request({ type: "chatSwitch", scope, actor: owner, agent });

    const firstTurn = await say(group, "first", "claude reply 1 [redacted]");
    expect(
      await telegram.request({
        type: "chatSwitch",
        scope: group,
        actor: owner,
        effort: "max",
        fast: true,
      }),
    ).toMatchObject({ ok: true });
    await say(group, "second", "claude reply 2 [redacted]");
    expect(claudeEfforts).toEqual(["max"]);
    expect(claudeFastChanges).toEqual([true]);
    expect(claudeLaunches).toBe(1);
    expect(claudePrompts).toEqual(["123: first", "123: second"]);
    expect(claudeMcp).toBeUndefined();
    const history = await cli.request({
      type: "chatHistory",
      sessionId: firstTurn.sessionId,
      limit: 10,
    });
    expect(history).toMatchObject({
      ok: true,
      value: {
        type: "chatHistory",
        messages: [
          { role: "user", text: "first" },
          {
            role: "assistant",
            text: "claude reply 1 [redacted]",
            trace: {
              agent: "claude",
              model: "claude-sonnet-4-5",
              mode: "chat",
              machine: "desk",
              turns: 1,
              usage: { inputTokens: 100, outputTokens: 25 },
              calls: [
                {
                  name: "WebSearch",
                  summary: "status [redacted]",
                  status: "ok",
                },
              ],
            },
          },
          { role: "user", text: "second" },
          {
            role: "assistant",
            text: "claude reply 2 [redacted]",
            trace: {
              agent: "claude",
              model: "claude-sonnet-4-5",
              turns: 1,
              fast: true,
              usage: { inputTokens: 100, outputTokens: 25 },
              calls: [],
            },
          },
        ],
      },
    });

    expect(
      await telegram.request({
        type: "chatSwitch",
        scope: group,
        actor: owner,
        agent: "codex",
        fast: true,
      }),
    ).toMatchObject({ ok: true });
    await say(group, "third", "codex reply 1");
    const codexFirst = await chatTrace(temp.path, "codex");
    expect(codexFirst.text).toContain('"text":"first"');
    expect(codexFirst.text).toContain("Current message:\n123: third");
    expect(codexFirst.url).toBeUndefined();
    expect(codexFirst).toMatchObject({ effort: "ultra", serviceTier: "fast" });
    expect(
      await telegram.request({
        type: "chatSwitch",
        scope: group,
        actor: owner,
        fast: false,
      }),
    ).toMatchObject({ ok: true });
    await say(group, "fourth", "codex reply 2");
    expect(await chatTrace(temp.path, "codex")).toMatchObject({
      pid: codexFirst.pid,
      round: 2,
      text: "123: fourth",
      serviceTier: null,
    });

    expect(await change(group, "gemini")).toMatchObject({ ok: true });
    const geminiTurn = await say(group, "fifth", "gemini reply 1");
    const geminiFirst = await chatTrace(temp.path, "gemini");
    expect(geminiFirst.text).toContain('"text":"fourth"');
    expect(geminiFirst.url).toBeUndefined();
    expect(geminiFirst).toMatchObject({
      model: "gemini-default",
      effort: "low",
    });
    expect(
      await telegram.request({
        type: "chatSwitch",
        scope: group,
        actor: owner,
        model: "gemini-alt",
        effort: "high",
      }),
    ).toMatchObject({ ok: true });
    await say(group, "sixth", "gemini reply 2");
    expect(await chatTrace(temp.path, "gemini")).toMatchObject({
      pid: geminiFirst.pid,
      round: 2,
      text: "123: sixth",
      model: "gemini-alt",
      effort: "high",
    });
    expect(
      await cli.request({
        type: "chatHistory",
        sessionId: geminiTurn.sessionId,
        limit: 1,
      }),
    ).toMatchObject({
      ok: true,
      value: {
        type: "chatHistory",
        messages: [{ trace: { model: "gemini-alt", effort: "high" } }],
      },
    });
    expect(
      await telegram.request({
        type: "chatSwitch",
        scope: group,
        actor: owner,
        model: null,
        effort: null,
      }),
    ).toMatchObject({ ok: true });
    await deadChatChild(codexFirst.pid);
    expect(claudeClosed).toBe(1);
    const waiting = await begin(group, "hold");
    await until(async () =>
      (await chatTrace(temp.path, "gemini")).round === 3 ? true : undefined,
    );
    expect(await chatTrace(temp.path, "gemini")).toMatchObject({
      model: "gemini-default",
      effort: "low",
    });
    expect(
      await telegram.request({ type: "chatNew", scope: group, actor: owner }),
    ).toMatchObject({ ok: true });
    expect(
      await until(() =>
        reports.find(({ turnId }) => turnId === waiting.turnId),
      ),
    ).toMatchObject({ error: "interrupted" });
    await deadChatChild(geminiFirst.pid);
    expect(
      existsSync(join(settings.dataDir, "chats", geminiTurn.sessionId)),
    ).toBe(false);

    await say(direct, "dispatch from Archon", "claude reply 1 [redacted]");
    const endpoint = claudeMcp;
    if (endpoint === undefined) throw new Error("Missing private Archon MCP.");
    expect(await cli.request({ type: "works" })).toMatchObject({
      ok: true,
      value: {
        type: "works",
        works: [{ origin: { role: "telegram", name: "work" } }],
      },
    });
    expect(
      await callArchonTool(endpoint, "cyclades_list_machines"),
    ).toMatchObject({ result: { isError: true } });
    expect(
      await telegram.request({
        type: "chatSwitch",
        scope: direct,
        actor: owner,
        effort: "ultra",
        fast: true,
      }),
    ).toMatchObject({ ok: true });
    const failed = await begin(direct, "unsupported Claude effort");
    expect(
      await until(() => reports.find(({ turnId }) => turnId === failed.turnId)),
    ).toMatchObject({ error: "executionError" });
    expect(
      await cli.request({
        type: "chatHistory",
        sessionId: failed.sessionId,
        limit: 1,
      }),
    ).toMatchObject({
      ok: true,
      value: {
        type: "chatHistory",
        messages: [
          {
            failed: true,
            trace: {
              error: "Claude does not support ultra effort.",
              fast: true,
            },
          },
        ],
      },
    });
    expect(await change(direct, "codex")).toMatchObject({ ok: true });
    await say(direct, "continue Archon", "codex reply 1");
    await expect(
      callArchonTool(endpoint, "cyclades_list_machines"),
    ).rejects.toThrow();
    const codexArchon = await chatTrace(temp.path, "codex");
    if (codexArchon.url === undefined)
      throw new Error("Codex did not receive Archon MCP.");

    expect(await change(direct, "gemini")).toMatchObject({ ok: true });
    const geminiArchon = await say(direct, "continue again", "gemini reply 1");
    expect(
      await cli.request({
        type: "chatHistory",
        sessionId: geminiArchon.sessionId,
        limit: 1,
      }),
    ).toMatchObject({
      ok: true,
      value: {
        type: "chatHistory",
        messages: [
          {
            trace: {
              calls: [
                {
                  name: "mcp_cyclades_cyclades_list_machines",
                  status: "ok",
                },
              ],
            },
          },
        ],
      },
    });
    await deadChatChild(codexArchon.pid);
    await expect(fetch(codexArchon.url)).rejects.toThrow();
    await begin(direct, "hold");
    const final = await until(async () => {
      const trace = await chatTrace(temp.path, "gemini");
      return trace.round === 2 ? trace : undefined;
    });
    finalPid = final.pid;
    finalPath = final.cwd;
    finalUrl = final.url;
    if (finalUrl === undefined)
      throw new Error("Gemini did not receive Archon MCP.");
  }
  await deadChatChild(finalPid);
  if (finalPath === undefined || finalUrl === undefined)
    throw new Error("Missing disposal fixtures.");
  expect(existsSync(finalPath)).toBe(false);
  await expect(fetch(finalUrl)).rejects.toThrow();
}, 15_000);

async function callArchonTool(
  endpoint: ArchonMcpEndpoint,
  name: string,
  arguments_: object = {},
) {
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: arguments_ },
    }),
  });
  const raw: unknown = await response.json();
  return raw;
}

async function chatTrace(path: string, agent: "codex" | "gemini") {
  return z
    .object({
      pid: z.int().positive(),
      round: z.int().positive(),
      text: z.string(),
      url: z.string().optional(),
      cwd: z.string(),
      model: z.string(),
      effort: z.string().optional(),
      serviceTier: z.literal("fast").nullable().optional(),
    })
    .parse(await Bun.file(join(path, `${agent}-chat.json`)).json());
}

async function deadChatChild(pid: number) {
  expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  await until(() => {
    try {
      process.kill(pid, 0);
      return undefined;
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ESRCH")
      )
        throw error;
      return true;
    }
  });
}

test("motu keeps polling for a result after reconnect and marks it only after delos acknowledges", async () => {
  const settings = config("/temporary");
  const original = Object.values(settings.repos)[0];
  if (original === undefined) throw new Error("Expected a configured repo.");
  const deploymentId = DeploymentIdSchema.parse(crypto.randomUUID());
  const directory = "/temporary/deploy";
  const deploy = {
    livePath: "/temporary/live",
    stateDir: directory,
    unit: "cyclades-deploy.service",
  };
  const result = {
    deploymentId,
    status: "rolledBack",
    step: "health-check",
    key: deploymentId,
  } as const;
  const stop = new AbortController();
  let polls = 0;
  let reports = 0;
  const marked: string[] = [];
  await using motu = createMotu(
    {
      ...settings,
      repos: { demo: { ...original, deploy }, alias: { ...original, deploy } },
    },
    {
      ...unusedDeployment,
      fastForwardBase: unexpectedMerge,
      async refreshBase() {
        throw new Error("Unexpected Git fetch.");
      },
      async prepare() {
        throw new Error("Unexpected work setup.");
      },
      async publish() {
        throw new Error("Unexpected publish.");
      },
      async audit() {},
      adapters: { claude: undefined, codex: undefined, gemini: undefined },
      async readDeployResult(scanned) {
        expect(scanned).toBe(directory);
        return ++polls === 1 ? undefined : result;
      },
      async markDeployReported(dir, key) {
        expect(dir).toBe(directory);
        marked.push(key);
        stop.abort();
      },
    },
  );
  await motu.watchDeployments(
    async (reported) => {
      expect(reported).toEqual({
        deploymentId,
        event: { type: "finished", status: "rolledBack", step: "health-check" },
      });
      expect(marked).toEqual([]);
      return ++reports === 2;
    },
    async () => {},
    stop.signal,
  );
  expect(polls).toBe(3);
  expect(marked).toEqual([deploymentId]);
});
