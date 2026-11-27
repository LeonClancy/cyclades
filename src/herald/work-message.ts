import type { WorkEvent } from "../contract";

type WorkMessageEvent = Extract<WorkEvent, {
  type: "needsDecision" | "needsApproval" | "approvalExpired" | "completed" | "failed";
}>;

const separator = "──────────";

export function workMessage(repo: string, event: WorkMessageEvent) {
  const label = `[${repo} ${event.workId.slice(0, 8)}]`;
  let title: string;
  let fields: (string | undefined)[];
  let intro: string;
  switch (event.type) {
    case "needsDecision":
      title = "原題";
      fields = [event.question, ...(event.options ?? []), event.hint];
      intro = `${repo} 的工作需要你回答一個問題。`;
      break;
    case "needsApproval":
    case "approvalExpired": {
      title = "原動作";
      const { command, path, domain, branch } = event.action;
      fields = [command, path, domain, branch, event.type === "needsApproval" && event.reason !== undefined
        ? `Claude 提供的理由：${event.reason}` : undefined];
      intro = event.type === "approvalExpired"
        ? `${repo} 的動作核准已逾時。請查看原動作，再決定是否重試。`
        : `${repo} 的工作需要你核准下列動作。`;
      break;
    }
    case "completed":
      title = "原摘要";
      fields = [event.summary];
      intro = `${repo} 的工作已完成。`;
      break;
    case "failed":
      title = "原錯誤";
      fields = [event.detail];
      intro = `${repo} 的工作失敗。`;
      break;
  }
  const heading = `${title}\n${label}`;
  const raw = [heading, ...fields.filter((field) => field !== undefined)].join("\n");
  const prefix = `${intro}\n\n${separator}\n`;
  return {
    text: prefix + raw,
    caption: `${prefix}${heading}\n完整原文請看附件。`,
    raw,
  };
}
