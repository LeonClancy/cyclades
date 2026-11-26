export interface IsolationConfig {
  extraEnv: string[];
  extraDenyRead: string[];
  allowedDomains: string[];
  trustedRepos: string[];
  approvalTimeoutMs: number;
}

export interface Start {
  workId: string;
  agent: "claude" | "codex" | "gemini";
  cwd: string;
  prompt: string;
  machineContext: string;
  maxTurns: number;
  maxBudgetUsd: number;
  isolation: IsolationConfig;
}

export type ApprovalAnswer = "allow" | "deny" | "stop";

export type Command = { type: "start" } & Start
  | { type: "send"; workId: string; text: string }
  | { type: "answerApproval"; workId: string; approvalId: string; answer: ApprovalAnswer }
  | { type: "stop" | "status"; workId: string };

export interface Action {
  kind: "remoteWrite" | "externalDelete" | "shell";
  command: string;
  path?: string;
  domain?: string;
  branch?: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUsd: number;
}

export type WorkEvent = { workId: string; at: string } & (
  | { type: "started" }
  | { type: "toolCall"; tool: string; summary: string }
  | { type: "needsDecision"; question: string; options?: string[]; hint?: string }
  | { type: "needsApproval"; approvalId: string; action: Action; reason?: string; pausable: boolean }
  | { type: "approvalExpired"; approvalId: string; action: Action }
  | { type: "completed"; summary: string; artifacts: { branch?: string; commit?: string; pr?: string } }
  | { type: "failed"; reason: "limit" | "execution" | "interrupted"; detail: string }
  | { type: "stopped" }
  | ({ type: "usage" } & Usage)
);

export interface Capabilities {
  auditAllToolCalls: boolean;
  pausableApproval: boolean;
  steer: boolean;
  resume: boolean;
  fork: boolean;
  structuredOutput: boolean;
  contextInjection: boolean;
  usage: boolean;
  isolation: "builtin-sandbox";
}

export type WorkState = "running" | "awaitingDecision" | "awaitingApproval"
  | "paused" | "idleWithTodo" | "completed" | "failed" | "stopped";

const transitions: Record<WorkState, readonly WorkState[]> = {
  running: ["awaitingDecision", "awaitingApproval", "completed", "failed", "stopped", "idleWithTodo"],
  awaitingDecision: ["running", "stopped"],
  awaitingApproval: ["running", "paused", "idleWithTodo", "failed", "stopped"],
  paused: ["running", "stopped"],
  idleWithTodo: ["running", "stopped"],
  completed: ["running", "stopped"],
  failed: [],
  stopped: [],
};

export function transition(current: WorkState, next: WorkState): WorkState {
  if (!transitions[current].includes(next)) throw new Error(`Invalid transition: ${current} -> ${next}`);
  return next;
}
