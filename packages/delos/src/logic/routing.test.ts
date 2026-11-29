import { expect, test } from "bun:test";
import {
  ApprovalIdSchema,
  ClientCommandSchema,
  ClientMethods,
  type Machine,
  MachineIdSchema,
  RoleSchema,
  type Work,
  WorkIdSchema,
} from "@cyclades/contract";
import {
  allows,
  answerTransition,
  canRedeemPairing,
  canSend,
  dispatchTarget,
  interruptedWorks,
} from "./routing";

test("dispatch checks machine ambiguity, online state and repo registration", () => {
  const machine: Machine = {
    id: MachineIdSchema.parse(crypto.randomUUID()),
    name: "desk",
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
      },
      codex: {
        auditAllToolCalls: true,
        pausableApproval: false,
        steer: true,
        resume: true,
        fork: false,
        structuredOutput: true,
        contextInjection: true,
        usage: "full",
        isolation: "builtin-sandbox",
        effort: false,
        models: ["vendor/model"],
      },
    },
    online: true,
    repos: ["project"],
  };
  expect(dispatchTarget([machine], undefined, "project", "claude")).toEqual({
    ok: true,
    value: machine,
  });
  expect(
    dispatchTarget(
      [machine, { ...machine, name: "other" }],
      undefined,
      "project",
      "claude",
    ).ok,
  ).toBe(false);
  expect(
    dispatchTarget([{ ...machine, online: false }], "desk", "project", "claude")
      .ok,
  ).toBe(false);
  expect(dispatchTarget([machine], "desk", "other", "claude").ok).toBe(false);
  expect(
    dispatchTarget([machine], undefined, "project", "gemini"),
  ).toMatchObject({
    ok: false,
    error: { code: "invalid", message: expect.stringContaining("Agent") },
  });
  expect(
    dispatchTarget(
      [machine],
      undefined,
      "project",
      "claude",
      "new-model",
      "off",
    ).ok,
  ).toBe(true);
  expect(
    dispatchTarget([machine], undefined, "project", "codex", "vendor/model").ok,
  ).toBe(true);
  expect(
    dispatchTarget(
      [machine],
      undefined,
      "project",
      "codex",
      "vendor/model",
      "off",
    ),
  ).toMatchObject({
    ok: false,
    error: { code: "invalid", message: expect.stringContaining("effort") },
  });
  expect(
    dispatchTarget([machine], undefined, "project", "codex", "other"),
  ).toMatchObject({
    ok: false,
    error: { code: "invalid", message: expect.stringContaining("Model") },
  });
});

test("roles can only call their own methods", () => {
  const archonOperations = [
    "machines",
    "works",
    "status",
    "start",
    "send",
    "stop",
    "events",
  ] as const;
  const workClientOperations = [
    ...archonOperations,
    "answerDecision",
    "answerApproval",
    "subscribe",
    "unsubscribe",
  ] as const;
  const managementOperations = [
    ...workClientOperations,
    "createPairing",
    "revokePairing",
    "chatList",
    "chatHistory",
    "createBinding",
    "listBindings",
    "upsertGroup",
    "removeGroup",
    "listGroups",
    "listTokens",
    "issueToken",
    "revokeToken",
  ] as const;
  const operations = Object.keys(ClientMethods);
  const expected = {
    motu: ["report"],
    cli: managementOperations,
    admin: [
      ...managementOperations,
      "chatSwitch",
      "chatNew",
      "chatStatus",
      "chatSubscribe",
    ],
    telegram: [
      ...workClientOperations,
      "redeemPairing",
      "chatSend",
      "chatSwitch",
      "chatNew",
      "chatStatus",
      "chatSubscribe",
      "listGroups",
    ],
    archon: archonOperations,
  };
  const methods = [
    ...ClientCommandSchema.options.map((schema) => schema.shape.type.value),
    "report",
  ] as const;
  expect(new Set(operations)).toEqual(new Set(methods.slice(0, -1)));
  for (const role of RoleSchema.options) {
    expect(
      new Set<string>(methods.filter((operation) => allows(role, operation))),
    ).toEqual(new Set(expected[role]));
  }
});

test("pairing codes expire at the deadline and can only be used once by their bot", () => {
  const code = { bot: "work", expiresAt: 1000, used: false };
  expect(canRedeemPairing(code, "work", 999)).toBe(true);
  expect(canRedeemPairing(code, "work", 1000)).toBe(false);
  expect(canRedeemPairing(code, "other", 999)).toBe(false);
  expect(canRedeemPairing({ ...code, used: true }, "work", 999)).toBe(false);
  expect(canRedeemPairing(undefined, "work", 999)).toBe(false);
});

test("continuation and recovery enforce the work rules", () => {
  expect(canSend("completed")).toBe(true);
  expect(canSend("awaitingDecision")).toBe(false);
  const replayed: Work = {
    id: WorkIdSchema.parse(crypto.randomUUID()),
    machineId: MachineIdSchema.parse(crypto.randomUUID()),
    repo: "project",
    agent: "claude",
    state: "completed",
    model: null,
    effort: null,
    origin: null,
  };
  const active: Work = {
    ...replayed,
    id: WorkIdSchema.parse(crypto.randomUUID()),
    state: "running",
  };
  const missing: Work = {
    ...replayed,
    id: WorkIdSchema.parse(crypto.randomUUID()),
    state: "paused",
  };
  expect(
    interruptedWorks([replayed, missing, active], new Set([active.id])),
  ).toEqual([missing]);
});

test("expired approvals can be allowed once and stopping waits for motu's event", () => {
  const command = {
    type: "answerApproval",
    workId: WorkIdSchema.parse(crypto.randomUUID()),
    approvalId: ApprovalIdSchema.parse(crypto.randomUUID()),
    answer: "allow",
  } as const;
  expect(answerTransition("idleWithTodo", "expired", command)).toEqual({
    ok: true,
    value: { previous: "expired", state: "running" },
  });
  expect(
    answerTransition("idleWithTodo", "expired", { ...command, answer: "deny" }),
  ).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect(answerTransition("running", "answered", command)).toMatchObject({
    ok: false,
    error: { code: "alreadyAnswered" },
  });
  expect(
    answerTransition("paused", "pending", { ...command, answer: "stop" }),
  ).toEqual({ ok: true, value: { previous: "pending", state: "paused" } });
});
