import { z } from "zod";

export const WorkIdSchema = z.uuid().brand<"WorkId">();
export const MachineIdSchema = z.uuid().brand<"MachineId">();
export const ApprovalIdSchema = z.uuid().brand<"ApprovalId">();
export const DecisionIdSchema = z.uuid().brand<"DecisionId">();
export const MachineNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
export const RepoNameSchema = MachineNameSchema;
export const OidSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const DiffStatSchema = z.strictObject({
  files: z.int().nonnegative(),
  insertions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
});
export type DiffStat = z.infer<typeof DiffStatSchema>;

export type WorkId = z.infer<typeof WorkIdSchema>;
export type MachineId = z.infer<typeof MachineIdSchema>;
export type ApprovalId = z.infer<typeof ApprovalIdSchema>;
export type DecisionId = z.infer<typeof DecisionIdSchema>;

export const AgentSchema = z.enum(["claude", "codex", "gemini"]);
export type Agent = z.infer<typeof AgentSchema>;
export const EffortSchema = z.enum([
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
export type Effort = z.infer<typeof EffortSchema>;
export const ModelNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/[\]-]{0,127}$/);
export type ModelName = z.infer<typeof ModelNameSchema>;

export const ModelOptionSchema = z.strictObject({
  id: ModelNameSchema,
  name: z.string().min(1).max(128),
  description: z.string().min(1).max(256).optional(),
  isDefault: z.boolean().optional(),
  efforts: z.array(EffortSchema).max(10).default([]),
  supportsFast: z.boolean().optional(),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

export const CapabilitiesSchema = z.strictObject({
  auditAllToolCalls: z.boolean(),
  pausableApproval: z.boolean(),
  steer: z.boolean(),
  resume: z.boolean(),
  fork: z.boolean(),
  structuredOutput: z.boolean(),
  contextInjection: z.boolean(),
  usage: z.enum(["full", "partial", "none"]),
  isolation: z.literal("builtin-sandbox"),
  web: z.boolean().optional(),
  effort: z.boolean().optional(),
  models: z.array(ModelNameSchema).optional(),
  modelCatalog: z.array(ModelOptionSchema).max(100).optional(),
  fast: z.boolean().optional(),
});
export const LimitsSchema = z.strictObject({
  maxTurns: z.int().positive().optional(),
  maxBudgetUsd: z.number().positive().optional(),
});
export type Limits = z.infer<typeof LimitsSchema>;
// An unset limit means the work runs without that limit.
export function limitsExhausted({ maxTurns, maxBudgetUsd }: Limits): boolean {
  return (
    (maxTurns !== undefined && maxTurns <= 0) ||
    (maxBudgetUsd !== undefined && maxBudgetUsd <= 0)
  );
}
export const WorkProfileSchema = z.strictObject({
  machine: MachineNameSchema.optional(),
  agent: AgentSchema,
  model: ModelNameSchema.optional(),
  effort: EffortSchema.optional(),
  tools: z.strictObject({ web: z.boolean() }),
  limits: LimitsSchema,
});
export type WorkProfile = z.infer<typeof WorkProfileSchema>;
export const ApprovalAnswerSchema = z.enum(["allow", "deny", "stop"]);
export const ApprovalActionSchema = z.strictObject({
  kind: z.enum([
    "shell",
    "read",
    "write",
    "network",
    "push",
    "pullRequest",
    "merge",
    "webAccess",
  ]),
  command: z.string().optional(),
  path: z.string().optional(),
  domain: z.string().optional(),
  branch: z.string().optional(),
});

const workFields = { workId: WorkIdSchema };
export const SendSchema = z.strictObject({
  type: z.literal("send"),
  ...workFields,
  text: z.string().min(1),
});
export const StopSchema = z.strictObject({
  type: z.literal("stop"),
  ...workFields,
});
export const StatusSchema = z.strictObject({
  type: z.literal("status"),
  ...workFields,
});
export const AnswerApprovalSchema = z.strictObject({
  type: z.literal("answerApproval"),
  ...workFields,
  approvalId: ApprovalIdSchema,
  answer: ApprovalAnswerSchema,
});
export const StartWorkSchema = z.strictObject({
  type: z.literal("start"),
  ...workFields,
  agent: AgentSchema,
  model: ModelNameSchema.optional(),
  effort: EffortSchema.optional(),
  prompt: z.string().min(1),
  limits: LimitsSchema.optional(),
  profile: WorkProfileSchema.optional(),
});
export const ExecutionCommandSchema = z.discriminatedUnion("type", [
  StartWorkSchema.extend({
    cwd: z.string().min(1),
    machineContext: z.string(),
    isolation: z.strictObject({
      environment: z.record(z.string(), z.string()),
      deniedPaths: z.array(z.string()),
      allowedDomains: z.array(z.string()),
      trustedRepo: z.boolean(),
    }),
  }),
  SendSchema,
  AnswerApprovalSchema,
  StopSchema,
  StatusSchema,
]);

export const NeedsDecisionSchema = z.strictObject({
  type: z.literal("needsDecision"),
  ...workFields,
  question: z.string().min(1),
  options: z.array(z.string().min(1)).min(2).optional(),
  hint: z.string().optional(),
});
const otherEvents = [
  z.strictObject({ type: z.literal("started"), ...workFields }),
  z.strictObject({
    type: z.literal("toolCall"),
    ...workFields,
    tool: z.string(),
    summary: z.string(),
  }),
  z.strictObject({
    type: z.literal("needsApproval"),
    ...workFields,
    approvalId: ApprovalIdSchema,
    action: ApprovalActionSchema,
    reason: z.string(),
    category: z.enum(["capability", "irreversible"]).optional(),
    pausable: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("approvalExpired"),
    ...workFields,
    approvalId: ApprovalIdSchema,
    action: ApprovalActionSchema,
  }),
  z.strictObject({
    type: z.literal("completed"),
    ...workFields,
    summary: z.string(),
    output: z.strictObject({
      branch: z.string().optional(),
      commit: z.string().optional(),
      pullRequest: z.string().optional(),
      diffStat: DiffStatSchema.optional(),
    }),
  }),
  z.strictObject({
    type: z.literal("failed"),
    ...workFields,
    reason: z.enum(["limitExceeded", "executionError", "interrupted"]),
  }),
  z.strictObject({ type: z.literal("stopped"), ...workFields }),
  z.strictObject({
    type: z.literal("usage"),
    ...workFields,
    inputTokens: z.int().nonnegative(),
    outputTokens: z.int().nonnegative(),
    costUsd: z.number().nonnegative().optional(),
  }),
] as const;

export const ExecutionEventSchema = z.discriminatedUnion("type", [
  NeedsDecisionSchema,
  ...otherEvents,
]);
export const PublishedEventSchema = z.discriminatedUnion("type", [
  NeedsDecisionSchema.extend({ decisionId: DecisionIdSchema }),
  ...otherEvents,
]);

export const WorkStateSchema = z.enum([
  "running",
  "awaitingDecision",
  "awaitingApproval",
  "paused",
  "idleWithTodo",
  "completed",
  "failed",
  "stopped",
]);

export type WorkState = z.infer<typeof WorkStateSchema>;
export const QuestionStateSchema = z.enum([
  "pending",
  "expired",
  "closed",
  "answered",
]);
export type QuestionState = z.infer<typeof QuestionStateSchema>;
export type ExecutionCommand = z.infer<typeof ExecutionCommandSchema>;
export type ExecutionEvent = z.infer<typeof ExecutionEventSchema>;
export type PublishedEvent = z.infer<typeof PublishedEventSchema>;

export function isTerminal(state: WorkState): boolean {
  return state === "completed" || state === "failed" || state === "stopped";
}

export function transition(
  state: WorkState,
  event: ExecutionEvent,
): WorkState | undefined {
  switch (event.type) {
    case "started":
    case "toolCall":
      return state === "running" ? state : undefined;
    case "usage":
      return state;
    case "needsDecision":
      return state === "running" ? "awaitingDecision" : undefined;
    case "needsApproval":
      return state === "running"
        ? event.pausable
          ? "paused"
          : "awaitingApproval"
        : undefined;
    case "approvalExpired":
      return state === "awaitingApproval" ? "idleWithTodo" : undefined;
    case "completed":
      return state === "running" ? "completed" : undefined;
    case "failed":
      return isTerminal(state) ? undefined : "failed";
    case "stopped":
      return isTerminal(state) ? undefined : "stopped";
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}
