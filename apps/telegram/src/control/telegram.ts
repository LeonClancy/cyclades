import {
  type Actor,
  DefaultLimits,
  type EventRecord,
  type RequestId,
  type Result,
  type TelegramAccount,
} from "@cyclades/contract";
import type { connectDelos, DelosClient } from "@cyclades/delos/client";
import { parseCallback } from "../logic/callback";
import { parseCommand } from "../logic/commands";
import {
  awaiting,
  boundedText,
  eventMessage,
  help,
  type Markup,
  machineSummary,
  shortId,
  workSummary,
} from "../logic/messages";
import type { openTelegramStore } from "../store/store";

type Input = { actor: Actor } & (
  | { type: "command"; text: string }
  | { type: "reply"; text: string; messageId: number }
  | { type: "button"; messageId: number; data: string; callbackId: string }
);
export type Update = { seq: number; input?: Input };
export type BotPort = {
  poll(offset: number | undefined, signal: AbortSignal): Promise<Update[]>;
  send(
    account: TelegramAccount,
    text: string,
    markup?: Markup,
  ): Promise<number>;
  clearButtons(account: TelegramAccount, messageId: number): Promise<void>;
  answerCallback(id: string, text: string): Promise<void>;
};

type Store = ReturnType<typeof openTelegramStore>;
type Connect = (signal: AbortSignal) => ReturnType<typeof connectDelos>;
type Request = Parameters<DelosClient["request"]>[0];
const denied = "此帳號未綁定。";
const errors = {
  forbidden: denied,
  invalid: "無法處理這項操作。",
  notFound: "找不到指定項目。",
  offline: "機器目前離線。",
  conflict: "目前的工作狀態不接受這項操作。",
  alreadyAnswered: "已有人回答。",
  useAnswerDecision: "請直接回覆工作提問或按選項按鈕。",
  unavailable: "delos 暫時無法使用。",
} satisfies Record<Extract<Result, { ok: false }>["error"]["code"], string>;

export async function runTelegram(
  connect: Connect,
  bot: BotPort,
  store: Store,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    const connected = await connect(signal);
    if (connected.ok) {
      using client = connected.value;
      await runSession(client, bot, store, signal);
    } else if (connected.error.code !== "unavailable") {
      throw new Error("Telegram could not authenticate to delos.");
    }
    if (!signal.aborted) await Bun.sleep(1_000);
  }
}

async function runSession(
  client: DelosClient,
  bot: BotPort,
  store: Store,
  signal: AbortSignal,
) {
  const reconnect = new AbortController();
  const session = AbortSignal.any([signal, reconnect.signal]);
  void client.closed.then(() => reconnect.abort());
  const subscriptions = new Map<TelegramAccount, RequestId>();
  let deliveries = Promise.resolve();

  async function subscribe(actor: Actor) {
    const { account } = actor;
    const previous = subscriptions.get(account);
    if (previous !== undefined)
      await client.unsubscribe(previous, session, actor);
    subscriptions.delete(account);
    const afterSeq = store.cursor(account);
    if (afterSeq === undefined || session.aborted) return;
    const result = await client.subscribe(
      { actor, origin: "self", afterSeq },
      (record) => {
        deliveries = deliveries
          .then(async () => {
            if (!session.aborted) await deliver(actor, record);
          })
          .catch(() => {
            console.warn("Telegram event delivery failed.");
            reconnect.abort();
          });
      },
      session,
    );
    if (result.ok) subscriptions.set(account, result.value);
    else if (result.error.code === "forbidden") store.forgetAccount(account);
    else reconnect.abort();
  }

  async function request(actor: Actor, command: Request) {
    const result = await client.request({ ...command, actor });
    if (!result.ok && result.error.code === "forbidden") {
      store.forgetAccount(actor.account);
      subscriptions.delete(actor.account);
    }
    return result;
  }

  async function deliver(actor: Actor, { seq, event }: EventRecord) {
    const { account } = actor;
    const cursor = store.cursor(account);
    if (cursor === undefined || seq <= cursor) return;
    const message = eventMessage(event);
    if (message === undefined) {
      store.delivered(account, seq);
      return;
    }
    const access = await request(actor, {
      type: "status",
      workId: event.workId,
    });
    if (!access.ok) {
      if (access.error.code === "forbidden") return;
      throw new Error("Telegram could not verify work access.");
    }
    if (reconnect.signal.aborted) return;
    // shortcut: a crash between Telegram acknowledgement and SQLite commit may replay the message.
    const messageId = await bot.send(
      account,
      boundedText(message.text, event.workId),
      message.markup,
    );
    const question =
      event.type === "needsDecision" || event.type === "needsApproval"
        ? { messageId, event }
        : undefined;
    store.delivered(account, seq, question);
  }

  async function handle(input: Input) {
    const { actor } = input;
    const { account } = actor;
    const command =
      input.type === "command" ? parseCommand(input.text) : undefined;
    if (command?.type === "pair") {
      const result = await request(actor, {
        type: "redeemPairing",
        code: command.code,
      });
      if (result.ok) {
        store.addAccount(account);
        await subscribe(actor);
      }
      await bot.send(account, result.ok ? "配對成功。" : "配對失敗。");
      return;
    }

    const works = await request(actor, { type: "works" });
    if (!works.ok) {
      if (input.type === "button")
        await bot.answerCallback(input.callbackId, errors[works.error.code]);
      else await bot.send(account, errors[works.error.code]);
      return;
    }
    if (works.value.type !== "works")
      throw new Error("Unexpected delos work list.");
    if (store.cursor(account) === undefined) {
      store.addAccount(account);
      await subscribe(actor);
    }

    if (input.type !== "command") {
      await answer(input);
      return;
    }
    if (command === undefined) return;
    switch (command.type) {
      case "help":
        await bot.send(account, help);
        return;
      case "machines": {
        const result = await request(actor, { type: "machines" });
        if (!result.ok) {
          await bot.send(account, errors[result.error.code]);
          return;
        }
        if (result.value.type !== "machines")
          throw new Error("Unexpected delos machine list.");
        const text = result.value.machines.map(machineSummary).join("\n");
        await bot.send(account, boundedText(text || "目前沒有機器。"));
        return;
      }
      case "works": {
        const text = works.value.works
          .map(
            (work) =>
              `${workSummary(work)}${awaiting(work) ? "（等你回答）" : ""}`,
          )
          .join("\n");
        await bot.send(account, boundedText(text || "目前沒有工作。"));
        return;
      }
      case "new": {
        const result = await request(actor, {
          type: "start",
          repo: command.repo,
          prompt: command.prompt,
          profile: {
            agent: command.agent,
            model: command.model,
            effort: command.effort,
            tools: { web: command.web },
            limits: DefaultLimits,
          },
        });
        if (!result.ok)
          await bot.send(
            account,
            result.error.code === "invalid"
              ? boundedText(result.error.message)
              : errors[result.error.code],
          );
        else if (result.value.type === "work")
          await bot.send(account, `已派工 ${shortId(result.value.work.id)}。`);
        else throw new Error("Unexpected delos start result.");
        return;
      }
      case "show":
      case "send":
      case "stop": {
        const matches = works.value.works.filter((work) =>
          work.id.startsWith(command.prefix),
        );
        const [work] = matches;
        if (work === undefined || matches.length !== 1) {
          await bot.send(
            account,
            work === undefined
              ? "找不到這件工作。"
              : "有多件工作符合，請使用完整工作 ID。",
          );
          return;
        }
        if (command.type !== "show") {
          const result = await request(
            actor,
            command.type === "send"
              ? { type: "send", workId: work.id, text: command.text }
              : { type: "stop", workId: work.id },
          );
          await bot.send(
            account,
            result.ok ? "已送出。" : errors[result.error.code],
          );
          return;
        }
        const result = await request(actor, {
          type: "events",
          workId: work.id,
        });
        if (!result.ok) {
          await bot.send(account, errors[result.error.code]);
          return;
        }
        if (result.value.type !== "events")
          throw new Error("Unexpected delos event list.");
        const events = result.value.events.map(({ event }) => event);
        const summary = events
          .flatMap((event) => {
            const message = eventMessage(event);
            return message === undefined ? [] : [message.text];
          })
          .slice(-5);
        await bot.send(
          account,
          boundedText(
            [`工作 ${workSummary(work)}`, ...summary].join("\n\n"),
            work.id,
          ),
        );
        if (!awaiting(work)) return;
        const event = events.findLast(
          (item) =>
            item.type === "needsDecision" || item.type === "needsApproval",
        );
        if (
          event === undefined ||
          (event.type === "needsDecision") !==
            (work.state === "awaitingDecision")
        )
          return;
        const message = eventMessage(event);
        if (message === undefined) return;
        const messageId = await bot.send(
          account,
          boundedText(message.text, work.id),
          message.markup,
        );
        store.rememberQuestion(account, messageId, event);
        return;
      }
      default: {
        const unreachable: never = command;
        return unreachable;
      }
    }
  }

  async function answer(input: Extract<Input, { type: "reply" | "button" }>) {
    const { actor, messageId } = input;
    const { account } = actor;
    const question = store.question(account, messageId);
    if (question === undefined) {
      if (input.type === "button")
        await bot.answerCallback(input.callbackId, "找不到這個問題。");
      else await bot.send(account, "請回覆指定的工作提問。");
      return;
    }
    const { workId } = question;
    let command: Request;
    if (input.type === "reply") {
      if (question.kind === "needsApproval") {
        await bot.send(account, "請使用核准訊息上的按鈕。");
        return;
      }
      const text = input.text.trim();
      if (!text) return;
      command = {
        type: "answerDecision",
        workId,
        decisionId: question.questionId,
        text,
      };
    } else {
      const callback = parseCallback(input.data);
      if (callback === undefined) return;
      if (callback.type === "approval" && question.kind === "needsApproval") {
        command = {
          type: "answerApproval",
          workId,
          approvalId: question.questionId,
          answer: callback.answer,
        };
      } else if (
        callback.type === "decision" &&
        question.kind === "needsDecision"
      ) {
        const text = question.options[callback.index];
        if (text === undefined) return;
        command = {
          type: "answerDecision",
          workId,
          decisionId: question.questionId,
          text,
        };
      } else return;
    }
    const result = await request(actor, command);
    const text = result.ok ? "已回答。" : errors[result.error.code];
    try {
      if (input.type === "button")
        await bot.answerCallback(input.callbackId, text);
      else await bot.send(account, text);
    } finally {
      if (
        (result.ok || result.error.code === "alreadyAnswered") &&
        (question.kind === "needsApproval" || question.options.length > 0)
      )
        await bot.clearButtons(account, messageId);
    }
  }

  try {
    for (const account of store.accounts())
      await subscribe({ channel: "telegram", account });
    let offset = store.offset();
    while (!session.aborted) {
      let updates: Update[];
      try {
        updates = await bot.poll(offset, session);
      } catch {
        if (session.aborted) break;
        console.warn("Telegram polling failed.");
        await Bun.sleep(1_000);
        continue;
      }
      for (const { seq, input } of updates) {
        if (session.aborted) break;
        if (offset !== undefined && seq < offset) continue;
        if (input !== undefined) {
          try {
            await handle(input);
          } catch {
            console.warn("Telegram update could not be processed.");
          }
        }
        offset = seq + 1;
        store.advanceOffset(offset);
      }
    }
  } finally {
    reconnect.abort();
    await deliveries;
  }
}
