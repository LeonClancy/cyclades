import { Database } from "bun:sqlite";
import { isAbsolute, join } from "node:path";
import {
  type Actor,
  type ApprovalId,
  type DecisionId,
  type EventRecord,
  EventRecordSchema,
  isTerminal,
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
  type WorkOrigin,
  WorkSchema,
  type WorkState,
} from "@cyclades/contract";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import {
  events,
  identityBindings,
  machines,
  pairingCodes,
  questions,
  tokens,
  works,
} from "./schema";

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
    createPairing(hash: string, bot: string, expiresAt: number) {
      database.insert(pairingCodes).values({ hash, bot, expiresAt }).run();
    },
    pairingCode(hash: string) {
      return database
        .select({
          bot: pairingCodes.bot,
          expiresAt: pairingCodes.expiresAt,
          used: pairingCodes.used,
        })
        .from(pairingCodes)
        .where(eq(pairingCodes.hash, hash))
        .get();
    },
    redeemPairing(hash: string, bot: string, actor: Actor, now: number) {
      return database.transaction((transaction) => {
        const consumed = transaction
          .update(pairingCodes)
          .set({ used: true })
          .where(and(eq(pairingCodes.hash, hash), eq(pairingCodes.used, false)))
          .returning({ hash: pairingCodes.hash })
          .get();
        if (consumed === undefined) return false;
        transaction
          .insert(identityBindings)
          .values({ ...actor, bot, createdAt: now })
          .onConflictDoNothing()
          .run();
        return true;
      });
    },
    hasBinding(bot: string, { channel, account }: Actor) {
      return (
        database
          .select({ account: identityBindings.account })
          .from(identityBindings)
          .where(
            and(
              eq(identityBindings.channel, channel),
              eq(identityBindings.bot, bot),
              eq(identityBindings.account, account),
            ),
          )
          .get() !== undefined
      );
    },
    revokePairing(
      channel: Actor["channel"],
      bot: string,
      account: Actor["account"] | undefined,
    ) {
      database.transaction((transaction) => {
        // Pairing codes are exclusively for the Telegram channel.
        transaction
          .delete(pairingCodes)
          .where(and(eq(pairingCodes.bot, bot), eq(pairingCodes.used, false)))
          .run();
        transaction
          .delete(identityBindings)
          .where(
            and(
              eq(identityBindings.channel, channel),
              eq(identityBindings.bot, bot),
              account === undefined
                ? undefined
                : eq(identityBindings.account, account),
            ),
          )
          .run();
      });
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
    events(
      workId: WorkId | undefined,
      afterSeq: number,
      origin?: WorkOrigin,
    ): EventRecord[] {
      return database
        .select({ seq: events.seq, event: events.event })
        .from(events)
        .innerJoin(works, eq(works.id, events.workId))
        .where(
          and(
            gt(events.seq, afterSeq),
            workId === undefined ? undefined : eq(events.workId, workId),
            origin === undefined ? undefined : eq(works.origin, origin),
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
        if (isTerminal(state)) {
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
