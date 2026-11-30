import { Database } from "bun:sqlite";
import { isAbsolute, join } from "node:path";
import {
  ApprovalIdSchema,
  DecisionIdSchema,
  type DeploymentId,
  DeploymentIdSchema,
  OidSchema,
  type PublishedEvent,
  type TelegramAccount,
  TelegramAccountSchema,
  type WorkId,
  WorkIdSchema,
} from "@cyclades/contract";
import { and, eq, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { z } from "zod";
import { accounts, deploymentButtons, polling, questions } from "./schema";

type QuestionEvent = Extract<
  PublishedEvent,
  { type: "needsDecision" | "needsApproval" }
>;
type ButtonTarget =
  | QuestionEvent
  | { type: "merge"; workId: WorkId; commit: string };
const QuestionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("merge"),
    workId: WorkIdSchema,
    questionId: OidSchema,
    options: z.tuple([]),
  }),
  z.object({
    kind: z.literal("needsDecision"),
    workId: WorkIdSchema,
    questionId: DecisionIdSchema,
    options: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("needsApproval"),
    workId: WorkIdSchema,
    questionId: ApprovalIdSchema,
    options: z.tuple([]),
  }),
]);

function questionRow(
  account: TelegramAccount,
  messageId: number,
  event: ButtonTarget,
) {
  return {
    account,
    messageId,
    workId: event.workId,
    kind: event.type,
    questionId:
      event.type === "merge"
        ? event.commit
        : event.type === "needsDecision"
          ? event.decisionId
          : event.approvalId,
    options: event.type === "needsDecision" ? (event.options ?? []) : [],
  };
}

export function openTelegramStore(path: string) {
  if (path !== ":memory:" && !isAbsolute(path))
    throw new Error("Telegram SQLite path must be absolute.");
  const sqlite = new Database(path, { strict: true });
  const database = drizzle(sqlite);
  try {
    // SQLite connection settings require PRAGMA statements.
    database.run(sql`PRAGMA journal_mode = WAL`);
    database.run(sql`PRAGMA busy_timeout = 5000`);
    database.run(sql`PRAGMA foreign_keys = ON`);
    migrate(database, {
      migrationsFolder: join(import.meta.dir, "migrations"),
    });
  } catch (cause) {
    sqlite.close();
    throw new Error("Unable to initialize Telegram storage.", { cause });
  }
  return {
    [Symbol.dispose]() {
      sqlite.close();
    },
    accounts() {
      return database
        .select()
        .from(accounts)
        .all()
        .map(({ account }) => TelegramAccountSchema.parse(account));
    },
    addAccount(account: TelegramAccount) {
      database.insert(accounts).values({ account }).onConflictDoNothing().run();
    },
    forgetAccount(account: TelegramAccount) {
      database.delete(accounts).where(eq(accounts.account, account)).run();
    },
    cursor(account: TelegramAccount) {
      return database
        .select({ seq: accounts.afterSeq })
        .from(accounts)
        .where(eq(accounts.account, account))
        .get()?.seq;
    },
    delivered(
      account: TelegramAccount,
      seq: number,
      question?: { messageId: number; event: ButtonTarget },
    ) {
      database.transaction((transaction) => {
        const advanced = transaction
          .update(accounts)
          .set({ afterSeq: seq })
          .where(and(eq(accounts.account, account), lt(accounts.afterSeq, seq)))
          .returning({ account: accounts.account })
          .get();
        if (advanced !== undefined && question !== undefined) {
          transaction
            .insert(questions)
            .values(questionRow(account, question.messageId, question.event))
            .run();
        }
      });
    },
    rememberQuestion(
      account: TelegramAccount,
      messageId: number,
      event: QuestionEvent,
    ) {
      database
        .insert(questions)
        .values(questionRow(account, messageId, event))
        .run();
    },
    question(account: TelegramAccount, messageId: number) {
      const row = database
        .select()
        .from(questions)
        .where(
          and(
            eq(questions.account, account),
            eq(questions.messageId, messageId),
          ),
        )
        .get();
      return row === undefined ? undefined : QuestionSchema.parse(row);
    },
    mergeButtonMessages(
      account: TelegramAccount,
      workId: WorkId,
      commit: string,
    ): number[] {
      return database
        .select({ messageId: questions.messageId })
        .from(questions)
        .where(
          and(
            eq(questions.account, account),
            eq(questions.workId, workId),
            eq(questions.kind, "merge"),
            eq(questions.questionId, commit),
          ),
        )
        .all()
        .map(({ messageId }) => messageId);
    },
    rememberDeploymentButton(
      account: TelegramAccount,
      deploymentId: DeploymentId,
      messageId: number,
    ) {
      database
        .insert(deploymentButtons)
        .values({ account, deploymentId, messageId })
        .run();
    },
    deploymentButtonMessage(
      account: TelegramAccount,
      deploymentId: DeploymentId,
    ) {
      return database
        .select({ messageId: deploymentButtons.messageId })
        .from(deploymentButtons)
        .where(
          and(
            eq(deploymentButtons.account, account),
            eq(deploymentButtons.deploymentId, deploymentId),
          ),
        )
        .get()?.messageId;
    },
    deploymentButtonTarget(account: TelegramAccount, messageId: number) {
      const row = database
        .select({ deploymentId: deploymentButtons.deploymentId })
        .from(deploymentButtons)
        .where(
          and(
            eq(deploymentButtons.account, account),
            eq(deploymentButtons.messageId, messageId),
          ),
        )
        .get();
      return row === undefined
        ? undefined
        : DeploymentIdSchema.parse(row.deploymentId);
    },
    forgetDeploymentButton(
      account: TelegramAccount,
      deploymentId: DeploymentId,
    ) {
      database
        .delete(deploymentButtons)
        .where(
          and(
            eq(deploymentButtons.account, account),
            eq(deploymentButtons.deploymentId, deploymentId),
          ),
        )
        .run();
    },
    offset() {
      return database.select().from(polling).where(eq(polling.id, 1)).get()
        ?.offset;
    },
    advanceOffset(offset: number) {
      database
        .insert(polling)
        .values({ id: 1, offset })
        .onConflictDoUpdate({
          target: polling.id,
          set: { offset },
        })
        .run();
    },
  };
}
