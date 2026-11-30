import type {
  Agent,
  ArchonCommand,
  ChatMode,
  ChatToolCall,
  ChatUsage,
  DeploymentId,
  DeploymentPreview,
  DeploymentReport,
  DiffStat,
  ExecDeployCommand,
  ExecMergeParams,
  ExecutionEvent,
  Machine,
  MergeResult,
  ModelName,
  MotuArchonCallParams,
  MotuChatReportParams,
  Result,
  SessionId,
  WorkId,
  WorkProfile,
} from "@cyclades/contract";
import type { ToolCall, ToolDecision } from "../logic/tools";

export { summarizeChatToolInput } from "../logic/chat";
export { machineDeniedReadPaths, pathsOverlap } from "../logic/isolation";
export type { mergeFailure } from "../logic/merge";
export type { Report } from "../logic/outbox";
export type { ToolCall, ToolDecision } from "../logic/tools";

export type GitRemote = {
  url: string;
  baseBranch: string;
  sshKeyFile: string;
  knownHostsFile: string;
};

export type DeployConfig = { livePath: string; unit: string; stateDir: string };
export type Repo = {
  path: string;
  trusted: boolean;
  allowWeb: boolean;
  disabledTools: string[];
  pushDestination?: string | undefined;
  remote?: GitRemote | undefined;
  deploy?: DeployConfig | undefined;
};
export type Worktree = {
  path: string;
  cacheDir: string;
  branch: string;
  base: string;
  baseRef?: string;
  gitCommonDir: string;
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
  readablePaths: string[];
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
    readablePaths: string[];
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

export type ArchonMcpEndpoint = { url: string; token: string };
export type CreateArchonMcp = (
  callDelos: (command: ArchonCommand) => Promise<Result>,
) => AsyncDisposable & { endpoint: ArchonMcpEndpoint };
export type ChatSessionSettings = Pick<
  AgentConfig,
  "binaryPath" | "configDir"
> & {
  cwd: string;
  mode: ChatMode;
  instructions: string;
  environment: Record<string, string>;
  deniedPaths: string[];
  allowWeb: boolean;
  archonMcp: ArchonMcpEndpoint | undefined;
};
export type ProbeSettings = Pick<
  ChatSessionSettings,
  "cwd" | "environment" | "binaryPath" | "configDir"
> & {
  signal: AbortSignal;
};
export type ChatTurn = AgentOptions & {
  fast?: boolean | undefined;
  text: string;
  signal: AbortSignal;
  onCall?: (call: ChatToolCall) => void;
};
export type ChatRunResult = {
  reply: string;
  model?: ModelName | undefined;
  turns?: number | undefined;
  usage?: ChatUsage | undefined;
};
export type ChatSession = AsyncDisposable & {
  run(turn: ChatTurn): Promise<string | ChatRunResult>;
};
export type ChatAdapterFactory = (settings: ChatSessionSettings) => ChatSession;
export type ChatLink = {
  reportChat(params: MotuChatReportParams): Promise<void>;
  archonCall(params: MotuArchonCallParams): Promise<Result>;
};
type MotuChatPorts = {
  adapters: Partial<Record<Agent, ChatAdapterFactory | undefined>>;
  createArchonMcp: CreateArchonMcp;
  prepare(sessionId: SessionId): Promise<AsyncDisposable & { path: string }>;
};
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
  kind: "tools" | "tool" | "finished" | "git";
  time: string;
  tools?: string[];
  tool?: string;
  input?: unknown;
  decision?: string;
  reason?: string;
};

export type RefreshBaseResult =
  | { ok: true; base: string }
  | { ok: false; reason: "network" | "rejected" };
export type GitFailure = (reason: string) => Promise<void>;

export type MotuPorts = {
  chat?: MotuChatPorts;
  readLive(
    repo: Repo & { deploy: DeployConfig },
    to: string,
    signal: AbortSignal,
  ): Promise<Pick<DeploymentPreview, "from" | "titles">>;
  requestDeploy(
    config: DeployConfig,
    request: Extract<ExecDeployCommand, { method: "exec.deploy" }>["params"],
    signal: AbortSignal,
  ): Promise<"queued" | "rejected" | "unknown">;
  readDeployResult(directory: string): Promise<
    | ({
        deploymentId: DeploymentId | null;
        key: string;
      } & Omit<Extract<DeploymentReport, { type: "finished" }>, "type">)
    | undefined
  >;
  markDeployReported(directory: string, key: string): Promise<void>;

  prepare(repo: Repo, workId: WorkId, signal: AbortSignal): Promise<Worktree>;
  refreshBase(
    repo: Repo,
    signal: AbortSignal,
    onFailure?: GitFailure,
  ): Promise<RefreshBaseResult>;
  fastForwardBase(
    repo: Repo,
    target: Pick<ExecMergeParams, "branch" | "commit">,
    signal: AbortSignal,
    onFailure?: GitFailure,
  ): Promise<MergeResult>;
  publish(
    repo: Repo,
    worktree: Worktree,
    signal: AbortSignal,
    onFailure?: GitFailure,
  ): Promise<{ branch: string; commit?: string; diffStat?: DiffStat }>;
  audit(workId: WorkId, entry: Audit): Promise<void>;
  adapters: Record<Agent, AgentAdapter | undefined>;
};
