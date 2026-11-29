import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  TelegramAccountSchema,
  type WorkId,
  WorkIdSchema,
} from "@cyclades/contract";
import { connectDelos, type DelosClient } from "@cyclades/delos/client";
import { startDelos } from "@cyclades/delos/server";
import { z } from "zod";
import { openStore } from "../../../packages/delos/src/store/store";
import type { MotuSettings } from "../../../packages/motu/src/control/ports";
import { createClaudeSession } from "../../../packages/motu/src/io/adapters/claude/session";
import { claudeEffortOptions } from "../../../packages/motu/src/logic/isolation";
import { startMotu } from "../../../packages/motu/src/main";
import { openBotApi } from "../src/io/bot-api";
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
): Promise<T> {
  const deadline = AbortSignal.timeout(4_000);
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
    markup?: z.infer<typeof Markup> | undefined;
  }[] = [];
  const callbacks: { id: string; text: string }[] = [];
  const cleared: number[] = [];
  const sends: number[] = [];
  let confirmed = 0;
  let throttle = false;
  let ambiguous: string | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const method = new URL(request.url).pathname.split("/").at(-1);
      const input: unknown = await request.json();
      switch (method) {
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
          const { chat_id, text, reply_markup } = z
            .object({
              chat_id: TextOrNumber,
              text: z.string(),
              reply_markup: Markup.optional(),
            })
            .parse(input);
          const id = sent.length + 1;
          sent.push({
            id,
            account: String(chat_id),
            text,
            markup: reply_markup,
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
    rateLimitNextSend() {
      throttle = true;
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
      } = {},
    ) {
      const { from = account, chat = from, type = "private", reply } = options;
      return enqueue({
        message: {
          text,
          from: { id: from, is_bot: false },
          chat: { id: chat, type },
          reply_to_message:
            reply === undefined ? undefined : { message_id: reply },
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
    await bot.send(TelegramAccountSchema.parse(String(account)), "delivery");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    message = error.message;
  }
  expect(message).toBe("Telegram sendMessage response rejected.");
  expect(message).not.toContain(syntheticToken);
  expect(message).not.toContain(api.url);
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
    api.message("/new demo ignore this group", {
      chat: -100,
      type: "supergroup",
    });
    api.message("/works", { chat: outsider });
    api.message("/new demo denied", { from: outsider });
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
    const help = await find("/new [--agent");
    api.message("/new --effort max demo invalid");
    await find("/new [--agent", help.id);

    api.message("/new --agent gemini demo disabled");
    await find("Agent is unavailable");

    api.message(
      "/new --model fixture-telegram --effort medium --agent claude demo first",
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
    api.message("/new demo ambiguous delivery");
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
