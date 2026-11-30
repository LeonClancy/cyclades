import { expect, test } from "bun:test";
import {
  ApprovalIdSchema,
  CapabilitiesSchema,
  EffortSchema,
  ExecutionEventSchema,
  isTerminal,
  limitsExhausted,
  MachineIdSchema,
  ModelNameSchema,
  ModelOptionSchema,
  OidSchema,
  StartWorkSchema,
  transition,
  WorkIdSchema,
} from "./execution";
import { ClientCommandSchema, WorkSchema } from "./protocol";

test("completion accepts old events and validates optional Git statistics", () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const event = { type: "completed", workId, summary: "Done." };
  expect(ExecutionEventSchema.parse({ ...event, output: {} }).type).toBe(
    "completed",
  );
  const parseStats = (files: number) =>
    ExecutionEventSchema.safeParse({
      ...event,
      output: { diffStat: { files, insertions: 0, deletions: 2 } },
    }).success;
  expect(parseStats(1)).toBe(true);
  expect(parseStats(-1)).toBe(false);
  expect(parseStats(0.5)).toBe(false);
  expect(OidSchema.safeParse("a".repeat(40)).success).toBe(true);
  expect(OidSchema.safeParse("2".repeat(64)).success).toBe(true);
  expect(OidSchema.safeParse("z".repeat(40)).success).toBe(false);
});

test("decision, approval and termination events use legal transitions", () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const approvalId = ApprovalIdSchema.parse(crypto.randomUUID());
  const action = { kind: "push" } as const;
  expect(
    transition("running", {
      type: "needsDecision",
      workId,
      question: "Continue?",
    }),
  ).toBe("awaitingDecision");
  expect(
    transition("running", {
      type: "needsApproval",
      workId,
      approvalId,
      action,
      reason: "",
      pausable: true,
    }),
  ).toBe("paused");
  expect(
    transition("awaitingApproval", {
      type: "approvalExpired",
      workId,
      approvalId,
      action,
    }),
  ).toBe("idleWithTodo");
  expect(transition("completed", { type: "started", workId })).toBeUndefined();
  expect(
    transition("awaitingDecision", {
      type: "failed",
      workId,
      reason: "interrupted",
    }),
  ).toBe("failed");
  expect(isTerminal("stopped")).toBe(true);
  expect(isTerminal("paused")).toBe(false);
});

test("model and effort accept supported values while old start and work payloads still parse", () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const work = {
    id: workId,
    machineId: MachineIdSchema.parse(crypto.randomUUID()),
    repo: "demo",
    agent: "claude",
    state: "completed",
  };
  expect(WorkSchema.parse(work)).toMatchObject({
    model: null,
    effort: null,
    origin: null,
  });
  const start = { type: "start", repo: "demo", prompt: "fixture" };
  expect(ClientCommandSchema.parse(start)).toMatchObject({ agent: "claude" });
  expect(
    StartWorkSchema.parse({
      type: "start",
      workId,
      agent: "claude",
      prompt: "fixture",
      model: "vendor/model:latest",
      effort: "off",
    }),
  ).toMatchObject({ model: "vendor/model:latest", effort: "off" });
  for (const invalid of ["", "--flag", "name with spaces", "a".repeat(129)]) {
    expect(ModelNameSchema.safeParse(invalid).success).toBe(false);
    expect(
      ClientCommandSchema.safeParse({ ...start, model: invalid }).success,
    ).toBe(false);
  }
  for (const effort of ["xhigh", "max", "ultra"] as const) {
    expect(EffortSchema.parse(effort)).toBe(effort);
    expect(ClientCommandSchema.parse({ ...start, effort })).toMatchObject({
      effort,
    });
  }
  expect(EffortSchema.safeParse("highest").success).toBe(false);
  expect(
    ClientCommandSchema.safeParse({ ...start, effort: "highest" }).success,
  ).toBe(false);
});

test("model catalogs retain legacy capability fields and validate model metadata", () => {
  const capability = {
    auditAllToolCalls: true,
    pausableApproval: true,
    steer: true,
    resume: true,
    fork: false,
    structuredOutput: true,
    contextInjection: true,
    usage: "full" as const,
    isolation: "builtin-sandbox" as const,
    effort: true,
    models: ["vendor/model"],
  };
  const model = { id: "vendor/model", name: "Vendor Model", isDefault: true };
  expect(CapabilitiesSchema.parse(capability)).toEqual(capability);
  expect(
    CapabilitiesSchema.parse({
      ...capability,
      modelCatalog: [model],
      fast: true,
    }),
  ).toEqual({
    ...capability,
    modelCatalog: [{ ...model, efforts: [] }],
    fast: true,
  });
  expect(
    CapabilitiesSchema.safeParse({
      ...capability,
      modelCatalog: Array(101).fill(model),
    }).success,
  ).toBe(false);
  for (const invalid of [
    { id: "bad id" },
    { name: "" },
    { description: "a".repeat(257) },
    { efforts: Array(11).fill("high") },
    { supportsFast: "yes" },
    { unknown: true },
  ]) {
    expect(ModelOptionSchema.safeParse({ ...model, ...invalid }).success).toBe(
      false,
    );
  }
});

test("unset work limits never run out while set limits still do", () => {
  expect(limitsExhausted({})).toBe(false);
  expect(limitsExhausted({ maxTurns: 1 })).toBe(false);
  expect(limitsExhausted({ maxTurns: 0 })).toBe(true);
  expect(limitsExhausted({ maxBudgetUsd: -0.01 })).toBe(true);
  expect(limitsExhausted({ maxTurns: 5, maxBudgetUsd: 0 })).toBe(true);
});
