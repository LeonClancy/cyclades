import {
  AgentSchema,
  type ApprovalId,
  ApprovalIdSchema,
  type ClientCommand,
  EffortSchema,
  ModelNameSchema,
} from "@cyclades/contract";
import type { ChatMenuKind } from "./commands";

type ApprovalAnswer = Extract<
  ClientCommand,
  { type: "answerApproval" }
>["answer"];

export function decisionButton(index: number) {
  return `d:${index}`;
}

export function approvalButton(
  answer: ApprovalAnswer,
  approvalId?: ApprovalId,
) {
  return approvalId === undefined ? `a:${answer}` : `a:${answer}:${approvalId}`;
}

export const deployConfirmButton = "dc";
export const deployCancelButton = "dx";
export const mergeButton = "m";

const prefix = { provider: "cp", model: "cm", effort: "ce", fast: "cf" };

export function settingButton(kind: ChatMenuKind, value: string) {
  const data = `${prefix[kind]}:${value}`;
  return parseCallback(data)?.type === "switch" ? data : undefined;
}

export function parseCallback(data: string) {
  if (Buffer.byteLength(data, "utf8") > 64 || data.trim() !== data)
    return undefined;
  switch (data) {
    case deployConfirmButton:
      return { type: "deployConfirm" } as const;
    case deployCancelButton:
      return { type: "deployCancel" } as const;
    case mergeButton:
      return { type: "merge" } as const;
    case "a:allow":
      return { type: "approval", answer: "allow" } as const;
    case "a:deny":
      return { type: "approval", answer: "deny" } as const;
    case "a:stop":
      return { type: "approval", answer: "stop" } as const;
  }
  const approval = /^a:(allow|deny):(.+)$/.exec(data);
  if (approval !== null) {
    const answer = approval[1];
    const approvalId = ApprovalIdSchema.safeParse(approval[2]).data;
    if ((answer === "allow" || answer === "deny") && approvalId !== undefined)
      return { type: "approval", answer, approvalId } as const;
  }
  const value = data.slice(3);
  switch (data.slice(0, 3)) {
    case "cp:": {
      const agent = AgentSchema.safeParse(value).data;
      if (agent !== undefined) return { type: "switch", agent } as const;
      break;
    }
    case "cm:": {
      if (value === "default") return { type: "switch", model: null } as const;
      const model = ModelNameSchema.safeParse(value).data;
      if (model !== undefined) return { type: "switch", model } as const;
      break;
    }
    case "ce:": {
      if (value === "default") return { type: "switch", effort: null } as const;
      const effort = EffortSchema.safeParse(value).data;
      if (effort !== undefined) return { type: "switch", effort } as const;
      break;
    }
    case "cf:":
      if (value === "0" || value === "1")
        return { type: "switch", fast: value === "1" } as const;
      break;
  }
  const match = /^d:(0|[1-9][0-9]{0,8})$/.exec(data);
  const index = match?.[1];
  if (index !== undefined)
    return { type: "decision", index: Number(index) } as const;
}
