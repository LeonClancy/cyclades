import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalIdSchema,
  ChatMessageIdSchema,
  ChatScopeSchema,
  type ChatTrace,
  ChatTurnIdSchema,
  DecisionIdSchema,
  MachineIdSchema,
  MergeIdSchema,
  SessionIdSchema,
  TelegramAccountSchema,
  TelegramChatIdSchema,
  TokenIdSchema,
  TokenSummarySchema,
  type Work,
  WorkIdSchema,
  type WorkOrigin,
} from "@cyclades/contract";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { chatMessages, events, identityBindings } from "./schema";
import { openStore } from "./store";

test("migration, machine identity, replay sequence, deduplication and answering use SQLite", () => {
  using store = openStore(":memory:");
  const id = TokenIdSchema.parse(crypto.randomUUID());
  store.issueToken(id, "test-digest", "motu", "desk", 0);
  expect(store.token("test-digest")).toEqual({
    id,
    role: "motu",
    name: "desk",
  });
  expect(store.listTokens()).toEqual([
    { id, role: "motu", name: "desk", createdAt: new Date(0).toISOString() },
  ]);
  const machine = store.register({
    id: MachineIdSchema.parse(crypto.randomUUID()),
    name: "desk",
    capabilities: {},
    repos: ["old"],
    repoFeatures: {},
    online: false,
  });
  const updated = store.register({
    ...machine,
    id: MachineIdSchema.parse(crypto.randomUUID()),
    repos: ["new"],
    repoFeatures: { new: { merge: true, deploy: false, autonomous: false } },
  });
  expect(updated).toEqual({
    ...machine,
    repos: ["new"],
    repoFeatures: { new: { merge: true, deploy: false, autonomous: false } },
  });
  const work: Work = {
    id: WorkIdSchema.parse(crypto.randomUUID()),
    machineId: machine.id,
    repo: "new",
    agent: "claude",
    model: "claude-test",
    effort: "off",
    state: "running",
    origin: null,
  };
  const secondWork = { ...work, id: WorkIdSchema.parse(crypto.randomUUID()) };
  store.createWork(work);
  store.createWork(secondWork);
  expect(store.work(work.id)).toEqual(work);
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

async function copyMigrationsThrough(path: string, count: number) {
  const migrations = join(import.meta.dir, "migrations");
  const journal = z
    .looseObject({
      entries: z.array(z.looseObject({ tag: z.string() })),
    })
    .parse(await Bun.file(join(migrations, "meta", "_journal.json")).json());
  const initial = journal.entries.slice(0, count);
  mkdirSync(join(path, "meta"));
  await Bun.write(
    join(path, "meta", "_journal.json"),
    JSON.stringify({ ...journal, entries: initial }),
  );
  for (const { tag } of initial) {
    copyFileSync(join(migrations, `${tag}.sql`), join(path, `${tag}.sql`));
  }
}

test.each([1, 2, 3, 4])(
  "upgrading a milestone %i database preserves works, events and revocable tokens",
  async (milestone) => {
    const path = mkdtempSync(join(tmpdir(), "cyclades-legacy-"));
    const filename = join(path, "delos.sqlite");
    const oldTokens = sqliteTable("tokens", {
      hash: text().primaryKey(),
      role: text().notNull(),
      name: text().notNull(),
    });
    const oldMachines = sqliteTable("machines", {
      id: text().primaryKey(),
      name: text().notNull(),
      capabilities: text({ mode: "json" }).notNull(),
      repos: text({ mode: "json" }).notNull(),
    });
    const oldWork = sqliteTable("works", {
      id: text().primaryKey(),
      machineId: text("machine_id").notNull(),
      repo: text().notNull(),
      agent: text().notNull(),
      state: text().notNull(),
      ...(milestone >= 2
        ? { origin: text({ mode: "json" }).$type<WorkOrigin>() }
        : {}),
      ...(milestone >= 3 ? { model: text(), effort: text() } : {}),
    });
    try {
      await copyMigrationsThrough(path, milestone);
      const machineId = MachineIdSchema.parse(crypto.randomUUID());
      const workId = WorkIdSchema.parse(crypto.randomUUID());
      const work = {
        id: workId,
        machineId,
        repo: "demo",
        agent: "claude",
        state: "completed",
      } as const;
      const origin = { role: "cli", name: "Operator One" } as const;
      const options = { model: "claude-legacy", effort: "high" } as const;
      const identity = {
        channel: "telegram",
        bot: "work",
        account: TelegramAccountSchema.parse("991"),
      } as const;
      const event = {
        type: "completed",
        workId,
        summary: "Done",
        output: {},
      } as const;
      {
        using sqlite = new Database(filename);
        const database = drizzle(sqlite);
        migrate(database, { migrationsFolder: path });
        database
          .insert(oldTokens)
          .values([
            { hash: "legacy-cli", ...origin },
            { hash: "legacy-motu", role: "motu", name: "desk" },
          ])
          .run();
        database
          .insert(oldMachines)
          .values({
            id: machineId,
            name: "desk",
            capabilities: {},
            repos: ["demo"],
          })
          .run();
        database
          .insert(oldWork)
          .values({
            ...work,
            ...(milestone >= 2 ? { origin } : {}),
            ...(milestone >= 3 ? options : {}),
          })
          .run();
        database.insert(events).values({ workId, motuSeq: 1, event }).run();
        if (milestone >= 2)
          database
            .insert(identityBindings)
            .values({ ...identity, createdAt: 0 })
            .run();
      }
      const upgradedAfter = Date.now();
      using store = openStore(filename);
      expect(store.machine(machineId)?.repoFeatures).toEqual({});
      const summaries = store.listTokens();
      expect(summaries).toHaveLength(2);
      const cli = TokenSummarySchema.parse(
        summaries.find(({ role }) => role === "cli"),
      );
      const motu = TokenSummarySchema.parse(
        summaries.find(({ role }) => role === "motu"),
      );
      expect(cli.id).not.toBe(motu.id);
      expect(cli.name).toBe(`legacy-${cli.id}`);
      expect(motu.name).toBe("desk");
      expect(Date.parse(cli.createdAt)).toBeGreaterThanOrEqual(upgradedAfter);
      expect(cli.createdAt).toBe(motu.createdAt);
      expect(store.token("legacy-cli")).toEqual({ id: cli.id, ...origin });
      expect(store.token("legacy-motu")).toEqual({
        id: motu.id,
        role: "motu",
        name: "desk",
      });
      using reopened = openStore(filename);
      expect(reopened.listTokens()).toEqual(summaries);
      expect(reopened.revokeToken(cli.id)).toBe(true);
      expect(reopened.revokeToken(cli.id)).toBe(false);
      expect(store.token("legacy-cli")).toBeUndefined();
      expect(store.listTokens()).toEqual([motu]);
      expect(store.work(workId)).toEqual({
        ...work,
        origin: milestone >= 2 ? origin : null,
        ...(milestone >= 3 ? options : { model: null, effort: null }),
      });
      expect(store.events(undefined, 0)).toEqual([{ seq: 1, event }]);
      expect(store.events(undefined, 0, origin)).toEqual(
        milestone >= 2 ? [{ seq: 1, event }] : [],
      );
      expect(store.listBindings()).toEqual(
        milestone >= 2
          ? [{ ...identity, createdAt: new Date(0).toISOString() }]
          : [],
      );
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  },
);

test("merge storage authorizes the reporting machine and preserves only undelivered results for replay", () => {
  using store = openStore(":memory:");
  const machineId = MachineIdSchema.parse(crypto.randomUUID());
  const otherMachine = MachineIdSchema.parse(crypto.randomUUID());
  store.register({
    id: machineId,
    name: "desk",
    capabilities: {},
    repos: [],
    repoFeatures: {},
    online: false,
  });
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const origin = { role: "telegram", name: "work-bot" } as const;
  store.createWork({
    id: workId,
    machineId,
    repo: "demo",
    agent: "claude",
    model: null,
    effort: null,
    origin,
    state: "completed",
  });
  const attempt = {
    mergeId: MergeIdSchema.parse(crypto.randomUUID()),
    workId,
    commit: "a".repeat(40),
    state: "requested",
  } as const;
  expect(store.requestMerge(attempt, 1)).toBe(true);
  expect(store.pendingMergeUpdates(workId, origin)).toEqual([]);
  expect(
    store.requestMerge(
      { ...attempt, mergeId: MergeIdSchema.parse(crypto.randomUUID()) },
      2,
    ),
  ).toBe(false);
  expect(
    store.finishMerge(attempt.mergeId, otherMachine, "merged", 3),
  ).toBeUndefined();
  expect(store.interruptMerges(4, otherMachine)).toEqual([]);
  const failed = {
    ...attempt,
    state: "failed",
    reason: "interrupted",
  } as const;
  expect(store.interruptMerges(5, machineId)).toEqual([failed]);
  expect(
    store.finishMerge(attempt.mergeId, machineId, "merged", 6),
  ).toBeUndefined();
  expect(
    store.pendingMergeUpdates(workId, { ...origin, name: "other-bot" }),
  ).toEqual([]);
  expect(store.pendingMergeUpdates(workId, origin)).toEqual([
    { update: failed, origin },
  ]);
  store.notifyMerge(attempt.mergeId, 7);
  expect(store.pendingMergeUpdates(workId, origin)).toEqual([]);
  const retry = {
    ...attempt,
    mergeId: MergeIdSchema.parse(crypto.randomUUID()),
  };
  expect(store.requestMerge(retry, 8)).toBe(true);
  expect(store.finishMerge(retry.mergeId, machineId, "merged", 9)).toEqual({
    ...retry,
    state: "merged",
  });
  expect(store.hasActiveMerge(workId)).toBe(true);
});

test("upgrading a pre-fast database defaults chat settings to false and preserves chat data", async () => {
  const path = mkdtempSync(join(tmpdir(), "cyclades-legacy-chat-"));
  const filename = join(path, "delos.sqlite");
  const oldGroups = sqliteTable("telegram_groups", {
    channel: text().notNull(),
    bot: text().notNull(),
    chatId: text("chat_id").notNull(),
    title: text(),
    trigger: text().notNull(),
    defaultAgent: text("default_agent").notNull(),
    defaultModel: text("default_model"),
    defaultEffort: text("default_effort"),
    machine: text(),
  });
  const oldSessions = sqliteTable("chat_sessions", {
    id: text().primaryKey(),
    channel: text().notNull(),
    bot: text().notNull(),
    chatId: text("chat_id").notNull(),
    kind: text().notNull(),
    agent: text().notNull(),
    model: text(),
    effort: text(),
    machine: text(),
    machineId: text("machine_id"),
    mode: text().notNull(),
    active: integer({ mode: "boolean" }).notNull(),
    updatedAt: text("updated_at").notNull(),
  });
  const groupKey = {
    channel: "telegram",
    bot: "work",
    chatId: TelegramChatIdSchema.parse("-63"),
  } as const;
  const scope = ChatScopeSchema.parse({ ...groupKey, kind: "group" });
  const group = {
    ...groupKey,
    title: "Team chat",
    trigger: "mention",
    defaultAgent: "codex",
    defaultModel: "vendor/model",
    defaultEffort: "high",
    machine: "desk",
  } as const;
  const session = {
    id: SessionIdSchema.parse(crypto.randomUUID()),
    agent: "codex",
    model: group.defaultModel,
    effort: group.defaultEffort,
    machineId: null,
    mode: "chat",
    active: true,
    updatedAt: new Date(0).toISOString(),
  } as const;
  const trace: ChatTrace = {
    agent: session.agent,
    mode: "chat",
    durationMs: 7,
    calls: [],
  };
  const reply = {
    id: ChatMessageIdSchema.parse(crypto.randomUUID()),
    sessionId: session.id,
    role: "assistant",
    text: "Hi",
    agent: session.agent,
    createdAt: session.updatedAt,
    trace,
  } as const;
  try {
    await copyMigrationsThrough(path, 6);
    {
      using sqlite = new Database(filename);
      const database = drizzle(sqlite);
      migrate(database, { migrationsFolder: path });
      database.insert(oldGroups).values(group).run();
      database
        .insert(oldSessions)
        .values({ ...session, ...scope, machine: "desk" })
        .run();
      database.insert(chatMessages).values(reply).run();
    }
    using store = openStore(filename);
    expect(store.group(scope)).toEqual({
      ...group,
      defaultFast: false,
      webSearch: false,
    });
    expect(store.activeChatSession(scope)).toEqual({
      ...session,
      scope,
      fast: false,
    });
    expect(store.chatMachine(session.id)).toBe("desk");
    expect(store.listChatMessages(session.id, 1)).toEqual([reply]);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("chat storage archives sessions and keeps history and undelivered results in order", () => {
  using store = openStore(":memory:");
  const scope = ChatScopeSchema.parse({
    channel: "telegram",
    bot: "work",
    chatId: "-912",
    kind: "group",
  });
  const group = {
    channel: scope.channel,
    bot: scope.bot,
    chatId: scope.chatId,
    title: null,
    trigger: "mention",
    defaultAgent: "codex",
    defaultModel: null,
    defaultEffort: null,
    defaultFast: false,
    machine: null,
    webSearch: false,
  } as const;
  expect(store.upsertGroup(group)).toEqual(group);
  const updated = {
    ...group,
    trigger: "always",
    defaultFast: true,
    webSearch: true,
  } as const;
  expect(store.upsertGroup(updated)).toEqual(updated);
  expect(store.listGroups("telegram", "work")).toEqual([updated]);
  expect(store.listGroups("telegram", "foreign")).toEqual([]);

  const session = {
    id: SessionIdSchema.parse(crypto.randomUUID()),
    scope,
    agent: "codex",
    model: null,
    effort: null,
    fast: true,
    machineId: null,
    mode: "chat",
    active: true,
    updatedAt: new Date().toISOString(),
  } as const;
  store.createChatSession(session, null);
  const turnId = ChatTurnIdSchema.parse(crypto.randomUUID());
  const message = {
    id: ChatMessageIdSchema.parse(crypto.randomUUID()),
    sessionId: session.id,
    role: "user",
    speaker: "Ada",
    text: "hello",
    agent: "codex",
    createdAt: session.updatedAt,
  } as const;
  store.appendChatMessage(message, {
    turnId,
    actorAccount: TelegramAccountSchema.parse("97"),
  });
  expect(store.pendingChatTurns()).toEqual([
    { turnId, sessionId: session.id, scope },
  ]);
  const reply = {
    ...message,
    id: ChatMessageIdSchema.parse(crypto.randomUUID()),
    role: "assistant",
    speaker: undefined,
    text: "hi",
  } as const;
  const notification = {
    sessionId: session.id,
    turnId,
    scope,
    text: reply.text,
  };
  store.transaction(() => {
    store.appendChatMessage(reply);
    store.finishChatTurn(notification);
  });
  expect(store.pendingChatTurns()).toEqual([]);
  expect(store.listChatMessages(session.id, 2)).toEqual([message, reply]);
  expect(store.listChatMessages(session.id, 1)).toEqual([reply]);
  expect(store.chatNotifications("foreign")).toEqual([]);
  expect(store.chatNotifications("work")).toEqual([notification]);
  store.deliverChatNotification(turnId);
  expect(store.chatNotifications("work")).toEqual([]);
  expect(store.activeChatSession(scope)).toEqual(session);
  store.updateChatSession({ ...session, fast: false }, null);
  expect(store.activeChatSession(scope)?.fast).toBe(false);
  store.deactivateChatSession(session.id, session.updatedAt);
  const replacement = {
    ...session,
    id: SessionIdSchema.parse(crypto.randomUUID()),
  };
  store.createChatSession(replacement, "desk");
  expect(store.chatMachine(replacement.id)).toBe("desk");
  expect(store.activeChatSession(scope)).toEqual(replacement);
  expect(store.chatSession(session.id)?.active).toBe(false);
  expect(store.listChatMessages(replacement.id, 2)).toEqual([]);
  expect(store.removeGroup(scope)).toBe(true);
  expect(store.group(scope)).toBeUndefined();
});

test.each(["failed", "stopped"] as const)(
  "a work becoming %s closes unresolved approvals",
  (state) => {
    using store = openStore(":memory:");
    const machineId = MachineIdSchema.parse(crypto.randomUUID());
    store.register({
      id: machineId,
      name: "desk",
      capabilities: {},
      repos: ["demo"],
      repoFeatures: {},
      online: true,
    });
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    store.createWork({
      id: workId,
      machineId,
      agent: "codex",
      repo: "demo",
      state: "running",
      origin: null,
      model: null,
      effort: null,
    });
    const approvalId = ApprovalIdSchema.parse(crypto.randomUUID());
    const question = { id: approvalId, kind: "approval" } as const;
    store.record(
      {
        type: "needsApproval",
        workId,
        approvalId,
        reason: "Fixture approval",
        pausable: false,
        action: { kind: "network" },
      },
      "awaitingApproval",
    );
    expect(store.questionState(workId, question)).toBe("pending");
    store.record(
      state === "failed"
        ? { type: "failed", workId, reason: "interrupted" }
        : { type: "stopped", workId },
      state,
    );
    expect(store.work(workId)?.state).toBe(state);
    expect(store.questionState(workId, question)).toBe("closed");
    expect(store.answer(workId, question, "pending", "running")).toBe(false);
  },
);
