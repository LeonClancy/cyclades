import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ApprovalIdSchema,
  type ChatNotification,
  ChatNotificationSchema,
  ChatScopeSchema,
  type DeploymentId,
  DeployUpdateSchema,
  EventRecordSchema,
  ExecChatCommandSchema,
  ExecCommandSchema,
  ExecDeployCommandSchema,
  ExecMergeSchema,
  type ExecutionEvent,
  MergeUpdateSchema,
  type Register,
  ResponseValueSchema,
  type RpcId,
  RpcNotificationSchema,
  RpcResponseSchema,
  TokenSchema,
} from "@cyclades/contract";
import { connectDelos } from "@cyclades/delos/client";
import { startDelos } from "@cyclades/delos/server";
import { startWeb } from "../src/main";

const root = resolve(import.meta.dir, "../../..");
const password = "fixture-password-not-for-production";
const registration: Omit<Register, "type"> = {
  name: "desk",
  repos: ["project"],
  repoFeatures: { project: { merge: true, deploy: false, autonomous: false } },
  activeWorkIds: [],
  pendingReplay: [],
  capabilities: {
    claude: {
      auditAllToolCalls: true,
      pausableApproval: true,
      steer: true,
      resume: true,
      fork: false,
      structuredOutput: true,
      contextInjection: true,
      usage: "full",
      isolation: "builtin-sandbox",
      fast: true,
    },
  },
};

function fixture() {
  const path = mkdtempSync(join(tmpdir(), "cyclades-web-"));
  const dataDir = join(path, "data");
  const delosConfig = join(path, "delos.json");
  const adminPasswordFile = join(path, "password");
  writeFileSync(delosConfig, JSON.stringify({ dataDir }), { mode: 0o600 });
  writeFileSync(adminPasswordFile, `${password}\n`, { mode: 0o600 });
  return {
    path,
    dataDir,
    adminPasswordFile,
    delosTokenFile: join(path, "web.token"),
    async issue(role: "admin" | "motu", name: string) {
      const tokenFile = join(path, `${name}.token`);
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
          tokenFile,
          "--config",
          delosConfig,
        ],
        {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(5_000),
        },
      );
      expect(await child.exited).toBe(0);
      return tokenFile;
    },
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

function http(url: URL, cookie?: string) {
  return (
    path: string,
    method = "GET",
    body?: unknown,
    headers?: HeadersInit,
  ) => {
    const input = new Headers(headers);
    if (cookie !== undefined) input.set("Cookie", cookie);
    if (body !== undefined) input.set("Content-Type", "application/json");
    return fetch(new URL(path, url), {
      method,
      headers: input,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(4_000),
    });
  };
}

async function login(url: URL) {
  const response = await http(url)(
    "/api/login",
    "POST",
    { password },
    { Origin: url.origin, "Sec-Fetch-Site": "same-origin" },
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie");
  expect(cookie).toMatch(
    /^cyclades_session=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/$/,
  );
  const pair = cookie?.split(";")[0];
  if (pair === undefined) throw new Error("Expected Web Admin session cookie.");
  return pair;
}

async function value(response: Response) {
  expect(response.status).toBe(200);
  const input: unknown = await response.json();
  return ResponseValueSchema.parse(input);
}

async function fakeMotu(
  url: string,
  tokenFile: string,
  machine = registration,
) {
  const frames = RpcResponseSchema.or(RpcNotificationSchema);
  const socket = new WebSocket(url);
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const inbox = new ReadableStream<ReturnType<typeof frames.parse>>({
    start(controller) {
      socket.addEventListener("open", () => ready.resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => ready.reject(new Error("Failed to connect fake motu.")),
        { once: true },
      );
      socket.addEventListener("message", ({ data }) =>
        controller.enqueue(frames.parse(JSON.parse(data))),
      );
      socket.addEventListener(
        "close",
        () => {
          controller.close();
          closed.resolve();
        },
        { once: true },
      );
    },
  }).getReader();
  async function next() {
    const { value } = await inbox.read();
    if (value === undefined) throw new Error("Expected a Delos frame.");
    return value;
  }
  function send(method: string, params?: object, id?: RpcId) {
    socket.send(JSON.stringify({ jsonrpc: "2.0", method, params, id }));
  }
  async function call(method: string, params: object) {
    const id = crypto.randomUUID();
    send(method, params, id);
    const response = RpcResponseSchema.parse(await next());
    expect(response.id).toBe(id);
    if ("error" in response)
      throw new Error("Delos rejected a fake motu request.");
    return response.result;
  }
  await ready.promise;
  try {
    expect(
      await call("auth.login", {
        token: TokenSchema.parse(await Bun.file(tokenFile).text()),
      }),
    ).toEqual({ role: "motu" });
    await call("motu.register", machine);
    send("motu.replayDone");
    expect(await next()).toMatchObject({ method: "motu.ready" });
  } catch (cause) {
    socket.close();
    await closed.promise;
    throw new Error("Unable to register fake motu.", { cause });
  }
  return {
    next,
    call,
    async report(motuSeq: number, event: ExecutionEvent) {
      expect(await call("motu.report", { motuSeq, event })).toEqual({
        type: "ok",
      });
    },
    async [Symbol.asyncDispose]() {
      socket.close();
      await closed.promise;
      inbox.releaseLock();
    },
  };
}

test("Web Admin validates the merge request and streams the result to the work detail", async () => {
  using files = fixture();
  await files.issue("admin", "web");
  const motuTokenFile = await files.issue("motu", "desk");
  await using delos = startDelos({ dataDir: files.dataDir, port: 0 });
  await using motu = await fakeMotu(delos.url, motuTokenFile);
  await using web = await startWeb({
    delosUrl: delos.url,
    port: 0,
    delosTokenFile: files.delosTokenFile,
    adminPasswordFile: files.adminPasswordFile,
  });
  const request = http(web.url, await login(web.url));
  const started = await value(
    await request("/api/works", "POST", {
      repo: "project",
      agent: "claude",
      prompt: "Test merge",
    }),
  );
  if (started.type !== "work") throw new Error("Expected work.");
  const workId = started.work.id;
  const work = `/api/works/${workId}`;
  expect(ExecCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.start",
  });
  const commit = "a".repeat(40);
  await motu.report(1, {
    type: "completed",
    workId,
    summary: "Done",
    output: { commit, branch: `cyclades/${workId}` },
  });
  const stream = await request(`${work}/events`);
  const reader = stream.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (reader === undefined) throw new Error("Expected work event stream.");
  try {
    expect(
      (await request(`${work}/merge`, "POST", { commit: "invalid" })).status,
    ).toBe(400);
    expect(
      (await request(`${work}/merge`, "POST", { commit: "b".repeat(40) }))
        .status,
    ).toBe(409);
    const result = await value(
      await request(`${work}/merge`, "POST", { commit }),
    );
    const { params } = ExecMergeSchema.parse(await motu.next());
    expect(result).toEqual({ type: "mergeRequested", mergeId: params.mergeId });
    expect(
      await motu.call("motu.mergeReport", {
        mergeId: params.mergeId,
        result: "merged",
      }),
    ).toEqual({ type: "ok" });
    let buffer = "";
    const frame = /^event: merge\.update\ndata: (.+)\n\n/m;
    while (!frame.test(buffer)) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Expected merge result before stream closed.");
      buffer += value;
    }
    const data = frame.exec(buffer)?.[1];
    expect(MergeUpdateSchema.parse(JSON.parse(data ?? ""))).toEqual({
      mergeId: params.mergeId,
      workId,
      commit,
      state: "merged",
    });
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
});

function sse(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(
    "text/event-stream; charset=utf-8",
  );
  const reader = response.body
    ?.pipeThrough(new TextDecoderStream())
    .getReader();
  if (reader === undefined) throw new Error("Expected event stream.");
  let buffer = "";
  return {
    async next() {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const [, data] = /^id: [0-9]+\ndata: (.+)$/.exec(frame) ?? [];
          if (data !== undefined)
            return EventRecordSchema.parse(JSON.parse(data));
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return undefined;
        buffer += value;
      }
    },
    async [Symbol.asyncDispose]() {
      await reader.cancel();
      reader.releaseLock();
    },
  };
}

function notificationSse<Notification>(
  response: Response,
  parse: (input: unknown) => Notification,
) {
  expect(response.status).toBe(200);
  const reader = response.body
    ?.pipeThrough(new TextDecoderStream())
    .getReader();
  if (reader === undefined) throw new Error("Expected chat event stream.");
  let buffer = "";
  return {
    async next(): Promise<Notification | undefined> {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const [, data] = /^data: (.+)$/.exec(frame) ?? [];
          if (data !== undefined) return parse(JSON.parse(data));
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return undefined;
        buffer += value;
      }
    },
    async [Symbol.asyncDispose]() {
      await reader.cancel();
      reader.releaseLock();
    },
  };
}

function chatSse(response: Response) {
  return notificationSse(response, ChatNotificationSchema.parse);
}

test("Web Admin previews the pinned deployment and replays the finished result after subscribing", async () => {
  using files = fixture();
  await files.issue("admin", "web");
  const motuTokenFile = await files.issue("motu", "desk");
  await using delos = startDelos({ dataDir: files.dataDir, port: 0 });
  await using motu = await fakeMotu(delos.url, motuTokenFile, {
    ...registration,
    repoFeatures: { project: { merge: true, deploy: true, autonomous: false } },
  });
  let deploymentId: DeploymentId;
  {
    await using web = await startWeb({
      delosUrl: delos.url,
      port: 0,
      delosTokenFile: files.delosTokenFile,
      adminPasswordFile: files.adminPasswordFile,
    });
    const request = http(web.url, await login(web.url));
    const from = "a".repeat(40);
    const to = "b".repeat(40);
    {
      await using stream = notificationSse(
        await request("/api/deployments/events"),
        DeployUpdateSchema.parse,
      );
      expect(
        (
          await request("/api/deployments/confirm", "POST", {
            deploymentId: "bad",
          })
        ).status,
      ).toBe(400);
      const prepared = await value(
        await request("/api/deployments", "POST", {
          machine: "desk",
          repo: "project",
        }),
      );
      const command = ExecDeployCommandSchema.parse(await motu.next());
      expect(command.method).toBe("exec.deployPrepare");
      deploymentId = command.params.deploymentId;
      expect(prepared).toEqual({ type: "deployRequested", deploymentId });
      expect(
        await motu.call("motu.deployReport", {
          deploymentId,
          event: {
            type: "prepared",
            from,
            to,
            titles: ["Update"],
            activeWorkIds: [],
          },
        }),
      ).toEqual({ type: "ok" });
      expect(await stream.next()).toMatchObject({
        deploymentId,
        state: "ready",
        preview: { from, to },
      });
      expect(
        await value(
          await request("/api/deployments/confirm", "POST", { deploymentId }),
        ),
      ).toEqual({ type: "ok" });
      expect(ExecDeployCommandSchema.parse(await motu.next())).toMatchObject({
        method: "exec.deploy",
        params: { deploymentId, commit: to },
      });
      expect(await stream.next()).toMatchObject({
        deploymentId,
        state: "deploying",
      });
    }
  }
  expect(
    await motu.call("motu.deployReport", {
      deploymentId,
      event: {
        type: "finished",
        status: "succeeded",
        step: null,
      },
    }),
  ).toEqual({ type: "ok" });
  await using restarted = await startWeb({
    delosUrl: delos.url,
    port: 0,
    delosTokenFile: files.delosTokenFile,
    adminPasswordFile: files.adminPasswordFile,
  });
  const reconnected = http(restarted.url, await login(restarted.url));
  await using stream = notificationSse(
    await reconnected("/api/deployments/events"),
    DeployUpdateSchema.parse,
  );
  expect(await stream.next()).toMatchObject({
    deploymentId,
    state: "succeeded",
  });
});

test("Web Admin startup rejects wrong modes and credential symlinks", async () => {
  using files = fixture();
  await files.issue("admin", "web");
  chmodSync(files.adminPasswordFile, 0o644);
  const config = {
    delosUrl: "ws://127.0.0.1:1",
    port: 0,
    delosTokenFile: files.delosTokenFile,
    adminPasswordFile: files.adminPasswordFile,
  };
  await expect(startWeb(config)).rejects.toThrow("0600 password file");
  chmodSync(files.adminPasswordFile, 0o600);
  chmodSync(files.delosTokenFile, 0o644);
  await expect(startWeb(config)).rejects.toThrow("0600 token file");
  chmodSync(files.delosTokenFile, 0o600);
  const link = join(files.path, "password-link");
  symlinkSync(files.adminPasswordFile, link);
  await expect(
    startWeb({ ...config, adminPasswordFile: link }),
  ).rejects.toThrow("0600 password file");
  const directory = join(files.path, "directory");
  mkdirSync(directory, 0o600);
  await expect(
    startWeb({ ...config, adminPasswordFile: directory }),
  ).rejects.toThrow("0600 password file");

  chmodSync(files.adminPasswordFile, 0o644);
  const configFile = join(files.path, "web.json");
  await Bun.write(configFile, JSON.stringify(config));
  const child = Bun.spawn(
    [process.execPath, "run", "web", "--", "--config", configFile],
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
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("startup failed");
  expect(stderr).not.toContain(password);
  expect(stderr).not.toContain(await Bun.file(files.delosTokenFile).text());
});

test("session authentication, strict CSRF and security headers protect Web Admin", async () => {
  using files = fixture();
  await files.issue("admin", "web");
  const { dataDir, delosTokenFile, adminPasswordFile } = files;
  await using delos = startDelos({ dataDir, port: 0 });
  await Bun.write(
    adminPasswordFile,
    await Bun.password.hash(password, { algorithm: "bcrypt", cost: 4 }),
  );
  await using web = await startWeb({
    delosUrl: delos.url,
    port: 0,
    delosTokenFile,
    adminPasswordFile,
  });
  const unauthenticated = http(web.url);
  for (const [path, method] of [
    ["/api/me", "GET"],
    ["/api/machines", "GET"],
    ["/api/works", "POST"],
    ["/api/works/invalid/events", "GET"],
    ["/api/sessions", "GET"],
    ["/api/bindings", "DELETE"],
    ["/api/groups", "GET"],
    ["/api/tokens", "POST"],
    ["/api/logout", "POST"],
  ] as const) {
    expect((await unauthenticated(path, method)).status).toBe(401);
  }
  for (const path of ["/", "/app.css", "/app.js", "/api/me", "/missing"]) {
    const response = await unauthenticated(path);
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  const html = await (await unauthenticated("/")).text();
  expect(html).toContain('src="/app.js"');
  expect(html).toContain('href="/app.css"');
  const source = resolve(import.meta.dir, "../src");
  for await (const path of new Bun.Glob("**/*.{js,ts,html,css}").scan({
    cwd: source,
  })) {
    const text = await Bun.file(join(source, path)).text();
    expect(text).not.toMatch(
      /\b(innerHTML|outerHTML|insertAdjacentHTML|eval)\b|\bdocument\s*\.\s*write(?:ln)?\b/,
    );
  }

  const token = await Bun.file(delosTokenFile).text();
  const log = spyOn(console, "error");
  const warn = spyOn(console, "warn");
  try {
    const invalidLogin = await unauthenticated("/api/login", "POST", {
      password: `${password}-wrong`,
    });
    expect(invalidLogin.status).toBe(401);
    expect(await invalidLogin.text()).not.toContain(password);
    const crossSiteLogin = await unauthenticated(
      "/api/login",
      "POST",
      { password },
      { Origin: "https://outside.test" },
    );
    expect(crossSiteLogin.status).toBe(403);

    const cookie = await login(web.url);
    const request = http(web.url, cookie);
    expect((await request("/api/me")).status).toBe(200);
    const bad = await request("/api/tokens", "POST", {
      role: "admin",
      name: "operator",
      password,
      cookie,
      token,
    });
    expect(bad.status).toBe(400);
    const errors = await bad.text();
    for (const secret of [password, cookie, token])
      expect(errors).not.toContain(secret);
    expect(
      (
        await request(
          "/api/tokens",
          "POST",
          { role: "cli", name: "blocked" },
          { Origin: "https://outside.test" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await request(
          "/api/tokens",
          "POST",
          { role: "cli", name: "blocked" },
          { "Sec-Fetch-Site": "same-site" },
        )
      ).status,
    ).toBe(403);
    expect((await request("/api/works/not-an-id")).status).toBe(400);
    expect((await request("/api/sessions/not-an-id/messages")).status).toBe(
      400,
    );
    expect((await request("/api/sessions/not-an-id/events")).status).toBe(400);
    expect((await request("/api/tokens/not-an-id", "DELETE")).status).toBe(400);

    const logout = await request("/api/logout", "POST");
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await request("/api/me")).status).toBe(401);
    const logged = JSON.stringify([...log.mock.calls, ...warn.mock.calls]);
    for (const secret of [password, cookie, token])
      expect(logged).not.toContain(secret);
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
});

test("Web Admin drives work, event replay, Telegram sessions and token management", async () => {
  using files = fixture();
  const { dataDir, delosTokenFile, adminPasswordFile } = files;
  await files.issue("admin", "web");
  const motuTokenFile = await files.issue("motu", "desk");
  await using delos = startDelos({ dataDir, port: 0 });
  await using motu = await fakeMotu(delos.url, motuTokenFile);
  await using web = await startWeb({
    delosUrl: delos.url,
    port: 0,
    delosTokenFile,
    adminPasswordFile,
  });
  const request = http(web.url, await login(web.url));
  expect(await value(await request("/api/machines"))).toMatchObject({
    type: "machines",
    machines: [{ name: "desk", online: true, repos: ["project"] }],
  });
  const started = await value(
    await request("/api/works", "POST", {
      repo: "project",
      agent: "claude",
      prompt: "Test work",
    }),
  );
  if (started.type !== "work") throw new Error("Expected dispatched work.");
  const { id: workId } = started.work;
  const work = `/api/works/${workId}`;
  expect(ExecCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.start",
    params: { workId },
  });
  expect(await value(await request("/api/works"))).toEqual({
    type: "works",
    works: [started.work],
  });
  expect(await value(await request(work))).toEqual(started);

  await motu.report(1, { type: "started", workId });
  const stream = await request(`${work}/events`);
  expect(stream.headers.get("content-security-policy")).toContain(
    "script-src 'self'",
  );
  await using events = sse(stream);
  const initial = await events.next();
  if (initial === undefined) throw new Error("Expected replayed event.");
  expect(initial.event).toMatchObject({ type: "started", workId });
  await motu.report(2, {
    type: "needsDecision",
    workId,
    question: "Choose one",
    options: ["first", "second"],
  });
  const decision = await events.next();
  if (decision?.event.type !== "needsDecision")
    throw new Error("Expected a live decision.");
  expect(
    await value(
      await request(`${work}/decision`, "POST", {
        decisionId: decision.event.decisionId,
        text: "first",
      }),
    ),
  ).toEqual({ type: "ok" });
  expect(ExecCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.send",
    params: { workId, text: "first" },
  });

  const approvalId = crypto.randomUUID();
  await motu.report(3, {
    type: "needsApproval",
    workId,
    approvalId: ApprovalIdSchema.parse(approvalId),
    action: { kind: "write", path: "README.md" },
    reason: "Test approval",
    pausable: false,
  });
  expect((await events.next())?.event).toMatchObject({
    type: "needsApproval",
    approvalId,
  });
  expect(
    await value(
      await request(`${work}/approval`, "POST", {
        approvalId,
        answer: "allow",
      }),
    ),
  ).toEqual({ type: "ok" });
  expect(ExecCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.answerApproval",
    params: { workId, approvalId, answer: "allow" },
  });
  expect(await value(await request(`${work}/stop`, "POST"))).toEqual({
    type: "ok",
  });
  expect(ExecCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.stop",
    params: { workId },
  });
  await motu.report(4, { type: "stopped", workId });
  expect((await events.next())?.event).toMatchObject({
    type: "stopped",
    workId,
  });
  const replay = await request(`${work}/events`, "GET", undefined, {
    "Last-Event-ID": String(initial.seq),
  });
  {
    await using resumed = sse(replay);
    expect(await resumed.next()).toEqual(decision);
  }

  const bot = { channel: "telegram", bot: "work" } as const;
  const binding = { ...bot, account: "12" };
  expect(
    await value(await request("/api/bindings", "POST", binding)),
  ).toMatchObject({ type: "binding", binding });
  expect(await value(await request("/api/bindings"))).toMatchObject({
    type: "bindings",
    bindings: [binding],
  });
  expect(
    await value(await request("/api/pairings", "POST", bot)),
  ).toMatchObject({ type: "pairing", code: expect.any(String) });

  const group = {
    ...bot,
    chatId: "-47",
    trigger: "mention",
    defaultAgent: "claude",
  };
  expect(
    await value(await request("/api/groups", "POST", group)),
  ).toMatchObject({ type: "group", group: { ...group, webSearch: false } });
  const title = '<img src="x" onerror="window.injected=true">';
  const changed = {
    ...group,
    trigger: "always",
    title,
    defaultFast: true,
    webSearch: true,
  };
  expect(
    await value(await request("/api/groups", "POST", changed)),
  ).toMatchObject({ type: "group", group: changed });
  expect(await value(await request("/api/groups"))).toMatchObject({
    type: "groups",
    groups: [changed],
  });

  const newToken = await value(
    await request("/api/tokens", "POST", { role: "telegram", name: "work" }),
  );
  if (newToken.type !== "issuedToken")
    throw new Error("Expected newly issued token.");
  const tokenFile = join(files.path, "telegram.token");
  writeFileSync(tokenFile, newToken.token, { mode: 0o600 });
  const connected = await connectDelos({
    url: delos.url,
    tokenFile,
    role: "telegram",
  });
  if (!connected.ok)
    throw new Error("Newly issued token could not authenticate.");
  using telegram = connected.value;
  const scope = ChatScopeSchema.parse({
    ...bot,
    chatId: group.chatId,
    kind: "group",
  });
  const chat = await telegram.request({
    type: "chatSend",
    scope,
    actor: { channel: "telegram", account: binding.account },
    text: "Hello",
  });
  if (!chat.ok || chat.value.type !== "chatTurn")
    throw new Error("Expected test chat.");
  expect(ExecChatCommandSchema.parse(await motu.next())).toMatchObject({
    method: "exec.chat",
    params: { sessionId: chat.value.sessionId, fast: true },
  });
  const { sessionId, turnId } = chat.value;
  const completedTrace = {
    agent: "claude" as const,
    model: "claude-sonnet-4-5",
    fast: true,
    mode: "chat" as const,
    machine: "desk",
    durationMs: 1250,
    turns: 2,
    usage: { inputTokens: 420, outputTokens: 85, costUsd: 0.0021 },
    calls: [
      {
        name: "WebSearch",
        summary: "cyclades status",
        status: "ok" as const,
        durationMs: 310,
      },
    ],
  };
  expect(
    await motu.call("motu.chatReport", {
      sessionId,
      turnId,
      event: { type: "completed", reply: title, trace: completedTrace },
    }),
  ).toEqual({ type: "ok" });
  // Admin subscription must not consume Telegram's pending chat reply.
  const telegramReplies: ChatNotification[] = [];
  expect(
    await telegram.subscribeChat((notification) => {
      telegramReplies.push(notification);
      return undefined;
    }),
  ).toEqual({ ok: true, value: { type: "ok" } });
  expect(telegramReplies).toContainEqual({
    sessionId,
    turnId,
    scope,
    text: title,
  });

  // Live SSE on the chat session captures started + failed turns and persists failure trace.
  const chatStreamResponse = await request(`/api/sessions/${sessionId}/events`);
  {
    await using sessionEvents = chatSse(chatStreamResponse);
    const failedTurn = await telegram.request({
      type: "chatSend",
      scope,
      actor: { channel: "telegram", account: binding.account },
      text: "Trigger failure",
    });
    if (!failedTurn.ok || failedTurn.value.type !== "chatTurn")
      throw new Error("Expected second test chat.");
    expect(ExecChatCommandSchema.parse(await motu.next())).toMatchObject({
      method: "exec.chat",
      params: { sessionId, turnId: failedTurn.value.turnId },
    });
    expect(await sessionEvents.next()).toEqual({
      sessionId,
      turnId: failedTurn.value.turnId,
      scope,
      started: true,
    });
    const failedTrace = {
      agent: "claude" as const,
      mode: "chat" as const,
      machine: "desk",
      durationMs: 410,
      calls: [
        {
          name: "WebFetch",
          summary: "https://example.test",
          status: "error" as const,
          durationMs: 390,
        },
      ],
      error: "executionError",
    };
    expect(
      await motu.call("motu.chatReport", {
        sessionId,
        turnId: failedTurn.value.turnId,
        event: {
          type: "failed",
          reason: "executionError",
          trace: failedTrace,
        },
      }),
    ).toEqual({ type: "ok" });
    expect(await sessionEvents.next()).toEqual({
      sessionId,
      turnId: failedTurn.value.turnId,
      scope,
      error: "executionError",
    });
  }
  expect(await value(await request("/api/sessions"))).toMatchObject({
    type: "chatSessions",
    sessions: [{ id: sessionId, scope }],
  });
  expect(
    await value(await request(`/api/sessions/${sessionId}/messages`)),
  ).toMatchObject({
    type: "chatHistory",
    messages: [
      { role: "user", text: "Hello" },
      { role: "assistant", text: title, trace: completedTrace },
      { role: "user", text: "Trigger failure" },
      {
        role: "assistant",
        text: "executionError",
        failed: true,
        trace: {
          agent: "claude",
          error: "executionError",
          calls: [{ name: "WebFetch", status: "error" }],
        },
      },
    ],
  });
  expect(
    await value(
      await request("/api/sessions/switch", "POST", {
        scope,
        model: "test-model",
        fast: false,
      }),
    ),
  ).toMatchObject({
    type: "chatSession",
    session: { id: sessionId, model: "test-model", fast: false },
  });
  const reset = await value(
    await request("/api/sessions/new", "POST", { scope }),
  );
  expect(reset).toMatchObject({
    type: "chatSession",
    session: { scope, model: "test-model" },
  });
  if (reset.type !== "chatSession") throw new Error("Expected new session.");
  expect(reset.session.id).not.toBe(sessionId);
  expect(
    await value(await request(`/api/sessions/${reset.session.id}/messages`)),
  ).toEqual({ type: "chatHistory", messages: [] });

  expect(
    await value(
      await request("/api/groups", "DELETE", { ...bot, chatId: group.chatId }),
    ),
  ).toEqual({ type: "ok" });
  expect(await value(await request("/api/groups"))).toEqual({
    type: "groups",
    groups: [],
  });
  expect(
    await value(await request("/api/bindings", "DELETE", binding)),
  ).toEqual({ type: "ok" });
  expect(await value(await request("/api/bindings"))).toEqual({
    type: "bindings",
    bindings: [],
  });

  const listResponse = await request("/api/tokens");
  const list = await value(listResponse.clone());
  if (list.type !== "tokens") throw new Error("Expected token list.");
  expect(list.tokens).toContainEqual(newToken.summary);
  expect(await listResponse.text()).not.toContain(newToken.token);
  const self = list.tokens.find(({ role }) => role === "admin");
  if (self === undefined) throw new Error("Expected Web Admin token summary.");
  expect((await request(`/api/tokens/${self.id}`, "DELETE")).status).toBe(409);
  expect(
    await value(await request(`/api/tokens/${newToken.summary.id}`, "DELETE")),
  ).toEqual({ type: "ok" });
  await telegram.closed;
  expect(await value(await request("/api/tokens"))).toEqual({
    type: "tokens",
    tokens: list.tokens.filter(({ id }) => id !== newToken.summary.id),
  });

  expect((await request("/api/logout", "POST")).status).toBe(200);
  expect(await events.next()).toBeUndefined();
});

test("Web Admin reconnects after Delos restarts and expires local sessions", async () => {
  using files = fixture();
  const { dataDir, delosTokenFile, adminPasswordFile } = files;
  await files.issue("admin", "web");
  let delos = startDelos({ dataDir, port: 0 });
  try {
    const delosUrl = delos.url;
    await using web = await startWeb({
      delosUrl,
      port: 0,
      delosTokenFile,
      adminPasswordFile,
      sessionTtlMs: 1_500,
    });
    const request = http(web.url, await login(web.url));
    expect(await value(await request("/api/machines"))).toEqual({
      type: "machines",
      machines: [],
    });
    await delos[Symbol.asyncDispose]();
    expect((await request("/api/machines")).status).toBe(503);
    const stream = await request(`/api/works/${crypto.randomUUID()}/events`);
    expect(stream.status).toBe(200);
    expect(await stream.text()).toBe("retry: 1000\n\n");
    delos = startDelos({ dataDir, port: Number(new URL(delosUrl).port) });
    const deadline = AbortSignal.timeout(1_350);
    let restored = false;
    while (!deadline.aborted) {
      const response = await request("/api/machines");
      if (response.ok) {
        restored = true;
        break;
      }
      expect(response.status).toBe(503);
      await Bun.sleep(20);
    }
    expect(restored).toBe(true);
    await Bun.sleep(1_500);
    expect((await request("/api/me")).status).toBe(401);
  } finally {
    await delos[Symbol.asyncDispose]();
  }
});
