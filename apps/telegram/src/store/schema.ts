import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const accounts = sqliteTable("accounts", {
  account: text().primaryKey(),
  afterSeq: integer("after_seq").notNull().default(0),
});

export const questions = sqliteTable(
  "questions",
  {
    account: text()
      .notNull()
      .references(() => accounts.account, { onDelete: "cascade" }),
    messageId: integer("message_id").notNull(),
    workId: text("work_id").notNull(),
    kind: text().notNull(),
    questionId: text("question_id").notNull(),
    options: text({ mode: "json" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.account, table.messageId] })],
);

export const polling = sqliteTable("polling", {
  id: integer().primaryKey(),
  offset: integer().notNull(),
});

export const deploymentButtons = sqliteTable(
  "deployment_buttons",
  {
    account: text()
      .notNull()
      .references(() => accounts.account, { onDelete: "cascade" }),
    deploymentId: text("deployment_id").notNull(),
    messageId: integer("message_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.account, table.deploymentId] })],
);
