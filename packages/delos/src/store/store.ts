import { Database } from "bun:sqlite";
import { isAbsolute, join } from "node:path";
import {
  type Actor,
  type ApprovalId,
  type ChatMessage,
  ChatMessageSchema,
  type ChatNotification,
  ChatNotificationSchema,
  type ChatScope,
  ChatScopeSchema,
  type ChatSession,
  ChatSessionSchema,
  type ChatTurnId,
  ChatTurnIdSchema,
  type DecisionId,
  type DeploymentId,
  type DeploymentOrigin,
  DeploymentOriginSchema,
  type DeployUpdate,
  DeployUpdateSchema,
  type EventRecord,
  EventRecordSchema,
  type IdentityBinding,
  IdentityBindingSchema,
  isTerminal,
  type Machine,
  type MachineId,
  MachineNameSchema,
  MachineSchema,
  type MergeId,
  type MergeResult,
  type MergeUpdate,
  MergeUpdateSchema,
  type PublishedEvent,
  type QuestionState,
  QuestionStateSchema,
  type SessionId,
  type TelegramGroup,
  TelegramGroupSchema,
  type TokenId,
  TokenIdSchema,
  type TokenRole,
  TokenRoleSchema,
  type TokenSummary,
  TokenSummarySchema,
  type Work,
  type WorkId,
  type WorkOrigin,
  WorkSchema,
  type WorkState,
  WorkStateSchema,
} from "@cyclades/contract";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import {
  chatMessages,
  chatSessions,
  deployments,
  events,
  identityBindings,
  machines,
  merges,
  pairingCodes,
  questions,
  telegramGroups,
  tokens,
  works,
} from "./schema";

type Question =
  | { id: DecisionId; kind: "decision" }
  | { id: ApprovalId; kind: "approval" };

function bindingFromRow({
  createdAt,
  ...identity
}: typeof identityBindings.$inferSelect): IdentityBinding {
  return IdentityBindingSchema.parse({
    ...identity,
    createdAt: new Date(createdAt).toISOString(),
  });
}

function mergeFromRow({
  id,
  workId,
  commit,
  state,
  reason,
}: typeof merges.$inferSelect) {
  return MergeUpdateSchema.parse({
    mergeId: id,
    workId,
    commit,
    state,
    ...(reason === null ? {} : { reason }),
  });
}

const activeDeploymentStates = [
  "preparing",
  "ready",
  "deploying",
] satisfies DeployUpdate["state"][];

function deploymentFromRow({
  id,
  machineId,
  repo,
  state,
  preview,
  step,
  origin,
}: typeof deployments.$inferSelect) {
  return {
    update: DeployUpdateSchema.parse({
      deploymentId: id,
      machineId,
      repo,
      state,
      preview,
      step,
    }),
    origin: DeploymentOriginSchema.parse(origin),
  };
}

function groupKey({
  channel,
  bot,
  chatId,
}: Pick<TelegramGroup, "channel" | "bot" | "chatId">) {
  return and(
    eq(telegramGroups.channel, channel),
    eq(telegramGroups.bot, bot),
    eq(telegramGroups.chatId, chatId),
  );
}

function sessionFromRow({
  channel,
  bot,
  chatId,
  kind,
  machine: _machine,
  ...session
}: typeof chatSessions.$inferSelect): ChatSession {
  return ChatSessionSchema.parse({
    ...session,
    scope: { channel, bot, chatId, kind },
  });
}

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
    // Old rows have no issuance date. Stamp them once when assigning their IDs.
    database.transaction(
      (transaction) => {
        const legacy = transaction
          .select({ hash: tokens.hash })
          .from(tokens)
          .where(isNull(tokens.id))
          .all();
        const createdAt = Date.now();
        for (const { hash } of legacy) {
          transaction
            .update(tokens)
            .set({ id: crypto.randomUUID(), createdAt })
            .where(eq(tokens.hash, hash))
            .run();
        }
      },
      { behavior: "immediate" },
    );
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
        .select({ id: tokens.id, role: tokens.role, name: tokens.name })
        .from(tokens)
        .where(eq(tokens.hash, hash))
        .get();
      if (token === undefined) return undefined;
      const role = TokenRoleSchema.safeParse(token.role);
      return role.success
        ? {
            id: TokenIdSchema.parse(token.id),
            role: role.data,
            name: token.name,
          }
        : undefined;
    },
    listTokens(): TokenSummary[] {
      return database
        .select({
          id: tokens.id,
          role: tokens.role,
          name: tokens.name,
          createdAt: tokens.createdAt,
        })
        .from(tokens)
        .orderBy(desc(tokens.createdAt), asc(tokens.id))
        .all()
        .map(({ id, role, name, createdAt }) =>
          TokenSummarySchema.parse({
            id,
            role,
            // CLI allowed arbitrary display names. Keep the stored identity for existing works.
            name: MachineNameSchema.safeParse(name).data ?? `legacy-${id}`,
            createdAt: new Date(createdAt).toISOString(),
          }),
        );
    },
    issueToken(
      id: TokenId,
      hash: string,
      role: TokenRole,
      name: string,
      createdAt: number,
    ) {
      database.insert(tokens).values({ id, hash, role, name, createdAt }).run();
    },
    revokeToken(id: TokenId): boolean {
      return (
        database
          .delete(tokens)
          .where(eq(tokens.id, id))
          .returning({ id: tokens.id })
          .get() !== undefined
      );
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
    createBinding(
      identity: Omit<IdentityBinding, "createdAt">,
      now: number,
    ): IdentityBinding {
      const { channel, bot, account } = identity;
      const row =
        database
          .insert(identityBindings)
          .values({ ...identity, createdAt: now })
          .onConflictDoNothing()
          .returning()
          .get() ??
        database
          .select()
          .from(identityBindings)
          .where(
            and(
              eq(identityBindings.channel, channel),
              eq(identityBindings.bot, bot),
              eq(identityBindings.account, account),
            ),
          )
          .get();
      if (row === undefined)
        throw new Error("Unable to create identity binding");
      return bindingFromRow(row);
    },
    listBindings(): IdentityBinding[] {
      return database
        .select()
        .from(identityBindings)
        .orderBy(
          asc(identityBindings.channel),
          asc(identityBindings.bot),
          asc(identityBindings.account),
        )
        .all()
        .map(bindingFromRow);
    },
    group(
      scope: Pick<TelegramGroup, "channel" | "bot" | "chatId">,
    ): TelegramGroup | undefined {
      const row = database
        .select()
        .from(telegramGroups)
        .where(groupKey(scope))
        .get();
      return row && TelegramGroupSchema.parse(row);
    },
    upsertGroup(group: TelegramGroup): TelegramGroup {
      const { channel, bot, chatId, ...settings } = group;
      const row = database
        .insert(telegramGroups)
        .values(group)
        .onConflictDoUpdate({
          target: [
            telegramGroups.channel,
            telegramGroups.bot,
            telegramGroups.chatId,
          ],
          set: settings,
        })
        .returning()
        .get();
      return TelegramGroupSchema.parse(row);
    },
    removeGroup(
      scope: Pick<TelegramGroup, "channel" | "bot" | "chatId">,
    ): boolean {
      return (
        database
          .delete(telegramGroups)
          .where(groupKey(scope))
          .returning({ chatId: telegramGroups.chatId })
          .get() !== undefined
      );
    },
    listGroups(
      channel?: TelegramGroup["channel"],
      bot?: string,
    ): TelegramGroup[] {
      return database
        .select()
        .from(telegramGroups)
        .where(
          and(
            channel === undefined
              ? undefined
              : eq(telegramGroups.channel, channel),
            bot === undefined ? undefined : eq(telegramGroups.bot, bot),
          ),
        )
        .orderBy(asc(telegramGroups.bot), asc(telegramGroups.chatId))
        .all()
        .map((row) => TelegramGroupSchema.parse(row));
    },
    activeChatSession({
      channel,
      bot,
      chatId,
      kind,
    }: ChatScope): ChatSession | undefined {
      const row = database
        .select()
        .from(chatSessions)
        .where(
          and(
            eq(chatSessions.channel, channel),
            eq(chatSessions.bot, bot),
            eq(chatSessions.chatId, chatId),
            eq(chatSessions.kind, kind),
            eq(chatSessions.active, true),
          ),
        )
        .get();
      return row && sessionFromRow(row);
    },
    chatSession(id: SessionId): ChatSession | undefined {
      const row = database
        .select()
        .from(chatSessions)
        .where(eq(chatSessions.id, id))
        .get();
      return row && sessionFromRow(row);
    },
    chatMachine(id: SessionId): string | null {
      const row = database
        .select({ machine: chatSessions.machine })
        .from(chatSessions)
        .where(eq(chatSessions.id, id))
        .get();
      return MachineNameSchema.nullable().parse(row?.machine ?? null);
    },
    createChatSession(
      { scope, ...session }: ChatSession,
      machine: string | null,
    ) {
      database
        .insert(chatSessions)
        .values({ ...session, ...scope, machine })
        .run();
    },
    updateChatSession(
      { id, agent, model, effort, fast, machineId, updatedAt }: ChatSession,
      machine: string | null,
    ) {
      database
        .update(chatSessions)
        .set({ agent, model, effort, fast, machine, machineId, updatedAt })
        .where(eq(chatSessions.id, id))
        .run();
    },
    deactivateChatSession(id: SessionId, updatedAt: string) {
      database
        .update(chatSessions)
        .set({ active: false, updatedAt })
        .where(eq(chatSessions.id, id))
        .run();
    },
    listChatSessions(): ChatSession[] {
      return database
        .select()
        .from(chatSessions)
        .orderBy(desc(chatSessions.updatedAt), asc(chatSessions.id))
        .all()
        .map(sessionFromRow);
    },
    appendChatMessage(
      message: ChatMessage,
      turn?: { turnId: ChatTurnId; actorAccount: Actor["account"] },
    ) {
      database
        .insert(chatMessages)
        .values({
          ...message,
          failed: message.failed ?? null,
          trace: message.trace ?? null,
          ...turn,
          pending: turn !== undefined,
        })
        .run();
    },
    listChatMessages(sessionId: SessionId, limit: number): ChatMessage[] {
      const { id, role, speaker, text, agent, createdAt, failed, trace } =
        chatMessages;
      return database
        .select({
          id,
          sessionId: chatMessages.sessionId,
          role,
          speaker,
          text,
          agent,
          createdAt,
          failed,
          trace,
        })
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, sessionId))
        .orderBy(desc(chatMessages.sequence))
        .limit(limit)
        .all()
        .reverse()
        .map((row) =>
          ChatMessageSchema.parse({
            ...row,
            speaker: row.speaker ?? undefined,
            failed: row.failed ? true : undefined,
            trace: row.trace ?? undefined,
          }),
        );
    },
    pendingChatTurns() {
      return database
        .select({
          turnId: chatMessages.turnId,
          sessionId: chatMessages.sessionId,
          channel: chatSessions.channel,
          bot: chatSessions.bot,
          chatId: chatSessions.chatId,
          kind: chatSessions.kind,
        })
        .from(chatMessages)
        .innerJoin(chatSessions, eq(chatMessages.sessionId, chatSessions.id))
        .where(eq(chatMessages.pending, true))
        .all()
        .map(({ turnId, sessionId, ...scope }) => ({
          turnId: ChatTurnIdSchema.parse(turnId),
          sessionId: ChatMessageSchema.shape.sessionId.parse(sessionId),
          scope: ChatScopeSchema.parse(scope),
        }));
    },
    finishChatTurn(notification: ChatNotification) {
      database
        .update(chatMessages)
        .set({ notification, pending: false })
        .where(eq(chatMessages.turnId, notification.turnId))
        .run();
    },
    chatNotifications(bot: string): ChatNotification[] {
      return database
        .select({ notification: chatMessages.notification })
        .from(chatMessages)
        .innerJoin(chatSessions, eq(chatMessages.sessionId, chatSessions.id))
        .where(
          and(eq(chatSessions.bot, bot), isNotNull(chatMessages.notification)),
        )
        .orderBy(asc(chatMessages.sequence))
        .all()
        .map(({ notification }) => ChatNotificationSchema.parse(notification));
    },
    deliverChatNotification(turnId: ChatTurnId) {
      database
        .update(chatMessages)
        .set({ notification: null })
        .where(eq(chatMessages.turnId, turnId))
        .run();
    },
    transaction<T>(callback: () => T): T {
      return database.transaction(callback);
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
      const { id, name, capabilities, repos, repoFeatures } = machine;
      const row = database
        .insert(machines)
        .values({ id, name, capabilities, repos, repoFeatures })
        .onConflictDoUpdate({
          target: machines.name,
          set: { capabilities, repos, repoFeatures },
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
    machine(id: MachineId): Machine | undefined {
      const row = database
        .select()
        .from(machines)
        .where(eq(machines.id, id))
        .get();
      return row && MachineSchema.parse({ ...row, online: false });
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
    latestCompletion(workId: WorkId) {
      const row = database
        .select({ seq: events.seq, event: events.event })
        .from(events)
        // Drizzle does not expose the SQLite JSON path operator.
        .where(
          and(
            eq(events.workId, workId),
            eq(sql`json_extract(${events.event}, '$.type')`, "completed"),
          ),
        )
        .orderBy(desc(events.seq))
        .get();
      const event =
        row === undefined ? undefined : EventRecordSchema.parse(row).event;
      return event?.type === "completed" ? event.output : undefined;
    },
    deployment(id: DeploymentId) {
      const row = database
        .select()
        .from(deployments)
        .where(eq(deployments.id, id))
        .get();
      return row && deploymentFromRow(row);
    },
    deploying(machineId: MachineId): boolean {
      return (
        database
          .select({ id: deployments.id })
          .from(deployments)
          .where(
            and(
              eq(deployments.machineId, machineId),
              eq(deployments.state, "deploying"),
            ),
          )
          .get() !== undefined
      );
    },
    prepareDeployment(
      update: DeployUpdate,
      origin: DeploymentOrigin,
      now: number,
    ) {
      return database.transaction(
        (transaction) => {
          const active = transaction
            .select()
            .from(deployments)
            .where(
              and(
                eq(deployments.machineId, update.machineId),
                inArray(deployments.state, activeDeploymentStates),
              ),
            )
            .get();
          if (active !== undefined && active.state !== "ready")
            return { ok: false } as const;
          const cancelled =
            active === undefined
              ? undefined
              : transaction
                  .update(deployments)
                  .set({ state: "cancelled", updatedAt: now })
                  .where(eq(deployments.id, active.id))
                  .returning()
                  .get();
          const { deploymentId: id, ...fields } = update;
          transaction
            .insert(deployments)
            .values({ id, ...fields, origin, updatedAt: now })
            .run();
          return {
            ok: true,
            cancelled: cancelled && deploymentFromRow(cancelled),
          } as const;
        },
        { behavior: "immediate" },
      );
    },
    confirmDeployment(id: DeploymentId, machineId: MachineId, now: number) {
      return database.transaction(
        (transaction) => {
          const active = transaction
            .select({ id: works.id })
            .from(works)
            .where(
              and(
                eq(works.machineId, machineId),
                inArray(
                  works.state,
                  WorkStateSchema.options.filter((state) => !isTerminal(state)),
                ),
              ),
            )
            .get();
          if (active !== undefined) return { type: "activeWork" } as const;
          const updated = transaction
            .update(deployments)
            .set({ state: "deploying", updatedAt: now })
            .where(
              and(
                eq(deployments.id, id),
                eq(deployments.machineId, machineId),
                eq(deployments.state, "ready"),
              ),
            )
            .returning()
            .get();
          return updated === undefined
            ? ({ type: "conflict" } as const)
            : ({ type: "confirmed", ...deploymentFromRow(updated) } as const);
        },
        { behavior: "immediate" },
      );
    },
    saveDeployment(
      update: DeployUpdate,
      previous: DeployUpdate["state"],
      now: number,
    ) {
      const row = database
        .update(deployments)
        .set({
          state: update.state,
          preview: update.preview,
          step: update.step,
          updatedAt: now,
        })
        .where(
          and(
            eq(deployments.id, update.deploymentId),
            eq(deployments.state, previous),
          ),
        )
        .returning()
        .get();
      return row && deploymentFromRow(row);
    },
    interruptDeploymentPreparations(now: number, machineId?: MachineId) {
      return database
        .update(deployments)
        .set({ state: "failed", step: "interrupted", updatedAt: now })
        .where(
          and(
            eq(deployments.state, "preparing"),
            machineId === undefined
              ? undefined
              : eq(deployments.machineId, machineId),
          ),
        )
        .returning()
        .all()
        .map(deploymentFromRow);
    },
    pendingDeploymentUpdates(origin: DeploymentOrigin) {
      return database
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.origin, origin),
            isNull(deployments.notifiedAt),
            ne(deployments.state, "preparing"),
          ),
        )
        .orderBy(asc(deployments.updatedAt), asc(deployments.id))
        .all()
        .map(deploymentFromRow);
    },
    notifyDeployment(id: DeploymentId, now: number) {
      database
        .update(deployments)
        .set({ notifiedAt: now })
        .where(and(eq(deployments.id, id), isNull(deployments.notifiedAt)))
        .run();
    },
    hasActiveMerge(workId: WorkId): boolean {
      return (
        database
          .select({ id: merges.id })
          .from(merges)
          .where(
            and(
              eq(merges.workId, workId),
              inArray(merges.state, ["requested", "merged"]),
            ),
          )
          .get() !== undefined
      );
    },
    requestMerge(
      merge: Extract<MergeUpdate, { state: "requested" }>,
      now: number,
    ): boolean {
      const { mergeId: id, ...fields } = merge;
      return (
        database
          .insert(merges)
          .values({ id, ...fields, createdAt: now, updatedAt: now })
          .onConflictDoNothing()
          .returning({ id: merges.id })
          .get() !== undefined
      );
    },
    finishMerge(
      mergeId: MergeId,
      machineId: MachineId,
      result: MergeResult | "interrupted",
      now: number,
    ): MergeUpdate | undefined {
      const resultFields =
        result === "merged"
          ? ({ state: "merged", reason: null } as const)
          : ({ state: "failed", reason: result } as const);
      const row = database
        .update(merges)
        .set({ ...resultFields, updatedAt: now })
        .where(
          and(
            eq(merges.id, mergeId),
            eq(merges.state, "requested"),
            inArray(
              merges.workId,
              database
                .select({ id: works.id })
                .from(works)
                .where(eq(works.machineId, machineId)),
            ),
          ),
        )
        .returning()
        .get();
      return row && mergeFromRow(row);
    },
    interruptMerges(now: number, machineId?: MachineId): MergeUpdate[] {
      return database
        .update(merges)
        .set({ state: "failed", reason: "interrupted", updatedAt: now })
        .where(
          and(
            eq(merges.state, "requested"),
            machineId === undefined
              ? undefined
              : inArray(
                  merges.workId,
                  database
                    .select({ id: works.id })
                    .from(works)
                    .where(eq(works.machineId, machineId)),
                ),
          ),
        )
        .returning()
        .all()
        .map(mergeFromRow);
    },
    pendingMergeUpdates(
      workId: WorkId | undefined,
      origin: WorkOrigin | undefined,
    ) {
      return database
        .select({ merge: merges, origin: works.origin })
        .from(merges)
        .innerJoin(works, eq(works.id, merges.workId))
        .where(
          and(
            ne(merges.state, "requested"),
            isNull(merges.notifiedAt),
            workId === undefined ? undefined : eq(merges.workId, workId),
            origin === undefined ? undefined : eq(works.origin, origin),
          ),
        )
        .orderBy(asc(merges.updatedAt), asc(merges.id))
        .all()
        .map(({ merge, origin }) => ({
          update: mergeFromRow(merge),
          origin: WorkSchema.shape.origin.parse(origin),
        }));
    },
    notifyMerge(mergeId: MergeId, now: number) {
      database
        .update(merges)
        .set({ notifiedAt: now })
        .where(and(eq(merges.id, mergeId), isNull(merges.notifiedAt)))
        .run();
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
