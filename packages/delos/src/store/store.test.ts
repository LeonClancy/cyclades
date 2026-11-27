import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DecisionIdSchema,
  MachineIdSchema,
  type Work,
  WorkIdSchema,
} from "@cyclades/contract";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { events, machines, tokens } from "./schema";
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
    origin: null,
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

test("upgrading a milestone 1 database preserves works and events without an origin", async () => {
  const path = mkdtempSync(join(tmpdir(), "cyclades-m1-"));
  const filename = join(path, "delos.sqlite");
  const oldWork = sqliteTable("works", {
    id: text().primaryKey(),
    machineId: text("machine_id").notNull(),
    repo: text().notNull(),
    agent: text().notNull(),
    state: text().notNull(),
  });
  try {
    const migrations = join(import.meta.dir, "migrations");
    const journal = z
      .looseObject({
        entries: z
          .tuple([z.looseObject({ tag: z.literal("0000_nappy_salo") })])
          .rest(z.unknown()),
      })
      .parse(await Bun.file(join(migrations, "meta", "_journal.json")).json());
    const [initial] = journal.entries;
    mkdirSync(join(path, "meta"));
    await Bun.write(
      join(path, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: [initial] }),
    );
    copyFileSync(
      join(migrations, `${initial.tag}.sql`),
      join(path, `${initial.tag}.sql`),
    );
    const machineId = MachineIdSchema.parse(crypto.randomUUID());
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    const work = {
      id: workId,
      machineId,
      repo: "demo",
      agent: "claude",
      state: "completed",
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
        .insert(tokens)
        .values({ hash: "m1-fixture", role: "cli", name: "operator" })
        .run();
      database
        .insert(machines)
        .values({
          id: machineId,
          name: "desk",
          capabilities: {},
          repos: ["demo"],
        })
        .run();
      database.insert(oldWork).values(work).run();
      database.insert(events).values({ workId, motuSeq: 1, event }).run();
    }
    using store = openStore(filename);
    expect(store.token("m1-fixture")).toEqual({
      role: "cli",
      name: "operator",
    });
    expect(store.work(workId)).toEqual({ ...work, origin: null });
    expect(store.events(undefined, 0)).toEqual([{ seq: 1, event }]);
    expect(
      store.events(undefined, 0, { role: "cli", name: "operator" }),
    ).toEqual([]);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});
