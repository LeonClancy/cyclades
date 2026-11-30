import {
  type Actor,
  type ApprovalId,
  ApprovalIdSchema,
  type ArchonCommand,
  type ChatEvent,
  ChatMessageIdSchema,
  type ChatNotification,
  type ChatScope,
  type ChatSession,
  type ChatTurnId,
  ChatTurnIdSchema,
  type ClientCommand,
  DecisionIdSchema,
  DeploymentIdSchema,
  type DeploymentOrigin,
  type DeployUpdate,
  type EventRecord,
  type ExecDeployCommand,
  type ExecMergeParams,
  type ExecutionEvent,
  type GroupChange,
  isTerminal,
  type MachineId,
  MachineIdSchema,
  MergeIdSchema,
  type MergeUpdate,
  type MotuArchonCallParams,
  type MotuChatCommand,
  type MotuChatReportParams,
  type MotuCommand,
  type MotuDeployReportParams,
  type MotuMergeReportParams,
  type Register,
  type RequestId,
  type Result,
  type SessionId,
  SessionIdSchema,
  TelegramAccountSchema,
  type TelegramGroup,
  type TokenId,
  TokenIdSchema,
  type TokenRole,
  transition,
  type Work,
  type WorkId,
  WorkIdSchema,
  type WorkOrigin,
} from "@cyclades/contract";
import {
  chatHandoff,
  chatTarget,
  groupChatText,
  needsChatHandoff,
} from "../logic/chat";
import { deploymentTransition } from "../logic/deploy";
import { mergeTarget } from "../logic/merge";
import {
  allows,
  answerTransition,
  canRedeemPairing,
  canSend,
  deploymentBlocksWork,
  dispatchTarget,
  failure,
  interruptedWorks,
} from "../logic/routing";
import type { openStore } from "../store/store";

type Store = ReturnType<typeof openStore>;
type Auth = { tokenId: TokenId; role: TokenRole; name: string };
type Peer = {
  close(): void;
  sendChatReply(notification: ChatNotification): boolean;
  sendChatCommand(command: MotuChatCommand): boolean;
  sendEvent(subscriptionId: RequestId, record: EventRecord): boolean;
  sendCommand(command: MotuCommand, motuSeq: number): boolean;
  sendDeployCommand(command: ExecDeployCommand): boolean;
  sendDeployUpdate(subscriptionId: RequestId, update: DeployUpdate): boolean;
  sendMergeCommand(command: ExecMergeParams): boolean;
  sendMergeUpdate(update: MergeUpdate): boolean;
};
type Query =
  | Exclude<ClientCommand, { type: "subscribe" }>
  | (Extract<ClientCommand, { type: "subscribe" }> & {
      subscriptionId: RequestId;
    });
type Registered = {
  peer: Peer;
  active: ReadonlySet<WorkId>;
  pending: ReadonlyMap<WorkId, number>;
  ready: boolean;
};
type Subscription = {
  peer: Peer;
  workId: WorkId | undefined;
  afterSeq: number;
  origin: WorkOrigin | undefined;
  workEvents?: false;
  deployViewer?: DeploymentOrigin;
  mergeViewer?: WorkOrigin;
  binding: { bot: string; actor: Actor } | undefined;
};
type ChatQuery = Extract<
  ClientCommand,
  { type: "chatSend" | "chatSwitch" | "chatNew" | "chatStatus" }
>;
type NativeChat = {
  agent: ChatSession["agent"];
  machineId: MachineId;
  web: boolean;
};
type ActiveTurn = NativeChat & { session: ChatSession; turnId: ChatTurnId };
type WorkApproval = Extract<MotuCommand, { type: "answerApproval" }>;
type WorkQuery =
  | Exclude<ArchonCommand, { type: "listGroups" } | GroupChange>
  | Extract<ClientCommand, { type: "answerDecision" }>
  | WorkApproval;
type GroupApproval = {
  scope: ChatScope;
  change: GroupChange;
  expiresAt: number;
};

const ok = { ok: true, value: { type: "ok" } } as const;
const groupApprovalLifetime = 5 * 60 * 1_000;
const pairingLifetime = 10 * 60 * 1_000;

function sameOrigin(origin: Work["origin"], viewer: WorkOrigin): boolean {
  return origin?.role === viewer.role && origin.name === viewer.name;
}

export function hashCredential(credential: string): string {
  return new Bun.CryptoHasher("sha256").update(credential).digest("hex");
}

export function createToken() {
  const token = crypto.getRandomValues(new Uint8Array(32)).toHex();
  return {
    id: TokenIdSchema.parse(crypto.randomUUID()),
    token,
    hash: hashCredential(token),
    createdAt: Date.now(),
  };
}

export function createDelos(store: Store) {
  const authenticatedPeers = new Map<Peer, TokenId>();
  const motus = new Map<MachineId, Registered>();
  const subscriptions = new Map<RequestId, Subscription>();

  const chatSubscriptions = new Map<
    Peer,
    { role: "telegram"; bot: string } | { role: "admin" }
  >();
  const nativeChats = new Map<SessionId, NativeChat>();
  const groupApprovals = new Map<ApprovalId, GroupApproval>();
  const activeTurns = new Map<SessionId, ActiveTurn>();

  function publish(record: EventRecord, origin: Work["origin"]) {
    for (const [subscriptionId, subscription] of subscriptions) {
      if (
        subscription.workEvents !== false &&
        record.seq > subscription.afterSeq &&
        (subscription.workId === undefined ||
          subscription.workId === record.event.workId) &&
        (subscription.origin === undefined ||
          (subscription.origin.name === origin?.name &&
            subscription.origin.role === origin.role))
      ) {
        subscription.peer.sendEvent(subscriptionId, record);
      }
    }
  }

  function deliverDeployment(
    peer: Peer,
    subscriptionId: RequestId,
    update: DeployUpdate,
  ): boolean {
    if (!peer.sendDeployUpdate(subscriptionId, update)) return false;
    if (update.state !== "ready" && update.state !== "deploying")
      store.notifyDeployment(update.deploymentId, Date.now());
    return true;
  }

  function publishDeployment({
    update,
    origin,
  }: {
    update: DeployUpdate;
    origin: DeploymentOrigin;
  }) {
    for (const [subscriptionId, { peer, deployViewer }] of subscriptions) {
      if (
        deployViewer === undefined ||
        !sameOrigin(origin, deployViewer) ||
        deployViewer.actor?.account !== origin.actor?.account ||
        deployViewer.actor?.channel !== origin.actor?.channel
      )
        continue;
      deliverDeployment(peer, subscriptionId, update);
    }
  }

  function saveDeployment(
    update: DeployUpdate,
    previous: DeployUpdate["state"],
  ): boolean {
    const saved = store.saveDeployment(update, previous, Date.now());
    if (saved === undefined) return false;
    publishDeployment(saved);
    return true;
  }

  function deployPrepare(
    { machine: name, repo }: Extract<ClientCommand, { type: "deployPrepare" }>,
    origin: DeploymentOrigin,
  ): Result {
    const machine = machines().find((candidate) => candidate.name === name);
    if (machine === undefined) return failure("notFound", "Machine not found.");
    if (
      !Object.hasOwn(machine.repoFeatures, repo) ||
      machine.repoFeatures[repo]?.deploy !== true
    )
      return failure("invalid", "Deployment is not configured for this repo.");
    const motu = motus.get(machine.id);
    if (!motu?.ready) return failure("offline", "Machine is offline.");
    const deploymentId = DeploymentIdSchema.parse(crypto.randomUUID());
    const update: DeployUpdate = {
      deploymentId,
      machineId: machine.id,
      repo,
      state: "preparing",
      preview: null,
      step: null,
    };
    const prepared = store.prepareDeployment(update, origin, Date.now());
    if (!prepared.ok)
      return failure("conflict", "Machine is preparing or deploying.");
    if (prepared.cancelled !== undefined) publishDeployment(prepared.cancelled);
    if (
      !motu.peer.sendDeployCommand({
        jsonrpc: "2.0",
        method: "exec.deployPrepare",
        params: { deploymentId, repo },
      })
    ) {
      saveDeployment(
        { ...update, state: "failed", step: "dispatch" },
        "preparing",
      );
      return failure(
        "unavailable",
        "Could not deliver deployment preparation to motu.",
      );
    }
    return { ok: true, value: { type: "deployRequested", deploymentId } };
  }

  function operateDeployment({
    type,
    deploymentId,
  }: Extract<
    ClientCommand,
    { type: "deployConfirm" | "deployCancel" | "deployReset" }
  >): Result {
    const record = store.deployment(deploymentId);
    if (record === undefined)
      return failure("notFound", "Deployment not found.");
    const { update } = record;
    if (type === "deployReset") {
      if (
        update.state !== "deploying" ||
        !saveDeployment(
          { ...update, state: "failed", step: "reset" },
          "deploying",
        )
      )
        return failure("conflict", "Deployment is not deploying.");
      return ok;
    }
    if (update.state !== "ready" || update.preview === null)
      return failure("conflict", "Deployment is not ready.");
    if (type === "deployCancel") {
      return saveDeployment({ ...update, state: "cancelled" }, "ready")
        ? ok
        : failure("conflict", "Deployment is not ready.");
    }
    const { machineId, repo } = update;
    const motu = motus.get(machineId);
    if (!motu?.ready) return failure("offline", "Machine is offline.");
    if (store.machine(machineId)?.repoFeatures[repo]?.deploy !== true)
      return failure("invalid", "Deployment is not configured for this repo.");
    const confirmed = store.confirmDeployment(
      deploymentId,
      machineId,
      Date.now(),
    );
    if (confirmed.type === "activeWork")
      return failure("conflict", "Machine has active work.");
    if (confirmed.type === "conflict")
      return failure("conflict", "Deployment is not ready.");
    if (
      !motu.peer.sendDeployCommand({
        jsonrpc: "2.0",
        method: "exec.deploy",
        params: { deploymentId, repo, commit: update.preview.to },
      })
    ) {
      saveDeployment(
        { ...confirmed.update, state: "failed", step: "dispatch" },
        "deploying",
      );
      return failure("unavailable", "Could not deliver deployment to motu.");
    }
    publishDeployment(confirmed);
    return ok;
  }

  function publishMerge(update: MergeUpdate) {
    const origin = store.work(update.workId)?.origin ?? null;
    const sent = new Map<Peer, boolean>();
    for (const {
      peer,
      workId,
      origin: filter,
      mergeViewer,
    } of subscriptions.values()) {
      if (
        mergeViewer === undefined ||
        (workId !== undefined && workId !== update.workId) ||
        (filter !== undefined && !sameOrigin(origin, filter))
      )
        continue;
      const delivered = sent.get(peer) ?? peer.sendMergeUpdate(update);
      sent.set(peer, delivered);
      if (
        delivered &&
        (origin?.role !== "telegram" || sameOrigin(origin, mergeViewer))
      )
        store.notifyMerge(update.mergeId, Date.now());
    }
  }

  function merge({
    workId,
    commit,
  }: Extract<ClientCommand, { type: "merge" }>): Result {
    const work = store.work(workId);
    if (work === undefined) return failure("notFound", "Work not found.");
    const motu = motus.get(work.machineId);
    if (!motu?.ready) return failure("offline", "Machine is offline.");
    const target = mergeTarget(
      work,
      store.machine(work.machineId)?.repoFeatures ?? {},
      store.latestCompletion(workId),
      commit,
      store.hasActiveMerge(workId),
    );
    if (!target.ok) return target;
    const mergeId = MergeIdSchema.parse(crypto.randomUUID());
    if (
      !store.requestMerge(
        { mergeId, workId, commit, state: "requested" },
        Date.now(),
      )
    )
      return failure(
        "conflict",
        "Work already has a pending or successful merge.",
      );
    if (
      !motu.peer.sendMergeCommand({
        mergeId,
        workId,
        repo: work.repo,
        branch: target.branch,
        commit,
      })
    ) {
      const update = store.finishMerge(
        mergeId,
        work.machineId,
        "interrupted",
        Date.now(),
      );
      if (update !== undefined) publishMerge(update);
      return failure("offline", "Could not reach the machine.");
    }
    return { ok: true, value: { type: "mergeRequested", mergeId } };
  }

  function interrupt(work: Work) {
    const record = store.record(
      { type: "failed", workId: work.id, reason: "interrupted" },
      "failed",
    );
    if (record !== undefined) publish(record, work.origin);
  }

  function machines() {
    return store.machines().map((machine) => ({
      ...machine,
      online: motus.get(machine.id)?.ready === true,
    }));
  }

  function sendCommand(work: Work, command: MotuCommand): Result {
    if (
      motus
        .get(work.machineId)
        ?.peer.sendCommand(command, store.latestMotuSeq(work.id))
    )
      return ok;
    interrupt(work);
    return failure("unavailable", "Could not deliver command to motu.");
  }

  function start(
    command: Extract<ClientCommand, { type: "start" }>,
    origin: WorkOrigin,
  ): Result {
    const { repo, prompt, limits, profile } = command;
    const agent = profile?.agent ?? command.agent;
    const model = command.model ?? profile?.model;
    const effort = command.effort ?? profile?.effort;
    const target = dispatchTarget(
      machines(),
      profile?.machine ?? command.machine,
      repo,
      agent,
      model,
      effort,
    );
    if (!target.ok) return target;
    const blocked = deploymentBlocksWork(store.deploying(target.value.id));
    if (blocked !== undefined) return blocked;
    const work: Work = {
      id: WorkIdSchema.parse(crypto.randomUUID()),
      machineId: target.value.id,
      agent,
      model: model ?? null,
      effort: effort ?? null,
      repo,
      state: "running",
      origin,
    };
    store.createWork(work);
    const sent = sendCommand(work, {
      type: "start",
      workId: work.id,
      agent,
      model,
      effort,
      repo,
      prompt,
      limits,
      profile:
        profile === undefined
          ? undefined
          : { ...profile, machine: target.value.name },
    });
    return sent.ok ? { ok: true, value: { type: "work", work } } : sent;
  }

  function operate(
    command: Extract<
      WorkQuery,
      { type: "send" | "stop" | "answerDecision" | "answerApproval" }
    >,
  ): Result {
    const work = store.work(command.workId);
    if (work === undefined) return failure("notFound", "Work not found.");

    if (
      command.type === "answerDecision" ||
      command.type === "answerApproval"
    ) {
      const question =
        command.type === "answerDecision"
          ? ({ kind: "decision", id: command.decisionId } as const)
          : ({ kind: "approval", id: command.approvalId } as const);
      const next = answerTransition(
        work.state,
        store.questionState(work.id, question),
        command,
      );
      if (!next.ok) return next;
      if (motus.get(work.machineId)?.ready !== true)
        return failure("offline", "Machine is offline.");
      const { previous, state } = next.value;
      if (!store.answer(work.id, question, previous, state)) {
        return failure("alreadyAnswered", "Someone has already answered.");
      }
      return sendCommand(
        work,
        command.type === "answerDecision"
          ? { type: "send", workId: work.id, text: command.text }
          : command,
      );
    }

    if (command.type === "send" && work.state === "awaitingDecision") {
      return failure(
        "useAnswerDecision",
        "Use answerDecision to answer this question.",
      );
    }
    if (
      command.type === "send" ? !canSend(work.state) : isTerminal(work.state)
    ) {
      return failure(
        "conflict",
        "Command is unavailable in the current work state.",
      );
    }
    if (motus.get(work.machineId)?.ready !== true)
      return failure("offline", "Machine is offline.");
    if (command.type === "send" && work.state === "completed") {
      const blocked = deploymentBlocksWork(store.deploying(work.machineId));
      if (blocked !== undefined) return blocked;
      store.setState(work.id, "running");
    }
    return sendCommand(work, command);
  }

  function boundPrivateChat(scope: ChatScope): boolean {
    const id = TelegramAccountSchema.safeParse(scope.chatId);
    return (
      id.success &&
      store.hasBinding(scope.bot, { channel: scope.channel, account: id.data })
    );
  }

  function canDeliverChat({ scope }: ChatNotification): boolean {
    return scope.kind === "private"
      ? boundPrivateChat(scope)
      : store.group(scope) !== undefined;
  }

  function notifyChatAdmins(notification: ChatNotification) {
    for (const [peer, subscriber] of chatSubscriptions) {
      if (subscriber.role === "admin") peer.sendChatReply(notification);
    }
  }

  function publishChat(notification: ChatNotification) {
    let delivered = !canDeliverChat(notification);
    if (!delivered) {
      for (const [peer, subscriber] of chatSubscriptions) {
        if (
          subscriber.role === "telegram" &&
          subscriber.bot === notification.scope.bot &&
          peer.sendChatReply(notification)
        )
          delivered = true;
      }
    }
    if (delivered) store.deliverChatNotification(notification.turnId);
    notifyChatAdmins(notification);
  }

  function finishTurn(
    { session, turnId, agent, machineId, web }: ActiveTurn,
    event: ChatEvent,
  ) {
    const route = { sessionId: session.id, turnId, scope: session.scope };
    const notification: ChatNotification =
      event.type === "completed"
        ? { ...route, text: event.reply }
        : { ...route, error: event.reason };
    const createdAt = new Date().toISOString();
    store.transaction(() => {
      if (event.type === "completed") {
        store.appendChatMessage({
          id: ChatMessageIdSchema.parse(crypto.randomUUID()),
          sessionId: session.id,
          role: "assistant",
          text: event.reply,
          agent,
          createdAt,
          trace: event.trace,
        });
      } else {
        store.appendChatMessage({
          id: ChatMessageIdSchema.parse(crypto.randomUUID()),
          sessionId: session.id,
          role: "assistant",
          text: event.reason,
          agent,
          createdAt,
          failed: true,
          trace: event.trace ?? {
            agent,
            model: session.model ?? undefined,
            effort: session.effort ?? undefined,
            fast: session.fast || undefined,
            mode: session.mode,
            durationMs: 0,
            calls: [],
            error: event.reason,
          },
        });
      }
      store.finishChatTurn(notification);
    });
    activeTurns.delete(session.id);
    if (event.type === "completed")
      nativeChats.set(session.id, { agent, machineId, web });
    else nativeChats.delete(session.id);
    publishChat(notification);
  }

  function newChatSession(
    scope: ChatScope,
    defaults: TelegramGroup | undefined,
    updatedAt: string,
  ): ChatSession {
    return {
      id: SessionIdSchema.parse(crypto.randomUUID()),
      scope,
      agent: defaults?.defaultAgent ?? "claude",
      model: defaults?.defaultModel ?? null,
      effort: defaults?.defaultEffort ?? null,
      fast: defaults?.defaultFast ?? false,
      machineId: null,
      mode: scope.kind === "private" ? "archon" : "chat",
      active: true,
      updatedAt,
    };
  }

  function stopNativeChat(sessionId: SessionId, machineId: MachineId | null) {
    nativeChats.delete(sessionId);
    if (machineId !== null)
      motus
        .get(machineId)
        ?.peer.sendChatCommand({ type: "chatStop", sessionId });
  }

  function telegramChatQuery(
    bot: string,
    actor: Actor | undefined,
    command: ChatQuery,
  ): Result {
    const { scope } = command;
    if (
      actor === undefined ||
      scope.channel !== actor.channel ||
      scope.bot !== bot
    )
      return failure(
        "forbidden",
        "The actor and chat must belong to this bot.",
      );
    const group = scope.kind === "group" ? store.group(scope) : undefined;
    if (scope.kind === "group" && group === undefined)
      return failure("forbidden", "This group is not allowlisted.");
    if (
      scope.kind === "private" &&
      actor.account !== TelegramAccountSchema.safeParse(scope.chatId).data
    )
      return failure("forbidden", "The private chat must belong to the actor.");
    if (
      (scope.kind === "private" || command.type !== "chatSend") &&
      !store.hasBinding(bot, actor)
    )
      return failure("forbidden", "A bound Telegram actor is required.");

    return chatQuery(command, group, actor.account);
  }

  function chatQuery(
    command: ChatQuery,
    group: TelegramGroup | undefined,
    account?: Actor["account"],
  ): Result {
    const { scope } = command;
    const previous = store.activeChatSession(scope);
    if (command.type === "chatStatus") {
      return previous === undefined
        ? failure("notFound", "Chat session not found.")
        : { ok: true, value: { type: "chatSession", session: previous } };
    }
    const updatedAt = new Date().toISOString();
    const session = previous ?? newChatSession(scope, group, updatedAt);
    const machine =
      previous === undefined
        ? (group?.machine ?? null)
        : store.chatMachine(previous.id);
    const running = activeTurns.get(session.id);
    if (command.type === "chatNew") {
      const fresh = {
        ...session,
        id:
          previous === undefined
            ? session.id
            : SessionIdSchema.parse(crypto.randomUUID()),
        machineId: null,
        updatedAt,
      };
      store.transaction(() => {
        if (previous !== undefined)
          store.deactivateChatSession(previous.id, updatedAt);
        store.createChatSession(fresh, machine);
      });
      if (previous !== undefined)
        stopNativeChat(previous.id, previous.machineId);
      if (running !== undefined)
        finishTurn(running, { type: "failed", reason: "interrupted" });
      return { ok: true, value: { type: "chatSession", session: fresh } };
    }
    if (running !== undefined)
      return failure(
        "conflict",
        "The previous chat message is still processing.",
      );

    const agent =
      command.type === "chatSwitch"
        ? (command.agent ?? session.agent)
        : session.agent;
    const changedAgent = agent !== session.agent;
    const model =
      command.type === "chatSwitch" && command.model !== undefined
        ? command.model
        : changedAgent
          ? null
          : session.model;
    const effort =
      command.type === "chatSwitch" && command.effort !== undefined
        ? command.effort
        : changedAgent
          ? null
          : session.effort;
    const pin =
      command.type === "chatSwitch" && command.machine !== undefined
        ? command.machine
        : machine;
    const requestedFast =
      command.type === "chatSwitch" ? command.fast : undefined;
    let fast = requestedFast ?? (!changedAgent && session.fast);
    const onlineMachines = machines();
    const settings = { agent, model, effort };
    let target = chatTarget(onlineMachines, pin, session.machineId, {
      ...settings,
      fast,
    });
    if (
      !target.ok &&
      fast &&
      requestedFast === undefined &&
      model !== session.model
    ) {
      fast = false;
      target = chatTarget(onlineMachines, pin, session.machineId, settings);
    }
    if (!target.ok) return target;
    const machineId = target.value.id;
    const next = {
      ...session,
      agent,
      model,
      effort,
      fast,
      machineId,
      updatedAt,
    };
    // Only allowlisted groups that opted in get read-only web tools.
    const web = next.mode === "chat" && group?.webSearch === true;
    const resetNativeSession = needsChatHandoff(nativeChats.get(session.id), {
      agent,
      machineId,
      web,
    });

    if (command.type === "chatSwitch") {
      if (previous === undefined) store.createChatSession(next, pin);
      else store.updateChatSession(next, pin);
      if (
        changedAgent ||
        (previous?.machineId != null && previous.machineId !== machineId)
      )
        stopNativeChat(session.id, session.machineId);
      return { ok: true, value: { type: "chatSession", session: next } };
    }

    if (account === undefined)
      return failure("forbidden", "A Telegram actor is required.");
    const turnId = ChatTurnIdSchema.parse(crypto.randomUUID());
    const handoff = resetNativeSession
      ? chatHandoff(
          store
            .listChatMessages(session.id, 30)
            .filter(({ failed }) => !failed),
        )
      : undefined;
    const speaker =
      command.speaker ?? (scope.kind === "group" ? account : undefined);
    store.transaction(() => {
      if (previous === undefined) store.createChatSession(next, pin);
      else store.updateChatSession(next, pin);
      store.appendChatMessage(
        {
          id: ChatMessageIdSchema.parse(crypto.randomUUID()),
          sessionId: session.id,
          role: "user",
          text: command.text,
          speaker,
          agent,
          createdAt: updatedAt,
        },
        { turnId, actorAccount: account },
      );
    });
    const turn = { session: next, turnId, machineId, agent, web };
    activeTurns.set(next.id, turn);
    notifyChatAdmins({ sessionId: next.id, turnId, scope, started: true });
    if (resetNativeSession && session.machineId !== machineId)
      stopNativeChat(session.id, session.machineId);
    const sent = motus.get(machineId)?.peer.sendChatCommand({
      type: "chat",
      sessionId: next.id,
      turnId,
      agent,
      model: model ?? undefined,
      effort: effort ?? undefined,
      fast: next.fast,
      mode: next.mode,
      ...(web ? { web: true as const } : {}),
      text:
        scope.kind === "group"
          ? groupChatText(command.text, speaker ?? account)
          : command.text,
      handoff: handoff?.length ? handoff : undefined,
      resetNativeSession,
    });
    if (!sent) finishTurn(turn, { type: "failed", reason: "interrupted" });
    return {
      ok: true,
      value: { type: "chatTurn", sessionId: next.id, turnId },
    };
  }

  function listGroups({
    channel,
    bot,
  }: Extract<ClientCommand, { type: "listGroups" }>): Result {
    return {
      ok: true,
      value: { type: "groups", groups: store.listGroups(channel, bot) },
    };
  }

  function changeGroup(command: GroupChange): Result {
    switch (command.type) {
      case "upsertGroup": {
        const { channel, bot, chatId, trigger, defaultAgent } = command;
        const group = store.upsertGroup({
          channel,
          bot,
          chatId,
          trigger,
          defaultAgent,
          title: command.title ?? null,
          defaultModel: command.defaultModel ?? null,
          defaultEffort: command.defaultEffort ?? null,
          defaultFast: command.defaultFast ?? false,
          machine: command.machine ?? null,
          webSearch: command.webSearch ?? false,
        });
        return { ok: true, value: { type: "group", group } };
      }
      case "removeGroup":
        return store.removeGroup(command)
          ? ok
          : failure("notFound", "Group not found.");
    }
  }

  function requestGroupApproval(turn: ActiveTurn, change: GroupChange): Result {
    const { scope, id: sessionId } = turn.session;
    const now = Date.now();
    for (const [id, pending] of groupApprovals) {
      if (pending.expiresAt <= now) groupApprovals.delete(id);
    }
    for (const pending of groupApprovals.values()) {
      if (
        pending.scope.bot === scope.bot &&
        pending.scope.chatId === scope.chatId
      )
        return failure(
          "conflict",
          "A group change is already awaiting your confirmation.",
        );
    }
    const approvalId = ApprovalIdSchema.parse(crypto.randomUUID());
    const notification: ChatNotification = {
      sessionId,
      turnId: turn.turnId,
      scope,
      approval: { approvalId, change },
    };
    let delivered = false;
    for (const [peer, subscriber] of chatSubscriptions) {
      if (subscriber.role === "telegram" && subscriber.bot === scope.bot)
        delivered = peer.sendChatReply(notification) || delivered;
    }
    if (!delivered)
      return failure(
        "unavailable",
        "Telegram private confirmation is unavailable.",
      );
    groupApprovals.set(approvalId, {
      scope,
      change,
      expiresAt: now + groupApprovalLifetime,
    });
    return { ok: true, value: { type: "approvalPending", approvalId } };
  }

  function answerGroupApproval(
    auth: Auth,
    actor: Actor | undefined,
    { approvalId, answer }: Extract<ClientCommand, { type: "answerApproval" }>,
  ): Result {
    if (auth.role !== "telegram" || actor === undefined)
      return failure("forbidden", "Telegram private confirmation is required.");
    const pending = groupApprovals.get(approvalId);
    if (pending === undefined || pending.expiresAt <= Date.now()) {
      groupApprovals.delete(approvalId);
      return failure("notFound", "Group approval is no longer pending.");
    }
    const { scope, change } = pending;
    if (
      scope.bot !== auth.name ||
      scope.channel !== actor.channel ||
      scope.chatId !== String(actor.account) ||
      !boundPrivateChat(scope)
    )
      return failure("forbidden", "Only the private chat owner can answer.");
    groupApprovals.delete(approvalId);
    return answer === "allow" ? changeGroup(change) : ok;
  }

  function workQuery(command: WorkQuery, origin: WorkOrigin): Result {
    switch (command.type) {
      case "machines":
        return { ok: true, value: { type: "machines", machines: machines() } };
      case "works":
        return { ok: true, value: { type: "works", works: store.works() } };
      case "status": {
        const work = store.work(command.workId);
        return work === undefined
          ? failure("notFound", "Work not found.")
          : { ok: true, value: { type: "work", work } };
      }
      case "start":
        return start(command, origin);
      case "send":
      case "stop":
      case "answerDecision":
      case "answerApproval":
        return operate(command);
      case "events":
        if (store.work(command.workId) === undefined)
          return failure("notFound", "Work not found.");
        return {
          ok: true,
          value: {
            type: "events",
            events: store.events(command.workId, command.afterSeq),
          },
        };
      default: {
        const unreachable: never = command;
        return unreachable;
      }
    }
  }

  function query(
    peer: Peer,
    auth: Auth,
    actor: Actor | undefined,
    command: Query,
  ): Result {
    const { role, name } = auth;
    if (role === "motu" || !allows(role, command.type))
      return failure("forbidden", "Role cannot call this method.");
    if (role !== "telegram" && actor !== undefined)
      return failure("forbidden", "Role cannot send an actor.");

    if (command.type === "redeemPairing") {
      if (actor === undefined) return failure("invalid", "Pairing failed.");
      const hash = hashCredential(
        command.code.replaceAll("-", "").toUpperCase(),
      );
      const now = Date.now();
      if (
        !canRedeemPairing(store.pairingCode(hash), name, now) ||
        !store.redeemPairing(hash, name, actor, now)
      )
        return failure("invalid", "Pairing failed.");
      return ok;
    }
    if (
      role === "telegram" &&
      !("scope" in command) &&
      command.type !== "chatSubscribe" &&
      command.type !== "listGroups" &&
      (actor === undefined || !store.hasBinding(name, actor))
    )
      return failure("forbidden", "A bound Telegram actor is required.");

    const origin = { role, name };
    const deployOrigin =
      role === "telegram" && actor !== undefined
        ? { ...origin, actor }
        : origin;
    switch (command.type) {
      case "createPairing": {
        const raw = crypto
          .getRandomValues(new Uint8Array(8))
          .toHex()
          .toUpperCase();
        const code = [
          raw.slice(0, 4),
          raw.slice(4, 8),
          raw.slice(8, 12),
          raw.slice(12),
        ].join("-");
        const expiresAt = Date.now() + pairingLifetime;
        store.createPairing(hashCredential(raw), command.bot, expiresAt);
        return {
          ok: true,
          value: {
            type: "pairing",
            code,
            expiresAt: new Date(expiresAt).toISOString(),
          },
        };
      }
      case "revokePairing": {
        const { channel, bot, account } = command;
        store.revokePairing(channel, bot, account);
        for (const [id, { scope }] of groupApprovals) {
          if (
            scope.bot === bot &&
            scope.channel === channel &&
            (account === undefined || scope.chatId === String(account))
          )
            groupApprovals.delete(id);
        }
        for (const [id, { binding }] of subscriptions) {
          if (
            binding?.bot === bot &&
            binding.actor.channel === channel &&
            (account === undefined || binding.actor.account === account)
          )
            subscriptions.delete(id);
        }
        return ok;
      }
      case "machines":
      case "works":
      case "status":
      case "start":
      case "send":
      case "stop":
      case "answerDecision":
      case "events":
        return workQuery(command, origin);
      case "answerApproval":
        return command.workId === undefined
          ? answerGroupApproval(auth, actor, command)
          : workQuery({ ...command, workId: command.workId }, origin);
      case "merge":
        return merge(command);
      case "deployPrepare":
        return deployPrepare(command, deployOrigin);
      case "deployConfirm":
      case "deployCancel":
      case "deployReset":
        return operateDeployment(command);
      case "createBinding": {
        const { type: _type, ...identity } = command;
        const binding = store.createBinding(identity, Date.now());
        return { ok: true, value: { type: "binding", binding } };
      }
      case "listBindings":
        return {
          ok: true,
          value: { type: "bindings", bindings: store.listBindings() },
        };
      case "upsertGroup":
      case "removeGroup":
        return changeGroup(command);
      case "listGroups":
        if (
          role === "telegram" &&
          command.bot !== undefined &&
          command.bot !== name
        )
          return failure("forbidden", "Cannot list groups for another bot.");
        return listGroups({
          ...command,
          bot: role === "telegram" ? name : command.bot,
        });
      case "chatSend":
      case "chatSwitch":
      case "chatNew":
      case "chatStatus":
        return role === "admin"
          ? chatQuery(
              command,
              command.scope.kind === "group"
                ? store.group(command.scope)
                : undefined,
            )
          : telegramChatQuery(name, actor, command);
      case "chatList":
        return {
          ok: true,
          value: { type: "chatSessions", sessions: store.listChatSessions() },
        };
      case "chatHistory":
        return store.chatSession(command.sessionId) === undefined
          ? failure("notFound", "Chat session not found.")
          : {
              ok: true,
              value: {
                type: "chatHistory",
                messages: store.listChatMessages(
                  command.sessionId,
                  command.limit,
                ),
              },
            };
      case "chatSubscribe":
        if (role === "admin") {
          chatSubscriptions.set(peer, { role: "admin" });
          return ok;
        }
        for (const notification of store.chatNotifications(name)) {
          if (
            !canDeliverChat(notification) ||
            peer.sendChatReply(notification)
          ) {
            store.deliverChatNotification(notification.turnId);
            continue;
          }
          return failure("unavailable", "Could not deliver chat replies.");
        }
        chatSubscriptions.set(peer, { role: "telegram", bot: name });
        return ok;
      case "subscribe": {
        const { subscriptionId } = command;
        if (
          command.workId !== undefined &&
          store.work(command.workId) === undefined
        ) {
          return failure("notFound", "Work not found.");
        }
        if (subscriptions.has(subscriptionId))
          return failure("conflict", "Subscription ID is already in use.");
        const filter = command.origin === "self" ? origin : undefined;
        for (const record of command.workEvents === false
          ? []
          : store.events(command.workId, command.afterSeq, filter)) {
          if (!peer.sendEvent(subscriptionId, record)) {
            return failure("unavailable", "Could not deliver event replay.");
          }
        }
        if (command.mergeUpdates) {
          for (const pending of store.pendingMergeUpdates(
            command.workId,
            filter,
          )) {
            if (!peer.sendMergeUpdate(pending.update))
              return failure("unavailable", "Could not deliver merge results.");
            if (
              pending.origin?.role !== "telegram" ||
              sameOrigin(pending.origin, origin)
            )
              store.notifyMerge(pending.update.mergeId, Date.now());
          }
        }
        if (command.deployUpdates) {
          for (const { update } of store.pendingDeploymentUpdates(
            deployOrigin,
          )) {
            if (!deliverDeployment(peer, subscriptionId, update))
              return failure(
                "unavailable",
                "Could not deliver deployment updates.",
              );
          }
        }
        subscriptions.set(subscriptionId, {
          peer,
          workId: command.workId,
          afterSeq: command.afterSeq,
          ...(command.workEvents === false ? { workEvents: false } : {}),
          origin: filter,
          ...(command.deployUpdates ? { deployViewer: deployOrigin } : {}),
          ...(command.mergeUpdates ? { mergeViewer: origin } : {}),
          binding: actor === undefined ? undefined : { bot: name, actor },
        });
        return ok;
      }
      case "unsubscribe":
        if (subscriptions.get(command.subscriptionId)?.peer !== peer) {
          return failure("notFound", "Subscription not found.");
        }
        subscriptions.delete(command.subscriptionId);
        return ok;
      case "listTokens":
        return {
          ok: true,
          value: { type: "tokens", tokens: store.listTokens() },
        };
      case "issueToken": {
        const { id, token, hash, createdAt } = createToken();
        const { role, name } = command;
        store.issueToken(id, hash, role, name, createdAt);
        const summary = {
          id,
          role,
          name,
          createdAt: new Date(createdAt).toISOString(),
        };
        return { ok: true, value: { type: "issuedToken", summary, token } };
      }
      case "revokeToken": {
        const { tokenId } = command;
        if (tokenId === auth.tokenId)
          return failure("conflict", "Cannot revoke the current token.");
        if (!store.revokeToken(tokenId))
          return failure("notFound", "Token not found.");
        for (const [connected, id] of authenticatedPeers)
          if (id === tokenId) connected.close();
        return ok;
      }
      default: {
        const unreachable: never = command;
        return unreachable;
      }
    }
  }

  for (const work of interruptedWorks(store.works(), new Set()))
    interrupt(work);

  for (const turn of store.pendingChatTurns())
    store.finishChatTurn({ ...turn, error: "interrupted" });
  store.interruptMerges(Date.now());
  store.interruptDeploymentPreparations(Date.now());

  return {
    allows,
    query,
    authenticate(peer: Peer, hash: string): Auth | undefined {
      const auth = store.token(hash);
      if (auth === undefined) return undefined;
      const { id: tokenId, role, name } = auth;
      authenticatedPeers.set(peer, tokenId);
      return { tokenId, role, name };
    },
    register(
      peer: Peer,
      name: string,
      registration: Register,
    ): MachineId | undefined {
      if (registration.name !== name) return undefined;
      const previous = store
        .machines()
        .find((machine) => machine.name === name);
      if (previous !== undefined && motus.has(previous.id)) return undefined;

      const machine = store.register({
        id: previous?.id ?? MachineIdSchema.parse(crypto.randomUUID()),
        name,
        capabilities: registration.capabilities,
        repos: registration.repos,
        repoFeatures: registration.repoFeatures ?? {},
        online: false,
      });
      motus.set(machine.id, {
        peer,
        active: new Set(registration.activeWorkIds),
        pending: new Map(
          registration.pendingReplay.map(({ workId, motuSeq }) => [
            workId,
            motuSeq,
          ]),
        ),
        ready: false,
      });
      return machine.id;
    },
    replayDone(machineId: MachineId, timedOut: boolean): boolean {
      const motu = motus.get(machineId);
      if (motu === undefined || motu.ready) return false;
      if (
        !timedOut &&
        [...motu.pending].some(([workId, seq]) => {
          return (
            store.work(workId)?.machineId !== machineId ||
            store.latestMotuSeq(workId) < seq
          );
        })
      )
        return false;
      for (const work of interruptedWorks(store.works(machineId), motu.active))
        interrupt(work);
      motu.ready = true;
      return true;
    },
    report(
      machineId: MachineId,
      motuSeq: number,
      event: ExecutionEvent,
    ): boolean {
      const work = store.work(event.workId);
      if (work?.machineId !== machineId) return false;
      const latest = store.latestMotuSeq(work.id);
      if (motuSeq <= latest) return true;
      if (motuSeq !== latest + 1) return false;
      const state = transition(work.state, event);
      if (state === undefined) return false;
      if (
        event.type === "approvalExpired" &&
        store.questionState(work.id, {
          kind: "approval",
          id: event.approvalId,
        }) !== "pending"
      )
        return false;
      const published =
        event.type === "needsDecision"
          ? {
              ...event,
              decisionId: DecisionIdSchema.parse(crypto.randomUUID()),
            }
          : event;
      const record = store.record(published, state, motuSeq);
      if (record !== undefined) publish(record, work.origin);
      return true;
    },
    chatReport(
      machineId: MachineId,
      { sessionId, turnId, event }: MotuChatReportParams,
    ): Result {
      const turn = activeTurns.get(sessionId);
      if (turn?.machineId !== machineId || turn.turnId !== turnId)
        return failure(
          "conflict",
          "Chat turn is no longer active on this machine.",
        );
      finishTurn(turn, event);
      return ok;
    },
    deployReport(
      peer: Peer,
      machineId: MachineId,
      { deploymentId, event }: MotuDeployReportParams,
    ): Result {
      if (motus.get(machineId)?.peer !== peer)
        return failure("forbidden", "Current machine connection required.");
      const current = store.deployment(deploymentId)?.update;
      if (current === undefined || current.machineId !== machineId)
        return failure(
          "conflict",
          "Deployment is not pending on this machine.",
        );
      const next = deploymentTransition(current, event);
      if (
        next === undefined ||
        (next !== current && !saveDeployment(next, current.state))
      )
        return failure(
          "conflict",
          "Deployment is not pending on this machine.",
        );
      return ok;
    },
    mergeReport(
      machineId: MachineId,
      { mergeId, result }: MotuMergeReportParams,
    ): Result {
      const update = store.finishMerge(mergeId, machineId, result, Date.now());
      if (update === undefined)
        return failure(
          "conflict",
          "Merge is no longer pending on this machine.",
        );
      publishMerge(update);
      return ok;
    },
    archonCall(
      machineId: MachineId,
      { sessionId, turnId, command }: MotuArchonCallParams,
    ): Result {
      const turn = activeTurns.get(sessionId);
      if (
        turn?.machineId !== machineId ||
        turn.turnId !== turnId ||
        turn.session.mode !== "archon" ||
        turn.session.scope.kind !== "private" ||
        !boundPrivateChat(turn.session.scope) ||
        !allows("archon", command.type)
      ) {
        return failure("forbidden", "An active Archon turn is required.");
      }
      if (command.type === "upsertGroup" || command.type === "removeGroup")
        return requestGroupApproval(turn, command);
      if (command.type === "listGroups") return listGroups(command);
      return workQuery(command, {
        role: "telegram",
        name: turn.session.scope.bot,
      });
    },
    disconnect(peer: Peer, machineId: MachineId | undefined) {
      authenticatedPeers.delete(peer);
      chatSubscriptions.delete(peer);
      if (machineId !== undefined && motus.get(machineId)?.peer === peer) {
        motus.delete(machineId);
        for (const record of store.interruptDeploymentPreparations(
          Date.now(),
          machineId,
        ))
          publishDeployment(record);
        for (const update of store.interruptMerges(Date.now(), machineId))
          publishMerge(update);
        for (const [sessionId, native] of nativeChats)
          if (native.machineId === machineId) nativeChats.delete(sessionId);
        for (const turn of activeTurns.values())
          if (turn.machineId === machineId)
            finishTurn(turn, { type: "failed", reason: "interrupted" });
      }
      for (const [id, subscription] of subscriptions) {
        if (subscription.peer === peer) subscriptions.delete(id);
      }
    },
  };
}
