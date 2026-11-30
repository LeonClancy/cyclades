import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type ActorInput,
  ApprovalIdSchema,
  AuthResultSchema,
  type ChatNotification,
  type ChatScope,
  ChatScopeSchema,
  type ClientInput,
  ClientMethods,
  DomainErrorSchema,
  type EventRecord,
  ExecChatCommandSchema,
  ExecCommandSchema,
  ExecMergeSchema,
  type MergeUpdate,
  type MotuCommand,
  MotuCommandSchema,
  MotuRegisterResultSchema,
  type MotuReportParamsSchema,
  type Register,
  ResponseValueSchema,
  type Result,
  type RpcId,
  RpcNotificationSchema,
  RpcResponseSchema,
  type TokenRole,
  TokenSchema,
  type WorkId,
} from "@cyclades/contract";
import { connectDelos, type DelosClient } from "@cyclades/delos/client";
import { startDelos } from "@cyclades/delos/server";
import { openStore } from "../src/store/store";

const ServerFrameSchema = RpcResponseSchema.or(RpcNotificationSchema);
type ServerFrame = ReturnType<typeof ServerFrameSchema.parse>;

const root = resolve(import.meta.dir, "../../..");
const registration: Register = {
  type: "register",
  name: "desk",
  repos: ["project"],
  activeWorkIds: [],
  pendingReplay: [],
  capabilities: {
    claude: {
      auditAllToolCalls: true,
      pausableApproval: true,
      steer: true,
      resume: true,
      fork: true,
      structuredOutput: true,
      contextInjection: true,
      usage: "full",
      isolation: "builtin-sandbox",
    },
  },
};
const dispatch = {
  type: "start",
  repo: "project",
  prompt: "Inspect the project.",
} as const;

function sandbox() {
  const path = mkdtempSync(join(root, "node_modules", "cyclades-test-"));
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

async function credentials(
  path: string,
  telegramBots: string[] = [],
  includeAdmin = false,
) {
  const dataDir = join(path, "data");
  const config = join(path, "delos.json");
  await Bun.write(config, JSON.stringify({ dataDir }));
  const cli = join(path, "cli.token");
  const motu = join(path, "motu.token");
  const admin = join(path, "admin.token");
  const telegramToken = (bot: string) => join(path, `telegram-${bot}.token`);

  for (const [role, name, out] of [
    ["cli", "operator", cli],
    ["motu", "desk", motu],
    ...(includeAdmin ? [["admin", "web", admin] as const] : []),
    ...telegramBots.map(
      (bot) => ["telegram", bot, telegramToken(bot)] as const,
    ),
  ] as const) {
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
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(5_000),
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    const token = TokenSchema.parse(await Bun.file(out).text());
    expect(stdout.length).toBe(0);
    expect(stderr.includes(token)).toBe(false);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  }

  return { dataDir, cli, motu, admin, telegramToken };
}

async function fakePeer(url: string) {
  const socket = new WebSocket(url);
  const ready = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<number>();
  const inbox = new ReadableStream<ServerFrame>({
    start(controller) {
      socket.addEventListener("open", () => ready.resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => ready.reject(new Error("Fake peer connection failed.")),
        { once: true },
      );
      socket.addEventListener(
        "close",
        (event) => {
          disconnected.resolve(event.code);
          controller.close();
        },
        { once: true },
      );
      socket.addEventListener("message", (event) => {
        const message: unknown = JSON.parse(event.data);
        controller.enqueue(ServerFrameSchema.parse(message));
      });
    },
  }).getReader();
  await ready.promise;

  function send(message: unknown) {
    socket.send(JSON.stringify(message));
  }

  async function next(): Promise<ServerFrame> {
    const { value } = await inbox.read();
    if (value === undefined) throw new Error("Expected a JSON-RPC message.");
    return value;
  }

  return {
    send,
    next,
    notify(method: string) {
      send({ jsonrpc: "2.0", method });
    },
    sendInvalid() {
      socket.send("{broken");
    },
    closed: disconnected.promise,
    async [Symbol.asyncDispose]() {
      socket.close();
      await disconnected.promise;
      inbox.releaseLock();
    },
  };
}

type FakePeer = Awaited<ReturnType<typeof fakePeer>>;

async function call(
  peer: FakePeer,
  method: string,
  params?: object,
  id: RpcId = crypto.randomUUID(),
) {
  peer.send({ jsonrpc: "2.0", id, method, params });
  const response = RpcResponseSchema.parse(await peer.next());
  expect(response.id).toBe(id);
  return response;
}

async function authenticate(
  peer: FakePeer,
  tokenFile: string,
  role: TokenRole,
) {
  const response = await call(peer, "auth.login", {
    token: await Bun.file(tokenFile).text(),
  });
  if ("error" in response) throw new Error("Authentication failed.");
  expect(AuthResultSchema.parse(response.result)).toEqual({ role });
}

async function fakeRequest(
  peer: FakePeer,
  command: ClientInput,
): Promise<Result> {
  const { type, ...params } = command;
  const response = await call(peer, ClientMethods[type], params);
  if ("error" in response) {
    const data = DomainErrorSchema.pick({ code: true }).parse(
      response.error.data,
    );
    return {
      ok: false,
      error: { code: data.code, message: response.error.message },
    };
  }
  return { ok: true, value: ResponseValueSchema.parse(response.result) };
}

async function register(
  peer: FakePeer,
  { type: _type, ...params }: Register = registration,
) {
  const response = await call(peer, "motu.register", params);
  if ("error" in response) throw new Error("Registration failed.");
  MotuRegisterResultSchema.parse(response.result);
}

async function report(
  peer: FakePeer,
  params: ReturnType<typeof MotuReportParamsSchema.parse>,
) {
  expect(await call(peer, "motu.report", params)).toMatchObject({
    result: { type: "ok" },
  });
}

async function ready(peer: FakePeer) {
  peer.notify("motu.replayDone");
  expect(await peer.next()).toEqual({ jsonrpc: "2.0", method: "motu.ready" });
}

async function motuCommand(peer: FakePeer, type: MotuCommand["type"]) {
  const { method, params } = ExecCommandSchema.parse(await peer.next());
  expect(method).toBe(`exec.${type}`);
  const { motuSeq: _motuSeq, ...command } = params;
  return MotuCommandSchema.parse({ ...command, type });
}

async function until<T>(
  read: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = AbortSignal.timeout(1_000);
  while (!deadline.aborted) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for delos state.");
}

async function entry(
  url: string,
  tokenFile: string,
  role: "cli" | "telegram" | "admin" = "cli",
) {
  const connected = await connectDelos({ url, tokenFile, role });
  if (!connected.ok) throw new Error(connected.error.message);
  return connected.value;
}

async function createPairing(cli: DelosClient, bot: string) {
  const result = await cli.request({
    type: "createPairing",
    channel: "telegram",
    bot,
  });
  if (!result.ok || result.value.type !== "pairing")
    throw new Error("Pairing code was not created.");
  return result.value.code;
}

async function cyc(config: string, ...args: string[]) {
  const child = Bun.spawn(
    [process.execPath, "run", "cyc", "--", "--config", config, ...args],
    {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(5_000),
    },
  );
  const [code, output] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  expect(code).toBe(0);
  return output.trim();
}

test("merge binds to the latest completed commit, persists failures and allows an explicit retry", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path, ["work"], true);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using cli = await entry(server.url, files.cli);
  using admin = await entry(server.url, files.admin, "admin");
  using telegram = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  const actor = { channel: "telegram", account: "991" } as const;
  const oldCommit = "a".repeat(40);
  const commit = "b".repeat(40);
  const features = {
    project: { merge: true, deploy: false, autonomous: false },
  };
  const subscribe = { actor, origin: "self" } as const;
  expect(
    await cli.request({ type: "createBinding", bot: "work", ...actor }),
  ).toMatchObject({ ok: true });
  let workId: WorkId;

  {
    await using motu = await fakePeer(server.url);
    await authenticate(motu, files.motu, "motu");
    await register(motu, { ...registration, repoFeatures: features });
    await ready(motu);
    const started = await telegram.request({ ...dispatch, actor });
    if (!started.ok || started.value.type !== "work")
      throw new Error("Expected work.");
    workId = started.value.work.id;
    const branch = `cyclades/${workId}`;
    expect(await motuCommand(motu, "start")).toMatchObject({ workId });
    await report(motu, {
      motuSeq: 1,
      event: {
        type: "completed",
        workId,
        summary: "Done",
        output: { branch, commit: oldCommit },
      },
    });
    expect(
      await cli.request({ type: "send", workId, text: "Rebase" }),
    ).toMatchObject({ ok: true });
    await motuCommand(motu, "send");
    await report(motu, {
      motuSeq: 2,
      event: {
        type: "completed",
        workId,
        summary: "Rebased",
        output: { branch, commit },
      },
    });
    expect(await telegram.merge(workId, commit)).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    expect(await cli.merge(workId, oldCommit)).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    const first = await admin.merge(workId, commit);
    const merge = ExecMergeSchema.parse(await motu.next());
    expect(first).toEqual({
      ok: true,
      value: { type: "mergeRequested", mergeId: merge.params.mergeId },
    });
    expect(merge.params).toMatchObject({
      workId,
      repo: "project",
      branch,
      commit,
    });
    expect(await cli.merge(workId, commit)).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    expect(
      await call(motu, "motu.mergeReport", {
        mergeId: merge.params.mergeId,
        result: "notFastForward",
      }),
    ).toMatchObject({ result: { type: "ok" } });
    expect(
      await telegram.merge(workId, commit, undefined, actor),
    ).toMatchObject({ ok: true });
    expect(ExecMergeSchema.parse(await motu.next()).params.mergeId).not.toBe(
      merge.params.mergeId,
    );
  }

  await until(async () => {
    const result = await cli.request({ type: "machines" });
    if (
      result.ok &&
      result.value.type === "machines" &&
      result.value.machines[0]?.online === false
    )
      return true;
  });
  const updates: MergeUpdate[] = [];
  const listener = (update: MergeUpdate) => {
    updates.push(update);
    return undefined;
  };
  expect(
    await telegram.subscribe(
      { ...subscribe, onMerge: listener },
      () => undefined,
    ),
  ).toMatchObject({ ok: true });
  expect(updates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        workId,
        commit,
        state: "failed",
        reason: "notFastForward",
      }),
      expect.objectContaining({
        workId,
        commit,
        state: "failed",
        reason: "interrupted",
      }),
    ]),
  );
  expect(updates).toHaveLength(2);
  using reconnected = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  expect(
    await reconnected.subscribe(
      { ...subscribe, onMerge: listener },
      () => undefined,
    ),
  ).toMatchObject({ ok: true });
  expect(updates).toHaveLength(2);

  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu, { ...registration, repoFeatures: features });
  await ready(motu);
  expect(await cli.merge(workId, commit)).toMatchObject({ ok: true });
  const retry = ExecMergeSchema.parse(await motu.next());
  expect(
    await call(motu, "motu.mergeReport", {
      mergeId: retry.params.mergeId,
      result: "merged",
    }),
  ).toMatchObject({ result: { type: "ok" } });
  expect(
    await until(() => updates.find(({ state }) => state === "merged")),
  ).toEqual({
    mergeId: retry.params.mergeId,
    workId,
    commit,
    state: "merged",
  });
  expect(await cli.merge(workId, commit)).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  expect(await cli.request({ type: "status", workId })).toMatchObject({
    ok: true,
    value: { type: "work", work: { state: "completed" } },
  });
});

test("cyc and Telegram pair with a hashed, expiring, bot-bound code and unpair by account or bot", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path, ["work", "home"]);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using cli = await entry(server.url, files.cli);
  using telegram = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  using otherBot = await entry(
    server.url,
    files.telegramToken("home"),
    "telegram",
  );
  const actor = { channel: "telegram", account: "12345" } as const;
  const otherActor = { ...actor, account: "67890" };
  const forbidden = { ok: false, error: { code: "forbidden" } };
  const pairingFailed = {
    ok: false,
    error: { code: "invalid", message: "Pairing failed." },
  } as const;
  const works = { type: "works", actor } as const;
  const create = {
    type: "createPairing",
    channel: "telegram",
    bot: "work",
  } as const;
  const revoke = { ...create, type: "revokePairing" } as const;
  const config = join(temp.path, "cyc.json");
  await Bun.write(
    config,
    JSON.stringify({ url: server.url, tokenFile: files.cli }),
  );

  expect(await telegram.request(works)).toMatchObject(forbidden);
  expect(await telegram.request({ type: "works" })).toMatchObject(forbidden);
  expect(await cli.request(works)).toMatchObject(forbidden);
  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  expect(await call(motu, "works.list", { actor })).toMatchObject({
    error: { data: { code: "forbidden" } },
  });
  const { type: _type, ...params } = registration;
  expect(await call(motu, "motu.register", { ...params, actor })).toMatchObject(
    {
      error: { code: -32602 },
    },
  );

  const before = Date.now();
  const printed = await cyc(config, "pair", "telegram", "--bot", "work");
  const match = /^([0-9A-F]{4}(?:-[0-9A-F]{4}){3}) \(expires ([^)]+)\)$/.exec(
    printed,
  );
  const code = match?.[1];
  const expiry = match?.[2];
  if (code === undefined || expiry === undefined)
    throw new Error("Invalid cyc pair output.");
  const expiresAt = Date.parse(expiry);
  expect(expiresAt).toBeGreaterThanOrEqual(before + 600_000);
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
  const expiredCode = "ABCD-ABCD-ABCD-ABCD";
  {
    using store = openStore(join(files.dataDir, "delos.sqlite"));
    const hash = (value: string) =>
      new Bun.CryptoHasher("sha256")
        .update(value.replaceAll("-", ""))
        .digest("hex");
    expect(store.pairingCode(code)).toBeUndefined();
    expect(store.pairingCode(hash(code))).toEqual({
      bot: "work",
      expiresAt,
      used: false,
    });
    store.createPairing(hash(expiredCode), "work", Date.now() - 1);
  }
  const redeem = { type: "redeemPairing", code } as const;
  expect(await cli.request(redeem)).toMatchObject(forbidden);
  expect(await telegram.request(redeem)).toEqual(pairingFailed);
  expect(
    await telegram.request({ ...redeem, code: expiredCode, actor }),
  ).toEqual(pairingFailed);
  expect(await telegram.request({ ...redeem, code: "invalid", actor })).toEqual(
    pairingFailed,
  );
  expect(await otherBot.request({ ...redeem, actor })).toEqual(pairingFailed);
  expect(
    await telegram.request({ ...redeem, code: code.toLowerCase(), actor }),
  ).toMatchObject({ ok: true });
  expect(await telegram.request({ ...redeem, actor: otherActor })).toEqual(
    pairingFailed,
  );
  expect(await telegram.request(works)).toMatchObject({ ok: true });
  expect(await otherBot.request(works)).toMatchObject(forbidden);
  expect(await telegram.request({ ...create, actor })).toMatchObject(forbidden);
  expect(await telegram.request({ ...revoke, actor })).toMatchObject(forbidden);

  expect(
    await telegram.request({
      ...redeem,
      code: await createPairing(cli, "work"),
      actor: otherActor,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await otherBot.request({
      ...redeem,
      code: await createPairing(cli, "home"),
      actor,
    }),
  ).toMatchObject({ ok: true });
  const revokedCode = await createPairing(cli, "work");
  const unaffectedCode = await createPairing(cli, "home");
  await cyc(
    config,
    "unpair",
    "telegram",
    "--bot",
    "work",
    "--account",
    actor.account,
  );
  expect(await telegram.request(works)).toMatchObject(forbidden);
  expect(
    await telegram.request({ ...redeem, code: revokedCode, actor }),
  ).toEqual(pairingFailed);
  expect(
    await otherBot.request({ ...redeem, code: unaffectedCode, actor }),
  ).toMatchObject({ ok: true });
  expect(await telegram.request({ ...works, actor: otherActor })).toMatchObject(
    { ok: true },
  );
  const revokedBotCode = await createPairing(cli, "work");
  await cyc(config, "unpair", "telegram", "--bot", "work");
  expect(
    await telegram.request({ ...redeem, code: revokedBotCode, actor }),
  ).toEqual(pairingFailed);
  expect(await telegram.request({ ...works, actor: otherActor })).toMatchObject(
    forbidden,
  );
  expect(await otherBot.request(works)).toMatchObject({ ok: true });
});

test("Telegram origin filters replay and live notifications without limiting work access", async () => {
  using temp = sandbox();
  // Using the same name verifies that the role is part of the origin.
  const bot = "operator";
  const files = await credentials(temp.path, [bot]);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using cli = await entry(server.url, files.cli);
  using telegram = await entry(
    server.url,
    files.telegramToken(bot),
    "telegram",
  );
  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu);
  await ready(motu);
  const actor = { channel: "telegram", account: "12345" } satisfies ActorInput;
  const code = await createPairing(cli, bot);
  expect(
    await telegram.request({ type: "redeemPairing", code, actor }),
  ).toMatchObject({ ok: true });

  const cliWork = await cli.request(dispatch);
  const telegramWork = await telegram.request({ ...dispatch, actor });
  if (
    !cliWork.ok ||
    cliWork.value.type !== "work" ||
    !telegramWork.ok ||
    telegramWork.value.type !== "work"
  )
    throw new Error("Dispatch failed.");
  const cliId = cliWork.value.work.id;
  const telegramId = telegramWork.value.work.id;
  expect(cliWork.value.work.origin).toEqual({ role: "cli", name: bot });
  expect(telegramWork.value.work.origin).toEqual({
    role: "telegram",
    name: bot,
  });
  expect(await motuCommand(motu, "start")).toMatchObject({ workId: cliId });
  expect(await motuCommand(motu, "start")).toMatchObject({
    workId: telegramId,
  });
  await report(motu, { motuSeq: 1, event: { type: "started", workId: cliId } });
  await report(motu, {
    motuSeq: 1,
    event: { type: "started", workId: telegramId },
  });

  const records: EventRecord[] = [];
  const collect = (record: EventRecord) => {
    records.push(record);
    return undefined;
  };
  expect(await telegram.subscribe({ origin: "self" }, collect)).toMatchObject({
    ok: false,
    error: { code: "forbidden" },
  });
  const subscription = await telegram.subscribe(
    { origin: "self", actor },
    collect,
  );
  if (!subscription.ok) throw new Error(subscription.error.message);
  expect(records.map(({ event }) => event.workId)).toEqual([telegramId]);
  await report(motu, {
    motuSeq: 2,
    event: { type: "needsDecision", workId: cliId, question: "Continue?" },
  });
  const approvalId = ApprovalIdSchema.parse(crypto.randomUUID());
  await report(motu, {
    motuSeq: 2,
    event: {
      type: "needsApproval",
      workId: telegramId,
      approvalId,
      action: { kind: "push" },
      reason: "Ready",
      pausable: true,
    },
  });
  const works = await telegram.request({ type: "works", actor });
  if (!works.ok || works.value.type !== "works")
    throw new Error("Work query failed.");
  expect(works.value.works).toEqual(
    expect.arrayContaining([
      { ...cliWork.value.work, state: "awaitingDecision" },
      expect.objectContaining({
        id: telegramId,
        origin: telegramWork.value.work.origin,
      }),
    ]),
  );
  expect(records.map(({ event }) => event.workId)).toEqual([
    telegramId,
    telegramId,
  ]);
  const history = await telegram.request({
    type: "events",
    workId: cliId,
    actor,
  });
  const decision =
    history.ok && history.value.type === "events"
      ? history.value.events.at(-1)?.event
      : undefined;
  if (decision?.type !== "needsDecision")
    throw new Error("Expected a decision on the CLI work.");
  expect(
    await telegram.request({
      type: "answerDecision",
      workId: cliId,
      decisionId: decision.decisionId,
      text: "Yes",
      actor,
    }),
  ).toMatchObject({ ok: true });
  expect(await motuCommand(motu, "send")).toMatchObject({
    workId: cliId,
    text: "Yes",
  });
  expect(
    await telegram.request({
      type: "answerApproval",
      workId: telegramId,
      approvalId,
      answer: "deny",
      actor,
    }),
  ).toMatchObject({ ok: true });
  expect(await motuCommand(motu, "answerApproval")).toMatchObject({
    workId: telegramId,
    answer: "deny",
  });

  expect(await telegram.unsubscribe(subscription.value)).toMatchObject({
    ok: false,
    error: { code: "forbidden" },
  });
  expect(
    await telegram.unsubscribe(subscription.value, undefined, actor),
  ).toMatchObject({ ok: true });
  const afterSeq = records[0]?.seq;
  const resumed: EventRecord[] = [];
  expect(
    await telegram.subscribe({ origin: "self", afterSeq, actor }, (record) => {
      resumed.push(record);
    }),
  ).toMatchObject({ ok: true });
  expect(resumed.map(({ event }) => event.type)).toEqual(["needsApproval"]);
  expect(
    await cli.request({
      type: "revokePairing",
      channel: "telegram",
      bot,
      account: actor.account,
    }),
  ).toMatchObject({ ok: true });
  await report(motu, {
    motuSeq: 3,
    event: {
      type: "completed",
      workId: telegramId,
      summary: "Done",
      output: {},
    },
  });
  expect(await telegram.request({ type: "works", actor })).toMatchObject({
    ok: false,
    error: { code: "forbidden" },
  });
  expect(resumed.map(({ event }) => event.type)).toEqual(["needsApproval"]);
});

test("dispatch, replay, live push, answering once and deduplication use real WebSockets", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu);
  await ready(motu);
  const connected = await connectDelos({
    url: server.url,
    tokenFile: files.cli,
  });
  if (!connected.ok) throw new Error(connected.error.message);
  using cli = connected.value;

  const missing = await cli.request({ ...dispatch, repo: "unregistered" });
  expect(missing).toMatchObject({ ok: false, error: { code: "notFound" } });
  const traversal = await cli.request({ ...dispatch, repo: "../project" });
  expect(traversal).toMatchObject({ ok: false, error: { code: "invalid" } });

  const started = await cli.request(dispatch);
  if (!started.ok || started.value.type !== "work")
    throw new Error("Dispatch failed.");
  const workId = started.value.work.id;
  expect(await motuCommand(motu, "start")).toEqual({
    ...dispatch,
    workId,
    agent: "claude",
  });
  await report(motu, { motuSeq: 1, event: { type: "started", workId } });
  await report(motu, {
    motuSeq: 2,
    event: { type: "needsDecision", workId, question: "Continue?" },
  });

  const decision = await until(async () => {
    const result = await cli.request({ type: "events", workId });
    if (!result.ok || result.value.type !== "events")
      throw new Error("Event query failed.");
    const record = result.value.events.at(-1);
    return record?.event.type === "needsDecision" ? record : undefined;
  });
  if (decision.event.type !== "needsDecision")
    throw new Error("Decision missing.");
  const decisionId = decision.event.decisionId;
  const records: EventRecord[] = [];
  const subscription = await cli.subscribe(
    { workId, afterSeq: decision.seq - 1 },
    (record) => {
      records.push(record);
    },
  );
  if (!subscription.ok) throw new Error(subscription.error.message);
  expect(records).toEqual([decision]);

  expect(
    await cli.request({ type: "send", workId, text: "Continue." }),
  ).toMatchObject({ ok: false, error: { code: "useAnswerDecision" } });
  const answer = {
    type: "answerDecision",
    workId,
    decisionId,
    text: "Yes",
  } as const;
  const answers = await Promise.all([cli.request(answer), cli.request(answer)]);
  expect(answers).toEqual([
    { ok: true, value: { type: "ok" } },
    {
      ok: false,
      error: {
        code: "alreadyAnswered",
        message: "Someone has already answered.",
      },
    },
  ]);
  expect(await motuCommand(motu, "send")).toEqual({
    type: "send",
    workId,
    text: "Yes",
  });

  const approvalId = ApprovalIdSchema.parse(crypto.randomUUID());
  const approval = {
    motuSeq: 3,
    event: {
      type: "needsApproval",
      workId,
      approvalId,
      action: { kind: "push" },
      reason: "Ready",
      pausable: true,
    },
  } as const;
  await report(motu, approval);
  await report(motu, approval);
  await until(() => records[1]);

  const allow = {
    type: "answerApproval",
    workId,
    approvalId,
    answer: "allow",
  } as const;
  expect(await cli.request(allow)).toMatchObject({ ok: true });
  expect(await cli.request(allow)).toMatchObject({
    ok: false,
    error: { code: "alreadyAnswered" },
  });
  expect(await motuCommand(motu, "answerApproval")).toEqual(allow);
  await report(motu, {
    motuSeq: 4,
    event: { type: "completed", workId, summary: "Done", output: {} },
  });

  await until(() => records.find(({ event }) => event.type === "completed"));
  expect(records.map(({ event }) => event.type)).toEqual([
    "needsDecision",
    "needsApproval",
    "completed",
  ]);
  expect(
    records.every(
      ({ seq }, index) => index === 0 || seq > (records[index - 1]?.seq ?? 0),
    ),
  ).toBe(true);
  expect(await cli.unsubscribe(subscription.value)).toMatchObject({ ok: true });
  const shown = await cli.request({ type: "events", workId });
  expect(shown).toMatchObject({
    ok: true,
    value: { type: "events", events: [expect.anything(), ...records] },
  });
});

test("wrong token, role escalation and unauthenticated requests are rejected", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path);
  await using server = startDelos({
    dataDir: files.dataDir,
    port: 0,
    authTimeoutMs: 250,
  });
  await using wrong = await fakePeer(server.url);
  expect(
    await call(wrong, "auth.login", { token: "0".repeat(64) }),
  ).toMatchObject({
    error: { code: -32000, data: { code: "forbidden" } },
  });
  expect(await wrong.closed).toBe(1008);

  const params = { repo: dispatch.repo, prompt: dispatch.prompt };
  await using unauthenticated = await fakePeer(server.url);
  expect(await call(unauthenticated, "work.start", params)).toMatchObject({
    error: { code: -32000, data: { code: "forbidden" } },
  });
  expect(await unauthenticated.closed).toBe(1008);
  await using silent = await fakePeer(server.url);
  expect(await silent.closed).toBe(1008);

  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  expect(await call(motu, "work.start", params)).toMatchObject({
    error: { code: -32000, data: { code: "forbidden" } },
  });
  const { type: _type, ...registrationParams } = registration;
  expect(
    await call(motu, "motu.register", {
      ...registrationParams,
      name: "different-machine",
    }),
  ).toMatchObject({
    error: { code: -32000, data: { code: "conflict" } },
  });
});

test("JSON-RPC errors correlate with requests and notifications get no response", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  await using cli = await fakePeer(server.url);
  await authenticate(cli, files.cli, "cli");
  cli.sendInvalid();
  expect(await cli.next()).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32700, message: "Parse error" },
  });
  cli.send({ jsonrpc: "1.0", id: 12, method: "works.list" });
  expect(await cli.next()).toMatchObject({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600 },
  });
  expect(await call(cli, "missing.method", {}, 13)).toMatchObject({
    error: { code: -32601 },
  });
  expect(
    await call(
      cli,
      "work.start",
      { prompt: dispatch.prompt, repo: "/private/project" },
      14,
    ),
  ).toMatchObject({
    error: { code: -32602 },
  });
  cli.notify("missing.method");
  cli.notify("works.list");
  expect(await call(cli, "works.list", undefined, 0)).toMatchObject({
    result: { type: "works", works: [] },
  });
  expect(await call(cli, "works.list", {}, null)).toMatchObject({
    result: { type: "works", works: [] },
  });
});

test("motu reconnect finishes replay before interrupting missing work", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  await using cli = await fakePeer(server.url);
  await authenticate(cli, files.cli, "cli");

  let active: Awaited<ReturnType<typeof dispatchWork>>;
  let interrupted: Awaited<ReturnType<typeof dispatchWork>>;
  let buffered: Awaited<ReturnType<typeof dispatchWork>>;
  {
    await using motu = await fakePeer(server.url);
    await authenticate(motu, files.motu, "motu");
    await register(motu);
    await ready(motu);
    active = await dispatchWork(cli, motu);
    interrupted = await dispatchWork(cli, motu);
    buffered = await dispatchWork(cli, motu);
    await report(motu, {
      motuSeq: 1,
      event: { type: "started", workId: buffered },
    });
  }

  await until(async () => {
    const result = await fakeRequest(cli, { type: "machines" });
    if (!result.ok || result.value.type !== "machines")
      throw new Error("Machine query failed.");
    return result.value.machines.find((machine) => !machine.online);
  });
  expect(await fakeRequest(cli, dispatch)).toMatchObject({
    ok: false,
    error: { code: "offline" },
  });

  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu, {
    ...registration,
    activeWorkIds: [active],
    pendingReplay: [{ workId: buffered, motuSeq: 2 }],
  });
  motu.notify("motu.replayDone");
  expect(await call(motu, "motu.report", { motuSeq: 0 })).toMatchObject({
    error: { code: -32602 },
  });
  expect(
    await fakeRequest(cli, { type: "status", workId: interrupted }),
  ).toMatchObject({
    ok: true,
    value: { work: { state: "running" } },
  });

  await report(motu, {
    motuSeq: 1,
    event: { type: "started", workId: buffered },
  });
  await report(motu, {
    motuSeq: 2,
    event: {
      type: "completed",
      workId: buffered,
      summary: "Offline completion",
      output: {},
    },
  });
  await ready(motu);
  for (const [workId, state] of [
    [active, "running"],
    [interrupted, "failed"],
    [buffered, "completed"],
  ] as const) {
    expect(await fakeRequest(cli, { type: "status", workId })).toMatchObject({
      ok: true,
      value: { work: { state } },
    });
  }
  expect(
    await fakeRequest(cli, { type: "events", workId: interrupted }),
  ).toMatchObject({
    ok: true,
    value: {
      events: [
        {
          event: { type: "failed", workId: interrupted, reason: "interrupted" },
        },
      ],
    },
  });
});

test("replay timeout reconciles missing work and enables dispatch", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path);
  await using server = startDelos({
    dataDir: files.dataDir,
    port: 0,
    replayTimeoutMs: 250,
  });
  await using cli = await fakePeer(server.url);
  await authenticate(cli, files.cli, "cli");

  let workId: Awaited<ReturnType<typeof dispatchWork>>;
  {
    await using motu = await fakePeer(server.url);
    await authenticate(motu, files.motu, "motu");
    await register(motu);
    await ready(motu);
    workId = await dispatchWork(cli, motu);
  }
  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu, {
    ...registration,
    pendingReplay: [{ workId, motuSeq: 1 }],
  });
  expect(await motu.next()).toEqual({ jsonrpc: "2.0", method: "motu.ready" });
  expect(await fakeRequest(cli, { type: "status", workId })).toMatchObject({
    ok: true,
    value: { work: { state: "failed" } },
  });
  expect(await dispatchWork(cli, motu)).not.toBe(workId);
});

async function dispatchWork(cli: FakePeer, motu: FakePeer) {
  const result = await fakeRequest(cli, dispatch);
  if (!result.ok || result.value.type !== "work")
    throw new Error("Fake CLI dispatch failed.");
  const command = await motuCommand(motu, "start");
  expect(command.workId).toBe(result.value.work.id);
  return command.workId;
}

test("delos restart preserves credentials and marks unfinished work as interrupted", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path);
  let workId: Awaited<ReturnType<typeof dispatchWork>>;
  {
    await using server = startDelos({ dataDir: files.dataDir, port: 0 });
    await using cli = await fakePeer(server.url);
    await using motu = await fakePeer(server.url);
    await authenticate(cli, files.cli, "cli");
    await authenticate(motu, files.motu, "motu");
    await register(motu);
    await ready(motu);
    workId = await dispatchWork(cli, motu);
  }
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  await using cli = await fakePeer(server.url);
  await authenticate(cli, files.cli, "cli");
  expect(await fakeRequest(cli, { type: "events", workId })).toMatchObject({
    ok: true,
    value: {
      events: [{ event: { type: "failed", workId, reason: "interrupted" } }],
    },
  });
  expect(await fakeRequest(cli, dispatch)).toMatchObject({
    ok: false,
    error: { code: "offline" },
  });
});

function chatScope(bot: string, chatId: string, kind: ChatScope["kind"]) {
  return ChatScopeSchema.parse({ channel: "telegram", bot, chatId, kind });
}

async function chatExecution(peer: FakePeer) {
  const command = ExecChatCommandSchema.parse(await peer.next());
  if (command.method !== "exec.chat") throw new Error("Expected a chat turn");
  return command.params;
}

test("allowlisted groups accept guests, enforce owner controls and hand off across providers", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path, ["work", "other"]);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using cli = await entry(server.url, files.cli);
  using telegram = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  using other = await entry(
    server.url,
    files.telegramToken("other"),
    "telegram",
  );
  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  const claude = registration.capabilities.claude;
  if (claude === undefined) throw new Error("Missing test capability");
  await register(motu, {
    ...registration,
    repos: [],
    capabilities: {
      claude: { ...claude, fast: true },
      codex: {
        ...claude,
        effort: true,
        modelCatalog: [
          {
            id: "test-model",
            name: "Test Model",
            efforts: ["high"],
            supportsFast: true,
          },
          { id: "standard", name: "Standard", isDefault: true, efforts: [] },
        ],
      },
    },
  });
  await ready(motu);

  const scope = chatScope("work", "-1000000000099", "group");
  const guest = { channel: "telegram", account: "34" } as const;
  const owner = { channel: "telegram", account: "12" } as const;
  const say = {
    type: "chatSend",
    scope,
    actor: guest,
    speaker: "Ada",
    text: "Hello",
  } as const;
  const forbidden = { ok: false, error: { code: "forbidden" } };
  expect(await telegram.request(say)).toMatchObject(forbidden);
  expect(
    await cli.request({ type: "createBinding", ...owner, bot: "work" }),
  ).toMatchObject({
    ok: true,
    value: { type: "binding", binding: { ...owner, bot: "work" } },
  });
  expect(await cli.request({ type: "listBindings" })).toMatchObject({
    ok: true,
    value: { type: "bindings", bindings: [{ ...owner, bot: "work" }] },
  });
  const { kind: _kind, ...group } = scope;
  expect(
    await cli.request({
      type: "upsertGroup",
      ...group,
      trigger: "mention",
      defaultAgent: "claude",
      defaultFast: true,
    }),
  ).toMatchObject({ ok: true });
  expect(await telegram.request({ type: "listGroups" })).toMatchObject({
    ok: true,
    value: {
      type: "groups",
      groups: [{ ...group, trigger: "mention", defaultFast: true }],
    },
  });
  expect(await other.request({ type: "listGroups" })).toMatchObject({
    ok: true,
    value: { type: "groups", groups: [] },
  });
  expect(
    await other.request({ type: "listGroups", bot: "work" }),
  ).toMatchObject(forbidden);
  expect(await other.request(say)).toMatchObject(forbidden);
  expect(await telegram.request({ ...say, actor: undefined })).toMatchObject(
    forbidden,
  );
  expect(
    await telegram.request({
      type: "chatSwitch",
      scope,
      actor: guest,
      agent: "codex",
    }),
  ).toMatchObject(forbidden);
  expect(
    await telegram.request({ type: "chatNew", scope, actor: guest }),
  ).toMatchObject(forbidden);

  const replies: ChatNotification[] = [];
  const unrelated: ChatNotification[] = [];
  const workEvents: EventRecord[] = [];
  expect(
    await telegram.subscribe({ actor: owner }, (record) => {
      workEvents.push(record);
    }),
  ).toMatchObject({ ok: true });
  expect(
    await telegram.subscribeChat((reply) => {
      replies.push(reply);
    }),
  ).toMatchObject({ ok: true });
  expect(
    await other.subscribeChat((reply) => {
      unrelated.push(reply);
    }),
  ).toMatchObject({ ok: true });
  const accepted = await telegram.request(say);
  const first = await chatExecution(motu);
  expect(accepted).toEqual({
    ok: true,
    value: {
      type: "chatTurn",
      sessionId: first.sessionId,
      turnId: first.turnId,
    },
  });
  expect(first).toMatchObject({
    agent: "claude",
    fast: true,
    mode: "chat",
    text: "Ada: Hello",
    resetNativeSession: true,
  });
  expect(first.handoff).toBeUndefined();
  expect(await telegram.request(say)).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  const { sessionId, turnId } = first;
  expect(
    await call(motu, "motu.archonCall", {
      sessionId,
      turnId,
      command: { type: "machines" },
    }),
  ).toMatchObject({
    error: { data: { code: "forbidden" } },
  });
  expect(
    await call(motu, "motu.chatReport", {
      sessionId,
      turnId,
      event: { type: "completed", reply: "Hi Ada" },
    }),
  ).toMatchObject({
    result: { type: "ok" },
  });
  expect(await until(() => replies[0])).toEqual({
    scope,
    sessionId,
    turnId,
    text: "Hi Ada",
  });
  expect(unrelated).toEqual([]);
  expect(workEvents).toEqual([]);

  const change = {
    type: "chatSwitch",
    scope,
    actor: owner,
    agent: "codex",
    machine: "desk",
    effort: "high",
  } as const;
  expect(await telegram.request({ ...change, model: "wrong" })).toMatchObject({
    ok: false,
    error: { code: "invalid" },
  });
  expect(
    await telegram.request({ ...change, model: "test-model" }),
  ).toMatchObject({
    ok: true,
    value: {
      type: "chatSession",
      session: {
        id: sessionId,
        agent: "codex",
        model: "test-model",
        effort: "high",
        fast: false,
      },
    },
  });
  expect(ExecChatCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.chatStop",
    params: { sessionId },
  });
  const fastSwitch = {
    type: "chatSwitch",
    scope,
    actor: owner,
    fast: true,
  } as const;
  expect(await telegram.request(fastSwitch)).toMatchObject({
    ok: true,
    value: { type: "chatSession", session: { fast: true } },
  });
  expect(await telegram.request({ ...say, text: "Continue" })).toMatchObject({
    ok: true,
  });
  const second = await chatExecution(motu);
  expect(second).toMatchObject({
    sessionId,
    agent: "codex",
    model: "test-model",
    effort: "high",
    fast: true,
    resetNativeSession: true,
    handoff: [
      { role: "user", speaker: "Ada", text: "Hello" },
      { role: "assistant", text: "Hi Ada" },
    ],
  });
  expect(
    await call(motu, "motu.chatReport", {
      sessionId,
      turnId,
      event: { type: "completed", reply: "Duplicate" },
    }),
  ).toMatchObject({
    error: { data: { code: "conflict" } },
  });
  expect(
    await telegram.request({ type: "chatNew", scope, actor: owner }),
  ).toMatchObject({
    ok: true,
    value: {
      type: "chatSession",
      session: {
        id: expect.not.stringContaining(sessionId),
        active: true,
        fast: true,
      },
    },
  });
  expect(ExecChatCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.chatStop",
    params: { sessionId },
  });
  expect(await until(() => replies[1])).toEqual({
    scope,
    sessionId,
    turnId: second.turnId,
    error: "interrupted",
  });
  const changeModel = {
    type: "chatSwitch",
    scope,
    actor: owner,
    model: null,
    effort: null,
    machine: null,
  } as const;
  expect(await telegram.request({ ...changeModel, fast: true })).toMatchObject({
    ok: false,
    error: { code: "invalid", message: expect.stringContaining("Fast mode") },
  });
  expect(await telegram.request(changeModel)).toMatchObject({
    ok: true,
    value: {
      type: "chatSession",
      session: { model: null, effort: null, fast: false },
    },
  });
  expect(
    await cli.request({ type: "chatHistory", sessionId, limit: 3 }),
  ).toMatchObject({
    ok: true,
    value: {
      type: "chatHistory",
      messages: [
        { role: "assistant", text: "Hi Ada" },
        { role: "user", text: "Continue" },
        {
          role: "assistant",
          text: "interrupted",
          failed: true,
          trace: { error: "interrupted", fast: true },
        },
      ],
    },
  });
  expect(await cli.request({ type: "chatList" })).toMatchObject({
    ok: true,
    value: {
      type: "chatSessions",
      sessions: expect.arrayContaining(
        [{ id: sessionId, scope, active: false }].map((session) =>
          expect.objectContaining(session),
        ),
      ),
    },
  });
  expect(await cli.request({ type: "removeGroup", ...group })).toMatchObject({
    ok: true,
  });
  expect(await telegram.request(say)).toMatchObject(forbidden);
});

test("group web search is opt-in per group and private Archon is unchanged", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path, ["work"]);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using cli = await entry(server.url, files.cli);
  using telegram = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu, { ...registration, repos: [] });
  await ready(motu);

  const owner = { channel: "telegram", account: "12" } as const;
  expect(
    await cli.request({ type: "createBinding", ...owner, bot: "work" }),
  ).toMatchObject({ ok: true });
  const scope = chatScope("work", "-1000000000077", "group");
  const { kind: _kind, ...group } = scope;
  const allowlist = (webSearch?: boolean) =>
    cli.request({
      type: "upsertGroup",
      ...group,
      trigger: "mention",
      defaultAgent: "claude",
      ...(webSearch === undefined ? {} : { webSearch }),
    });
  async function turn(
    target: ChatScope,
    text: string,
    reply: string,
  ): Promise<Awaited<ReturnType<typeof chatExecution>>> {
    expect(
      await telegram.request({
        type: "chatSend",
        scope: target,
        actor: owner,
        text,
      }),
    ).toMatchObject({ ok: true });
    const params = await chatExecution(motu);
    expect(
      await call(motu, "motu.chatReport", {
        sessionId: params.sessionId,
        turnId: params.turnId,
        event: { type: "completed", reply },
      }),
    ).toMatchObject({ result: { type: "ok" } });
    return params;
  }

  expect(await allowlist()).toMatchObject({
    ok: true,
    value: { type: "group", group: { webSearch: false } },
  });
  const plain = await turn(scope, "Hello", "Hi");
  expect(plain).toMatchObject({ mode: "chat", resetNativeSession: true });
  expect(plain.web).toBeUndefined();
  const again = await turn(scope, "Again", "Sure");
  expect(again).toMatchObject({ resetNativeSession: false });
  expect(again.web).toBeUndefined();

  expect(await allowlist(true)).toMatchObject({
    ok: true,
    value: { type: "group", group: { webSearch: true } },
  });
  const searching = await turn(scope, "Look it up", "Found it");
  expect(searching).toMatchObject({
    sessionId: plain.sessionId,
    mode: "chat",
    web: true,
    resetNativeSession: true,
    handoff: [
      { role: "user", text: "Hello" },
      { role: "assistant", text: "Hi" },
      { role: "user", text: "Again" },
      { role: "assistant", text: "Sure" },
    ],
  });
  const still = await turn(scope, "More", "Done");
  expect(still).toMatchObject({ web: true, resetNativeSession: false });

  const direct = chatScope("work", owner.account, "private");
  const archon = await turn(direct, "Status?", "All good");
  expect(archon).toMatchObject({ mode: "archon" });
  expect(archon.web).toBeUndefined();
});

test("admin manages tokens and revocation clears every matching connection", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path, ["work"], true);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using admin = await entry(server.url, files.admin, "admin");
  using cli = await entry(server.url, files.cli);
  using telegram = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  const issued = await admin.request({
    type: "issueToken",
    role: "cli",
    name: "operator",
  });
  if (!issued.ok || issued.value.type !== "issuedToken")
    throw new Error("Expected newly issued token.");
  const { token, summary } = issued.value;
  expect(summary).toMatchObject({ role: "cli", name: "operator" });
  const tokenFile = join(temp.path, "issued.token");
  await Bun.write(tokenFile, token);
  using issuedClient = await entry(server.url, tokenFile);
  await using secondSocket = await fakePeer(server.url);
  await authenticate(secondSocket, tokenFile, "cli");

  const list = await cli.request({ type: "listTokens" });
  if (!list.ok || list.value.type !== "tokens")
    throw new Error("Expected token summaries.");
  const { tokens } = list.value;
  expect(tokens).toContainEqual(summary);
  expect(tokens.filter(({ name }) => name === "operator")).toHaveLength(2);
  const self = tokens.find(({ role }) => role === "admin");
  const machine = tokens.find(({ role }) => role === "motu");
  const bot = tokens.find(({ role }) => role === "telegram");
  if (self === undefined || machine === undefined || bot === undefined)
    throw new Error("Expected the bootstrap credentials.");

  const forbidden = { ok: false, error: { code: "forbidden" } };
  expect(await telegram.request({ type: "listTokens" })).toMatchObject(
    forbidden,
  );
  expect(
    await telegram.request({ type: "issueToken", role: "cli", name: "other" }),
  ).toMatchObject(forbidden);
  expect(
    await telegram.request({ type: "revokeToken", tokenId: self.id }),
  ).toMatchObject(forbidden);
  expect(
    await admin.request({ type: "revokeToken", tokenId: self.id }),
  ).toMatchObject({ ok: false, error: { code: "conflict" } });

  const subscriptionId = crypto.randomUUID();
  expect(
    await call(secondSocket, "events.subscribe", { subscriptionId }),
  ).toMatchObject({
    result: { type: "ok" },
  });
  expect(
    await admin.request({ type: "revokeToken", tokenId: summary.id }),
  ).toEqual({
    ok: true,
    value: { type: "ok" },
  });
  expect(await secondSocket.closed).toBe(1008);
  await issuedClient.closed;
  expect(await connectDelos({ url: server.url, tokenFile })).toMatchObject(
    forbidden,
  );
  expect(await cli.request({ type: "listTokens" })).toEqual({
    ok: true,
    value: {
      type: "tokens",
      tokens: tokens.filter(({ id }) => id !== summary.id),
    },
  });
  await using subscriber = await fakePeer(server.url);
  await authenticate(subscriber, files.cli, "cli");
  expect(
    await call(subscriber, "events.subscribe", { subscriptionId }),
  ).toMatchObject({
    result: { type: "ok" },
  });

  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu);
  await ready(motu);
  expect(await cli.request({ type: "machines" })).toMatchObject({
    ok: true,
    value: { machines: [{ name: "desk", online: true }] },
  });
  expect(
    await cli.request({ type: "revokeToken", tokenId: machine.id }),
  ).toMatchObject({ ok: true });
  expect(await cli.request({ type: "machines" })).toMatchObject({
    ok: true,
    value: { machines: [{ name: "desk", online: false }] },
  });
  expect(await motu.closed).toBe(1008);

  expect(await telegram.subscribeChat(() => undefined)).toMatchObject({
    ok: true,
  });
  expect(
    await cli.request({ type: "revokeToken", tokenId: bot.id }),
  ).toMatchObject({ ok: true });
  await telegram.closed;
});

test("admin controls chat sessions across bots without a Telegram actor", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path, ["work"], true);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using admin = await entry(server.url, files.admin, "admin");
  using telegram = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  await using motu = await fakePeer(server.url);
  await authenticate(motu, files.motu, "motu");
  await register(motu);
  await ready(motu);
  const forbidden = { ok: false, error: { code: "forbidden" } };
  for (const scope of [
    chatScope("work", "12", "private"),
    chatScope("other", "-34", "group"),
  ]) {
    const status = { type: "chatStatus", scope } as const;
    const startNew = { type: "chatNew", scope } as const;
    const change = { type: "chatSwitch", scope, model: "admin-model" } as const;
    expect(await admin.request(status)).toMatchObject({
      ok: false,
      error: { code: "notFound" },
    });
    const switched = await admin.request(change);
    if (!switched.ok || switched.value.type !== "chatSession")
      throw new Error("Expected switched chat session.");
    expect(switched.value.session).toMatchObject({
      scope,
      model: "admin-model",
    });
    expect(await admin.request(status)).toEqual(switched);
    const reset = await admin.request(startNew);
    if (!reset.ok || reset.value.type !== "chatSession")
      throw new Error("Expected a new chat session.");
    expect(reset.value.session.id).not.toBe(switched.value.session.id);
    expect(await admin.request(status)).toEqual(reset);
    expect(await telegram.request(status)).toMatchObject(forbidden);
    expect(await telegram.request(startNew)).toMatchObject(forbidden);
    expect(await telegram.request(change)).toMatchObject(forbidden);
    expect(
      await admin.request({ type: "chatSend", scope, text: "Blocked" }),
    ).toMatchObject(forbidden);
  }
  expect(await admin.subscribeChat(() => undefined)).toMatchObject({
    ok: true,
  });
  expect(await admin.request(dispatch)).toMatchObject({
    ok: true,
    value: { type: "work", work: { origin: { role: "admin", name: "web" } } },
  });
});

test("active private Archon calls inherit the Telegram origin and disconnect frees the turn", async () => {
  using temp = sandbox();
  const files = await credentials(temp.path, ["work"]);
  await using server = startDelos({ dataDir: files.dataDir, port: 0 });
  using cli = await entry(server.url, files.cli);
  const actor = { channel: "telegram", account: "12345" } as const;
  const scope = chatScope("work", actor.account, "private");
  using telegram = await entry(
    server.url,
    files.telegramToken("work"),
    "telegram",
  );
  const replies: ChatNotification[] = [];
  const events: EventRecord[] = [];
  expect(
    await telegram.subscribeChat((reply) => {
      replies.push(reply);
    }),
  ).toMatchObject({ ok: true });
  const say = { type: "chatSend", scope, actor, text: "Start a work" } as const;
  const forbidden = { ok: false, error: { code: "forbidden" } };
  expect(await telegram.request(say)).toMatchObject(forbidden);
  expect(
    await cli.request({ type: "createBinding", ...actor, bot: "work" }),
  ).toMatchObject({ ok: true });
  expect(
    await telegram.request({
      ...say,
      scope: chatScope("work", "54321", "private"),
    }),
  ).toMatchObject(forbidden);
  expect(
    await telegram.subscribe({ origin: "self", actor }, (event) => {
      events.push(event);
    }),
  ).toMatchObject({ ok: true });
  let pending: Awaited<ReturnType<typeof chatExecution>>;
  {
    await using motu = await fakePeer(server.url);
    await authenticate(motu, files.motu, "motu");
    await register(motu);
    await ready(motu);
    expect(await telegram.request(say)).toMatchObject({ ok: true });
    pending = await chatExecution(motu);
    const { sessionId, turnId } = pending;
    expect(pending.mode).toBe("archon");
    for (const command of [
      { type: "listTokens" },
      { type: "issueToken", role: "cli", name: "other" },
      { type: "revokeToken", tokenId: crypto.randomUUID() },
    ]) {
      expect(
        await call(motu, "motu.archonCall", { sessionId, turnId, command }),
      ).toMatchObject({ error: { code: -32602 } });
    }
    expect(
      await call(motu, "motu.archonCall", {
        sessionId,
        turnId: crypto.randomUUID(),
        command: { type: "machines" },
      }),
    ).toMatchObject({
      error: { data: { code: "forbidden" } },
    });
    const requestId = crypto.randomUUID();
    motu.send({
      jsonrpc: "2.0",
      id: requestId,
      method: "motu.archonCall",
      params: { sessionId, turnId, command: dispatch },
    });
    const work = await motuCommand(motu, "start");
    expect(RpcResponseSchema.parse(await motu.next())).toMatchObject({
      id: requestId,
      result: {
        type: "work",
        work: {
          id: work.workId,
          origin: { role: "telegram", name: "work" },
        },
      },
    });
    await report(motu, {
      motuSeq: 1,
      event: { type: "started", workId: work.workId },
    });
    expect(await until(() => events[0])).toMatchObject({
      event: { type: "started", workId: work.workId },
    });
    const approval = {
      type: "answerApproval",
      workId: work.workId,
      approvalId: crypto.randomUUID(),
      answer: "allow",
    };
    expect(
      await call(motu, "motu.archonCall", {
        sessionId,
        turnId,
        command: approval,
      }),
    ).toMatchObject({
      error: { code: -32602 },
    });
  }
  expect(await until(() => replies[0])).toEqual({
    sessionId: pending.sessionId,
    turnId: pending.turnId,
    scope,
    error: "interrupted",
  });
  await using replacement = await fakePeer(server.url);
  await authenticate(replacement, files.motu, "motu");
  await register(replacement);
  await ready(replacement);
  expect(await telegram.request({ ...say, text: "Try again" })).toMatchObject({
    ok: true,
  });
  const resumed = await chatExecution(replacement);
  expect(resumed).toMatchObject({
    sessionId: pending.sessionId,
    resetNativeSession: true,
    handoff: [{ role: "user", text: "Start a work" }],
  });
  expect(
    await call(replacement, "motu.archonCall", {
      sessionId: resumed.sessionId,
      turnId: pending.turnId,
      command: { type: "machines" },
    }),
  ).toMatchObject({
    error: { data: { code: "forbidden" } },
  });
  expect(
    await call(replacement, "motu.chatReport", {
      sessionId: resumed.sessionId,
      turnId: resumed.turnId,
      event: { type: "completed", reply: "Done" },
    }),
  ).toMatchObject({
    result: { type: "ok" },
  });
  expect(await until(() => replies[1])).toMatchObject({ text: "Done" });
});
