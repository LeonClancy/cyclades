import {
  type Agent,
  type ClientCommand,
  type Effort,
  isTerminal,
  type Machine,
  type ModelName,
  type QuestionState,
  type Result,
  type Role,
  type Work,
  type WorkId,
  type WorkState,
} from "@cyclades/contract";

export function allows(
  role: Role,
  operation: ClientCommand["type"] | "report",
): boolean {
  switch (operation) {
    case "report":
      return role === "motu";
    case "createPairing":
    case "revokePairing":
    case "createBinding":
    case "listBindings":
    case "chatList":
    case "chatHistory":
    case "listTokens":
    case "issueToken":
    case "revokeToken":
      return role === "cli" || role === "admin";
    case "upsertGroup":
    case "removeGroup":
      return role === "cli" || role === "admin" || role === "archon";
    case "redeemPairing":
    case "chatSend":
      return role === "telegram";
    case "chatSwitch":
    case "chatNew":
    case "chatStatus":
    case "chatSubscribe":
      return role === "telegram" || role === "admin";
    case "listGroups":
      return (
        role === "cli" ||
        role === "telegram" ||
        role === "admin" ||
        role === "archon"
      );
    case "machines":
    case "works":
    case "status":
    case "start":
    case "send":
    case "stop":
    case "events":
      return (
        role === "cli" ||
        role === "telegram" ||
        role === "admin" ||
        role === "archon"
      );
    case "answerDecision":
    case "answerApproval":
    case "deployPrepare":
    case "deployConfirm":
    case "deployCancel":
    case "deployReset":
    case "merge":
    case "subscribe":
    case "unsubscribe":
      return role === "cli" || role === "telegram" || role === "admin";
    default: {
      const unreachable: never = operation;
      return unreachable;
    }
  }
}

export function canRedeemPairing(
  code: { bot: string; expiresAt: number; used: boolean } | undefined,
  bot: string,
  now: number,
): boolean {
  return (
    code !== undefined && code.bot === bot && !code.used && code.expiresAt > now
  );
}

export function dispatchTarget(
  machines: Machine[],
  name: string | undefined,
  repo: string,
  agent: Agent,
  model?: ModelName,
  effort?: Effort,
) {
  const machine =
    name === undefined && machines.length === 1
      ? machines[0]
      : machines.find((candidate) => candidate.name === name);
  if (machine === undefined && name === undefined)
    return failure("invalid", "Specify a machine.");
  if (machine === undefined) return failure("notFound", "Machine not found.");
  if (!machine.online) return failure("offline", "Machine is offline.");
  if (!machine.repos.includes(repo))
    return failure("notFound", "Repo is not registered on this machine.");
  return agentTarget(machine, agent, model, effort);
}

export function agentTarget(
  machine: Machine,
  agent: Agent,
  model?: ModelName,
  effort?: Effort,
  fast?: boolean,
) {
  const capability = machine.capabilities[agent];
  if (capability === undefined)
    return failure("invalid", "Agent is unavailable on this machine.");
  const catalog = capability.modelCatalog;
  const selected = catalog?.find((option) =>
    model === undefined ? option.isDefault === true : option.id === model,
  );
  if (
    model !== undefined &&
    (catalog?.length
      ? selected === undefined
      : capability.models?.includes(model) === false)
  )
    return failure(
      "invalid",
      "Model is unavailable for this agent on this machine.",
    );
  if (effort !== undefined) {
    if (selected?.efforts.length) {
      if (!selected.efforts.includes(effort))
        return failure(
          "invalid",
          "Model does not support this effort on this machine.",
        );
    } else if (capability.effort === false) {
      return failure(
        "invalid",
        "Agent does not support effort on this machine.",
      );
    }
  }
  if (
    fast === true &&
    (selected === undefined ? capability.fast : selected.supportsFast) !== true
  )
    return failure(
      "invalid",
      "Fast mode is unavailable for this model on this machine.",
    );
  return { ok: true, value: machine } as const;
}

export function deploymentBlocksWork(deploying: boolean) {
  return deploying ? failure("conflict", "Machine is deploying.") : undefined;
}

export function canSend(state: WorkState): boolean {
  return state === "running" || state === "completed";
}

export function answerTransition(
  state: WorkState,
  previous: QuestionState | undefined,
  command: Extract<
    ClientCommand,
    { type: "answerDecision" | "answerApproval" }
  >,
) {
  if (previous === "answered")
    return failure("alreadyAnswered", "Someone has already answered.");
  const decision = command.type === "answerDecision";
  const pending = decision
    ? state === "awaitingDecision"
    : state === "awaitingApproval" || state === "paused";
  if (previous === "pending" && pending) {
    return {
      ok: true,
      value: {
        previous,
        state: !decision && command.answer === "stop" ? state : "running",
      },
    } as const;
  }
  if (
    previous === "expired" &&
    state === "idleWithTodo" &&
    !decision &&
    command.answer === "allow"
  ) {
    return { ok: true, value: { previous, state: "running" } } as const;
  }
  return failure("conflict", "Question is no longer accepting an answer.");
}

export function interruptedWorks(
  works: Work[],
  activeWorkIds: ReadonlySet<WorkId>,
): Work[] {
  return works.filter(
    (work) => !isTerminal(work.state) && !activeWorkIds.has(work.id),
  );
}

export function failure(
  code: Extract<Result, { ok: false }>["error"]["code"],
  message: string,
) {
  return { ok: false, error: { code, message } } as const;
}
