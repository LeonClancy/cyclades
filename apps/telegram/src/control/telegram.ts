import {
  type Actor,
  type ChatScope,
  type ChatTurnId,
  type DeployUpdate,
  type EventRecord,
  OidSchema,
  type RequestId,
  type Result,
  type TelegramAccount,
  type TelegramChatId,
  TelegramChatIdSchema,
  type TelegramGroup,
  type Work,
} from "@cyclades/contract";
import type { connectDelos, DelosClient } from "@cyclades/delos/client";
import { approvalButton, parseCallback } from "../logic/callback";
import { type BotCommand, parseCommand } from "../logic/commands";
import {
  escapeHtml,
  formatTelegramMessages,
  renderedTelegramLength,
} from "../logic/format";
import {
  awaiting,
  boundedText,
  chatError,
  chatMenu,
  deploymentMessage,
  type EventMessage,
  eventMessage,
  help,
  type Markup,
  machineSummary,
  mergeMessage,
  sessionSummary,
  shortId,
  workSummary,
} from "../logic/messages";
import type { openTelegramStore } from "../store/store";

type Input = {
  actor: Actor;
  chatId: TelegramChatId;
  chatKind: ChatScope["kind"];
} & (
  | {
      type: "message";
      text: string;
      speaker: string;
      mentioned: boolean;
      repliedToBot: boolean;
      replyToMessageId: number | undefined;
    }
  | { type: "button"; messageId: number; data: string; callbackId: string }
);
type Answer =
  | Extract<Input, { type: "button" }>
  | {
      type: "reply";
      actor: Actor;
      chatId: TelegramChatId;
      messageId: number;
      text: string;
    };
export type Update = { seq: number; input?: Input };
export type BotIdentity = { id: number; username: string };
export type BotPort = {
  getMe(signal: AbortSignal): Promise<BotIdentity>;
  setCommands(
    commands: readonly BotCommand[],
    signal: AbortSignal,
  ): Promise<void>;
  poll(
    offset: number | undefined,
    identity: BotIdentity,
    signal: AbortSignal,
  ): Promise<Update[]>;
  send(
    chatId: TelegramChatId,
    text: string,
    markup?: Markup,
    replyToMessageId?: number,
    options?: { parseMode?: "HTML"; fallbackText?: string },
  ): Promise<number>;
  sendTyping(chatId: TelegramChatId, signal?: AbortSignal): Promise<void>;
  clearButtons(chatId: TelegramChatId, messageId: number): Promise<void>;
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
  identity: BotIdentity & { name: string },
  store: Store,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    const connected = await connect(signal);
    if (connected.ok) {
      using client = connected.value;
      await runSession(client, bot, identity, store, signal);
    } else if (connected.error.code !== "unavailable") {
      throw new Error("Telegram could not authenticate to delos.");
    }
    if (!signal.aborted) await Bun.sleep(1_000);
  }
}

async function runSession(
  client: DelosClient,
  bot: BotPort,
  identity: BotIdentity & { name: string },
  store: Store,
  signal: AbortSignal,
) {
  const reconnect = new AbortController();
  const session = AbortSignal.any([signal, reconnect.signal]);
  void client.closed.then(() => reconnect.abort());
  const subscriptions = new Map<TelegramAccount, RequestId>();
  const deploying = new Map<
    TelegramAccount,
    Map<DeployUpdate["deploymentId"], DeployUpdate>
  >();
  let deliveries = Promise.resolve();
  const typing = new Map<ChatTurnId, AbortController>();
  let pendingReplies: Set<ChatTurnId> | undefined;

  function startTyping(chatId: TelegramChatId, turnId: ChatTurnId) {
    if (session.aborted) return;
    const stop = new AbortController();
    const signal = AbortSignal.any([
      session,
      stop.signal,
      AbortSignal.timeout(600_000),
    ]);
    let sending = false;
    function refresh() {
      if (sending || signal.aborted) return;
      sending = true;
      void bot
        .sendTyping(chatId, signal)
        .catch(() => {})
        .finally(() => {
          sending = false;
        });
    }
    const timer = setInterval(refresh, 4_000);
    typing.set(turnId, stop);
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        typing.delete(turnId);
      },
      { once: true },
    );
    refresh();
  }

  function enqueueDelivery(deliver: () => Promise<unknown>, failure: string) {
    deliveries = deliveries
      .then(async () => {
        if (!session.aborted) await deliver();
      })
      .catch(() => {
        console.warn(failure);
        reconnect.abort();
      });
  }

  async function subscribe(actor: Actor) {
    const { account } = actor;
    const previous = subscriptions.get(account);
    if (previous !== undefined)
      await client.unsubscribe(previous, session, actor);
    subscriptions.delete(account);
    const afterSeq = store.cursor(account);
    if (afterSeq === undefined || session.aborted) return;
    const result = await client.subscribe(
      {
        actor,
        origin: "self",
        afterSeq,
        onDeploy(update) {
          const active = deploying.get(account) ?? new Map();
          deploying.set(account, active);
          if (update.state === "deploying")
            active.set(update.deploymentId, update);
          else active.delete(update.deploymentId);
          enqueueDelivery(
            () => deliverDeployment(account, update),
            "Telegram deployment update delivery failed.",
          );
          return undefined;
        },
        onMerge(update) {
          const text = mergeMessage(update);
          if (text !== undefined)
            enqueueDelivery(async () => {
              const access = await request(actor, {
                type: "status",
                workId: update.workId,
              });
              if (!access.ok) {
                if (access.error.code === "forbidden") return;
                throw new Error("Telegram could not verify merge access.");
              }
              const chatId = TelegramChatIdSchema.parse(account);
              await bot.send(chatId, text);
              if (update.state === "merged")
                for (const messageId of store.mergeButtonMessages(
                  account,
                  update.workId,
                  update.commit,
                ))
                  await bot.clearButtons(chatId, messageId);
            }, "Telegram merge result delivery failed.");
          return undefined;
        },
      },
      (record) => {
        enqueueDelivery(
          () => deliver(actor, record),
          "Telegram event delivery failed.",
        );
      },
      session,
    );
    if (result.ok) subscriptions.set(account, result.value);
    else if (result.error.code === "forbidden") store.forgetAccount(account);
    else reconnect.abort();
  }

  async function deliverDeployment(
    account: TelegramAccount,
    update: DeployUpdate,
  ) {
    const chatId = TelegramChatIdSchema.parse(account);
    const { deploymentId, state } = update;
    const existing = store.deploymentButtonMessage(account, deploymentId);
    if (state === "ready" && existing !== undefined) return;
    const message = deploymentMessage(update);
    if (message !== undefined) {
      const messageId = await bot.send(chatId, message.text, message.markup);
      if (state === "ready") {
        store.rememberDeploymentButton(account, deploymentId, messageId);
        return;
      }
    }
    if (existing !== undefined) {
      await bot.clearButtons(chatId, existing);
      store.forgetDeploymentButton(account, deploymentId);
    }
  }

  async function prepareDeployment(
    actor: Actor,
    chatId: TelegramChatId,
    repo: string | undefined,
  ) {
    const result = await request(actor, { type: "machines" });
    if (!result.ok || result.value.type !== "machines") {
      await bot.send(
        chatId,
        result.ok ? errors.unavailable : errors[result.error.code],
      );
      return;
    }
    const targets = result.value.machines.flatMap((machine) =>
      machine.online
        ? machine.repos
            .filter(
              (name) =>
                (repo === undefined || name === repo) &&
                machine.repoFeatures[name]?.deploy === true,
            )
            .map((repo) => ({ machine: machine.name, repo }))
        : [],
    );
    const [target] = targets;
    if (target === undefined || targets.length > 1) {
      await bot.send(
        chatId,
        target === undefined
          ? "找不到在線且已設定部署的 repo。"
          : boundedText(
              `請指定唯一的 repo：${targets.map(({ machine, repo }) => `${machine}/${repo}`).join("、")}。`,
            ),
      );
      return;
    }
    const prepared = await request(actor, { type: "deployPrepare", ...target });
    if (!prepared.ok)
      await bot.send(
        chatId,
        prepared.error.code === "conflict"
          ? "這台機器正在準備或部署。若部署卡住，可使用 /deploy reset。"
          : errors[prepared.error.code],
      );
  }

  async function request(actor: Actor, command: Request) {
    const result = await client.request({ ...command, actor }, session);
    if (!result.ok && result.error.code === "forbidden") {
      store.forgetAccount(actor.account);
      subscriptions.delete(actor.account);
    }
    return result;
  }

  function sendRich(
    chatId: TelegramChatId,
    message: EventMessage,
    workId: Work["id"],
  ) {
    const text = boundedText(message.text, workId);
    return message.html === undefined
      ? bot.send(chatId, text, message.markup)
      : bot.send(chatId, message.html, message.markup, undefined, {
          parseMode: "HTML",
          fallbackText: text,
        });
  }

  async function deliver(actor: Actor, { seq, event }: EventRecord) {
    const { account } = actor;
    const cursor = store.cursor(account);
    if (cursor === undefined || seq <= cursor) return;
    let message = eventMessage(event);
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
    const work = access.value.type === "work" ? access.value.work : undefined;
    let mergeCommit: string | undefined;
    if (
      event.type === "completed" &&
      event.output.branch === `cyclades/${event.workId}` &&
      OidSchema.safeParse(event.output.commit).success &&
      work !== undefined
    ) {
      const result = await request(actor, { type: "machines" });
      if (!result.ok) {
        if (result.error.code === "forbidden") return;
        throw new Error("Telegram could not check repository features.");
      }
      if (
        result.value.type === "machines" &&
        result.value.machines.find(({ id }) => id === work.machineId)
          ?.repoFeatures[work.repo]?.merge === true
      ) {
        mergeCommit = event.output.commit;
        message = eventMessage(event, true);
      }
    }
    if (reconnect.signal.aborted || message === undefined) return;
    // shortcut: a crash between Telegram acknowledgement and SQLite commit may replay the message.
    const messageId = await sendRich(
      TelegramChatIdSchema.parse(account),
      message,
      event.workId,
    );
    const target =
      mergeCommit !== undefined
        ? ({
            type: "merge",
            workId: event.workId,
            commit: mergeCommit,
          } as const)
        : event.type === "needsDecision" || event.type === "needsApproval"
          ? event
          : undefined;
    store.delivered(
      account,
      seq,
      target === undefined ? undefined : { messageId, event: target },
    );
  }

  async function handle(input: Input) {
    const { actor, chatId } = input;
    const { account } = actor;
    const groupChat = input.chatKind === "group";
    const callback =
      input.type === "button" ? parseCallback(input.data) : undefined;
    if (
      input.type === "button" &&
      (callback === undefined || (groupChat && callback.type !== "switch"))
    )
      return;
    const scope: ChatScope = {
      kind: groupChat ? "group" : "private",
      channel: "telegram",
      bot: identity.name,
      chatId,
    };
    const command =
      input.type === "message" ? parseCommand(input.text) : undefined;
    let group: TelegramGroup | undefined;
    if (groupChat) {
      const listed = await client.request(
        { type: "listGroups", channel: scope.channel, bot: scope.bot },
        session,
      );
      if (!listed.ok || listed.value.type !== "groups") return;
      group = listed.value.groups.find((entry) => entry.chatId === chatId);
      if (group === undefined || command?.type === "pair") return;
      if (input.type === "message" && command?.type === "chat") {
        if (
          group.trigger === "mention" &&
          !input.mentioned &&
          !input.repliedToBot
        )
          return;
        const leadingMention = /^@([a-z0-9_]+)/i.exec(command.text);
        const text =
          input.mentioned &&
          leadingMention?.[1]?.toLowerCase() === identity.username.toLowerCase()
            ? command.text.slice(leadingMention[0].length).trimStart()
            : command.text;
        await chat(actor, {
          type: "chatSend",
          scope,
          text,
          speaker: input.speaker,
        });
        return;
      }
    }
    if (command?.type === "pair") {
      const result = await request(actor, {
        type: "redeemPairing",
        code: command.code,
      });
      if (result.ok) {
        store.addAccount(account);
        await subscribe(actor);
      }
      await bot.send(chatId, result.ok ? "配對成功。" : "配對失敗。");
      return;
    }

    if (
      input.type === "button" &&
      callback?.type === "approval" &&
      "approvalId" in callback
    ) {
      if (groupChat || chatId !== String(account)) return;
      const result = await client.request(
        {
          type: "answerApproval",
          approvalId: callback.approvalId,
          answer: callback.answer,
          actor,
        },
        session,
      );
      await bot.answerCallback(
        input.callbackId,
        result.ok
          ? callback.answer === "allow"
            ? "已更新群組白名單。"
            : "已拒絕，白名單沒有變動。"
          : errors[result.error.code],
      );
      if (result.ok || (!result.ok && result.error.code === "notFound"))
        await bot.clearButtons(chatId, input.messageId);
      return;
    }

    const works = await request(actor, { type: "works" });
    if (!works.ok) {
      if (input.type === "button")
        await bot.answerCallback(input.callbackId, errors[works.error.code]);
      else await bot.send(chatId, errors[works.error.code]);
      return;
    }
    if (works.value.type !== "works")
      throw new Error("Unexpected delos work list.");
    if (store.cursor(account) === undefined) {
      // A direct CLI binding may start its first Work through Archon.
      store.addAccount(account);
      await subscribe(actor);
    }

    if (input.type === "button") {
      if (
        callback?.type === "deployConfirm" ||
        callback?.type === "deployCancel"
      ) {
        if (groupChat || chatId !== TelegramChatIdSchema.parse(account)) return;
        const deploymentId = store.deploymentButtonTarget(
          account,
          input.messageId,
        );
        if (deploymentId === undefined) {
          await bot.answerCallback(input.callbackId, "這個部署按鈕已失效。");
          return;
        }
        const result = await request(actor, {
          type: callback.type,
          deploymentId,
        });
        await bot.answerCallback(
          input.callbackId,
          result.ok
            ? callback.type === "deployConfirm"
              ? "已開始部署。"
              : "已取消部署。"
            : result.error.code === "conflict"
              ? "這筆部署已失效，或機器仍有進行中的工作。"
              : errors[result.error.code],
        );
        return;
      }
      if (callback?.type === "merge") {
        if (groupChat || chatId !== TelegramChatIdSchema.parse(account)) return;
        const target = store.question(account, input.messageId);
        if (target?.kind !== "merge") {
          await bot.answerCallback(
            input.callbackId,
            "找不到這個合併按鈕的工作。",
          );
          return;
        }
        const result = await request(actor, {
          type: "merge",
          workId: target.workId,
          commit: target.questionId,
        });
        await bot.answerCallback(
          input.callbackId,
          result.ok
            ? "已送出合併請求。"
            : result.error.code === "conflict"
              ? "工作尚未完成、這個 commit 已過期，或已有合併請求。"
              : errors[result.error.code],
        );
        return;
      }
      if (callback?.type !== "switch") {
        await answer(input);
        return;
      }
      const { type: _type, ...settings } = callback;
      const result = await client.request(
        { ...settings, type: "chatSwitch", scope, actor },
        session,
      );
      if (!result.ok) {
        await bot.answerCallback(
          input.callbackId,
          result.error.code === "invalid"
            ? boundedText(result.error.message).slice(0, 200).toWellFormed()
            : result.error.code === "conflict"
              ? chatError(result.error.code)
              : errors[result.error.code],
        );
        return;
      }
      if (result.value.type !== "chatSession")
        throw new Error("Unexpected delos chat result.");
      await bot.answerCallback(input.callbackId, "已套用設定。");
      await bot.clearButtons(chatId, input.messageId);
      await bot.send(chatId, sessionSummary(result.value.session));
      return;
    }
    if (command?.type === "deploy" || command?.type === "deployReset") {
      if (groupChat || chatId !== TelegramChatIdSchema.parse(account)) return;
      if (command.type === "deploy") {
        await prepareDeployment(
          actor,
          chatId,
          "repo" in command ? command.repo : undefined,
        );
        return;
      }
      const active = [...(deploying.get(account)?.keys() ?? [])];
      const deploymentId =
        "deploymentId" in command
          ? command.deploymentId
          : active.length === 1
            ? active[0]
            : undefined;
      if (deploymentId === undefined) {
        await bot.send(
          chatId,
          active.length === 0
            ? "目前沒有此入口發起且待重設的部署。"
            : boundedText(
                `請用 /deploy reset <部署 ID> 指定部署。\n${active.join("\n")}`,
              ),
        );
        return;
      }
      const result = await request(actor, {
        type: "deployReset",
        deploymentId,
      });
      await bot.send(
        chatId,
        result.ok ? "已解除部署中的狀態。" : errors[result.error.code],
      );
      return;
    }
    if (!groupChat && input.replyToMessageId !== undefined) {
      const messageId = input.replyToMessageId;
      const question = store.question(account, messageId);
      const work = works.value.works.find(({ id }) => id === question?.workId);
      if (
        question !== undefined &&
        question.kind !== "merge" &&
        work !== undefined &&
        (question.kind === "needsDecision"
          ? work.state === "awaitingDecision"
          : work.state === "awaitingApproval" || work.state === "paused")
      ) {
        const history = await request(actor, {
          type: "events",
          workId: work.id,
        });
        if (!history.ok) {
          await bot.send(chatId, errors[history.error.code]);
          return;
        }
        if (history.value.type !== "events")
          throw new Error("Unexpected delos event list.");
        const latest = history.value.events.findLast(
          ({ event }) => event.type === question.kind,
        )?.event;
        const questionId =
          latest?.type === "needsDecision"
            ? latest.decisionId
            : latest?.type === "needsApproval"
              ? latest.approvalId
              : undefined;
        if (questionId === question.questionId) {
          await answer({
            type: "reply",
            actor,
            chatId,
            text: input.text,
            messageId,
          });
          return;
        }
      }
    }
    if (command === undefined) return;
    switch (command.type) {
      case "chat":
        await chat(actor, {
          type: "chatSend",
          scope,
          text: command.text,
          speaker: input.speaker,
        });
        return;
      case "menu": {
        const [machines, status] = await Promise.all([
          request(actor, { type: "machines" }),
          client.request({ type: "chatStatus", scope, actor }, session),
        ]);
        if (!machines.ok || (!status.ok && status.error.code !== "notFound")) {
          const code = !machines.ok
            ? machines.error.code
            : !status.ok
              ? status.error.code
              : undefined;
          await bot.send(
            chatId,
            code === "forbidden" ? denied : chatError(code),
          );
          return;
        }
        if (
          machines.value.type !== "machines" ||
          (status.ok && status.value.type !== "chatSession")
        )
          throw new Error("Unexpected delos menu result.");
        const defaultAgent = group?.defaultAgent ?? "claude";
        const current =
          status.ok && status.value.type === "chatSession"
            ? status.value.session
            : {
                agent: defaultAgent,
                model: group?.defaultModel ?? null,
                effort: group?.defaultEffort ?? null,
                fast: group?.defaultFast ?? false,
                machineId: null,
              };
        const menu = chatMenu(
          command.kind,
          current,
          machines.value.machines,
          group?.machine ?? null,
          defaultAgent,
        );
        await bot.send(chatId, menu.text, menu.markup);
        return;
      }
      case "switch":
        await chat(actor, { ...command, type: "chatSwitch", scope });
        return;
      case "new":
      case "session":
        await chat(actor, {
          type: command.type === "new" ? "chatNew" : "chatStatus",
          scope,
        });
        return;
      case "help":
        await bot.send(chatId, help);
        return;
      case "machines": {
        const result = await request(actor, { type: "machines" });
        if (!result.ok) {
          await bot.send(chatId, errors[result.error.code]);
          return;
        }
        if (result.value.type !== "machines")
          throw new Error("Unexpected delos machine list.");
        const text = result.value.machines.map(machineSummary).join("\n");
        await bot.send(chatId, boundedText(text || "目前沒有機器。"));
        return;
      }
      case "works": {
        const text = works.value.works
          .map(
            (work) =>
              `${workSummary(work)}${awaiting(work) ? "（等你回答）" : ""}`,
          )
          .join("\n");
        await bot.send(chatId, boundedText(text || "目前沒有工作。"));
        return;
      }
      case "work": {
        const result = await request(actor, {
          type: "start",
          repo: command.repo,
          prompt: command.prompt,
          profile: {
            agent: command.agent,
            model: command.model,
            effort: command.effort,
            tools: { web: command.web },
            limits: {},
          },
        });
        if (!result.ok)
          await bot.send(
            chatId,
            result.error.code === "invalid"
              ? boundedText(result.error.message)
              : errors[result.error.code],
          );
        else if (result.value.type === "work")
          await bot.send(chatId, `已派工 ${shortId(result.value.work.id)}。`);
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
            chatId,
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
            chatId,
            result.ok ? "已送出。" : errors[result.error.code],
          );
          return;
        }
        const result = await request(actor, {
          type: "events",
          workId: work.id,
        });
        if (!result.ok) {
          await bot.send(chatId, errors[result.error.code]);
          return;
        }
        if (result.value.type !== "events")
          throw new Error("Unexpected delos event list.");
        const events = result.value.events.map(({ event }) => event);
        const summary = events
          .flatMap((event) => {
            if (
              groupChat &&
              (event.type === "needsDecision" || event.type === "needsApproval")
            )
              return [];
            const message = eventMessage(event);
            return message === undefined ? [] : [message];
          })
          .slice(-5);
        const header = `工作 ${workSummary(work)}`;
        const html = [
          escapeHtml(header),
          ...summary.map(({ text, html }) => html ?? escapeHtml(text)),
        ].join("\n\n");
        await sendRich(
          chatId,
          {
            text: [header, ...summary.map(({ text }) => text)].join("\n\n"),
            ...(renderedTelegramLength(html) <= 4096 ? { html } : {}),
          },
          work.id,
        );
        if (groupChat || !awaiting(work)) return;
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
        const messageId = await sendRich(chatId, message, work.id);
        store.rememberQuestion(account, messageId, event);
        return;
      }
      default: {
        const unreachable: never = command;
        return unreachable;
      }
    }
  }

  async function chat(
    actor: Actor,
    command: Extract<
      Request,
      { type: "chatSend" | "chatSwitch" | "chatNew" | "chatStatus" }
    > & { scope: ChatScope },
  ) {
    if (command.type === "chatSend" && command.text.length === 0) return;
    const { scope } = command;
    const completed = new Set<ChatTurnId>();
    if (command.type === "chatSend") pendingReplies = completed;
    const result = await client
      .request({ ...command, actor }, session)
      .finally(() => {
        pendingReplies = undefined;
      });
    if (!result.ok) {
      if (
        result.error.code === "forbidden" &&
        scope.kind === "group" &&
        command.type === "chatSend"
      )
        return;
      await bot.send(
        scope.chatId,
        result.error.code === "forbidden"
          ? denied
          : chatError(result.error.code),
      );
      return;
    }
    if (result.value.type === "chatSession") {
      await bot.send(scope.chatId, sessionSummary(result.value.session));
      return;
    }
    if (result.value.type !== "chatTurn")
      throw new Error("Unexpected delos chat result.");
    if (!completed.has(result.value.turnId))
      startTyping(scope.chatId, result.value.turnId);
  }

  async function answer(input: Answer) {
    const { actor, chatId, messageId } = input;
    const { account } = actor;
    const question = store.question(account, messageId);
    if (question === undefined || question.kind === "merge") {
      if (input.type === "button")
        await bot.answerCallback(input.callbackId, "找不到這個問題。");
      return;
    }
    const { workId } = question;
    let command: Request;
    if (input.type === "reply") {
      if (question.kind === "needsApproval") {
        await bot.send(chatId, "請使用核准訊息上的按鈕。");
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
      else await bot.send(chatId, text);
    } finally {
      if (
        (result.ok || result.error.code === "alreadyAnswered") &&
        (question.kind === "needsApproval" || question.options.length > 0)
      )
        await bot.clearButtons(chatId, messageId);
    }
  }

  try {
    for (const account of store.accounts())
      await subscribe({ channel: "telegram", account });
    const chatSubscribed = await client.subscribeChat((notification) => {
      if (notification.scope.bot !== identity.name || "started" in notification)
        return;
      if ("approval" in notification) {
        if (notification.scope.kind !== "private") return;
        const { approvalId, change } = notification.approval;
        const lines = [
          change.type === "upsertGroup"
            ? "新增或更新 Telegram 群組白名單"
            : "移除 Telegram 群組白名單",
          `Bot：${change.bot}`,
          `群組 ID：${change.chatId}`,
        ];
        if (change.type === "upsertGroup") {
          lines.push(
            `標題：${JSON.stringify(change.title ?? null)}`,
            `觸發：${change.trigger}`,
            `Agent：${change.defaultAgent}`,
            `Model：${change.defaultModel ?? "預設"}`,
            `Effort：${change.defaultEffort ?? "預設"}`,
            `Fast：${change.defaultFast ? "開啟" : "關閉"}`,
            `網路搜尋：${change.webSearch ? "開啟" : "關閉"}`,
            `機器：${change.machine ?? "自動選擇"}`,
          );
        }
        enqueueDelivery(async () => {
          await bot.send(notification.scope.chatId, lines.join("\n"), {
            inline_keyboard: [
              [
                {
                  text: "允許",
                  callback_data: approvalButton("allow", approvalId),
                },
                {
                  text: "拒絕",
                  callback_data: approvalButton("deny", approvalId),
                },
              ],
            ],
          });
        }, "Telegram group approval delivery failed.");
        return;
      }
      typing.get(notification.turnId)?.abort();
      pendingReplies?.add(notification.turnId);
      enqueueDelivery(async () => {
        if (!("text" in notification)) {
          await bot.send(notification.scope.chatId, chatError());
          return;
        }
        const chunks = formatTelegramMessages(notification.text);
        if (chunks.length === 0) {
          await bot.send(notification.scope.chatId, chatError());
          return;
        }
        for (const chunk of chunks) {
          await bot.send(
            notification.scope.chatId,
            chunk.html,
            undefined,
            undefined,
            { parseMode: "HTML", fallbackText: chunk.plain },
          );
        }
      }, "Telegram chat delivery failed.");
    }, session);
    if (!chatSubscribed.ok) {
      if (chatSubscribed.error.code !== "unavailable")
        throw new Error("Telegram could not subscribe to chat replies.");
      return;
    }
    let offset = store.offset();
    while (!session.aborted) {
      let updates: Update[];
      try {
        updates = await bot.poll(offset, identity, session);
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
