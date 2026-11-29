import { cleanText } from "./redaction";
import { classifyShell, commandSummary } from "./shell";

export type ToolCall = {
  id: string;
  tool: string;
  input: unknown;
  command?: string | undefined;
  path?: string | undefined;
  description?: string | undefined;
  unsafe?: boolean | undefined;
};
export type ToolDecision = {
  kind: "allow" | "deny" | "approval";
  reason: string;
};
export function decideTool(
  call: Omit<ToolCall, "id">,
  tools: string[],
  cwd: string,
): ToolDecision {
  if (call.unsafe)
    return { kind: "deny", reason: "Sandbox bypass is forbidden." };
  if (call.tool === "StructuredOutput")
    return { kind: "allow", reason: "Structured response." };
  if (!tools.includes(call.tool))
    return { kind: "deny", reason: "Tool is outside the work allowlist." };
  if (call.tool !== "Bash")
    return { kind: "allow", reason: "Tool is on the work allowlist." };
  if (call.command === undefined)
    return { kind: "deny", reason: "Missing shell command." };
  const decision = classifyShell(call.command, cwd);
  if (decision === "publish")
    return {
      kind: "deny",
      reason:
        "Motu automatically pushes the work branch when the work completes. Pushing to other branches and creating or merging pull requests are outside this work's scope. If you need those actions, tell the operator in your structured output.",
    };
  if (decision === "deny")
    return { kind: "deny", reason: "Access to a protected path is forbidden." };
  if (decision === "approval")
    return {
      kind: "approval",
      reason: "External or irreversible shell action.",
    };
  return { kind: "allow", reason: "Sandboxed shell command." };
}

export function toolSummary(
  call: Omit<ToolCall, "id">,
  tools: string[],
  secrets: string[],
): string {
  if (!tools.includes(call.tool)) return "Unknown tool";
  const summary =
    call.tool === "Bash"
      ? commandSummary(call.command ?? "")
      : call.path === undefined
        ? call.tool
        : `${call.tool} ${call.path}`;
  return cleanText(summary, secrets, { maxBytes: 200, singleLine: true });
}
