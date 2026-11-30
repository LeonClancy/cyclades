import { expect, test } from "bun:test";
import {
  ChatExecuteSchema,
  ChatSessionSchema,
  type ChatTrace,
  ChatTraceSchema,
  ChatTurnIdSchema,
  SessionIdSchema,
  TelegramChatIdSchema,
  TelegramGroupSchema,
} from "./chat";
import { ClientCommandSchema } from "./protocol";

test("old chat payloads still parse and updated commands retain fast flags", () => {
  const groupKey = {
    channel: "telegram",
    bot: "work",
    chatId: TelegramChatIdSchema.parse("-42"),
  } as const;
  const scope = { ...groupKey, kind: "group" } as const;
  const session = {
    id: SessionIdSchema.parse(crypto.randomUUID()),
    scope,
    agent: "codex",
    model: null,
    effort: null,
    machineId: null,
    mode: "chat",
    active: true,
    updatedAt: new Date(0).toISOString(),
  } as const;
  const group = {
    ...groupKey,
    title: null,
    trigger: "mention",
    defaultAgent: "codex",
    defaultModel: null,
    defaultEffort: null,
    machine: null,
  } as const;
  expect(ChatSessionSchema.parse(session)).toEqual({ ...session, fast: false });
  expect(TelegramGroupSchema.parse(group)).toEqual({
    ...group,
    defaultFast: false,
    webSearch: false,
  });
  const upsert = {
    type: "upsertGroup",
    ...groupKey,
    trigger: "mention",
    defaultAgent: "codex",
  } as const;
  expect(ClientCommandSchema.parse(upsert)).toEqual(upsert);
  expect(
    ClientCommandSchema.parse({ ...upsert, defaultFast: true }),
  ).toMatchObject({
    defaultFast: true,
  });
  expect(
    ClientCommandSchema.parse({ type: "chatSwitch", scope, fast: false }),
  ).toMatchObject({
    fast: false,
  });
  const execution = {
    type: "chat",
    sessionId: session.id,
    turnId: ChatTurnIdSchema.parse(crypto.randomUUID()),
    agent: "codex",
    mode: "chat",
    text: "Hi",
    resetNativeSession: true,
  } as const;
  expect(ChatExecuteSchema.parse(execution)).toEqual(execution);
  expect(ChatExecuteSchema.parse({ ...execution, fast: true })).toMatchObject({
    fast: true,
  });
  const trace: ChatTrace = {
    agent: "codex",
    mode: "chat",
    durationMs: 1,
    calls: [],
  };
  expect(ChatTraceSchema.parse(trace)).toEqual(trace);
  expect(ChatTraceSchema.parse({ ...trace, fast: true })).toMatchObject({
    fast: true,
  });
});
