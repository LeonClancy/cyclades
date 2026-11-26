import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
import type { Command, WorkEvent, WorkState } from "../src/contract";
import { Delos } from "../src/delos";
import { Herald } from "../src/herald";
import { Navarch, navarchTools } from "../src/herald/navarch";
import { Telegram, type Update } from "../src/herald/telegram";
import { git, workBranch } from "../src/motu/git";
import { parseIsolationConfig } from "../src/motu/isolation";
import type { MotuLink } from "../src/motu/link";
import { LocalMotu } from "../src/motu/local";

type EventInput<T = WorkEvent> = T extends WorkEvent ? Omit<T, "at"> & { at?: string } : never;

const userId = 123456789;
const token = "SYNTHETIC_BOT_TOKEN";
const chat = { id: userId, type: "private" };
const settings = {
  machine: "local",
  repos: new Map([["one", "/fixture/one"], ["two", "/fixture/two"]]),
  maxTurns: 15,
  maxBudgetUsd: 1,
  isolation: parseIsolationConfig({}),
};

class FakeMotu implements MotuLink {
  private listener?: Parameters<MotuLink["onEvent"]>[0];
  readonly commands: Command[] = [];

  onEvent(listener: Parameters<MotuLink["onEvent"]>[0]): void {
    this.listener = listener;
  }

  emit(event: EventInput, state: WorkState): void {
    this.listener?.({ ...event, at: event.at ?? new Date().toISOString() }, state);
  }

  async command(command: Command): Promise<WorkState> {
    this.commands.push(command);
    if (command.type === "start") this.emit({ type: "started", workId: command.workId }, "running");
    return "running";
  }
}

interface BotBody {
  chat_id?: number;
  message_id?: number;
  caption?: string;
  offset?: number;
  timeout?: number;
  allowed_updates?: string[];
  text?: string;
  callback_query_id?: string;
  reply_markup?: { force_reply?: boolean; inline_keyboard?: { text: string; callback_data: string }[][] };
}

class FakeTelegram {
  private updateId = 0;
  private messageId = 100;
  private readonly updates: Update[] = [];
  readonly calls: { method: string; body: BotBody }[] = [];
  readonly sent: { id: number; body: BotBody }[] = [];
  readonly documents: { filename: string; text: string }[] = [];
  failNextSend = false;

  fetch = Object.assign(async (url: URL | Request | string, init?: RequestInit) => {
    const method = String(url).split("/").pop()!;
    let body: BotBody;
    if (init?.body instanceof FormData) {
      const file = init.body.get("document") as File;
      this.documents.push({ filename: file.name, text: await file.text() });
      body = {
        chat_id: Number(init.body.get("chat_id")),
        caption: String(init.body.get("caption")),
        reply_markup: JSON.parse(String(init.body.get("reply_markup"))),
      };
    } else {
      body = JSON.parse(String(init?.body)) as BotBody;
    }
    this.calls.push({ method, body });
    let result: unknown = true;
    if (method === "getUpdates") {
      await Bun.sleep(10);
      result = this.updates.filter(({ update_id }) => update_id >= (body.offset ?? 0));
    }
    if (method === "sendMessage" || method === "sendDocument") {
      if (this.failNextSend) {
        this.failNextSend = false;
        return Response.json({ ok: false, description: token }, { status: 503 });
      }
      const id = ++this.messageId;
      this.sent.push({ id, body });
      result = this.messageRef(id);
    }
    return Response.json({ ok: true, result });
  }, { preconnect: fetch.preconnect });

  private messageRef(id: number) {
    return { message_id: id, date: 1, chat };
  }

  message(text: string, from = userId, reply?: number, chatType = "private"): void {
    const update_id = ++this.updateId;
    this.updates.push({ update_id, message: {
      ...this.messageRef(update_id), chat: { ...chat, type: chatType }, from: { id: from }, text,
      ...(reply === undefined ? {} : { reply_to_message: this.messageRef(reply) }),
    } });
  }

  click(id: number, data: string, from = userId): void {
    const update_id = ++this.updateId;
    this.updates.push({ update_id, callback_query: {
      id: String(update_id), from: { id: from }, data, message: this.messageRef(id),
    } });
  }
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 350; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("等待測試事件逾時");
}

async function fixture() {
  const scratch = join(import.meta.dir, "../.demo");
  await mkdir(scratch, { recursive: true });
  return mkdtemp(join(scratch, "herald-test."));
}

const result = {
  type: "result", subtype: "success", is_error: false, result: "收到",
} as SDKResultSuccess;

test("herald 經假 Telegram long polling 路由兩件工作、核准、一般對話和無痕模式", async () => {
  const dir = await fixture();
  const filename = join(dir, "delos.sqlite");
  const motu = new FakeMotu();
  const delos = new Delos(filename, motu, settings);
  const controller = new AbortController();
  const bot = new FakeTelegram();
  const received: string[] = [];
  const log: string[] = [];
  const sessions: NonNullable<Parameters<NonNullable<ConstructorParameters<typeof Navarch>[3]>>[0]["options"]>[] = [];
  const navarch = new Navarch(delos, dir, { HOME: "/test-home", TELEGRAM_BOT_TOKEN: token }, ({ prompt, options }) => {
    sessions.push(options!);
    if (typeof prompt === "string") throw new Error("需要串流");
    const output = (async function* () {
      for await (const message of prompt) {
        received.push(String(message.message.content));
        yield result;
      }
    })();
    return { [Symbol.asyncIterator]: () => output, close: () => { void output.return(undefined); } };
  });
  const herald = new Herald(new Telegram(token, bot.fetch, 0), userId, delos, navarch, (line) => log.push(line));
  const running = herald.run(controller.signal);
  try {
    const one = await delos.startWork("one", "工作一");
    const two = await delos.startWork("two", "工作二");
    const gated = await delos.startWork("one", "等待核准的工作");
    motu.emit({ type: "needsDecision", workId: one.workId, question: "第一個問題？" }, "awaitingDecision");
    motu.emit({ type: "needsDecision", workId: two.workId, question: "第二個問題？" }, "awaitingDecision");
    const approvalId = crypto.randomUUID();
    motu.emit({ type: "needsApproval", workId: gated.workId, approvalId, action: { kind: "shell", command: "測試指令" }, pausable: true }, "paused");
    // Keep the first failed event in the cursor backlog until Telegram reconnects.
    bot.failNextSend = true;
    await until(() => bot.sent.length === 3);
    expect(log.some((line) => line.endsWith("eventDeliveryFailed"))).toBe(true);
    const question = bot.sent.find(({ body }) => body.text?.includes("第二個問題"))!;
    const approval = bot.sent.find(({ body }) => body.reply_markup?.inline_keyboard)!;
    const callbackData = approval.body.reply_markup!.inline_keyboard![0][0].callback_data;

    expect(question.body.reply_markup?.force_reply).toBe(true);
    expect(question.body.text).toContain(`[two ${two.workId.slice(0, 8)}]`);
    expect(callbackData).toBe(`${approvalId}:allow`);
    bot.click(approval.id, callbackData, 987654321);
    bot.message("不能送出的陌生訊息", 987654321);
    bot.message("不能送出的群組訊息", userId, undefined, "group");
    bot.message("允許", userId, approval.id);
    bot.message("回答第二件", userId, question.id);
    bot.message("重複回答", userId, question.id);
    bot.click(approval.id, `${crypto.randomUUID()}:allow`);
    bot.click(approval.id, callbackData);
    bot.click(approval.id, callbackData);
    bot.message("第二則一般訊息");
    bot.message("/incognito on", userId, question.id);
    bot.message("無痕內文 A");
    bot.message("無痕內文 B");
    bot.message("/incognito off");
    bot.message("回到一般模式");
    await until(() => received.length === 5 && bot.calls.some(({ method }) => method === "editMessageText"));

    expect(motu.commands.filter(({ type }) => type === "send")).toEqual([{ type: "send", workId: two.workId, text: "回答第二件" }]);
    expect(motu.commands.filter(({ type }) => type === "answerApproval"))
      .toEqual([{ type: "answerApproval", workId: gated.workId, approvalId, answer: "allow" }]);
    expect(delos.listWorks().find((work) => work.workId === two.workId)?.state).toBe("running");
    expect(received.map((text) => text.split("\n").at(-1))).toEqual(["允許", "第二則一般訊息", "無痕內文 A", "無痕內文 B", "回到一般模式"]);
    expect(sessions).toHaveLength(2);
    for (const options of sessions) {
      expect(options).toMatchObject({ tools: [], settingSources: [], persistSession: false, strictMcpConfig: true });
      expect(options.allowedTools).toEqual([
        "mcp__delos__list_works", "mcp__delos__get_work", "mcp__delos__start_work", "mcp__delos__send_to_work",
      ]);
      expect(Object.keys(options.mcpServers ?? {})).toEqual(["delos"]);
      expect(JSON.stringify(options.env)).not.toContain(token);
    }
    expect(bot.calls.filter(({ method }) => method === "answerCallbackQuery")).toHaveLength(3);
    const edit = bot.calls.find(({ method }) => method === "editMessageText")!.body;
    expect(edit).toMatchObject({ chat_id: userId, message_id: approval.id, reply_markup: { inline_keyboard: [] } });
    expect(edit.text).toContain("已處理（允許）");
    expect(bot.calls.find(({ method }) => method === "getUpdates")?.body)
      .toMatchObject({ timeout: 25, allowed_updates: ["message", "callback_query"] });
    await until(() => bot.calls.some(({ body }) => body.offset === 16));
    expect(log.filter((line) => line.endsWith("ignoredMessage"))).toHaveLength(2);
    expect(log.filter((line) => line.endsWith("ignoredCallback"))).toHaveLength(1);
    for (const forbidden of ["無痕內文 A", "無痕內文 B", "不能送出的", token]) {
      expect(log.join("\n")).not.toContain(forbidden);
      expect(await Bun.file(filename).text()).not.toContain(forbidden);
    }
    using reader = new Database(filename, { readonly: true });
    const metadata = reader.query("SELECT * FROM herald_events ORDER BY rowid").all();
    expect(metadata).toHaveLength(7);
    expect(metadata[3]).toMatchObject({ type: "navarchMessage", at: expect.any(String) });
    expect(Object.keys(metadata[3] as object)).toEqual(["type", "at"]);
  } finally {
    controller.abort();
    await running;
    delos.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Navarch 的 MCP 工具無法覆寫 allowlist、回覆需求決策或核准", async () => {
  const motu = new FakeMotu();
  using delos = new Delos(":memory:", motu, settings);
  const tools = navarchTools(delos, false);
  const [list, get, start, send] = tools;
  expect(tools.map(({ name }) => name)).toEqual(["list_works", "get_work", "start_work", "send_to_work"]);
  const request = { repo: "one", prompt: "工作" };
  for (const repo of ["/fixture/one", "unknown", "__proto__"]) {
    expect((await start.handler({ ...request, repo }, undefined)).isError).toBe(true);
  }
  expect(motu.commands).toHaveLength(0);
  expect((await start.handler(request, undefined)).isError).toBeUndefined();
  const [{ workId }] = delos.listWorks();
  expect((await list.handler({}, undefined)).content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(workId) })]));
  expect((await get.handler({ workId }, undefined)).isError).toBeUndefined();
  expect((await send.handler({ workId, text: "插話" }, undefined)).isError).toBeUndefined();
  motu.emit({ type: "needsDecision", workId, question: "需要本人回答" }, "awaitingDecision");
  expect((await send.handler({ workId, text: "偽造的答案" }, undefined)).isError).toBe(true);
  expect((await navarchTools(delos, true)[2].handler(request, undefined)).isError).toBe(true);
  expect(motu.commands).toHaveLength(2);
});

test("delos 事件序號單調遞增，可從指定序號續讀並手動清理到期事件", async () => {
  const motu = new FakeMotu();
  using delos = new Delos(":memory:", motu, settings);
  const { workId } = await delos.startWork("one", "測試");
  const pending = await delos.startWork("two", "進行中");
  motu.emit({ type: "needsDecision", workId, question: "第一個問題？" }, "awaitingDecision");
  expect(await delos.replyToDecision({ workId, seq: 1, text: "舊序號" })).toBe(false);
  expect(await delos.replyToDecision({ workId, seq: 2, text: "回答" })).toBe(true);
  expect(await delos.replyToDecision({ workId, seq: 2, text: "重送" })).toBe(false);
  const at = new Date().toISOString();
  motu.emit({ type: "completed", workId, at, summary: "已完成驗收", artifacts: {} }, "completed");
  expect(delos.eventsAfter(workId, 1).map(({ seq, event }) => [seq, event.type]))
    .toEqual([[2, "needsDecision"], [3, "completed"]]);
  const work = delos.getWork(workId);
  expect(work).toMatchObject({ lastSeq: 3, retainUntil: new Date(Date.parse(at) + 30 * 86400_000).toISOString() });
  expect(delos.pruneExpired(new Date(at))).toBe(0);
  expect(delos.pruneExpired(new Date(work.retainUntil!))).toBe(3);
  expect(delos.getWork(workId)).toMatchObject({ lastSeq: 3, summary: "已完成驗收", events: [] });
  expect(delos.eventsAfter(pending.workId, 0)).toHaveLength(1);
});

test("Telegram 單一聊天限制傳送間隔且截斷長回覆", async () => {
  const starts: number[] = [];
  const bot = new FakeTelegram();
  const transport = new Telegram(token, Object.assign((url: URL | Request | string, init?: RequestInit) => {
    starts.push(performance.now());
    return bot.fetch(url, init);
  }, { preconnect: fetch.preconnect }), 20);
  await Promise.all([transport.sendMessage(userId, "🙂".repeat(3000)), transport.sendMessage(userId, "下一則")]);
  expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(19);
  expect(bot.sent[0].body.text!.length).toBeLessThanOrEqual(4096);
  expect(bot.sent[0].body.text).toMatch(/^(🙂)+…$/u);
  const action = "動作內文".repeat(2000);
  const keyboard = { inline_keyboard: [[{ text: "允許", callback_data: "fake:allow" }]] };
  const document = await transport.sendApprovalDocument(userId, "工作需要你的核准", action, keyboard);
  expect(bot.documents).toEqual([{ filename: "approval.txt", text: action }]);
  await transport.markApproval(userId, document.message_id, "工作需要你的核准", "已處理", true);
  expect(bot.calls.at(-1)).toMatchObject({ method: "editMessageCaption", body: {
    message_id: document.message_id, caption: "工作需要你的核准\n\n已處理", reply_markup: { inline_keyboard: [] },
  } });
});

test("delos 經本機 motu 用假 Claude 完成一件工作，motu 只推送工作 branch 到 bare fixture", async () => {
  const repo = await fixture();
  const origin = await fixture();
  const isolation = parseIsolationConfig({});
  try {
    await git(repo, ["init", "--quiet", "--initial-branch=main"]);
    await git(repo, ["-c", "user.name=Cyclades Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "fixture"]);
    await git(origin, ["init", "--quiet", "--bare"]);
    const env = { ...process.env, HOME: repo, TELEGRAM_BOT_TOKEN: token };
    const motu = new LocalMotu(new Map([[repo, origin]]), ({ prompt, options }) => {
      expect(JSON.stringify(options?.env)).not.toContain(token);
      if (typeof prompt === "string") throw new Error("需要串流");
      const output = (async function* () {
        await prompt[Symbol.asyncIterator]().next();
        await git(repo, ["-c", "user.name=Cyclades Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "work"]);
        yield {
          ...result,
          session_id: "38aa3baf-1462-4b45-999f-709a5f8fb515",
          num_turns: 1, total_cost_usd: 0.01, modelUsage: {},
          structured_output: { status: "done", summary: "測試完成" },
        } as SDKResultSuccess;
      })();
      return { [Symbol.asyncIterator]: () => output, close: () => { void output.return(undefined); }, async interrupt() { return undefined; } };
    }, env);
    using delos = new Delos(":memory:", motu, { ...settings, isolation, repos: new Map([["one", repo]]) });
    const { workId } = await delos.startWork("one", "測試");
    await until(() => delos.getWork(workId).state === "completed");
    const events = delos.eventsAfter(workId, 0);
    expect(events.map(({ event }) => event.type)).toEqual(["started", "usage", "completed"]);
    const head = await git(repo, ["rev-parse", "HEAD"]);
    expect(events[2].event).toMatchObject({ artifacts: { branch: workBranch(workId), commit: head } });
    expect(await git(origin, ["for-each-ref", "--format=%(refname)"])).toBe(`refs/heads/${workBranch(workId)}`);
    expect(JSON.stringify(events)).not.toContain(token);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(origin, { recursive: true, force: true });
  }
});
