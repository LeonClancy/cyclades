import type {
  ChatHandoffMessage,
  ChatSession,
  Machine,
  MachineId,
} from "@cyclades/contract";
import { agentTarget, failure } from "./routing";

type ChatSettings = Pick<ChatSession, "agent" | "model" | "effort">;
type NativeChat = Pick<ChatSession, "agent"> & { machineId: MachineId };

export function chatTarget(
  machines: Machine[],
  name: string | null,
  preferredId: MachineId | null,
  { agent, model, effort }: ChatSettings,
) {
  if (name !== null) {
    const machine = machines.find((candidate) => candidate.name === name);
    if (machine === undefined) return failure("notFound", "Machine not found.");
    if (!machine.online) return failure("offline", "Machine is offline.");
    return agentTarget(machine, agent, model ?? undefined, effort ?? undefined);
  }
  const eligible = machines.filter(
    (machine) =>
      machine.online &&
      agentTarget(machine, agent, model ?? undefined, effort ?? undefined).ok,
  );
  const machine = eligible.find(({ id }) => id === preferredId) ?? eligible[0];
  return machine === undefined
    ? failure("unavailable", "No online machine supports these chat settings.")
    : ({ ok: true, value: machine } as const);
}

export function needsChatHandoff(
  native: NativeChat | undefined,
  next: NativeChat,
): boolean {
  return native?.agent !== next.agent || native.machineId !== next.machineId;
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
