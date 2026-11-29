import type {
  Agent,
  ExecutionEvent,
  Machine,
  WorkId,
  WorkProfile,
} from "@cyclades/contract";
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

type AgentOptions = Pick<WorkProfile, "model" | "effort">;
type AgentConfig = AgentOptions & {
  enabled: boolean;
  binaryPath?: string | undefined;
  configDir?: string | undefined;
};

export type MotuSettings = {
  agents?: Partial<Record<Agent, AgentConfig>>;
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

export type SessionSettings = AgentOptions &
  Pick<AgentConfig, "binaryPath" | "configDir"> & {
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
type ApprovalAction = Extract<
  ExecutionEvent,
  { type: "needsApproval" }
>["action"];
export type Turn = AgentOptions & {
  text: string | undefined;
  tools: string[];
  limits: WorkProfile["limits"];
  answer?: "allow" | "deny";
  signal: AbortSignal;
  onStarted(): void;
  onTools(tools: string[]): Promise<boolean>;
  onTool(
    call: Omit<ToolCall, "id">,
    replay?: "allow" | "deny",
    denyReason?: string,
  ): Promise<ToolDecision>;
  onApproval(action: ApprovalAction, reason: string): Promise<"allow" | "deny">;
  onUsage(
    usage: Omit<Extract<ExecutionEvent, { type: "usage" }>, "workId" | "type">,
    turns: number,
  ): void;
};
export type Session = Disposable &
  Partial<AsyncDisposable> & {
    // Resolves when the child exits unexpectedly, even if a callback is pending.
    exited?: Promise<void>;
    run(turn: Turn): Promise<TurnResult>;
    steer(text: string): boolean;
    interrupt(): Promise<void>;
  };

export type AdapterFactory = (settings: SessionSettings) => Session;
type Capabilities = NonNullable<Machine["capabilities"][Agent]>;
type AgentAdapter =
  | {
      capabilities: Capabilities & { pausableApproval: true };
      create: AdapterFactory;
    }
  | {
      capabilities: Capabilities & { pausableApproval: false };
      create(settings: SessionSettings): Session & { exited: Promise<void> };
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
  adapters: Record<Agent, AgentAdapter | undefined>;
};
