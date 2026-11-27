import { expect, test } from "bun:test";
import {
  ApprovalIdSchema,
  isTerminal,
  transition,
  WorkIdSchema,
} from "./execution";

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
