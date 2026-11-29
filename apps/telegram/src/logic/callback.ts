import type { ClientCommand } from "@cyclades/contract";

type ApprovalAnswer = Extract<
  ClientCommand,
  { type: "answerApproval" }
>["answer"];

export function decisionButton(index: number) {
  return `d:${index}`;
}

export function approvalButton(answer: ApprovalAnswer) {
  return `a:${answer}`;
}

export function parseCallback(data: string) {
  if (data.length > 64) return undefined;
  switch (data) {
    case "a:allow":
      return { type: "approval", answer: "allow" } as const;
    case "a:deny":
      return { type: "approval", answer: "deny" } as const;
    case "a:stop":
      return { type: "approval", answer: "stop" } as const;
  }
  const match = /^d:(0|[1-9][0-9]{0,8})$/.exec(data);
  const index = match?.[1];
  if (index !== undefined)
    return { type: "decision", index: Number(index) } as const;
}
