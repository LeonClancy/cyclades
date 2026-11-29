import { expect, spyOn, test } from "bun:test";
import { runCyc } from "../apps/cli/src/control/cyc";
import { readOptions } from "../apps/cli/src/io/options";
import { showEvent } from "../apps/cli/src/io/terminal";
import {
  DecisionIdSchema,
  type EventRecord,
  RequestIdSchema,
  WorkIdSchema,
} from "../packages/contract/src/main";
import type { DelosClient } from "../packages/delos/src/io/client";

test("cyc rejects malformed agent, model and effort flags before connecting", async () => {
  for (const [flag, value] of [
    ["--agent", "other"],
    ["--model", "invalid model"],
    ["--effort", "max"],
  ] as const) {
    await expect(
      readOptions([
        "--config",
        "/unused",
        "start",
        "--repo",
        "demo",
        "prompt",
        flag,
        value,
      ]),
    ).rejects.toThrow("Invalid");
  }
});

test("cyc strips terminal controls from agent event text when printing", () => {
  const output = spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    const decisionId = DecisionIdSchema.parse(crypto.randomUUID());
    const ansiEscape = String.fromCharCode(27);
    const question = `first\n\t${ansiEscape}[31msecond${ansiEscape}[0m${String.fromCharCode(7)}third`;
    showEvent({
      seq: 1,
      event: { type: "needsDecision", workId, decisionId, question },
    });
    expect(output).toHaveBeenCalledWith(
      `1 agent ${JSON.stringify({
        type: "needsDecision",
        workId,
        decisionId,
        question: "first  secondthird",
      })}\n`,
    );
  } finally {
    output.mockRestore();
  }
});

test("cyc watch replays from its last seq across reconnects and does not answer on a pipe", async () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const subscriptionId = RequestIdSchema.parse(crypto.randomUUID());
  const decision: EventRecord = {
    seq: 1,
    event: {
      type: "needsDecision",
      workId,
      decisionId: DecisionIdSchema.parse(crypto.randomUUID()),
      question: "Formal or casual?",
    },
  };
  const stop = new AbortController();
  const cursors: (number | undefined)[] = [];
  const seen: number[] = [];
  const result = await runCyc(
    { type: "watch", workId },
    {
      url: "ws://127.0.0.1:1",
      tokenFile: "/temporary/cyc.token",
    },
    {
      async connect() {
        const closed = Promise.withResolvers<void>();
        const client: DelosClient = {
          closed: closed.promise,
          async request() {
            throw new Error("Watch on a pipe must never answer.");
          },
          async unsubscribe() {
            throw new Error("Disconnect ends the subscription.");
          },
          async subscribe({ afterSeq }, onEvent) {
            cursors.push(afterSeq);
            onEvent(decision);
            if (afterSeq === 0) closed.resolve();
            else {
              onEvent({ seq: 2, event: { type: "stopped", workId } });
              stop.abort();
            }
            return { ok: true, value: subscriptionId };
          },
          [Symbol.dispose]() {
            closed.resolve();
          },
        };
        return { ok: true, value: client };
      },
      print() {},
      error(text) {
        throw new Error(text);
      },
      event(record) {
        seen.push(record.seq);
      },
      ask: undefined,
      async delay() {},
    },
    stop.signal,
  );
  expect(result).toBe(true);
  expect(cursors).toEqual([0, 1]);
  expect(seen).toEqual([1, 2]);
});
