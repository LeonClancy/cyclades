import { expect, test } from "bun:test";
import {
  type ChatNotification,
  ChatScopeSchema,
  type MotuChatCommand,
  type Register,
  TelegramAccountSchema,
  TokenIdSchema,
} from "@cyclades/contract";
import { openStore } from "../store/store";
import { createDelos } from "./delos";

test("delos interrupts persisted turns at startup and delivers failures to the source bot once", () => {
  using store = openStore(":memory:");
  const actor = {
    channel: "telegram",
    account: TelegramAccountSchema.parse("12"),
  } as const;
  const scope = ChatScopeSchema.parse({
    channel: "telegram",
    bot: "work",
    chatId: actor.account,
    kind: "private",
  });
  const auth = {
    role: "telegram",
    name: scope.bot,
    tokenId: TokenIdSchema.parse(crypto.randomUUID()),
  } as const;
  store.createBinding({ ...actor, bot: scope.bot }, Date.now());
  const commands: MotuChatCommand[] = [];
  const notifications: ChatNotification[] = [];
  const peer = {
    close() {},
    sendEvent: () => true,
    sendCommand: () => true,
    sendMergeCommand: () => true,
    sendMergeUpdate: () => true,
    sendChatCommand(command: MotuChatCommand) {
      commands.push(command);
      return true;
    },
    sendChatReply(notification: ChatNotification) {
      notifications.push(notification);
      return true;
    },
  };
  const registration: Register = {
    type: "register",
    name: "desk",
    repos: [],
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
  const register = (delos: ReturnType<typeof createDelos>, name: string) => {
    const machine = delos.register(peer, name, { ...registration, name });
    if (machine === undefined) throw new Error("Expected machine registration");
    expect(delos.replayDone(machine, false)).toBe(true);
    return machine;
  };
  const old = createDelos(store);
  register(old, "desk");
  const send = { type: "chatSend", scope, text: "Before restart" } as const;
  expect(old.query(peer, auth, actor, send)).toMatchObject({ ok: true });
  const active = commands[0];
  if (active?.type !== "chat") throw new Error("Expected chat command");
  expect(store.pendingChatTurns()).toEqual([
    { sessionId: active.sessionId, turnId: active.turnId, scope },
  ]);
  const otherMachine = register(old, "laptop");
  expect(
    old.archonCall(otherMachine, {
      sessionId: active.sessionId,
      turnId: active.turnId,
      command: { type: "works" },
    }),
  ).toMatchObject({ ok: false, error: { code: "forbidden" } });

  createDelos(store);
  expect(store.pendingChatTurns()).toEqual([]);
  const restarted = createDelos(store);
  const subscribe = { type: "chatSubscribe" } as const;
  expect(
    restarted.query(peer, { ...auth, name: "other" }, undefined, subscribe),
  ).toMatchObject({ ok: true });
  expect(notifications).toEqual([]);
  expect(restarted.query(peer, auth, undefined, subscribe)).toMatchObject({
    ok: true,
  });
  expect(restarted.query(peer, auth, undefined, subscribe)).toMatchObject({
    ok: true,
  });
  expect(notifications).toEqual([
    {
      sessionId: active.sessionId,
      turnId: active.turnId,
      scope,
      error: "interrupted",
    },
  ]);

  register(restarted, "desk");
  expect(
    restarted.query(peer, auth, actor, { ...send, text: "After restart" }),
  ).toMatchObject({ ok: true });
  expect(commands[1]).toMatchObject({
    type: "chat",
    sessionId: active.sessionId,
    resetNativeSession: true,
    handoff: [{ role: "user", text: send.text }],
  });
});
