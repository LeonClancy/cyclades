import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type ActorInput,
  ApprovalIdSchema,
  AuthResultSchema,
  type ClientInput,
  ClientMethods,
  DomainErrorSchema,
  type EventRecord,
  ExecCommandSchema,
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
  TokenSchema,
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

async function credentials(path: string, telegramBots: string[] = []) {
  const dataDir = join(path, "data");
  const config = join(path, "delos.json");
  await Bun.write(config, JSON.stringify({ dataDir }));
  const cli = join(path, "cli.token");
  const motu = join(path, "motu.token");
  const telegramToken = (bot: string) => join(path, `telegram-${bot}.token`);

  for (const [role, name, out] of [
    ["cli", "operator", cli],
    ["motu", "desk", motu],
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

  return { dataDir, cli, motu, telegramToken };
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
  role: "cli" | "motu",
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
  role: "cli" | "telegram" = "cli",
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
