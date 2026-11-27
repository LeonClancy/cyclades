import type { NarratedEvent } from "./narrator";

const separator = "──────────";

export function workMessage(repo: string, event: NarratedEvent, intro?: string) {
  const label = `[${repo} ${event.workId.slice(0, 8)}]`;
  let title: string;
  let fields: (string | undefined)[];
  let fallback: string;
  switch (event.type) {
    case "needsDecision":
      title = "原題";
      fields = [event.question, ...(event.options ?? []), event.hint];
      fallback = `艦長，${repo} 那件工作想先確認一件事。請看下面的問題再作答。`;
      break;
    case "needsApproval":
    case "approvalExpired": {
      title = "原動作";
      const { command, path, domain, branch } = event.action;
      fields = [command, path, domain, branch, event.type === "needsApproval" && event.reason !== undefined
        ? `Claude 提供的理由：${event.reason}` : undefined];
      fallback = event.type === "approvalExpired"
        ? `艦長，${repo} 那件工作的核准等太久了。請確認下面的動作，再決定是否重試。`
        : `艦長，${repo} 那件工作有個動作需要你同意。請先看看它要做什麼。`;
      break;
    }
    case "completed":
      title = "原摘要";
      fields = [event.summary];
      fallback = `艦長，${repo} 那件工作做完了。這是工作的回報。`;
      break;
    case "failed":
      title = "原錯誤";
      fields = [event.detail];
      fallback = `艦長，${repo} 那件工作遇到問題。下面是工作回報的細節。`;
      break;
  }
  const heading = `${title}\n${label}`;
  const raw = [heading, ...fields.filter((field) => field !== undefined)].join("\n");
  const prefix = `${intro ?? fallback}\n\n${separator}\n`;
  return {
    text: prefix + raw,
    caption: `${prefix}${heading}\n完整原文請看附件。`,
    raw,
  };
}
