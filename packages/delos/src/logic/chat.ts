import type {
  ChatHandoffMessage,
  ChatSession,
  Machine,
  MachineId,
} from "@cyclades/contract";
import { agentTarget, failure } from "./routing";

type ChatSettings = Pick<ChatSession, "agent" | "model" | "effort"> & {
  fast?: boolean;
};
type NativeChat = Pick<ChatSession, "agent"> & {
  machineId: MachineId;
  web?: boolean;
};

export function chatTarget(
  machines: Machine[],
  name: string | null,
  preferredId: MachineId | null,
  { agent, model, effort, fast }: ChatSettings,
) {
  const target = (machine: Machine, fastMode?: boolean) =>
    agentTarget(
      machine,
      agent,
      model ?? undefined,
      effort ?? undefined,
      fastMode,
    );
  if (name !== null) {
    const machine = machines.find((candidate) => candidate.name === name);
    if (machine === undefined) return failure("notFound", "Machine not found.");
    if (!machine.online) return failure("offline", "Machine is offline.");
    return target(machine, fast);
  }
  const online = machines.filter((machine) => machine.online);
  const eligible = online.filter((machine) => target(machine, fast).ok);
  const machine = eligible.find(({ id }) => id === preferredId) ?? eligible[0];
  if (machine !== undefined) return { ok: true, value: machine } as const;
  if (fast === true) {
    const compatible = online.find((machine) => target(machine).ok);
    if (compatible !== undefined) return target(compatible, fast);
  }
  return failure(
    "unavailable",
    "No online machine supports these chat settings.",
  );
}

export function needsChatHandoff(
  native: NativeChat | undefined,
  next: NativeChat,
): boolean {
  return (
    native?.agent !== next.agent ||
    native.machineId !== next.machineId ||
    (native.web ?? false) !== (next.web ?? false)
  );
}

export function chatHandoff(history: readonly ChatHandoffMessage[]) {
  const result: ChatHandoffMessage[] = [];
  let remaining = 16_000;
  for (const { role, speaker, text } of history.slice(-30).reverse()) {
    remaining -= speaker?.length ?? 0;
    if (remaining <= 0) break;
    const clipped = text.slice(-remaining).replace(/^[\uDC00-\uDFFF]/u, "");
    if (clipped !== "") result.push({ role, speaker, text: clipped });
    remaining -= clipped.length;
    if (clipped.length < text.length) break;
  }
  return result.reverse();
}

export function groupChatText(text: string, speaker: string): string {
  const name = speaker.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  return name === "" ? text : `${name}: ${text}`;
}
