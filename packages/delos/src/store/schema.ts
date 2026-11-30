import type {
  ChatNotification,
  ChatTrace,
  DeploymentOrigin,
  DeploymentPreview,
  DeployUpdate,
  Machine,
  MergeUpdate,
  WorkOrigin,
} from "@cyclades/contract";
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const tokens = sqliteTable("tokens", {
  hash: text().primaryKey(),
  id: text().unique(),
  role: text().notNull(),
  name: text().notNull(),
  createdAt: integer("created_at").notNull().default(0),
});

export const machines = sqliteTable("machines", {
  id: text().primaryKey(),
  name: text().notNull().unique(),
  capabilities: text({ mode: "json" }).notNull(),
  repos: text({ mode: "json" }).notNull(),
  repoFeatures: text("repo_features", { mode: "json" })
    .$type<Machine["repoFeatures"]>()
    .notNull()
    .default({}),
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

export const merges = sqliteTable(
  "merges",
  {
    id: text().primaryKey(),
    workId: text("work_id")
      .notNull()
      .references(() => works.id),
    commit: text().notNull(),
    state: text().$type<MergeUpdate["state"]>().notNull(),
    reason: text().$type<Extract<MergeUpdate, { state: "failed" }>["reason"]>(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    notifiedAt: integer("notified_at"),
  },
  (table) => [
    uniqueIndex("merges_active_work")
      .on(table.workId)
      .where(sql`${table.state} in ('requested', 'merged')`),
  ],
);

export const deployments = sqliteTable(
  "deployments",
  {
    id: text().primaryKey(),
    machineId: text("machine_id")
      .notNull()
      .references(() => machines.id),
    repo: text().notNull(),
    state: text().$type<DeployUpdate["state"]>().notNull(),
    preview: text({ mode: "json" }).$type<DeploymentPreview>(),
    step: text(),
    origin: text({ mode: "json" }).$type<DeploymentOrigin>().notNull(),
    updatedAt: integer("updated_at").notNull(),
    notifiedAt: integer("notified_at"),
  },
  (table) => [
    uniqueIndex("deployments_active_machine")
      .on(table.machineId)
      .where(sql`${table.state} in ('preparing', 'ready', 'deploying')`),
  ],
);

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

export const telegramGroups = sqliteTable(
  "telegram_groups",
  {
    channel: text().notNull(),
    bot: text().notNull(),
    chatId: text("chat_id").notNull(),
    title: text(),
    trigger: text().notNull(),
    defaultAgent: text("default_agent").notNull(),
    defaultModel: text("default_model"),
    defaultEffort: text("default_effort"),
    defaultFast: integer("default_fast", { mode: "boolean" })
      .default(sql`0`)
      .notNull(),
    machine: text(),
    webSearch: integer("web_search", { mode: "boolean" })
      .default(sql`0`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.channel, table.bot, table.chatId] }),
  ],
);

export const chatSessions = sqliteTable(
  "chat_sessions",
  {
    id: text().primaryKey(),
    channel: text().notNull(),
    bot: text().notNull(),
    chatId: text("chat_id").notNull(),
    kind: text().notNull(),
    agent: text().notNull(),
    model: text(),
    effort: text(),
    fast: integer({ mode: "boolean" }).default(sql`0`).notNull(),
    machine: text(),
    machineId: text("machine_id").references(() => machines.id),
    mode: text().notNull(),
    active: integer({ mode: "boolean" }).notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    // A scope can retain multiple archived sessions and only one active session.
    uniqueIndex("chat_sessions_active_scope")
      .on(table.channel, table.bot, table.chatId, table.kind)
      .where(sql`${table.active} = 1`),
  ],
);

export const chatMessages = sqliteTable(
  "chat_messages",
  {
    sequence: integer().primaryKey({ autoIncrement: true }),
    id: text().notNull().unique(),
    sessionId: text("session_id")
      .notNull()
      .references(() => chatSessions.id),
    role: text().notNull(),
    speaker: text(),
    actorAccount: text("actor_account"),
    text: text().notNull(),
    agent: text().notNull(),
    createdAt: text("created_at").notNull(),
    turnId: text("turn_id").unique(),
    pending: integer({ mode: "boolean" }).notNull().default(false),
    notification: text({ mode: "json" }).$type<ChatNotification>(),
    failed: integer({ mode: "boolean" }),
    trace: text({ mode: "json" }).$type<ChatTrace>(),
  },
  (table) => [
    index("chat_messages_session_sequence").on(table.sessionId, table.sequence),
  ],
);
