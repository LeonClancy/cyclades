import { expect, test } from "bun:test";
import {
  type ChatHandoffMessage,
  type Machine,
  MachineIdSchema,
} from "@cyclades/contract";
import {
  chatHandoff,
  chatTarget,
  groupChatText,
  needsChatHandoff,
} from "./chat";

test("chat routing prefers a compatible previous machine, can fail over and honors a pin", () => {
  const capability = {
    auditAllToolCalls: true,
    pausableApproval: false,
    steer: true,
    resume: true,
    fork: false,
    structuredOutput: false,
    contextInjection: true,
    usage: "none",
    isolation: "builtin-sandbox",
  } as const;
  const desk: Machine = {
    id: MachineIdSchema.parse(crypto.randomUUID()),
    name: "desk",
    repos: [],
    repoFeatures: {},
    online: true,
    capabilities: {
      codex: { ...capability, models: ["compatible"], effort: true },
      gemini: { ...capability, effort: false },
    },
  };
  const spare = {
    ...desk,
    id: MachineIdSchema.parse(crypto.randomUUID()),
    name: "spare",
  };
  const settings = {
    agent: "codex",
    model: "compatible",
    effort: "high",
  } as const;
  expect(chatTarget([desk, spare], null, spare.id, settings)).toEqual({
    ok: true,
    value: spare,
  });
  expect(
    chatTarget([desk, { ...spare, online: false }], null, spare.id, settings),
  ).toEqual({ ok: true, value: desk });
  expect(
    chatTarget([desk, { ...spare, online: false }], "spare", desk.id, settings),
  ).toMatchObject({ ok: false, error: { code: "offline" } });
  expect(
    chatTarget([desk], "desk", null, { ...settings, model: "wrong" }),
  ).toMatchObject({ ok: false, error: { code: "invalid" } });
  expect(
    chatTarget([desk], null, null, {
      ...settings,
      agent: "gemini",
      model: null,
    }),
  ).toMatchObject({ ok: false, error: { code: "unavailable" } });
  expect(
    chatTarget([desk], null, null, { ...settings, agent: "claude" }).ok,
  ).toBe(false);
  const fastDesk: Machine = {
    ...desk,
    capabilities: {
      codex: {
        ...capability,
        modelCatalog: [
          {
            id: "compatible",
            name: "Compatible",
            isDefault: true,
            efforts: ["max"],
            supportsFast: true,
          },
        ],
      },
    },
  };
  expect(
    chatTarget([spare, fastDesk], null, spare.id, {
      agent: "codex",
      model: null,
      effort: "max",
      fast: true,
    }),
  ).toEqual({ ok: true, value: fastDesk });
  for (const name of [null, "spare"]) {
    expect(
      chatTarget([spare], name, null, { ...settings, fast: true }),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("Fast mode") },
    });
  }
  const native = { agent: "codex", machineId: desk.id } as const;
  expect(needsChatHandoff(undefined, native)).toBe(true);
  expect(needsChatHandoff(native, native)).toBe(false);
  expect(needsChatHandoff(native, { ...native, agent: "gemini" })).toBe(true);
  expect(needsChatHandoff(native, { ...native, web: false })).toBe(false);
  expect(needsChatHandoff(native, { ...native, web: true })).toBe(true);
  expect(
    needsChatHandoff({ ...native, web: true }, { ...native, web: false }),
  ).toBe(true);
  expect(needsChatHandoff(native, { ...native, machineId: spare.id })).toBe(
    true,
  );
});

test("handoff keeps the latest messages in order within the count and character budgets", () => {
  const messages: ChatHandoffMessage[] = Array.from(
    { length: 35 },
    (_, index) => ({
      role: "user",
      speaker: "Ada",
      text: String(index),
    }),
  );
  expect(chatHandoff(messages)).toEqual(messages.slice(-30));
  expect(
    chatHandoff([
      { role: "assistant", text: "x".repeat(16_000) },
      { role: "user", speaker: "Ada", text: "next" },
    ]),
  ).toEqual([
    { role: "assistant", text: "x".repeat(15_993) },
    { role: "user", speaker: "Ada", text: "next" },
  ]);
  expect(groupChatText("hello", "Ada\n\u0000")).toBe("Ada: hello");
});
