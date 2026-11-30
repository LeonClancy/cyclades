import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCyc } from "../apps/cli/src/control/cyc";
import { readOptions, usage } from "../apps/cli/src/io/options";
import { showEvent } from "../apps/cli/src/io/terminal";
import {
  DecisionIdSchema,
  DeploymentIdSchema,
  type DeployUpdate,
  type EventRecord,
  MachineIdSchema,
  MergeIdSchema,
  RequestIdSchema,
  TelegramGroupSchema,
  type Work,
  WorkIdSchema,
} from "../packages/contract/src/main";
import type { DelosClient } from "../packages/delos/src/io/client";

const unusedDeployment = {
  deployPrepare: unexpectedDeployment,
  deployConfirm: unexpectedDeployment,
  deployCancel: unexpectedDeployment,
  deployReset: unexpectedDeployment,
};

async function unexpectedDeployment(): Promise<never> {
  throw new Error("Unexpected deployment command.");
}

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

test("cyc parses Telegram bindings and allowlist management with signed chat IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cyc-telegram-"));
  try {
    const config = join(dir, "cyc.json");
    await Bun.write(
      config,
      JSON.stringify({ url: "ws://127.0.0.1:7001/", tokenFile: "/fixture" }),
    );
    const parse = (...args: string[]) =>
      readOptions(["--config", config, ...args]);
    const bot = ["telegram", "--bot", "work"];
    const group = [...bot, "--chat", "-1001234567890"];
    expect(await parse("bind", ...bot, "--account", "1234")).toMatchObject({
      command: {
        type: "createBinding",
        channel: "telegram",
        bot: "work",
        account: "1234",
      },
    });
    expect(await parse("bindings")).toMatchObject({
      command: { type: "listBindings" },
    });
    expect(await parse("groups", "--bot", "work")).toMatchObject({
      command: { type: "listGroups", channel: "telegram", bot: "work" },
    });
    expect(await parse("group", "add", ...group)).toMatchObject({
      command: { type: "upsertGroup", webSearch: false },
    });
    await expect(parse("group", "remove", ...group, "--web")).rejects.toThrow(
      "Option --web",
    );
    expect(await parse("group", "remove", ...group)).toMatchObject({
      command: { type: "removeGroup", bot: "work", chatId: "-1001234567890" },
    });
    expect(
      await parse(
        "group",
        "add",
        ...group,
        "--title",
        "Demo group",
        "--trigger",
        "always",
        "--agent",
        "codex",
        "--model",
        "vendor/name",
        "--effort",
        "low",
        "--machine",
        "desk",
        "--web",
      ),
    ).toMatchObject({
      command: {
        type: "upsertGroup",
        bot: "work",
        chatId: "-1001234567890",
        title: "Demo group",
        trigger: "always",
        defaultAgent: "codex",
        defaultModel: "vendor/name",
        defaultEffort: "low",
        machine: "desk",
        webSearch: true,
      },
    });
    await expect(
      parse("group", "add", ...bot, "--chat", "1234"),
    ).rejects.toThrow();
    await expect(
      parse("group", "remove", ...group, "--title", "unexpected"),
    ).rejects.toThrow("Option --title");
    await expect(parse("bind", ...bot)).rejects.toThrow();
    expect(usage).toContain("group add telegram --bot <name> --chat <chatId>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cyc renders an allowlisted group with its trigger and settings", async () => {
  const group = TelegramGroupSchema.parse({
    bot: "work",
    channel: "telegram",
    chatId: "-100123",
    trigger: "mention",
    title: "Demo",
    defaultAgent: "codex",
    defaultModel: "fixture",
    defaultEffort: "low",
    machine: "desk",
  });
  const printed: string[] = [];
  const client: DelosClient = {
    ...unusedDeployment,
    closed: Promise.resolve(),
    async merge() {
      throw new Error("Unexpected merge request.");
    },
    async request() {
      return { ok: true, value: { type: "groups", groups: [group] } };
    },
    async subscribe() {
      throw new Error("Unexpected event subscription.");
    },
    async subscribeChat() {
      throw new Error("Unexpected chat subscription.");
    },
    async unsubscribe() {
      throw new Error("Unexpected unsubscription.");
    },
    [Symbol.dispose]() {},
  };
  expect(
    await runCyc(
      { type: "listGroups", channel: "telegram", bot: "work" },
      { url: "ws://127.0.0.1:1", tokenFile: "/fixture" },
      {
        async connect() {
          return { ok: true, value: client };
        },
        print(text) {
          printed.push(text);
        },
        error(text) {
          throw new Error(text);
        },
        event() {},
        ask: undefined,
        async delay() {},
      },
      new AbortController().signal,
    ),
  ).toBe(true);
  expect(printed).toEqual([
    'telegram bot=work chat=-100123 trigger=mention agent=codex model=fixture effort=low machine=desk web=off "Demo"',
  ]);
});

test("cyc merge requires terminal confirmation and reports the exact completed commit", async () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const mergeId = MergeIdSchema.parse(crypto.randomUUID());
  const commit = "a".repeat(40);
  const sent: string[] = [];
  const printed: string[] = [];
  let onMerge: Parameters<DelosClient["subscribe"]>[0]["onMerge"];
  const client: DelosClient = {
    ...unusedDeployment,
    closed: new Promise<void>(() => {}),
    async request() {
      return {
        ok: true,
        value: {
          type: "events",
          events: [
            {
              seq: 1,
              event: {
                type: "completed",
                workId,
                summary: "Done",
                output: { commit },
              },
            },
          ],
        },
      };
    },
    async merge(id, oid) {
      expect(id).toBe(workId);
      sent.push(oid);
      onMerge?.({ mergeId, workId, commit, state: "merged" });
      return { ok: true, value: { type: "mergeRequested", mergeId } };
    },
    async subscribe(options) {
      onMerge = options.onMerge;
      return { ok: true, value: RequestIdSchema.parse(crypto.randomUUID()) };
    },
    async subscribeChat() {
      throw new Error("Unexpected chat subscription.");
    },
    async unsubscribe() {
      throw new Error("Unexpected unsubscription.");
    },
    [Symbol.dispose]() {},
  };
  const ports = {
    async connect() {
      return { ok: true, value: client } as const;
    },
    print(text: string) {
      printed.push(text);
    },
    error() {},
    event() {},
    async delay() {},
  };
  const command = { type: "merge", work: { kind: "id", workId } } as const;
  const connection = { url: "ws://127.0.0.1:1", tokenFile: "/fixture" };
  const signal = new AbortController().signal;
  expect(
    await runCyc(command, connection, { ...ports, ask: undefined }, signal),
  ).toBe(false);
  expect(
    await runCyc(
      command,
      connection,
      { ...ports, ask: async () => "no" },
      signal,
    ),
  ).toBe(false);
  expect(sent).toEqual([]);
  expect(
    await runCyc(
      command,
      connection,
      {
        ...ports,
        ask: async (question) => {
          expect(question).toContain(commit);
          return "yes";
        },
      },
      signal,
    ),
  ).toBe(true);
  expect(sent).toEqual([commit]);
  expect(printed).toEqual([`Merged ${workId} at ${commit}.`]);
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
        ...unusedDeployment,
        closed: closed.promise,
        async merge() {
          throw new Error("Unexpected merge request.");
        },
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
        async subscribeChat() {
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
          ...unusedDeployment,
          closed: closed.promise,
          async merge() {
            throw new Error("Unexpected merge request.");
          },
          async request() {
            throw new Error("Watch on a pipe must never answer.");
          },
          async unsubscribe() {
            throw new Error("Disconnect ends the subscription.");
          },
          async subscribeChat() {
            throw new Error("Unused");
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

test("cyc deploy waits for TTY confirmation and reconnects for the result without confirming again", async () => {
  const deploymentId = DeploymentIdSchema.parse(crypto.randomUUID());
  const preview: DeployUpdate = {
    deploymentId,
    machineId: MachineIdSchema.parse(crypto.randomUUID()),
    repo: "project",
    state: "ready",
    preview: {
      from: "a".repeat(40),
      to: "b".repeat(40),
      titles: ["Update"],
      activeWorkIds: [],
    },
    step: null,
  };
  const closed = Promise.withResolvers<void>();
  const unexpected = async () => {
    throw new Error("Unexpected request.");
  };
  let onDeploy: Parameters<DelosClient["subscribe"]>[0]["onDeploy"];
  let connections = 0;
  const confirmations: string[] = [];
  const printed: string[] = [];
  const errors: string[] = [];
  const client: DelosClient = {
    ...unusedDeployment,
    request: unexpected,
    merge: unexpected,
    subscribeChat: unexpected,
    unsubscribe: unexpected,
    closed: closed.promise,
    async subscribe(options) {
      expect(options.workEvents).toBe(false);
      onDeploy = options.onDeploy;
      if (connections === 2) onDeploy?.({ ...preview, state: "succeeded" });
      return { ok: true, value: RequestIdSchema.parse(crypto.randomUUID()) };
    },
    async deployPrepare(machine, repo) {
      expect({ machine, repo }).toEqual({ machine: "desk", repo: "project" });
      onDeploy?.(preview);
      return { ok: true, value: { type: "deployRequested", deploymentId } };
    },
    async deployConfirm(id) {
      confirmations.push(id);
      closed.resolve();
      return { ok: true, value: { type: "ok" } };
    },
    [Symbol.dispose]() {},
  };
  const ports = {
    async connect() {
      connections++;
      return { ok: true, value: client } as const;
    },
    print(text: string) {
      printed.push(text);
    },
    error(text: string) {
      errors.push(text);
    },
    event() {},
    async delay() {},
  };
  const command = { type: "deploy", machine: "desk", repo: "project" } as const;
  const connection = { url: "ws://127.0.0.1:1", tokenFile: "/fixture" };
  const signal = new AbortController().signal;
  expect(
    await runCyc(command, connection, { ...ports, ask: undefined }, signal),
  ).toBe(false);
  expect(confirmations).toEqual([]);
  expect(errors).toEqual(["Deployment requires an interactive terminal."]);
  connections = 0;
  expect(
    await runCyc(
      command,
      connection,
      {
        ...ports,
        async ask(question) {
          expect(question).toContain(preview.preview?.to ?? "");
          expect(printed.some((line) => line.includes("Update"))).toBe(true);
          expect(confirmations).toEqual([]);
          return "yes";
        },
      },
      signal,
    ),
  ).toBe(true);
  expect(connections).toBe(2);
  expect(confirmations).toEqual([deploymentId]);
  expect(printed.at(-1)).toContain("succeeded");
});
