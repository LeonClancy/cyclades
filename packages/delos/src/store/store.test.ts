import { expect, test } from "bun:test";
import {
  DecisionIdSchema,
  MachineIdSchema,
  type Work,
  WorkIdSchema,
} from "@cyclades/contract";
import { openStore } from "./store";

test("migration, machine identity, replay sequence, deduplication and answering use SQLite", () => {
  using store = openStore(":memory:");
  store.issueToken("test-digest", "motu", "desk");
  expect(store.token("test-digest")).toEqual({ role: "motu", name: "desk" });
  const machine = store.register({
    id: MachineIdSchema.parse(crypto.randomUUID()),
    name: "desk",
    capabilities: {},
    repos: ["old"],
    online: false,
  });
  const updated = store.register({
    ...machine,
    id: MachineIdSchema.parse(crypto.randomUUID()),
    repos: ["new"],
  });
  expect(updated).toEqual({ ...machine, repos: ["new"] });
  const work: Work = {
    id: WorkIdSchema.parse(crypto.randomUUID()),
    machineId: machine.id,
    repo: "new",
    agent: "claude",
    state: "running",
  };
  const secondWork = { ...work, id: WorkIdSchema.parse(crypto.randomUUID()) };
  store.createWork(work);
  store.createWork(secondWork);
  const decisionId = DecisionIdSchema.parse(crypto.randomUUID());
  const question = { id: decisionId, kind: "decision" } as const;
  const event = {
    type: "needsDecision",
    workId: work.id,
    decisionId,
    question: "What now?",
  } as const;
  const first = store.record(event, "awaitingDecision", 1);
  expect(first).toBeDefined();
  expect(store.record(event, "awaitingDecision", 1)).toBeUndefined();
  expect(store.answer(work.id, question, "pending", "running")).toBe(true);
  expect(store.answer(work.id, question, "pending", "failed")).toBe(false);
  expect(store.work(work.id)?.state).toBe("running");
  expect(store.questionState(work.id, question)).toBe("answered");
  const second = store.record(
    { type: "started", workId: secondWork.id },
    "running",
    1,
  );
  const third = store.record(
    { type: "failed", workId: work.id, reason: "interrupted" },
    "failed",
  );
  if (first === undefined || second === undefined || third === undefined)
    throw new Error("Missing recorded events.");
  expect(store.latestMotuSeq(work.id)).toBe(1);
  expect(store.events(undefined, first.seq)).toEqual([second, third]);
  expect(store.events(work.id, 0)).toEqual([first, third]);
});
