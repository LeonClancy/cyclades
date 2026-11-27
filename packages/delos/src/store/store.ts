import { Database } from "bun:sqlite";
import { isAbsolute, join } from "node:path";
import {
  type ApprovalId,
  type DecisionId,
  type EventRecord,
  EventRecordSchema,
  type Machine,
  type MachineId,
  MachineSchema,
  type PublishedEvent,
  type QuestionState,
  QuestionStateSchema,
  type Role,
  RoleSchema,
  type Work,
  type WorkId,
  WorkSchema,
  type WorkState,
} from "@cyclades/contract";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { events, machines, questions, tokens, works } from "./schema";

type Question =
  | { id: DecisionId; kind: "decision" }
  | { id: ApprovalId; kind: "approval" };

export function openStore(path: string) {
  if (path !== ":memory:" && !isAbsolute(path)) {
    throw new Error("SQLite path must be absolute");
  }
  const sqlite = new Database(path, { strict: true });
  const database = drizzle(sqlite);
  try {
    // SQLite connection settings require PRAGMA statements.
    database.run(sql`PRAGMA foreign_keys = ON`);
    if (path !== ":memory:") {
      database.run(sql`PRAGMA journal_mode = WAL`);
      database.run(sql`PRAGMA busy_timeout = 5000`);
    }
    migrate(database, {
      migrationsFolder: join(import.meta.dir, "migrations"),
    });
  } catch (cause) {
    sqlite.close();
    throw new Error("Unable to initialize delos storage", { cause });
  }

  return {
    [Symbol.dispose]() {
      sqlite.close();
    },
    token(hash: string) {
      const token = database
        .select()
        .from(tokens)
        .where(eq(tokens.hash, hash))
        .get();
      return token && { role: RoleSchema.parse(token.role), name: token.name };
    },
    issueToken(hash: string, role: Role, name: string) {
      database.insert(tokens).values({ hash, role, name }).run();
    },
    register(machine: Machine): Machine {
      const { id, name, capabilities, repos } = machine;
      const row = database
        .insert(machines)
        .values({ id, name, capabilities, repos })
        .onConflictDoUpdate({
          target: machines.name,
          set: { capabilities, repos },
        })
        .returning()
        .get();
      return MachineSchema.parse({ ...row, online: machine.online });
    },
    machines(): Machine[] {
      return database
        .select()
        .from(machines)
        .orderBy(asc(machines.name))
        .all()
        .map((row) => MachineSchema.parse({ ...row, online: false }));
    },
    works(machineId?: MachineId): Work[] {
      return database
        .select()
        .from(works)
        .where(
          machineId === undefined ? undefined : eq(works.machineId, machineId),
        )
        .orderBy(asc(works.id))
        .all()
        .map((row) => WorkSchema.parse(row));
    },
    work(id: WorkId): Work | undefined {
      const row = database.select().from(works).where(eq(works.id, id)).get();
      return row && WorkSchema.parse(row);
    },
    createWork(work: Work) {
      database.insert(works).values(work).run();
    },
    setState(id: WorkId, state: WorkState) {
      database.update(works).set({ state }).where(eq(works.id, id)).run();
    },
    events(workId: WorkId | undefined, afterSeq: number): EventRecord[] {
      return database
        .select({ seq: events.seq, event: events.event })
        .from(events)
        .where(
          and(
            gt(events.seq, afterSeq),
            workId === undefined ? undefined : eq(events.workId, workId),
          ),
        )
        .orderBy(asc(events.seq))
        .all()
        .map((row) => EventRecordSchema.parse(row));
    },
    latestMotuSeq(workId: WorkId): number {
      const row = database
        .select({ motuSeq: events.motuSeq })
        .from(events)
        .where(eq(events.workId, workId))
        .orderBy(desc(events.motuSeq))
        .get();
      return row?.motuSeq ?? 0;
    },
    record(
      event: PublishedEvent,
      state: WorkState,
      motuSeq?: number,
    ): EventRecord | undefined {
      return database.transaction((transaction) => {
        const { workId } = event;
        const row = transaction
          .insert(events)
          .values({ workId, event, motuSeq: motuSeq ?? null })
          .onConflictDoNothing({ target: [events.workId, events.motuSeq] })
          .returning()
          .get();
        if (row === undefined) return undefined;
        transaction
          .update(works)
          .set({ state })
          .where(eq(works.id, workId))
          .run();
        if (event.type === "needsDecision" || event.type === "needsApproval") {
          const question =
            event.type === "needsDecision"
              ? { id: event.decisionId, kind: "decision" }
              : { id: event.approvalId, kind: "approval" };
          transaction
            .insert(questions)
            .values({ ...question, workId, state: "pending" })
            .run();
        }
        if (event.type === "approvalExpired") {
          transaction
            .update(questions)
            .set({ state: "expired" })
            .where(
              and(
                eq(questions.id, event.approvalId),
                eq(questions.workId, workId),
                eq(questions.state, "pending"),
              ),
            )
            .run();
        }
        if (
          event.type === "completed" ||
          event.type === "failed" ||
          event.type === "stopped"
        ) {
          transaction
            .update(questions)
            .set({ state: "closed" })
            .where(
              and(
                eq(questions.workId, workId),
                inArray(questions.state, ["pending", "expired"]),
              ),
            )
            .run();
        }
        return EventRecordSchema.parse({ seq: row.seq, event: row.event });
      });
    },
    questionState(
      workId: WorkId,
      question: Question,
    ): QuestionState | undefined {
      const row = database
        .select({ state: questions.state })
        .from(questions)
        .where(
          and(
            eq(questions.workId, workId),
            eq(questions.id, question.id),
            eq(questions.kind, question.kind),
          ),
        )
        .get();
      return row && QuestionStateSchema.parse(row.state);
    },
    answer(
      workId: WorkId,
      question: Question,
      previous: "pending" | "expired",
      state: WorkState,
    ): boolean {
      return database.transaction((transaction) => {
        const updated = transaction
          .update(questions)
          .set({ state: "answered" })
          .where(
            and(
              eq(questions.workId, workId),
              eq(questions.id, question.id),
              eq(questions.kind, question.kind),
              eq(questions.state, previous),
            ),
          )
          .returning({ id: questions.id })
          .get();
        if (updated === undefined) return false;
        transaction
          .update(works)
          .set({ state })
          .where(eq(works.id, workId))
          .run();
        return true;
      });
    },
  };
}
