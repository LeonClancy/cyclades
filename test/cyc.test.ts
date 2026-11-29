import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCyc } from "../apps/cli/src/control/cyc";
import { readOptions } from "../apps/cli/src/io/options";
import { showEvent } from "../apps/cli/src/io/terminal";
import {
  DecisionIdSchema,
  type EventRecord,
  MachineIdSchema,
  RequestIdSchema,
  type Work,
  WorkIdSchema,
} from "../packages/contract/src/main";
import type { DelosClient } from "../packages/delos/src/io/client";

test("cyc supports help without requiring a config file", async () => {
  expect(await readOptions([], {}, "/nonexistent")).toEqual({ type: "help" });
  expect(await readOptions(["--help"], {}, "/nonexistent")).toEqual({
    type: "help",
  });
  expect(await readOptions(["-h"], {}, "/nonexistent")).toEqual({
    type: "help",
  });
  expect(await readOptions(["help"], {}, "/nonexistent")).toEqual({
    type: "help",
  });
});

test("cyc resolves config from --config/-c, CYCLADES_CONFIG, then ~/.config/cyclades/cyc.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cyc-opt-"));
  try {
    const defaultDir = join(dir, ".config", "cyclades");
    mkdirSync(defaultDir, { recursive: true });
    const defaultPath = join(defaultDir, "cyc.json");
    const envPath = join(dir, "env.json");
    const flagPath = join(dir, "flag.json");
    await Bun.write(
      defaultPath,
      JSON.stringify({ url: "ws://127.0.0.1:7001/", tokenFile: "/t/default" }),
    );
    await Bun.write(
      envPath,
      JSON.stringify({ url: "ws://127.0.0.1:7002/", tokenFile: "/t/env" }),
    );
    await Bun.write(
      flagPath,
      JSON.stringify({ url: "ws://127.0.0.1:7003/", tokenFile: "/t/flag" }),
    );

    const fromDefault = await readOptions(["machines"], {}, dir);
    expect(fromDefault).toMatchObject({
      type: "run",
      connection: { url: "ws://127.0.0.1:7001/", tokenFile: "/t/default" },
    });

    const fromEnv = await readOptions(
      ["machines"],
      { CYCLADES_CONFIG: envPath },
      dir,
    );
    expect(fromEnv).toMatchObject({
      type: "run",
      connection: { url: "ws://127.0.0.1:7002/", tokenFile: "/t/env" },
    });

    const fromFlag = await readOptions(
      ["-c", flagPath, "machines"],
      { CYCLADES_CONFIG: envPath },
      dir,
    );
    expect(fromFlag).toMatchObject({
      type: "run",
      connection: { url: "ws://127.0.0.1:7003/", tokenFile: "/t/flag" },
    });

    await expect(
      readOptions(["machines"], {}, join(dir, "missing-home")),
    ).rejects.toThrow("Config file not found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

test("cyc resolves unique short work ID prefixes and rejects missing or ambiguous ones", async () => {
  const workA = WorkIdSchema.parse("11111111-aaaa-4111-8111-111111111111");
  const workB = WorkIdSchema.parse("11111111-bbbb-4111-8111-222222222222");
  const workC = WorkIdSchema.parse("22222222-cccc-4222-8222-333333333333");
  const machineId = MachineIdSchema.parse(crypto.randomUUID());
  const works: Work[] = [workA, workB, workC].map((id) => ({
    id,
    machineId,
    repo: "demo",
    agent: "claude",
    model: null,
    effort: null,
    state: "running",
    origin: null,
  }));
  const requests: string[] = [];
  const errors: string[] = [];
  const makePorts = () => ({
    async connect() {
      const closed = Promise.withResolvers<void>();
      const client: DelosClient = {
        closed: closed.promise,
        async request(command) {
          requests.push(command.type);
          if (command.type === "works")
            return { ok: true, value: { type: "works", works } };
          if (command.type === "stop")
            return { ok: true, value: { type: "ok" } };
          return {
            ok: false,
            error: { code: "invalid", message: "Unexpected" },
          };
        },
        async subscribe() {
          throw new Error("Unused");
        },
        async unsubscribe() {
          throw new Error("Unused");
        },
        [Symbol.dispose]() {
          closed.resolve();
        },
      };
      return { ok: true, value: client } as const;
    },
    print() {},
    error(text: string) {
      errors.push(text);
    },
    event() {},
    ask: undefined,
    async delay() {},
  });
  const connection = { url: "ws://127.0.0.1:1", tokenFile: "/temporary/t" };
  const signal = new AbortController().signal;

  expect(
    await runCyc(
      { type: "stop", work: { kind: "prefix", prefix: "22222222" } },
      connection,
      makePorts(),
      signal,
    ),
  ).toBe(true);
  expect(requests).toEqual(["works", "stop"]);

  requests.length = 0;
  expect(
    await runCyc(
      { type: "stop", work: { kind: "id", workId: workA } },
      connection,
      makePorts(),
      signal,
    ),
  ).toBe(true);
  expect(requests).toEqual(["stop"]);

  errors.length = 0;
  expect(
    await runCyc(
      { type: "stop", work: { kind: "prefix", prefix: "11111111" } },
      connection,
      makePorts(),
      signal,
    ),
  ).toBe(false);
  expect(errors[0]).toContain("Multiple works match");

  errors.length = 0;
  expect(
    await runCyc(
      { type: "stop", work: { kind: "prefix", prefix: "deadbeef" } },
      connection,
      makePorts(),
      signal,
    ),
  ).toBe(false);
  expect(errors[0]).toBe("Work not found.");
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
    { type: "watch", work: { kind: "id", workId } },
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
