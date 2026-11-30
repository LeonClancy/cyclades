import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Agent,
  type ExecDeployCommand,
  MachineIdSchema,
  TelegramAccountSchema,
  TelegramChatIdSchema,
  TokenIdSchema,
  type WorkId,
  WorkIdSchema,
} from "@cyclades/contract";
import { connectDelos, type DelosClient } from "@cyclades/delos/client";
import { startDelos } from "@cyclades/delos/server";
import { z } from "zod";
import { createToken } from "../../../packages/delos/src/control/delos";
import { openStore } from "../../../packages/delos/src/store/store";
import { createMotu } from "../../../packages/motu/src/control/motu";
import type {
  ArchonMcpEndpoint,
  ChatAdapterFactory,
  MotuSettings,
} from "../../../packages/motu/src/control/ports";
import {
  claudeCapabilities,
  createClaudeSession,
} from "../../../packages/motu/src/io/adapters/claude/session";
import { codexCapabilities } from "../../../packages/motu/src/io/adapters/codex/session";
import { geminiCapabilities } from "../../../packages/motu/src/io/adapters/gemini/session";
import { linkDelos } from "../../../packages/motu/src/io/delos";
import { claudeEffortOptions } from "../../../packages/motu/src/logic/isolation";
import { startMotu } from "../../../packages/motu/src/main";
import { openBotApi } from "../src/io/bot-api";
import { readUpdates } from "../src/io/updates";
import { botCommands } from "../src/logic/commands";
import { startTelegram } from "../src/main";
import { openTelegramStore } from "../src/store/store";

const claudeSession = createClaudeSession.bind(undefined, claudeEffortOptions);

const root = resolve(import.meta.dir, "../../..");
const syntheticToken = "100:fixture-secret-not-a-real-token";
const account = 12345;
const outsider = 67890;
const TextOrNumber = z.union([z.string(), z.number()]);
const Markup = z.object({
  inline_keyboard: z
    .array(
      z.array(
        z.object({
          text: z.string(),
          callback_data: z.string(),
        }),
      ),
    )
    .optional(),
});

function fixture() {
  const path = mkdtempSync(join(tmpdir(), "cyclades-telegram-"));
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
      "user.name=Telegram Fixture",
      "-c",
      "user.email=telegram@example.test",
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
  if (!result.success) throw new Error("Test Git command failed.");
  return result.stdout.toString().trim();
}

async function run(script: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, "run", script, "--", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(5_000),
  });
  const [code, output] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  if (code !== 0) throw new Error("Test CLI command failed.");
  return output.trim();
}

async function until<T>(
  read: () => T | undefined | Promise<T | undefined>,
  timeout = 4_000,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeout);
  while (!deadline.aborted) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for Telegram test state.");
}

function fakeBot() {
  const updates: (Record<string, unknown> & { update_id: number })[] = [];
  const sent: {
    id: number;
    account: string;
    text: string;
    parseMode?: string | undefined;
    markup?: z.infer<typeof Markup> | undefined;
    replyTo?: number | undefined;
  }[] = [];
  const callbacks: { id: string; text: string }[] = [];
  const cleared: number[] = [];
  const sends: number[] = [];
  const typing: string[] = [];
  const registeredCommands: { command: string; description: string }[][] = [];
  let confirmed = 0;
  let throttle = false;
  let failCommands = false;
  let rejectHtml = false;
  let ambiguous: string | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const method = new URL(request.url).pathname.split("/").at(-1);
      const input: unknown = await request.json();
      switch (method) {
        case "getMe":
          return Response.json({
            ok: true,
            result: { id: 100, username: "fixture_bot" },
          });
        case "setMyCommands": {
          if (failCommands) {
            return Response.json(
              { ok: false, error_code: 500, description: "failed" },
              { status: 500 },
            );
          }
          const { commands } = z
            .object({
              commands: z.array(
                z.object({ command: z.string(), description: z.string() }),
              ),
            })
            .parse(input);
          registeredCommands.push(commands);
          return Response.json({ ok: true, result: true });
        }
        case "getUpdates": {
          const { offset } = z
            .object({ offset: z.int().default(0) })
            .parse(input);
          confirmed = Math.max(confirmed, offset);
          if (!updates.some((update) => update.update_id >= offset))
            await Bun.sleep(10);
          return Response.json({
            ok: true,
            result: updates.filter((update) => update.update_id >= offset),
          });
        }
        case "sendMessage": {
          sends.push(performance.now());
          if (throttle) {
            throttle = false;
            return Response.json(
              { ok: false, error_code: 429, parameters: { retry_after: 1 } },
              { status: 429 },
            );
          }
          const { chat_id, text, parse_mode, reply_markup, reply_parameters } =
            z
              .object({
                chat_id: TextOrNumber,
                text: z.string(),
                parse_mode: z.string().optional(),
                reply_markup: Markup.optional(),
                reply_parameters: z.object({ message_id: z.int() }).optional(),
              })
              .parse(input);
          if (rejectHtml && parse_mode === "HTML") {
            rejectHtml = false;
            return Response.json(
              {
                ok: false,
                error_code: 400,
                description: "Bad Request: can't parse entities",
              },
              { status: 400 },
            );
          }
          const id = sent.length + 1;
          sent.push({
            id,
            account: String(chat_id),
            text,
            parseMode: parse_mode,
            markup: reply_markup,
            replyTo: reply_parameters?.message_id,
          });
          if (ambiguous !== undefined && text.includes(ambiguous)) {
            ambiguous = undefined;
            return Response.json(
              { ok: false, error_code: 500, description: request.url },
              { status: 500 },
            );
          }
          return Response.json({ ok: true, result: { message_id: id } });
        }
        case "sendChatAction": {
          const { chat_id } = z
            .object({ chat_id: TextOrNumber, action: z.literal("typing") })
            .parse(input);
          typing.push(String(chat_id));
          return Response.json({ ok: true, result: true });
        }
        case "editMessageReplyMarkup": {
          const data = z
            .object({ message_id: z.int(), reply_markup: Markup })
            .parse(input);
          if (data.reply_markup.inline_keyboard?.length === 0)
            cleared.push(data.message_id);
          return Response.json({ ok: true, result: true });
        }
        case "answerCallbackQuery": {
          const { callback_query_id, text } = z
            .object({
              callback_query_id: z.string(),
              text: z.string(),
            })
            .parse(input);
          callbacks.push({ id: callback_query_id, text });
          return Response.json({ ok: true, result: true });
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  function enqueue(update: Record<string, unknown>) {
    const update_id = updates.length + 1;
    updates.push({ ...update, update_id });
    return update_id;
  }
  return {
    url: server.url.origin,
    sent,
    callbacks,
    cleared,
    sends,
    typing,
    registeredCommands,
    failSetCommands() {
      failCommands = true;
    },
    rateLimitNextSend() {
      throttle = true;
    },
    rejectNextHtml() {
      rejectHtml = true;
    },
    loseNextReplyContaining(text: string) {
      ambiguous = text;
    },
    message(
      text: string,
      options: {
        from?: number;
        chat?: number;
        type?: string;
        reply?: number;
        replyFrom?: number;
        entities?: { type: string; offset: number; length: number }[];
      } = {},
    ) {
      const {
        from = account,
        chat = from,
        type = "private",
        reply,
        replyFrom,
        entities,
      } = options;
      return enqueue({
        message: {
          text,
          from: { id: from, is_bot: false },
          chat: { id: chat, type },
          entities,
          reply_to_message:
            reply === undefined
              ? undefined
              : {
                  message_id: reply,
                  from: replyFrom === undefined ? undefined : { id: replyFrom },
                },
        },
      });
    },
    button(
      messageId: number,
      data: string,
      options: { from?: number; chat?: number; type?: string } = {},
    ) {
      const { from = account, chat = from, type = "private" } = options;
      const id = `callback-${updates.length + 1}`;
      enqueue({
        callback_query: {
          id,
          from: { id: from },
          data,
          message: {
            chat: { id: chat, type },
            message_id: messageId,
          },
        },
      });
      return id;
    },
    async waitForUpdate(id: number) {
      await until(() => (confirmed > id ? true : undefined));
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

async function decision(cli: DelosClient, workId: WorkId) {
  const result = await cli.request({ type: "events", workId });
  if (!result.ok || result.value.type !== "events")
    throw new Error("Test history unavailable.");
  const entry = result.value.events.find(
    ({ event }) => event.type === "needsDecision",
  );
  if (entry?.event.type !== "needsDecision")
    throw new Error("Test work has no decision.");
  return entry.event.decisionId;
}

test("Telegram submits the exact commit from a private merge button and ignores group buttons and text", async () => {
  using temp = fixture();
  await using api = fakeBot();
  const dataDir = join(temp.path, "delos");
  mkdirSync(dataDir);
  const delosTokenFile = join(temp.path, "telegram.token");
  const botTokenFile = join(temp.path, "bot.token");
  const telegramToken = createToken();
  const motuToken = createToken();
  const actor = {
    channel: "telegram",
    account: TelegramAccountSchema.parse(String(account)),
  } as const;
  const machineId = MachineIdSchema.parse(crypto.randomUUID());
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const branch = `cyclades/${workId}`;
  const stale = "a".repeat(40);
  const commit = "b".repeat(40);
  {
    using store = openStore(join(dataDir, "delos.sqlite"));
    store.issueToken(
      telegramToken.id,
      telegramToken.hash,
      "telegram",
      "work",
      telegramToken.createdAt,
    );
    store.issueToken(
      motuToken.id,
      motuToken.hash,
      "motu",
      "desk",
      motuToken.createdAt,
    );
    store.createBinding({ bot: "work", ...actor }, Date.now());
    store.register({
      id: machineId,
      name: "desk",
      capabilities: {},
      repos: ["demo"],
      repoFeatures: {},
      online: false,
    });
    store.createWork({
      id: workId,
      machineId,
      repo: "demo",
      agent: "claude",
      model: null,
      effort: null,
      state: "completed",
      origin: { role: "telegram", name: "work" },
    });
    for (const oid of [stale, commit])
      store.record(
        {
          type: "completed",
          workId,
          summary: oid,
          output: { branch, commit: oid },
        },
        "completed",
      );
    store.upsertGroup({
      channel: "telegram",
      bot: "work",
      chatId: TelegramChatIdSchema.parse("-654"),
      title: null,
      trigger: "always",
      defaultAgent: "claude",
      defaultModel: null,
      defaultEffort: null,
      defaultFast: false,
      machine: null,
      webSearch: false,
    });
  }
  writeFileSync(delosTokenFile, telegramToken.token, { mode: 0o600 });
  writeFileSync(botTokenFile, syntheticToken, { mode: 0o600 });
  await using delos = startDelos({ dataDir, port: 0 });
  const repo = {
    path: temp.path,
    trusted: false,
    allowWeb: false,
    disabledTools: [],
    remote: {
      url: join(temp.path, "remote.git"),
      baseBranch: "main",
      sshKeyFile: "/fixture/key",
      knownHostsFile: "/fixture/known_hosts",
    },
  };
  const unexpected = async () => {
    throw new Error("Unexpected work operation.");
  };
  const pushed: string[] = [];
  await using motu = createMotu(
    {
      name: "desk",
      dataDir: temp.path,
      repos: { demo: repo },
      home: temp.path,
      environment: {},
      extraEnv: [],
      deniedPaths: [],
      readablePaths: [],
      privatePaths: [],
      allowedDomains: [],
      allowWeb: false,
    },
    {
      readLive: unexpected,
      requestDeploy: unexpected,
      readDeployResult: unexpected,
      markDeployReported: unexpected,
      prepare: unexpected,
      publish: unexpected,
      refreshBase: unexpected,
      async audit() {},
      adapters: { claude: undefined, codex: undefined, gemini: undefined },
      async fastForwardBase(selected, target) {
        expect(selected).toBe(repo);
        expect(target.branch).toBe(branch);
        pushed.push(target.commit);
        return "merged";
      },
    },
  );
  const stop = new AbortController();
  const linked = linkDelos(delos.url, motuToken.token, motu, stop.signal);
  await using _link = {
    async [Symbol.asyncDispose]() {
      stop.abort();
      await linked;
    },
  };
  const connected = await connectDelos({
    url: delos.url,
    tokenFile: delosTokenFile,
    role: "telegram",
  });
  if (!connected.ok) throw new Error("Expected Telegram client.");
  using client = connected.value;
  await until(async () => {
    const result = await client.request({ type: "machines", actor });
    if (
      result.ok &&
      result.value.type === "machines" &&
      result.value.machines[0]?.online
    )
      return true;
  });
  await using _telegram = await startTelegram(
    {
      delosUrl: delos.url,
      delosTokenFile,
      botTokenFile,
      bot: "work",
      dataDir: join(temp.path, "telegram"),
    },
    api.url,
  );
  api.message("/help");
  const button = async (oid: string) => {
    const sent = await until(() =>
      api.sent.find(({ text }) => text.includes(oid)),
    );
    expect(sent.account).toBe(String(account));
    const data = sent.markup?.inline_keyboard?.[0]?.[0]?.callback_data;
    if (data === undefined) throw new Error("Expected merge button.");
    return { id: sent.id, data };
  };
  const oldButton = await button(stale);
  const current = await button(commit);
  const oldClick = api.button(oldButton.id, oldButton.data);
  expect(
    await until(() => api.callbacks.find(({ id }) => id === oldClick)),
  ).toMatchObject({
    text: expect.stringContaining("commit 已過期"),
  });
  const groupClick = api.button(current.id, current.data, {
    chat: -654,
    type: "supergroup",
  });
  const typed = api.message(`/merge ${workId}`, { reply: current.id });
  await api.waitForUpdate(typed);
  expect(api.callbacks.some(({ id }) => id === groupClick)).toBe(false);
  expect(pushed).toEqual([]);
  const click = api.button(current.id, current.data);
  expect(
    await until(() => api.callbacks.find(({ id }) => id === click)),
  ).toMatchObject({
    text: "已送出合併請求。",
  });
  expect(
    await until(() => api.sent.find(({ text }) => text.includes("已合併"))),
  ).toMatchObject({
    account: String(account),
    text: expect.stringContaining(commit.slice(0, 8)),
  });
  expect(await until(() => api.cleared.find((id) => id === current.id))).toBe(
    current.id,
  );
  expect(pushed).toEqual([commit]);
});

test("Telegram opens the deployment preview in private and only its button starts the pinned commit", async () => {
  using temp = fixture();
  await using api = fakeBot();
  const dataDir = join(temp.path, "delos");
  const delosTokenFile = join(temp.path, "telegram.token");
  const botTokenFile = join(temp.path, "bot.token");
  const telegramToken = createToken();
  const motuToken = createToken();
  const actor = {
    channel: "telegram",
    account: TelegramAccountSchema.parse(String(account)),
  } as const;
  mkdirSync(dataDir);
  {
    using store = openStore(join(dataDir, "delos.sqlite"));
    store.issueToken(
      telegramToken.id,
      telegramToken.hash,
      "telegram",
      "work",
      telegramToken.createdAt,
    );
    store.issueToken(
      motuToken.id,
      motuToken.hash,
      "motu",
      "desk",
      motuToken.createdAt,
    );
    store.createBinding({ bot: "work", ...actor }, Date.now());
    store.upsertGroup({
      channel: "telegram",
      bot: "work",
      chatId: TelegramChatIdSchema.parse("-654"),
      title: null,
      trigger: "always",
      defaultAgent: "claude",
      defaultModel: null,
      defaultEffort: null,
      defaultFast: false,
      machine: null,
      webSearch: false,
    });
  }
  writeFileSync(delosTokenFile, telegramToken.token, { mode: 0o600 });
  writeFileSync(botTokenFile, syntheticToken, { mode: 0o600 });
  await using delos = startDelos({ dataDir, port: 0 });
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  const requests: Pick<
    Extract<ExecDeployCommand, { method: "exec.deploy" }>["params"],
    "deploymentId" | "commit"
  >[] = [];
  let previews = 0;
  const unexpected = async () => {
    throw new Error("Unexpected work operation.");
  };
  await using motu = createMotu(
    {
      name: "desk",
      dataDir: temp.path,
      repos: {
        demo: {
          path: temp.path,
          trusted: false,
          allowWeb: false,
          disabledTools: [],
          remote: {
            url: "/fixture/remote",
            baseBranch: "main",
            sshKeyFile: "/fixture/key",
            knownHostsFile: "/fixture/hosts",
          },
          deploy: {
            livePath: temp.path,
            stateDir: temp.path,
            unit: "cyclades-deploy.service",
          },
        },
      },
      home: temp.path,
      environment: {},
      extraEnv: [],
      deniedPaths: [],
      readablePaths: [],
      privatePaths: [],
      allowedDomains: [],
      allowWeb: false,
    },
    {
      prepare: unexpected,
      publish: unexpected,
      fastForwardBase: unexpected,
      async audit() {},
      adapters: { claude: undefined, codex: undefined, gemini: undefined },
      async refreshBase() {
        return { ok: true, base: to };
      },
      async readLive(_repo, target) {
        expect(target).toBe(to);
        previews++;
        return { from, titles: ["Update"] };
      },
      async requestDeploy(_config, { deploymentId, commit }) {
        requests.push({ deploymentId, commit });
        return "queued";
      },
      async readDeployResult() {
        return undefined;
      },
      markDeployReported: unexpected,
    },
  );
  const stop = new AbortController();
  const linked = linkDelos(delos.url, motuToken.token, motu, stop.signal);
  await using _link = {
    async [Symbol.asyncDispose]() {
      stop.abort();
      await linked;
    },
  };
  const connected = await connectDelos({
    url: delos.url,
    tokenFile: delosTokenFile,
    role: "telegram",
  });
  if (!connected.ok) throw new Error("Expected Telegram client.");
  using client = connected.value;
  await until(async () => {
    const result = await client.request({ type: "machines", actor });
    if (
      result.ok &&
      result.value.type === "machines" &&
      result.value.machines[0]?.online
    )
      return true;
  });
  await using _telegram = await startTelegram(
    {
      delosUrl: delos.url,
      delosTokenFile,
      botTokenFile,
      bot: "work",
      dataDir: join(temp.path, "telegram"),
    },
    api.url,
  );
  await api.waitForUpdate(
    api.message("/deploy", { chat: -654, type: "supergroup" }),
  );
  expect(previews).toBe(0);
  api.message("/deploy");
  const preview = await until(() =>
    api.sent.find(({ text }) => text.includes("部署預覽")),
  );
  expect(preview.text).toContain(from);
  expect(preview.text).toContain(to);
  expect(preview.text).toContain("Update");
  const code = preview.markup?.inline_keyboard?.[0]?.find(
    ({ text }) => text === "部署",
  )?.callback_data;
  if (code === undefined) throw new Error("Expected deployment button.");
  expect(Buffer.byteLength(code)).toBeLessThan(64);
  const groupClick = api.button(preview.id, code, {
    chat: -654,
    type: "supergroup",
  });
  await api.waitForUpdate(
    api.message("/deploy confirm", { reply: preview.id }),
  );
  expect(api.callbacks.some(({ id }) => id === groupClick)).toBe(false);
  expect(requests).toEqual([]);
  const click = api.button(preview.id, code);
  expect(
    await until(() => api.callbacks.find(({ id }) => id === click)),
  ).toMatchObject({ text: "已開始部署。" });
  expect(await until(() => requests[0])).toMatchObject({ commit: to });
  expect(await until(() => api.cleared.find((id) => id === preview.id))).toBe(
    preview.id,
  );
  api.message("/deploy reset");
  expect(
    await until(() =>
      api.sent.find(({ text }) => text === "已解除部署中的狀態。"),
    ),
  ).toBeDefined();
  expect(
    await until(() =>
      api.sent.find(({ text }) => text.includes("部署失敗（步驟：reset）")),
    ),
  ).toBeDefined();
});

test("credentials must be 0600 and Bot API failures never disclose the token or URL", async () => {
  using temp = fixture();
  const path = join(temp.path, "bot.token");
  const insecure = join(temp.path, "insecure.token");
  writeFileSync(path, syntheticToken, { mode: 0o600 });
  writeFileSync(insecure, syntheticToken, { mode: 0o644 });
  await expect(openBotApi(insecure)).rejects.toThrow(
    "readable 0600 token file",
  );
  await using api = fakeBot();
  const bot = await openBotApi(path, api.url);
  api.loseNextReplyContaining("delivery");
  let message: string | undefined;
  try {
    await bot.send(TelegramChatIdSchema.parse(String(account)), "delivery");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    message = error.message;
  }
  expect(message).toBe("Telegram sendMessage response rejected.");
  expect(message).not.toContain(syntheticToken);
  expect(message).not.toContain(api.url);
  expect(await bot.getMe(AbortSignal.timeout(1_000))).toEqual({
    id: 100,
    username: "fixture_bot",
  });
  await bot.send(
    TelegramChatIdSchema.parse("-100123"),
    "group response",
    undefined,
    23,
  );
  expect(api.sent.at(-1)).toMatchObject({ account: "-100123", replyTo: 23 });
});

test("Telegram validates group entities, displays a bounded speaker and ignores bot and channel updates", () => {
  const message = {
    from: {
      id: outsider,
      is_bot: false,
      first_name: `\u0000Guest ${"🧪".repeat(100)}`,
    },
    chat: { id: -100123, type: "group" },
    text: "🧪 @FIXTURE_BOT hello",
    entities: [{ type: "mention", offset: 3, length: 12 }],
    reply_to_message: { message_id: 8, from: { id: 100, is_bot: true } },
  };
  const [group, channel, bot] = readUpdates(
    [
      { update_id: 1, message },
      {
        update_id: 2,
        message: { ...message, chat: { ...message.chat, type: "channel" } },
      },
      {
        update_id: 3,
        message: { ...message, from: { id: 100, is_bot: true } },
      },
    ],
    { id: 100, username: "fixture_bot" },
  );
  expect(group?.input).toMatchObject({
    chatKind: "group",
    chatId: "-100123",
    actor: { account: String(outsider) },
    mentioned: true,
    repliedToBot: true,
    replyToMessageId: 8,
  });
  if (group?.input?.type !== "message")
    throw new Error("Missing fixture message.");
  expect(group.input.speaker).toStartWith("Guest ");
  expect(group.input.speaker.length).toBeLessThanOrEqual(128);
  expect(group.input.speaker.isWellFormed()).toBe(true);
  expect(channel).toEqual({ seq: 2 });
  expect(bot).toEqual({ seq: 3 });
});

test("real delos and motu drive Telegram pairing, decisions, approval and replay through the fake Bot API", async () => {
  using temp = fixture();
  await using api = fakeBot();
  const dataDir = join(temp.path, "delos");
  const delosConfig = join(temp.path, "delos.json");
  const cliConfig = join(temp.path, "cyc.json");
  const botTokenFile = join(temp.path, "bot.token");
  const cliToken = join(temp.path, "cli.token");
  const motuToken = join(temp.path, "motu.token");
  const delosTokenFile = join(temp.path, "telegram.token");
  await Bun.write(delosConfig, JSON.stringify({ dataDir }));
  for (const [role, name, path] of [
    ["cli", "operator", cliToken],
    ["motu", "desk", motuToken],
    ["telegram", "work", delosTokenFile],
  ] as const) {
    await run(
      "delos",
      "token",
      "issue",
      "--role",
      role,
      "--name",
      name,
      "--out",
      path,
      "--config",
      delosConfig,
    );
  }
  writeFileSync(botTokenFile, syntheticToken, { mode: 0o600 });
  await using delos = startDelos({ dataDir, port: 0 });
  await Bun.write(
    cliConfig,
    JSON.stringify({ url: delos.url, tokenFile: cliToken }),
  );
  const connected = await connectDelos({ url: delos.url, tokenFile: cliToken });
  if (!connected.ok) throw new Error("Fixture CLI could not authenticate.");
  using cli = connected.value;

  const repo = {
    path: join(temp.path, "demo"),
    pushDestination: join(temp.path, "demo.git"),
    trusted: false,
    allowWeb: true,
    disabledTools: [],
  };
  git(temp.path, "init", "--template=", "--quiet", repo.path);
  git(
    temp.path,
    "init",
    "--template=",
    "--quiet",
    "--bare",
    repo.pushDestination,
  );
  await Bun.write(join(repo.path, "README.md"), "# Fixture\n");
  git(repo.path, "add", "README.md");
  git(repo.path, "commit", "-m", "Initial");
  const original = git(repo.path, "rev-parse", "HEAD");
  const motuConfig: MotuSettings = {
    name: "desk",
    dataDir: join(temp.path, "motu"),
    environment: { HOME: temp.path },
    home: temp.path,
    extraEnv: [],
    deniedPaths: [],
    readablePaths: [],
    privatePaths: [],
    allowedDomains: [],
    allowWeb: true,
    repos: { demo: repo },
  };
  let ordinal = 0;
  const approvalGate = Promise.withResolvers<void>();
  await using _motu = await startMotu(
    motuConfig,
    delos.url,
    (await Bun.file(motuToken).text()).trim(),
    (settings) => {
      const workNumber = ++ordinal;
      const first = workNumber === 1;
      const sessionId = settings.worktree.branch;
      let turn = 0;
      return claudeSession(settings, ({ options }) => {
        const round = ++turn;
        return {
          async interrupt() {},
          close() {},
          async *[Symbol.asyncIterator]() {
            expect(options?.model).toBe(
              workNumber === 1
                ? "fixture-telegram"
                : workNumber === 2
                  ? "fixture-cli"
                  : undefined,
            );
            expect(options?.effort).toBe(
              workNumber === 1
                ? "medium"
                : workNumber === 2
                  ? "high"
                  : undefined,
            );
            const tools = options?.tools;
            if (!Array.isArray(tools))
              throw new Error("Missing fake SDK tool list.");
            if (!first || round < 3)
              yield {
                type: "system",
                subtype: "init",
                tools: [...tools, "StructuredOutput"],
              };
            const report = {
              type: "result",
              subtype: "success",
              session_id: sessionId,
              is_error: false,
              modelUsage: {},
              total_cost_usd: 0,
              num_turns: 1,
            };
            if (round === 1) {
              yield {
                ...report,
                structured_output: {
                  status: "needs_decision",
                  question: "Formal or casual?",
                  options: ["formal", "casual"],
                },
              };
              return;
            }
            if (first) {
              await approvalGate.promise;
              const hook = options?.hooks?.PreToolUse?.[0]?.hooks[0];
              if (hook === undefined)
                throw new Error("Missing fake SDK callback.");
              const tool = {
                tool_name: "Bash",
                tool_use_id: "fixture-tool",
                tool_input: {
                  command:
                    "curl --max-time 1 -X POST http://127.0.0.1:1/example",
                },
                hook_event_name: "PreToolUse",
                session_id: sessionId,
                transcript_path: "",
                cwd: settings.worktree.path,
              } as const;
              const result = await hook(tool, tool.tool_use_id, {
                signal: new AbortController().signal,
              });
              expect(result).toMatchObject({
                hookSpecificOutput: {
                  permissionDecision: round === 2 ? "defer" : "deny",
                },
              });
              if (round === 2) {
                yield {
                  ...report,
                  stop_reason: "tool_deferred",
                  deferred_tool_use: {
                    id: tool.tool_use_id,
                    name: tool.tool_name,
                    input: tool.tool_input,
                  },
                };
                return;
              }
              yield {
                type: "system",
                subtype: "init",
                tools: [...tools, "StructuredOutput"],
              };
            }
            await Bun.write(
              join(settings.worktree.path, "README.md"),
              "# Updated\n",
            );
            git(settings.worktree.path, "add", "README.md");
            git(settings.worktree.path, "commit", "-m", "Work result");
            yield {
              ...report,
              structured_output: {
                status: "done",
                summary: "Fixture completed.",
              },
            };
          },
        };
      });
    },
    {
      claude: () => {
        throw new Error("This fixture only handles Work.");
      },
    },
  );
  using _releaseGate = { [Symbol.dispose]: () => approvalGate.resolve() };
  await until(async () => {
    const result = await cli.request({ type: "machines" });
    return result.ok &&
      result.value.type === "machines" &&
      result.value.machines.some(({ online }) => online)
      ? true
      : undefined;
  });

  const config = {
    delosUrl: delos.url,
    delosTokenFile,
    botTokenFile,
    bot: "work",
    dataDir: join(temp.path, "telegram"),
  };
  const logs: unknown[][] = [];
  const warn = spyOn(console, "warn").mockImplementation(
    (...args: unknown[]) => {
      logs.push(args);
    },
  );
  const error = spyOn(console, "error").mockImplementation(
    (...args: unknown[]) => {
      logs.push(args);
    },
  );
  const find = (fragment: string, after = 0) =>
    until(() =>
      api.sent.find((item) => item.id > after && item.text.includes(fragment)),
    );
  let telegram: Awaited<ReturnType<typeof startTelegram>> | undefined;
  try {
    telegram = await startTelegram(config, api.url);
    api.rateLimitNextSend();
    api.message("/work demo ignore this group", {
      chat: -100,
      type: "supergroup",
    });
    api.message("/works", { chat: outsider });
    api.message("/work demo denied", { from: outsider });
    const rejected = await find("此帳號未綁定");
    expect(rejected.account).toBe(String(outsider));
    expect(api.sent).toHaveLength(1);
    const [firstSend, secondSend] = api.sends;
    if (firstSend === undefined || secondSend === undefined)
      throw new Error("Rate limited send was not retried.");
    expect(secondSend - firstSend).toBeGreaterThanOrEqual(950);

    const expired = "ABCD-0123-4567-89AB";
    {
      using store = openStore(join(dataDir, "delos.sqlite"));
      const hash = new Bun.CryptoHasher("sha256")
        .update(expired.replaceAll("-", ""))
        .digest("hex");
      store.createPairing(hash, "work", Date.now() - 1);
    }
    api.message(`/pair ${expired}`);
    const expiry = await find("配對失敗", rejected.id);
    const pairing = await run(
      "cyc",
      "--config",
      cliConfig,
      "pair",
      "telegram",
      "--bot",
      "work",
    );
    const code = pairing.split(" ")[0];
    if (code === undefined) throw new Error("Missing generated test code.");
    api.message(`/pair ${code}`);
    const paired = await find("配對成功", expiry.id);
    api.message(`/pair ${code}`, { from: outsider });
    const reused = await find("配對失敗", paired.id);
    api.message("/machines");
    expect((await find("desk（上線）", reused.id)).text).toContain(
      'claude {"auditAllToolCalls":true',
    );
    api.message("/help");
    const help = await find("/work [--agent");
    api.message("/work --effort highest demo invalid");
    await find("/work [--agent", help.id);

    api.message("/work --agent gemini demo disabled");
    await find("Agent is unavailable");

    api.message(
      "/work --model fixture-telegram --effort medium --agent claude demo first",
    );
    const asked = await find("需要決策");
    const dispatched = await find("已派工");
    const listed = await cli.request({ type: "works" });
    if (
      !listed.ok ||
      listed.value.type !== "works" ||
      listed.value.works[0] === undefined
    )
      throw new Error("Telegram dispatch did not create a work.");
    const [telegramWork] = listed.value.works;
    expect(telegramWork).toMatchObject({
      agent: "claude",
      model: "fixture-telegram",
      effort: "medium",
    });
    const id = telegramWork.id;
    const short = id.slice(0, 8);
    expect(dispatched.text).toContain(short);
    expect(asked.markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe("d:0");

    await telegram[Symbol.asyncDispose]();
    telegram = await startTelegram(config, api.url);
    const blockedGroupCallback = api.button(asked.id, "d:0", {
      chat: -100,
      type: "supergroup",
    });
    const outsiderCallback = api.button(asked.id, "d:0", { from: outsider });
    const firstAnswer = api.button(asked.id, "d:0");
    expect(
      await until(() => api.callbacks.find(({ id }) => id === firstAnswer)),
    ).toMatchObject({ text: "已回答。" });
    expect(
      api.callbacks.find(({ id }) => id === outsiderCallback),
    ).toMatchObject({
      text: "此帳號未綁定。",
    });
    await until(() => (api.cleared.includes(asked.id) ? true : undefined));
    expect(api.callbacks.some(({ id }) => id === blockedGroupCallback)).toBe(
      false,
    );
    expect(
      api.sent.filter(({ text }) => text.includes("需要決策")),
    ).toHaveLength(1);
    await telegram[Symbol.asyncDispose]();
    approvalGate.resolve();
    await until(async () => {
      const result = await cli.request({ type: "status", workId: id });
      if (
        result.ok &&
        result.value.type === "work" &&
        result.value.work.state === "failed"
      ) {
        throw new Error("Fake Claude failed before requesting approval.");
      }
      return result.ok &&
        result.value.type === "work" &&
        result.value.work.state === "paused"
        ? true
        : undefined;
    });
    expect(api.sent.some(({ text }) => text.includes("需要核准"))).toBe(false);

    telegram = await startTelegram(config, api.url);
    const approval = await find("需要核准");
    api.message("deny", { reply: approval.id });
    await find("請使用核准訊息上的按鈕");
    const denied = api.button(approval.id, "a:deny");
    expect(
      await until(() => api.callbacks.find(({ id }) => id === denied)),
    ).toMatchObject({ text: "已回答。" });
    await until(() => (api.cleared.includes(approval.id) ? true : undefined));
    const completed = await find(`工作 ${short} 已完成`);
    expect(completed.text).toContain(`cyclades/${id}`);
    expect(
      git(repo.pushDestination, "rev-parse", `refs/heads/cyclades/${id}`),
    ).not.toBe(original);
    expect(git(repo.path, "rev-parse", "HEAD")).toBe(original);
    expect(
      api.sent.filter(({ text }) => text.includes(`工作 ${short} 需要核准`)),
    ).toHaveLength(1);

    const cliId = WorkIdSchema.parse(
      await run(
        "cyc",
        "--config",
        cliConfig,
        "start",
        "--repo",
        "demo",
        "--agent",
        "claude",
        "--effort",
        "high",
        "--model",
        "fixture-cli",
        "second",
      ),
    );
    const cliShort = cliId.slice(0, 8);
    await until(async () => {
      const result = await cli.request({ type: "status", workId: cliId });
      return result.ok &&
        result.value.type === "work" &&
        result.value.work.state === "awaitingDecision"
        ? true
        : undefined;
    });
    const cliList = await run("cyc", "--config", cliConfig, "works");
    expect(cliList).toContain("agent=claude model=fixture-cli effort=high");
    const cliShow = await run("cyc", "--config", cliConfig, "show", cliId);
    expect(cliShow).toContain("agent=claude model=fixture-cli effort=high");
    expect(cliShow).toContain('"type":"needsDecision"');
    const cliMachines = await run("cyc", "--config", cliConfig, "machines");
    expect(cliMachines).toContain('claude {"auditAllToolCalls":true');
    api.message("/works");
    const workList = await find(`${cliShort} demo awaitingDecision`);
    expect(workList.text).toContain("等你回答");
    expect(workList.text).toContain(
      "agent=claude model=fixture-cli effort=high",
    );
    expect(api.sent.some(({ text }) => text.includes(`工作 ${cliShort}`))).toBe(
      false,
    );
    api.message(`/show ${cliShort}`);
    const cliAsk = await until(() =>
      api.sent.find(
        ({ text, markup }) =>
          text.includes(`工作 ${cliShort} 需要決策`) &&
          markup?.inline_keyboard !== undefined,
      ),
    );
    expect(
      (await find(`工作 ${cliShort} demo awaitingDecision`)).text,
    ).toContain("agent=claude model=fixture-cli effort=high");
    const reply = api.message("a free text decision", { reply: cliAsk.id });
    await api.waitForUpdate(reply);
    await until(async () => {
      const result = await cli.request({ type: "status", workId: cliId });
      return result.ok &&
        result.value.type === "work" &&
        result.value.work.state === "completed"
        ? true
        : undefined;
    });
    expect(
      api.sent.some(({ text }) => text.includes(`工作 ${cliShort} 已完成`)),
    ).toBe(false);

    api.loseNextReplyContaining("需要決策");
    api.message("/work demo ambiguous delivery");
    const ambiguousWork = await until(async () => {
      const result = await cli.request({ type: "works" });
      return result.ok && result.value.type === "works"
        ? result.value.works.find(
            (work) =>
              work.id !== id &&
              work.id !== cliId &&
              work.state === "awaitingDecision",
          )
        : undefined;
    });
    const fragment = `工作 ${ambiguousWork.id.slice(0, 8)} 需要決策`;
    const uncertain = await find(fragment);
    const replayed = await find(fragment, uncertain.id);
    expect(api.sent.filter(({ text }) => text.includes(fragment))).toHaveLength(
      2,
    );
    const answer = await cli.request({
      type: "answerDecision",
      workId: ambiguousWork.id,
      decisionId: await decision(cli, ambiguousWork.id),
      text: "CLI won",
    });
    expect(answer).toMatchObject({ ok: true });
    const alreadyAnswered = api.button(replayed.id, "d:0");
    expect(
      await until(() => api.callbacks.find(({ id }) => id === alreadyAnswered)),
    ).toMatchObject({ text: "已有人回答。" });
    await until(() => (api.cleared.includes(replayed.id) ? true : undefined));
    expect(
      logs.some((args) => args.includes("Telegram event delivery failed.")),
    ).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(syntheticToken);
    expect(JSON.stringify(logs)).not.toContain(api.url);

    const stale = (
      await run(
        "cyc",
        "--config",
        cliConfig,
        "pair",
        "telegram",
        "--bot",
        "work",
      )
    ).split(" ")[0];
    if (stale === undefined) throw new Error("Missing revoked test code.");
    await telegram[Symbol.asyncDispose]();
    await run(
      "cyc",
      "--config",
      cliConfig,
      "unpair",
      "telegram",
      "--bot",
      "work",
    );
    const last = api.sent.at(-1)?.id;
    telegram = await startTelegram(config, api.url);
    api.message(`/pair ${stale}`);
    const revoked = await find("配對失敗", last);
    api.message("/works");
    await find("此帳號未綁定", revoked.id);
    {
      using store = openTelegramStore(
        join(config.dataDir, "telegram-work.sqlite"),
      );
      expect(store.accounts()).toEqual([]);
    }
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await telegram?.[Symbol.asyncDispose]();
  }
}, 20_000);

async function archonTool(
  endpoint: ArchonMcpEndpoint,
  name: string,
  args = {},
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
      params: { name, arguments: args },
    }),
  });
  expect(response.ok).toBe(true);
  const body: unknown = await response.json();
  return z
    .union([
      z.object({
        result: z.object({
          isError: z.boolean(),
          content: z.array(z.object({ text: z.string() })),
        }),
      }),
      z.object({ error: z.object({ code: z.int() }) }),
    ])
    .parse(body);
}

test("Telegram routes private Archon and allowlisted group chat through real delos and motu", async () => {
  using temp = fixture();
  await using api = fakeBot();
  const dataDir = join(temp.path, "delos");
  const botTokenFile = join(temp.path, "bot.token");
  const delosTokenFile = join(temp.path, "telegram.token");
  const cliToken = join(temp.path, "cli.token");
  const motuToken = "a".repeat(64);
  const operatorToken = "b".repeat(64);
  const telegramToken = "c".repeat(64);
  mkdirSync(dataDir);
  {
    using store = openStore(join(dataDir, "delos.sqlite"));
    for (const [role, name, token] of [
      ["cli", "operator", operatorToken],
      ["telegram", "work", telegramToken],
      ["motu", "desk", motuToken],
    ] as const)
      store.issueToken(
        TokenIdSchema.parse(crypto.randomUUID()),
        new Bun.CryptoHasher("sha256").update(token).digest("hex"),
        role,
        name,
        Date.now(),
      );
  }
  writeFileSync(botTokenFile, syntheticToken, { mode: 0o600 });
  writeFileSync(cliToken, operatorToken, { mode: 0o600 });
  writeFileSync(delosTokenFile, telegramToken, { mode: 0o600 });

  const repo = {
    path: join(temp.path, "demo"),
    pushDestination: join(temp.path, "bare.git"),
    trusted: false,
    allowWeb: false,
    disabledTools: [],
  };
  git(temp.path, "init", "--template=", "--quiet", repo.path);
  git(
    temp.path,
    "init",
    "--template=",
    "--quiet",
    "--bare",
    repo.pushDestination,
  );
  git(repo.path, "commit", "--allow-empty", "-m", "Initial fixture");

  const observed: {
    agent: Agent;
    native: number;
    text: string;
    hasMcp: boolean;
    model?: string;
    effort?: string;
    fast?: boolean | undefined;
  }[] = [];
  let nativeCount = 0;
  const managedGroup = { bot: "work", chatId: "-100456" };
  const releaseReply = Promise.withResolvers<void>();
  const releaseDisconnect = Promise.withResolvers<void>();
  const chatAdapter =
    (agent: Agent): ChatAdapterFactory =>
    (settings) => {
      const native = ++nativeCount;
      return {
        async run({ text, model, effort, fast }) {
          observed.push({
            agent,
            native,
            text,
            fast,
            hasMcp: settings.archonMcp !== undefined,
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { effort }),
          });
          expect(settings.instructions).toContain(
            "no local file, shell or web tools",
          );
          if (settings.mode === "chat")
            expect(settings.archonMcp).toBeUndefined();
          else expect(settings.archonMcp).toBeDefined();

          if (
            text.endsWith("檢查白名單") ||
            text.endsWith("加入測試群組") ||
            text.endsWith("移除測試群組")
          ) {
            const mcp = settings.archonMcp;
            if (mcp === undefined) throw new Error("Missing Archon endpoint.");
            if (text.endsWith("檢查白名單")) {
              const groups = await archonTool(mcp, "cyclades_list_groups", {
                bot: managedGroup.bot,
              });
              expect(groups).toMatchObject({ result: { isError: false } });
              if (!("result" in groups))
                throw new Error("Could not list groups.");
              return groups.result.content[0]?.text ?? "";
            }
            const adding = text.endsWith("加入測試群組");
            const result = await archonTool(
              mcp,
              adding ? "cyclades_add_group" : "cyclades_remove_group",
              adding
                ? {
                    ...managedGroup,
                    title: "測試群組",
                    trigger: "always",
                    agent: "codex",
                    webSearch: true,
                  }
                : managedGroup,
            );
            expect(result).toMatchObject({
              result: {
                isError: false,
                content: [{ text: expect.stringContaining("approvalPending") }],
              },
            });
            return "等待白名單核准";
          }

          if (text === "typing reply") {
            await releaseReply.promise;
            return "typing 已完成";
          }
          if (text === "typing disconnect") await releaseDisconnect.promise;
          if (text === "fail for this chat")
            throw new Error("synthetic backend failure");
          if (text === "send a long reply") return "x".repeat(4200);
          if (
            text === "查詢機器並派工" ||
            text.endsWith("\nCurrent message:\n查詢機器並派工")
          ) {
            const mcp = settings.archonMcp;
            if (mcp === undefined) throw new Error("Missing Archon endpoint.");
            const machines = await archonTool(mcp, "cyclades_list_machines");
            expect(machines).toMatchObject({ result: { isError: false } });
            expect(
              "result" in machines && machines.result.content[0]?.text,
            ).toContain("desk");
            for (const name of [
              "cyclades_answer_approval",
              "cyclades_group_upsert",
              "shell",
              "read_file",
            ])
              expect(await archonTool(mcp, name)).toMatchObject({
                error: { code: -32602 },
              });
            const work = await archonTool(mcp, "cyclades_start_work", {
              repo: "demo",
              prompt: "MCP fixture",
              agent: "codex",
            });
            expect(work).toMatchObject({ result: { isError: false } });
            return "Archon 已經派工。";
          }
          return `${agent} 回覆`;
        },
        async [Symbol.asyncDispose]() {},
      };
    };
  await using delos = startDelos({ dataDir, port: 0 });
  await using _motu = await startMotu(
    {
      name: "desk",
      dataDir: join(temp.path, "motu"),
      home: temp.path,
      environment: { HOME: temp.path },
      extraEnv: [],
      deniedPaths: [],
      readablePaths: [],
      privatePaths: [],
      allowedDomains: [],
      allowWeb: false,
      repos: { demo: repo },
    },
    delos.url,
    motuToken,
    {
      claude: {
        capabilities: claudeCapabilities,
        create() {
          throw new Error("Fixture does not start Claude Work.");
        },
      },
      codex: {
        capabilities: {
          ...codexCapabilities,
          modelCatalog: [
            {
              id: "fixture-chat",
              name: "Fixture Chat",
              isDefault: true,
              efforts: ["low", "ultra"],
              supportsFast: true,
            },
          ],
          fast: true,
        },
        create({ worktree }) {
          return {
            exited: new Promise<void>(() => {}),
            async run(turn) {
              turn.onStarted();
              expect(
                await turn.onApproval(
                  { kind: "shell", command: "fixture command" },
                  "Fixture approval",
                ),
              ).toBe("deny");
              git(
                worktree.path,
                "commit",
                "--allow-empty",
                "-m",
                "Fixture result",
              );
              return { type: "completed", summary: "MCP fixture completed." };
            },
            async interrupt() {},
            steer() {
              return false;
            },
            [Symbol.dispose]() {},
          };
        },
      },
      gemini: {
        capabilities: geminiCapabilities,
        create() {
          throw new Error("Fixture does not start Gemini Work.");
        },
      },
    },
    {
      claude: chatAdapter("claude"),
      codex: chatAdapter("codex"),
      gemini: chatAdapter("gemini"),
    },
  );

  const cliConfig = join(temp.path, "cyc.json");
  await Bun.write(
    cliConfig,
    JSON.stringify({ url: delos.url, tokenFile: cliToken }),
  );
  const cliCommand = (...args: string[]) =>
    run("cyc", "--config", cliConfig, ...args);
  const connected = await connectDelos({ url: delos.url, tokenFile: cliToken });
  if (!connected.ok) throw new Error("Fixture CLI could not authenticate.");
  using cli = connected.value;
  await until(async () => {
    const result = await cli.request({ type: "machines" });
    return result.ok && result.value.type === "machines"
      ? result.value.machines.find(({ online }) => online)
      : undefined;
  });

  expect(
    await cliCommand(
      "bind",
      "telegram",
      "--bot",
      "work",
      "--account",
      String(account),
    ),
  ).toBe("telegram bot=work account=12345");
  expect(await cliCommand("bindings")).toContain("bot=work account=12345");
  await using _telegram = await startTelegram(
    {
      delosUrl: delos.url,
      delosTokenFile,
      botTokenFile,
      bot: "work",
      dataDir: join(temp.path, "telegram"),
    },
    api.url,
  );

  type MessageOptions = Parameters<typeof api.message>[1];
  async function say(text: string, fragment: string, options?: MessageOptions) {
    const last = api.sent.length;
    api.message(text, options);
    try {
      return await until(() =>
        api.sent.slice(last).find((reply) => reply.text.includes(fragment)),
      );
    } catch (cause) {
      throw new Error(`Missing fixture reply ${fragment} for ${text}`, {
        cause,
      });
    }
  }
  async function quiet(text: string, options?: MessageOptions) {
    const last = api.sent.length;
    const turns = observed.length;
    await api.waitForUpdate(api.message(text, options));
    expect(api.sent).toHaveLength(last);
    expect(observed).toHaveLength(turns);
  }

  const providerMenu = await say("/provider", "選擇供應商");
  expect(providerMenu.markup?.inline_keyboard?.flat()).toContainEqual({
    text: "✓ claude（預設）",
    callback_data: "cp:claude",
  });
  expect((await say("私訊前情", "claude 回覆")).account).toBe(String(account));
  expect(observed.at(-1)?.hasMcp).toBe(true);
  const firstSession = await say("/session", "Archon");
  await say("/provider codex", "Agent　codex");
  const modelMenu = await say("/model", "選擇模型");
  expect(modelMenu.markup?.inline_keyboard?.flat()).toContainEqual({
    text: "Fixture Chat (fixture-chat)（預設）",
    callback_data: "cm:fixture-chat",
  });
  const selectedModel = api.button(modelMenu.id, "cm:fixture-chat");
  expect(
    await until(() => api.callbacks.find(({ id }) => id === selectedModel)),
  ).toMatchObject({ text: "已套用設定。" });
  await until(() => (api.cleared.includes(modelMenu.id) ? true : undefined));
  expect(
    await until(() =>
      api.sent.find(
        ({ id, text }) =>
          id > modelMenu.id && text.includes("Model　fixture-chat"),
      ),
    ),
  ).toBeDefined();

  const effortMenu = await say("/effort", "選擇 effort");
  expect(
    effortMenu.markup?.inline_keyboard
      ?.flat()
      .map(({ callback_data }) => callback_data),
  ).toEqual(["ce:default", "ce:low", "ce:ultra"]);
  await say("/effort low", "Effort　low");
  const fastMenu = await say("/fast", "快速模式");
  expect(
    fastMenu.markup?.inline_keyboard
      ?.flat()
      .map(({ callback_data }) => callback_data),
  ).toEqual(["cf:1", "cf:0"]);
  const enabled = api.button(fastMenu.id, "cf:1");
  expect(
    await until(() => api.callbacks.find(({ id }) => id === enabled)),
  ).toMatchObject({ text: "已套用設定。" });
  expect(
    await until(() =>
      api.sent.find(
        ({ id, text }) => id > fastMenu.id && text.includes("Fast　開啟"),
      ),
    ),
  ).toBeDefined();
  await say("繼續聊", "codex 回覆");
  expect(observed.at(-1)).toMatchObject({
    model: "fixture-chat",
    effort: "low",
    fast: true,
  });
  expect(observed.at(-1)?.text).toContain("私訊前情");
  expect(observed.at(-1)?.text).toContain("claude 回覆");
  const codexNative = observed.at(-1)?.native;
  await say("同一個對話", "codex 回覆");
  expect(observed.at(-1)).toMatchObject({
    native: codexNative,
    text: "同一個對話",
  });
  await say("/fast default", "Fast　關閉");
  await say("/model default", "Model　預設");
  await say("/effort default", "Effort　預設");
  expect((await say("/new", "Archon")).text.split("（")[0]).not.toBe(
    firstSession.text.split("（")[0],
  );
  await say("新的對話", "codex 回覆");
  expect(observed.at(-1)?.native).not.toBe(codexNative);
  expect(observed.at(-1)?.text).toBe("新的對話");
  expect(
    (await say("send a long reply", "xxxx")).text.length,
  ).toBeLessThanOrEqual(4096);
  const failed = await say("fail for this chat", "聊天暫時無法完成");
  expect(failed.text).not.toContain("synthetic backend failure");
  await say("一般私訊", "此帳號未綁定", { from: outsider });

  async function expectManagedGroups(expected: object[]) {
    const result = await cli.request({
      type: "listGroups",
      bot: managedGroup.bot,
    });
    expect(result).toMatchObject({
      ok: true,
      value: { type: "groups", groups: expected },
    });
  }
  async function confirmGroupChange(
    adding: boolean,
    allow: boolean,
    checkOwner = false,
  ) {
    const last = api.sent.length;
    await say(adding ? "加入測試群組" : "移除測試群組", "等待白名單核准");
    const prompt = await until(() =>
      api.sent
        .slice(last)
        .find(({ text }) => text.includes(`群組 ID：${managedGroup.chatId}`)),
    );
    expect(prompt.account).toBe(String(account));
    expect(prompt.text).toContain(adding ? "新增或更新" : "移除");
    if (adding) expect(prompt.text).toContain("網路搜尋：開啟");
    const data =
      prompt.markup?.inline_keyboard?.[0]?.[allow ? 0 : 1]?.callback_data;
    if (data === undefined) throw new Error("Missing confirmation button.");
    await expectManagedGroups(adding ? [] : [managedGroup]);
    if (checkOwner) {
      const groupClick = api.button(prompt.id, data, {
        chat: -100456,
        type: "supergroup",
      });
      const outsiderClick = api.button(prompt.id, data, { from: outsider });
      expect(
        await until(() => api.callbacks.find(({ id }) => id === outsiderClick)),
      ).toMatchObject({ text: "此帳號未綁定。" });
      expect(api.callbacks.some(({ id }) => id === groupClick)).toBe(false);
      await expectManagedGroups([]);
    }
    const click = api.button(prompt.id, data);
    expect(
      await until(() => api.callbacks.find(({ id }) => id === click)),
    ).toMatchObject({
      text: allow ? "已更新群組白名單。" : "已拒絕，白名單沒有變動。",
    });
    return { messageId: prompt.id, data };
  }
  await confirmGroupChange(true, false);
  await expectManagedGroups([]);
  const added = await confirmGroupChange(true, true, true);
  await expectManagedGroups([
    {
      ...managedGroup,
      title: "測試群組",
      trigger: "always",
      defaultAgent: "codex",
      webSearch: true,
    },
  ]);
  await say("檢查白名單", managedGroup.chatId);
  await confirmGroupChange(false, false);
  await expectManagedGroups([managedGroup]);
  await confirmGroupChange(false, true);
  const replay = api.button(added.messageId, added.data);
  await until(() => api.callbacks.find(({ id }) => id === replay));
  await expectManagedGroups([]);

  const dispatched = await say("查詢機器並派工", "Archon 已經派工");
  expect(dispatched.account).toBe(String(account));
  const listed = await cli.request({ type: "works" });
  if (!listed.ok || listed.value.type !== "works")
    throw new Error("Could not list Archon Work.");
  expect(listed.value.works).toHaveLength(1);
  const work = listed.value.works[0];
  if (work === undefined) throw new Error("No Archon Work.");
  expect(work.origin).toEqual({ role: "telegram", name: "work" });
  const approval = await until(() =>
    api.sent.find(({ text }) => text.includes("需要核准")),
  );
  expect(approval.account).toBe(String(account));
  expect(approval.markup?.inline_keyboard?.[0]?.[1]?.callback_data).toBe(
    "a:deny",
  );
  const answered = api.button(approval.id, "a:deny");
  expect(
    await until(() => api.callbacks.find(({ id }) => id === answered)),
  ).toMatchObject({ text: "已回答。" });
  const finished = await until(() =>
    api.sent.find(({ text }) => text.includes("MCP fixture completed.")),
  );
  expect(finished.account).toBe(String(account));

  const guestGroup = { chat: -100123, type: "supergroup", from: outsider };
  const ownerGroup = { ...guestGroup, from: account };
  const mention = { type: "mention", offset: 0, length: "@fixture_bot".length };
  await quiet("@Fixture_Bot 靜默", { ...guestGroup, entities: [mention] });
  await quiet("/works", ownerGroup);
  const groupFlags = [
    "telegram",
    "--bot",
    "work",
    "--chat",
    String(guestGroup.chat),
  ];
  expect(await cliCommand("group", "add", ...groupFlags)).toContain(
    "trigger=mention agent=claude",
  );
  expect(await cliCommand("groups", "--bot", "work")).toContain("chat=-100123");
  expect(await cliCommand("groups", "--bot", "other")).toBe("");
  await quiet("沒有提及", guestGroup);
  await quiet("@fixture_bot 沒有 entity", guestGroup);
  await quiet("回覆其他人", { ...guestGroup, reply: 5, replyFrom: account });
  await quiet("/provider@other_bot gemini", ownerGroup);
  const groupMenu = await say("/provider", "選擇供應商", ownerGroup);
  const unboundSetting = api.button(groupMenu.id, "cp:codex", guestGroup);
  expect(
    await until(() => api.callbacks.find(({ id }) => id === unboundSetting)),
  ).toMatchObject({ text: "此帳號未綁定。" });
  expect(api.cleared).not.toContain(groupMenu.id);
  const allowedSetting = api.button(groupMenu.id, "cp:claude", ownerGroup);
  expect(
    await until(() => api.callbacks.find(({ id }) => id === allowedSetting)),
  ).toMatchObject({ text: "已套用設定。" });
  await until(() => (api.cleared.includes(groupMenu.id) ? true : undefined));
  const mentionReply = await say("@Fixture_Bot 問候", "claude 回覆", {
    ...guestGroup,
    entities: [mention],
  });
  expect(mentionReply.account).toBe(String(guestGroup.chat));
  expect(observed.at(-1)).toMatchObject({
    hasMcp: false,
    text: `${outsider}: 問候`,
  });
  await say("🧪 @FIXTURE_BOT", "claude 回覆", {
    ...guestGroup,
    entities: [{ ...mention, offset: "🧪 ".length }],
  });
  await say("回覆 bot", "claude 回覆", {
    ...guestGroup,
    reply: mentionReply.id,
    replyFrom: 100,
  });
  for (const command of [
    "/provider codex",
    "/model fixture",
    "/effort low",
    "/new",
    "/session",
    "/work demo bad",
  ]) {
    expect((await say(command, "此帳號未綁定", guestGroup)).account).toBe(
      String(guestGroup.chat),
    );
  }
  await say("/provider@FIXTURE_BOT gemini", "Agent　gemini", ownerGroup);
  await say("@fixture_bot 切換後", "gemini 回覆", {
    ...guestGroup,
    entities: [mention],
  });
  expect(observed.at(-1)?.text).toContain("問候");

  const groupWork = await say(
    "/work@fixture_bot --agent codex demo group task",
    "已派工",
    ownerGroup,
  );
  const prefix = groupWork.text.match(/[a-f0-9]{8}/)?.[0];
  if (prefix === undefined)
    throw new Error("Could not find the fixture work prefix.");
  const groupApproval = await until(() =>
    api.sent.find(({ text }) => text.includes(`工作 ${prefix} 需要核准`)),
  );
  expect(groupApproval.account).toBe(String(account));
  const groupShow = await say(
    `/show ${prefix}`,
    `工作 ${prefix} demo`,
    ownerGroup,
  );
  expect(groupShow.account).toBe(String(guestGroup.chat));
  expect(groupShow.text).not.toContain("Fixture approval");
  const blockedGroup = api.button(groupApproval.id, "a:deny", ownerGroup);
  const groupAnswered = api.button(groupApproval.id, "a:deny");
  expect(
    await until(() => api.callbacks.find(({ id }) => id === groupAnswered)),
  ).toMatchObject({ text: "已回答。" });
  const groupFinished = await until(() =>
    api.sent.find(({ text }) => text.includes(`工作 ${prefix} 已完成`)),
  );
  expect(groupFinished.account).toBe(String(account));
  expect(api.callbacks.find(({ id }) => id === blockedGroup)).toBeUndefined();

  expect(
    await cliCommand(
      "group",
      "add",
      ...groupFlags,
      "--trigger",
      "always",
      "--title",
      "fixture",
    ),
  ).toContain("trigger=always");
  await say("全部收到", "gemini 回覆", guestGroup);
  expect(await cliCommand("group", "remove", ...groupFlags)).toContain(
    "Removed telegram bot=work",
  );
  await quiet("移除後靜默", guestGroup);
  expect(
    api.sent.filter(
      ({ account: id, markup }) =>
        id === String(guestGroup.chat) &&
        markup?.inline_keyboard
          ?.flat()
          .some(({ callback_data }) => /^(?:a|d):/.test(callback_data)),
    ),
  ).toEqual([]);
  try {
    const first = api.typing.length;
    api.message("typing reply");
    await until(() => (api.typing.length > first ? true : undefined));
    await until(
      () => (api.typing.length > first + 1 ? true : undefined),
      5_000,
    );
    expect(api.typing.slice(first)).toEqual([String(account), String(account)]);
    releaseReply.resolve();
    await until(() => api.sent.find(({ text }) => text === "typing 已完成"));
    await Bun.sleep(4_200);
    expect(api.typing).toHaveLength(first + 2);

    const second = api.typing.length;
    api.message("typing disconnect");
    await until(() => (api.typing.length > second ? true : undefined));
    await delos[Symbol.asyncDispose]();
    await Bun.sleep(4_200);
    expect(api.typing).toHaveLength(second + 1);
  } finally {
    releaseReply.resolve();
    releaseDisconnect.resolve();
  }
  expect(api.registeredCommands).toEqual([[...botCommands]]);
}, 20_000);

test("startTelegram continues with a warning when setMyCommands fails", async () => {
  using temp = fixture();
  const dataDir = join(temp.path, "delos");
  const delosTokenFile = join(temp.path, "telegram.token");
  const botTokenFile = join(temp.path, "bot.token");
  const telegramToken = "c".repeat(64);
  mkdirSync(dataDir);
  {
    using store = openStore(join(dataDir, "delos.sqlite"));
    store.issueToken(
      TokenIdSchema.parse(crypto.randomUUID()),
      new Bun.CryptoHasher("sha256").update(telegramToken).digest("hex"),
      "telegram",
      "work",
      Date.now(),
    );
  }
  writeFileSync(delosTokenFile, `${telegramToken}\n`, { mode: 0o600 });
  writeFileSync(botTokenFile, `${syntheticToken}\n`, { mode: 0o600 });
  await using api = fakeBot();
  api.failSetCommands();
  await using delos = startDelos({ dataDir, port: 0 });
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  await using _telegram = await startTelegram(
    {
      delosUrl: delos.url,
      delosTokenFile,
      botTokenFile,
      bot: "work",
      dataDir: join(temp.path, "telegram"),
    },
    api.url,
  );
  expect(warn).toHaveBeenCalledWith(
    "Telegram bot commands could not be registered.",
  );
  api.message("/help");
  expect(
    await until(() =>
      api.sent.find(({ text }) => text.includes("此帳號未綁定")),
    ),
  ).toBeDefined();
});

test("openBotApi sends HTML parse_mode and falls back to plain text on HTTP 400", async () => {
  using temp = fixture();
  const botTokenFile = join(temp.path, "bot.token");
  writeFileSync(botTokenFile, `${syntheticToken}\n`, { mode: 0o600 });
  await using api = fakeBot();
  const bot = await openBotApi(botTokenFile, api.url);
  const chatId = TelegramChatIdSchema.parse(String(account));

  await bot.send(chatId, "<b>天氣</b>", undefined, undefined, {
    parseMode: "HTML",
    fallbackText: "天氣",
  });
  expect(api.sent.at(-1)).toMatchObject({
    text: "<b>天氣</b>",
    parseMode: "HTML",
  });

  api.rejectNextHtml();
  await bot.send(chatId, "<b>bad <tag></b>", undefined, undefined, {
    parseMode: "HTML",
    fallbackText: "fallback plain text",
  });
  expect(api.sent.at(-1)).toMatchObject({
    text: "fallback plain text",
    parseMode: undefined,
  });
});

test("chat delivery formats Markdown to Telegram HTML and splits replies over 4096 chars", async () => {
  using temp = fixture();
  const dataDir = join(temp.path, "delos");
  const delosTokenFile = join(temp.path, "telegram.token");
  const botTokenFile = join(temp.path, "bot.token");
  const motuToken = "d".repeat(64);
  const telegramToken = "e".repeat(64);
  const cliToken = join(temp.path, "cli.token");
  const cliSecret = "f".repeat(64);
  mkdirSync(dataDir);
  {
    using store = openStore(join(dataDir, "delos.sqlite"));
    for (const [token, role, subject] of [
      [motuToken, "motu", "desk"],
      [telegramToken, "telegram", "work"],
      [cliSecret, "cli", "owner"],
    ] as const) {
      store.issueToken(
        TokenIdSchema.parse(crypto.randomUUID()),
        new Bun.CryptoHasher("sha256").update(token).digest("hex"),
        role,
        subject,
        Date.now(),
      );
    }
  }
  writeFileSync(delosTokenFile, `${telegramToken}\n`, { mode: 0o600 });
  writeFileSync(botTokenFile, `${syntheticToken}\n`, { mode: 0o600 });
  writeFileSync(cliToken, `${cliSecret}\n`, { mode: 0o600 });

  const longLine = "測".repeat(4200);
  const chatAdapter: ChatAdapterFactory = () => ({
    async run({ text }) {
      if (text === "long") return longLine;
      return [
        "* **11/30（週一）**",
        "  * **天氣**：晴時多雲",
        "資料來源：[中央氣象署 (cwa.gov.tw)](https://example.com/cwa)",
      ].join("\n");
    },
    async [Symbol.asyncDispose]() {},
  });

  await using api = fakeBot();
  await using delos = startDelos({ dataDir, port: 0 });
  await using _motu = await startMotu(
    {
      name: "desk",
      dataDir: join(temp.path, "motu"),
      home: temp.path,
      environment: { HOME: temp.path },
      extraEnv: [],
      deniedPaths: [],
      readablePaths: [],
      privatePaths: [],
      allowedDomains: [],
      allowWeb: false,
      repos: {},
    },
    delos.url,
    motuToken,
    {
      claude: {
        capabilities: claudeCapabilities,
        create() {
          throw new Error("unused");
        },
      },
      codex: {
        capabilities: codexCapabilities,
        create() {
          throw new Error("unused");
        },
      },
      gemini: {
        capabilities: geminiCapabilities,
        create() {
          throw new Error("unused");
        },
      },
    },
    { claude: chatAdapter, codex: chatAdapter, gemini: chatAdapter },
  );

  const cliConfig = join(temp.path, "cyc.json");
  await Bun.write(
    cliConfig,
    JSON.stringify({ url: delos.url, tokenFile: cliToken }),
  );
  await run(
    "cyc",
    "--config",
    cliConfig,
    "bind",
    "telegram",
    "--bot",
    "work",
    "--account",
    String(account),
  );

  await using _telegram = await startTelegram(
    {
      delosUrl: delos.url,
      delosTokenFile,
      botTokenFile,
      bot: "work",
      dataDir: join(temp.path, "telegram"),
    },
    api.url,
  );

  api.message("weather");
  const formatted = await until(() =>
    api.sent.find(({ text }) => text.includes("<b>11/30（週一）</b>")),
  );
  expect(formatted.parseMode).toBe("HTML");
  expect(formatted.text).toContain("• <b>11/30（週一）</b>");
  expect(formatted.text).toContain("  ◦ <b>天氣</b>：晴時多雲");
  expect(formatted.text).toContain(
    '<a href="https://example.com/cwa">中央氣象署 (cwa.gov.tw)</a>',
  );

  const beforeLong = api.sent.length;
  api.message("long");
  await until(() => (api.sent.length >= beforeLong + 2 ? true : undefined));
  const chunks = api.sent.slice(beforeLong);
  expect(chunks).toHaveLength(2);
  expect(chunks.map((c) => c.text).join("")).toBe(longLine);
  expect(chunks.every((c) => c.parseMode === "HTML")).toBe(true);
}, 15_000);
