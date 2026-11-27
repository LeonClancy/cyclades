import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type EventRecord,
  MotuRegisterParamsSchema,
  MotuReportParamsSchema,
  RpcNotificationSchema,
  RpcRequestSchema,
  WorkIdSchema,
} from "@cyclades/contract";
import { connectDelos } from "../../delos/src/io/client";
import { startDelos } from "../../delos/src/main";
import { createMotu } from "../src/control/motu";
import type { MotuSettings } from "../src/control/ports";
import { createClaudeSession } from "../src/io/adapters/claude/session";
import { linkDelos } from "../src/io/delos";
import { startMotu } from "../src/main";

const root = resolve(import.meta.dir, "../../..");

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
  role: "cli" | "motu",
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

test("motu reports failed for unknown repos and unknown work using the delos cursor", async () => {
  await using motu = createMotu(config("/temporary"), {
    async prepare() {
      throw new Error("Must not prepare.");
    },
    async publish() {
      throw new Error("Must not publish.");
    },
    async audit() {},
    session() {
      throw new Error("Must not start a session.");
    },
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

test("motu resumes with a message received while the prior completion is publishing", async () => {
  const publishing = Promise.withResolvers<void>();
  const donePublishing = Promise.withResolvers<void>();
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const messages: (string | undefined)[] = [];
  await using motu = createMotu(config("/temporary"), {
    async prepare() {
      return {
        path: "/temporary/work",
        branch: `cyclades/${workId}`,
        base: "fixture",
        gitMetadata: [],
        gitWritable: [],
        tracked: [],
      };
    },
    async publish(_repo, worktree) {
      publishing.resolve();
      await donePublishing.promise;
      return { branch: worktree.branch };
    },
    async audit() {},
    session() {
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
    },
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

test("motu ignores malformed frames and replays the same event after a lost acknowledgement", async () => {
  await using motu = createMotu(config("/temporary"), {
    async prepare() {
      throw new Error("Must not prepare.");
    },
    async publish() {
      throw new Error("Must not publish.");
    },
    async audit() {},
    session() {
      throw new Error("Must not start a session.");
    },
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
  const repo = settings.repos.demo;
  if (repo === undefined) throw new Error("Fixture repo is required.");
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
      return createClaudeSession(session, ({ options }) => {
        const turn = ++round;
        return {
          async interrupt() {},
          close() {},
          async *[Symbol.asyncIterator]() {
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
              const fileDeny =
                typeof options?.settings === "object"
                  ? (options.settings.permissions?.deny ?? [])
                  : [];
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
    profile: {
      agent: "claude",
      tools: { web: false },
      limits: { maxTurns: 10, maxBudgetUsd: 0.25 },
    },
  });
  if (!result.ok || result.value.type !== "work")
    throw new Error("Dispatch failed.");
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
