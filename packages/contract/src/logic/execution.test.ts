import { expect, test } from "bun:test";
import {
  ApprovalIdSchema,
  EffortSchema,
  isTerminal,
  MachineIdSchema,
  ModelNameSchema,
  StartWorkSchema,
  transition,
  WorkIdSchema,
} from "./execution";
import { ClientCommandSchema, WorkSchema } from "./protocol";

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
  expect(EffortSchema.safeParse("max").success).toBe(false);
  expect(
    ClientCommandSchema.safeParse({ ...start, effort: "max" }).success,
  ).toBe(false);
});
