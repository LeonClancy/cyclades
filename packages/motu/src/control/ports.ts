import type { ExecutionEvent, WorkId, WorkProfile } from "@cyclades/contract";
import type { ToolCall, ToolDecision } from "../logic/tools";

export type { Report } from "../logic/outbox";
export type { ToolCall, ToolDecision } from "../logic/tools";

export type Repo = {
  path: string;
  trusted: boolean;
  allowWeb: boolean;
  disabledTools: string[];
  pushDestination: string;
};
export type Worktree = {
  path: string;
  branch: string;
  base: string;
  gitMetadata: string[];
  gitWritable: string[];
  tracked: string[];
};

export type MotuSettings = {
  name: string;
  dataDir: string;
  repos: Record<string, Repo>;
  environment: Readonly<Record<string, string | undefined>>;
  extraEnv: string[];
  deniedPaths: string[];
  allowedDomains: string[];
  allowWeb: boolean;
  privatePaths: string[];
  home: string;
};

export type SessionSettings = {
  workId: WorkId;
  machine: string;
  worktree: Worktree;
  environment: Record<string, string>;
  deniedPaths: string[];
  allowedDomains: string[];
  trusted: boolean;
};
export type TurnResult =
  | { type: "completed"; summary: string }
  | {
      type: "decision";
      question: string;
      options?: string[] | undefined;
      hint?: string | undefined;
    }
  | { type: "web"; reason: string }
  | { type: "deferred"; call: ToolCall }
  | {
      type: "failed";
      reason: Extract<ExecutionEvent, { type: "failed" }>["reason"];
    };
export type Turn = {
  text: string | undefined;
  tools: string[];
  limits: WorkProfile["limits"];
  answer?: "allow" | "deny";
  signal: AbortSignal;
  onTools(tools: string[]): Promise<boolean>;
  onTool(
    call: ToolCall,
    replay?: "allow" | "deny",
    denyReason?: string,
  ): Promise<ToolDecision>;
  onUsage(
    usage: Omit<Extract<ExecutionEvent, { type: "usage" }>, "workId" | "type">,
    turns: number,
  ): void;
};
export type Session = Disposable & {
  run(turn: Turn): Promise<TurnResult>;
  steer(text: string): boolean;
  interrupt(): Promise<void>;
};

export type Audit = {
  kind: "tools" | "tool" | "finished";
  time: string;
  tools?: string[];
  tool?: string;
  input?: unknown;
  decision?: string;
  reason?: string;
};

export type MotuPorts = {
  prepare(repo: Repo, workId: WorkId, signal: AbortSignal): Promise<Worktree>;
  publish(
    repo: Repo,
    worktree: Worktree,
    signal: AbortSignal,
  ): Promise<{ branch: string; commit?: string }>;
  audit(workId: WorkId, entry: Audit): Promise<void>;
  session(settings: SessionSettings): Session;
};
