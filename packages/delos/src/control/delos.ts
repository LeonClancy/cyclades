import {
  type Actor,
  type ClientCommand,
  DecisionIdSchema,
  type EventRecord,
  type ExecutionEvent,
  isTerminal,
  type MachineId,
  MachineIdSchema,
  type MotuCommand,
  type Register,
  type RequestId,
  type Result,
  type Role,
  transition,
  type Work,
  type WorkId,
  WorkIdSchema,
  type WorkOrigin,
} from "@cyclades/contract";
import {
  allows,
  answerTransition,
  canRedeemPairing,
  canSend,
  dispatchTarget,
  failure,
  interruptedWorks,
} from "../logic/routing";
import type { openStore } from "../store/store";

type Store = ReturnType<typeof openStore>;
type Peer = {
  sendEvent(subscriptionId: RequestId, record: EventRecord): boolean;
  sendCommand(command: MotuCommand, motuSeq: number): boolean;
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
  binding: { bot: string; actor: Actor } | undefined;
};
const ok = { ok: true, value: { type: "ok" } } as const;
const pairingLifetime = 10 * 60 * 1_000;

function pairingHash(code: string): string {
  return new Bun.CryptoHasher("sha256").update(code).digest("hex");
}

export function createDelos(store: Store) {
  const motus = new Map<MachineId, Registered>();
  const subscriptions = new Map<RequestId, Subscription>();

  function publish(record: EventRecord, origin: Work["origin"]) {
    for (const [subscriptionId, subscription] of subscriptions) {
      if (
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
      ClientCommand,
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
    if (command.type === "send" && work.state === "completed")
      store.setState(work.id, "running");
    return sendCommand(work, command);
  }

  function query(
    peer: Peer,
    auth: { role: Role; name: string },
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
      const hash = pairingHash(command.code.replaceAll("-", "").toUpperCase());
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
      (actor === undefined || !store.hasBinding(name, actor))
    )
      return failure("forbidden", "A bound Telegram actor is required.");

    const origin = { role, name };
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
        store.createPairing(pairingHash(raw), command.bot, expiresAt);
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
        for (const record of store.events(
          command.workId,
          command.afterSeq,
          filter,
        )) {
          if (!peer.sendEvent(subscriptionId, record)) {
            return failure("unavailable", "Could not deliver event replay.");
          }
        }
        subscriptions.set(subscriptionId, {
          peer,
          workId: command.workId,
          afterSeq: command.afterSeq,
          origin: filter,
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
      default: {
        const unreachable: never = command;
        return unreachable;
      }
    }
  }

  for (const work of interruptedWorks(store.works(), new Set()))
    interrupt(work);

  return {
    allows,
    query,
    authenticate: store.token,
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
    disconnect(peer: Peer, machineId: MachineId | undefined) {
      if (machineId !== undefined && motus.get(machineId)?.peer === peer)
        motus.delete(machineId);
      for (const [id, subscription] of subscriptions) {
        if (subscription.peer === peer) subscriptions.delete(id);
      }
    },
  };
}
