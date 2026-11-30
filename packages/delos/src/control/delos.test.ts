import { expect, test } from "bun:test";
import {
  type ChatNotification,
  ChatScopeSchema,
  type DeploymentId,
  type DeploymentReport,
  type DeployUpdate,
  type ExecDeployCommand,
  type MotuChatCommand,
  type Register,
  type RequestId,
  RequestIdSchema,
  TelegramAccountSchema,
  TokenIdSchema,
  type WorkId,
  WorkIdSchema,
} from "@cyclades/contract";
import { openStore } from "../store/store";
import { createDelos } from "./delos";

test("delos interrupts persisted turns at startup and delivers failures to the source bot once", () => {
  using store = openStore(":memory:");
  const actor = {
    channel: "telegram",
    account: TelegramAccountSchema.parse("12"),
  } as const;
  const scope = ChatScopeSchema.parse({
    channel: "telegram",
    bot: "work",
    chatId: actor.account,
    kind: "private",
  });
  const auth = {
    role: "telegram",
    name: scope.bot,
    tokenId: TokenIdSchema.parse(crypto.randomUUID()),
  } as const;
  store.createBinding({ ...actor, bot: scope.bot }, Date.now());
  const commands: MotuChatCommand[] = [];
  const notifications: ChatNotification[] = [];
  const peer = {
    close() {},
    sendEvent: () => true,
    sendCommand: () => true,
    sendDeployCommand: () => true,
    sendDeployUpdate: () => true,
    sendMergeCommand: () => true,
    sendMergeUpdate: () => true,
    sendChatCommand(command: MotuChatCommand) {
      commands.push(command);
      return true;
    },
    sendChatReply(notification: ChatNotification) {
      notifications.push(notification);
      return true;
    },
  };
  const registration: Register = {
    type: "register",
    name: "desk",
    repos: [],
    activeWorkIds: [],
    pendingReplay: [],
    capabilities: {
      claude: {
        auditAllToolCalls: true,
        pausableApproval: true,
        steer: true,
        resume: true,
        fork: true,
        structuredOutput: true,
        contextInjection: true,
        usage: "full",
        isolation: "builtin-sandbox",
      },
    },
  };
  const register = (delos: ReturnType<typeof createDelos>, name: string) => {
    const machine = delos.register(peer, name, { ...registration, name });
    if (machine === undefined) throw new Error("Expected machine registration");
    expect(delos.replayDone(machine, false)).toBe(true);
    return machine;
  };
  const old = createDelos(store);
  register(old, "desk");
  const send = { type: "chatSend", scope, text: "Before restart" } as const;
  expect(old.query(peer, auth, actor, send)).toMatchObject({ ok: true });
  const active = commands[0];
  if (active?.type !== "chat") throw new Error("Expected chat command");
  expect(store.pendingChatTurns()).toEqual([
    { sessionId: active.sessionId, turnId: active.turnId, scope },
  ]);
  const otherMachine = register(old, "laptop");
  expect(
    old.archonCall(otherMachine, {
      sessionId: active.sessionId,
      turnId: active.turnId,
      command: { type: "works" },
    }),
  ).toMatchObject({ ok: false, error: { code: "forbidden" } });

  createDelos(store);
  expect(store.pendingChatTurns()).toEqual([]);
  const restarted = createDelos(store);
  const subscribe = { type: "chatSubscribe" } as const;
  expect(
    restarted.query(peer, { ...auth, name: "other" }, undefined, subscribe),
  ).toMatchObject({ ok: true });
  expect(notifications).toEqual([]);
  expect(restarted.query(peer, auth, undefined, subscribe)).toMatchObject({
    ok: true,
  });
  expect(restarted.query(peer, auth, undefined, subscribe)).toMatchObject({
    ok: true,
  });
  expect(notifications).toEqual([
    {
      sessionId: active.sessionId,
      turnId: active.turnId,
      scope,
      error: "interrupted",
    },
  ]);

  register(restarted, "desk");
  expect(
    restarted.query(peer, auth, actor, { ...send, text: "After restart" }),
  ).toMatchObject({ ok: true });
  expect(commands[1]).toMatchObject({
    type: "chat",
    sessionId: active.sessionId,
    resetNativeSession: true,
    handoff: [{ role: "user", text: send.text }],
  });
});

const deployFrom = "a".repeat(40);
const deployTo = "b".repeat(40);
const activeWorkId = WorkIdSchema.parse(crypto.randomUUID());
const deployActor = {
  channel: "telegram",
  account: TelegramAccountSchema.parse("12"),
} as const;
const deployAuth = {
  role: "telegram",
  name: "owner",
  tokenId: TokenIdSchema.parse(crypto.randomUUID()),
} as const;

function deployFixture(store: ReturnType<typeof openStore>) {
  const commands: ExecDeployCommand[] = [];
  const updates: DeployUpdate[] = [];
  const peer = {
    close() {},
    sendEvent: () => true,
    sendCommand: () => true,
    sendChatCommand: () => true,
    sendChatReply: () => true,
    sendMergeCommand: () => true,
    sendMergeUpdate: () => true,
    sendDeployCommand(command: ExecDeployCommand) {
      commands.push(command);
      return true;
    },
    sendDeployUpdate(_id: RequestId, update: DeployUpdate) {
      updates.push(update);
      return true;
    },
  };
  const motu = { ...peer };
  const delos = createDelos(store);
  store.createBinding({ ...deployActor, bot: deployAuth.name }, Date.now());
  const machine = delos.register(motu, "desk", {
    type: "register",
    name: "desk",
    repos: ["demo", "other"],
    repoFeatures: {
      demo: { merge: true, deploy: true, autonomous: false },
      other: { merge: true, deploy: false, autonomous: false },
    },
    activeWorkIds: [],
    pendingReplay: [],
    capabilities: {
      claude: {
        auditAllToolCalls: true,
        pausableApproval: true,
        steer: true,
        resume: true,
        fork: true,
        structuredOutput: true,
        contextInjection: true,
        usage: "full",
        isolation: "builtin-sandbox",
      },
    },
  });
  if (machine === undefined) throw new Error("Expected a registered motu");
  expect(delos.replayDone(machine, false)).toBe(true);
  const query = (command: Parameters<typeof delos.query>[3]) =>
    delos.query(peer, deployAuth, deployActor, command);
  const report = (deploymentId: DeploymentId, event: DeploymentReport) =>
    delos.deployReport(motu, machine, { deploymentId, event });
  const subscribe = () =>
    query({
      type: "subscribe",
      subscriptionId: RequestIdSchema.parse(crypto.randomUUID()),
      afterSeq: 0,
      deployUpdates: true,
    });
  const prepare = (activeWorkIds: WorkId[] = []) => {
    const response = query({
      type: "deployPrepare",
      machine: "desk",
      repo: "demo",
    });
    if (!response.ok || response.value.type !== "deployRequested")
      throw new Error("Expected deployment request");
    const { deploymentId } = response.value;
    expect(commands.at(-1)).toMatchObject({
      method: "exec.deployPrepare",
      params: { deploymentId, repo: "demo" },
    });
    expect(
      report(deploymentId, {
        type: "prepared",
        from: deployFrom,
        to: deployTo,
        titles: ["Update"],
        activeWorkIds,
      }).ok,
    ).toBe(true);
    return deploymentId;
  };
  return {
    machine,
    delos,
    peer,
    motu,
    commands,
    updates,
    query,
    report,
    subscribe,
    prepare,
  };
}

test.each([
  { status: "succeeded", step: null, restart: true },
  { status: "rolledBack", step: "health-check", restart: true },
  { status: "failed", step: "fetch", restart: false },
] as const)(
  "deployment reports $status and replays once to the originating entry",
  ({ status, step, restart }) => {
    using store = openStore(":memory:");
    const initial = deployFixture(store);
    expect(initial.subscribe().ok).toBe(true);
    const deploymentId = initial.prepare();
    expect(initial.updates.at(-1)).toMatchObject({
      state: "ready",
      preview: {
        from: deployFrom,
        to: deployTo,
        titles: ["Update"],
        activeWorkIds: [],
      },
    });
    expect(initial.query({ type: "deployConfirm", deploymentId }).ok).toBe(
      true,
    );
    expect(initial.commands.at(-1)).toMatchObject({
      method: "exec.deploy",
      params: { deploymentId, commit: deployTo },
    });
    expect(initial.report(deploymentId, { type: "started" }).ok).toBe(true);
    expect(initial.updates.at(-1)?.state).toBe("deploying");
    expect(
      initial.query({ type: "deployPrepare", machine: "desk", repo: "demo" }),
    ).toMatchObject({ ok: false, error: { code: "conflict" } });

    initial.delos.disconnect(initial.peer, undefined);
    if (restart) initial.delos.disconnect(initial.motu, initial.machine);
    const current = restart ? deployFixture(store) : initial;
    expect(current.machine).toBe(initial.machine);
    expect(
      current.report(deploymentId, { type: "finished", status, step }).ok,
    ).toBe(true);
    expect(
      current.report(deploymentId, { type: "finished", status, step }).ok,
    ).toBe(false);
    expect(current.updates.some((update) => update.state === status)).toBe(
      false,
    );

    const otherActor = {
      ...deployActor,
      account: TelegramAccountSchema.parse("13"),
    };
    store.createBinding({ ...otherActor, bot: deployAuth.name }, Date.now());
    const other = {
      ...current.peer,
      sendDeployUpdate: () => {
        throw new Error("Delivered to the wrong actor");
      },
    };
    expect(
      current.delos.query(other, deployAuth, otherActor, {
        type: "subscribe",
        subscriptionId: RequestIdSchema.parse(crypto.randomUUID()),
        afterSeq: 0,
        deployUpdates: true,
      }).ok,
    ).toBe(true);
    expect(current.subscribe().ok).toBe(true);
    expect(current.updates.at(-1)).toMatchObject({
      deploymentId,
      state: status,
      step,
    });
    const count = current.updates.length;
    expect(current.subscribe().ok).toBe(true);
    expect(current.updates).toHaveLength(count);
    expect(
      current.query({
        type: "start",
        agent: "claude",
        repo: "demo",
        prompt: "After deploy",
      }).ok,
    ).toBe(true);
  },
);

test("deployment confirmation checks active work atomically and gates work until reset", () => {
  using store = openStore(":memory:");
  const {
    machine,
    query,
    delos,
    report,
    prepare,
    subscribe,
    updates,
    commands,
  } = deployFixture(store);
  expect(subscribe().ok).toBe(true);
  expect(
    query({ type: "deployPrepare", machine: "desk", repo: "other" }).ok,
  ).toBe(false);
  const first = prepare();
  const start = {
    type: "start",
    agent: "claude",
    repo: "demo",
    prompt: "Work",
  } as const;
  store.createWork({
    id: activeWorkId,
    machineId: machine,
    agent: "claude",
    model: null,
    effort: null,
    repo: "demo",
    origin: null,
    state: "running",
  });
  const deploymentId = prepare([activeWorkId]);
  expect(
    updates.find(
      (update) => update.deploymentId === first && update.state === "cancelled",
    ),
  ).toBeDefined();
  expect(query({ type: "deployConfirm", deploymentId: first }).ok).toBe(false);
  expect(query({ type: "deployConfirm", deploymentId })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  expect(
    commands.filter(({ method }) => method === "exec.deploy"),
  ).toHaveLength(0);

  expect(
    delos.report(machine, 1, {
      type: "completed",
      workId: activeWorkId,
      summary: "Done",
      output: {},
    }),
  ).toBe(true);
  const cancelled = prepare();
  expect(query({ type: "deployCancel", deploymentId: cancelled }).ok).toBe(
    true,
  );
  expect(query({ type: "deployConfirm", deploymentId: cancelled }).ok).toBe(
    false,
  );
  const next = prepare();
  expect(query({ type: "deployConfirm", deploymentId: next }).ok).toBe(true);
  const send = { type: "send", workId: activeWorkId, text: "Wake up" } as const;
  expect(query(start)).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  expect(query(send)).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect(query({ type: "deployReset", deploymentId: next }).ok).toBe(true);
  expect(query({ type: "deployReset", deploymentId: next }).ok).toBe(false);
  expect(updates.at(-1)).toMatchObject({ state: "failed", step: "reset" });
  expect(
    report(next, { type: "finished", status: "succeeded", step: null }).ok,
  ).toBe(false);
  expect(query(send).ok).toBe(true);
  expect(query(start).ok).toBe(true);
  for (const operation of [
    "deployPrepare",
    "deployConfirm",
    "deployCancel",
    "deployReset",
  ] as const) {
    expect(delos.allows("archon", operation)).toBe(false);
    expect(delos.allows("motu", operation)).toBe(false);
  }
});
