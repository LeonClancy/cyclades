import {
  type ClientCommand,
  isTerminal,
  type Machine,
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
      return role === "cli";
    case "redeemPairing":
      return role === "telegram";
    default:
      return role === "cli" || role === "telegram";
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
  return { ok: true, value: machine } as const;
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
