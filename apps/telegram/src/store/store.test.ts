import { expect, test } from "bun:test";
import {
  DecisionIdSchema,
  TelegramAccountSchema,
  WorkIdSchema,
} from "@cyclades/contract";
import { openTelegramStore } from "./store";

test("delivery checkpoints keep question mapping scoped to its paired account", () => {
  using store = openTelegramStore(":memory:");
  const account = TelegramAccountSchema.parse("100");
  const otherAccount = TelegramAccountSchema.parse("200");
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const decisionId = DecisionIdSchema.parse(crypto.randomUUID());
  const event = {
    type: "needsDecision",
    workId,
    decisionId,
    question: "Choose",
    options: ["a", "b"],
  } as const;
  const question = { ...event, options: [...event.options] };
  store.addAccount(account);
  store.addAccount(otherAccount);
  store.delivered(account, 3, { messageId: 7, event: question });
  store.delivered(account, 2, { messageId: 8, event: question });
  expect(store.cursor(account)).toBe(3);
  expect(store.cursor(otherAccount)).toBe(0);
  expect(store.question(account, 7)).toEqual({
    kind: "needsDecision",
    workId,
    questionId: decisionId,
    options: ["a", "b"],
  });
  expect(store.question(account, 8)).toBeUndefined();
  expect(store.question(otherAccount, 7)).toBeUndefined();
  store.forgetAccount(account);
  expect(store.question(account, 7)).toBeUndefined();
  expect(store.accounts()).toEqual([otherAccount]);
});
