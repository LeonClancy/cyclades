import type { WorkOrigin } from "@cyclades/contract";
import {
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const tokens = sqliteTable("tokens", {
  hash: text().primaryKey(),
  role: text().notNull(),
  name: text().notNull(),
});

export const machines = sqliteTable("machines", {
  id: text().primaryKey(),
  name: text().notNull().unique(),
  capabilities: text({ mode: "json" }).notNull(),
  repos: text({ mode: "json" }).notNull(),
});

export const works = sqliteTable("works", {
  id: text().primaryKey(),
  machineId: text("machine_id")
    .notNull()
    .references(() => machines.id),
  repo: text().notNull(),
  agent: text().notNull(),
  model: text(),
  effort: text(),
  state: text().notNull(),
  origin: text({ mode: "json" }).$type<WorkOrigin>(),
});

export const pairingCodes = sqliteTable("pairing_codes", {
  hash: text().primaryKey(),
  bot: text().notNull(),
  expiresAt: integer("expires_at").notNull(),
  used: integer({ mode: "boolean" }).notNull().default(false),
});

export const identityBindings = sqliteTable(
  "identity_bindings",
  {
    channel: text().notNull(),
    bot: text().notNull(),
    account: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("identity_bindings_channel_bot_account").on(
      table.channel,
      table.bot,
      table.account,
    ),
  ],
);

export const events = sqliteTable(
  "events",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    workId: text("work_id")
      .notNull()
      .references(() => works.id),
    motuSeq: integer("motu_seq"),
    event: text({ mode: "json" }).notNull(),
  },
  (table) => [
    uniqueIndex("events_work_motu_seq").on(table.workId, table.motuSeq),
  ],
);

export const questions = sqliteTable("questions", {
  id: text().primaryKey(),
  workId: text("work_id")
    .notNull()
    .references(() => works.id),
  kind: text().notNull(),
  state: text().notNull(),
});
