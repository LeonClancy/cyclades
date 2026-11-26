import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Usage, WorkEvent } from "../../../contract";

type ResultEvent = Extract<WorkEvent, { type: "needsDecision" | "completed" | "failed" }>;
type WithoutMeta<T> = T extends WorkEvent ? Omit<T, "workId" | "at"> : never;
export type EventBody = WithoutMeta<WorkEvent>;

export const outputFormat = {
  type: "json_schema",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["status", "summary"],
    properties: {
      status: { enum: ["done", "needs_decision"] },
      summary: { type: "string", minLength: 1 },
      question: { type: "string", minLength: 1 },
      options: { type: "array", items: { type: "string", minLength: 1 } },
      hint: { type: "string", minLength: 1 },
    },
  },
} as const;

export function resultEvent(result: SDKResultMessage): WithoutMeta<ResultEvent> {
  if (result.subtype !== "success") {
    const reason = result.subtype === "error_max_turns" || result.subtype === "error_max_budget_usd" ? "limit"
      : result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools" ? "interrupted"
      : "execution";
    const detail = [result.subtype, result.startup_failure_reason, ...result.errors].filter(Boolean).join(" | ");
    return { type: "failed", reason, detail };
  }
  if (result.is_error || result.deferred_tool_use) {
    return { type: "failed", reason: "execution", detail: result.stop_reason ?? result.result };
  }
  const output = result.structured_output;
  if (output && typeof output === "object" && "status" in output && "summary" in output
    && typeof output.summary === "string" && output.summary.trim()) {
    if (output.status === "done") return { type: "completed", summary: output.summary, artifacts: {} };
    if (output.status === "needs_decision" && "question" in output && typeof output.question === "string" && output.question.trim()) {
      const options = "options" in output && Array.isArray(output.options)
        && output.options.every((option) => typeof option === "string" && option.trim()) ? output.options : undefined;
      const hint = "hint" in output && typeof output.hint === "string" ? output.hint : undefined;
      return { type: "needsDecision", question: output.question, options, hint };
    }
  }
  return { type: "failed", reason: "execution", detail: "Claude 未回傳有效的 structured output" };
}

export function modelUsage(result: SDKResultMessage): Usage {
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0 };
  for (const model of Object.values(result.modelUsage)) {
    usage.inputTokens += model.inputTokens;
    usage.outputTokens += model.outputTokens;
    usage.cacheReadInputTokens += model.cacheReadInputTokens;
    usage.cacheCreationInputTokens += model.cacheCreationInputTokens;
    usage.costUsd += model.costUSD;
  }
  return usage;
}
