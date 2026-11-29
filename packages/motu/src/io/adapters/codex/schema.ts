import { z } from "zod";

const id = z.string().min(1);
const count = z.int().nonnegative();
const rpcId = z.union([z.string(), z.int()]);
const version = { jsonrpc: z.literal("2.0").optional() };

// app-server uses newline-delimited JSON-RPC with the version member omitted.
export const RpcFrame = z.union([
  z.strictObject({ ...version, id: rpcId, result: z.json() }),
  z.strictObject({
    ...version,
    id: rpcId,
    error: z.object({
      code: z.int(),
      message: z.string(),
      data: z.json().optional(),
    }),
  }),
  z.strictObject({
    ...version,
    method: id,
    id: rpcId.optional(),
    params: z.json().optional(),
    emittedAtMs: z.int().nonnegative().optional(),
  }),
]);
export type IncomingCall = Extract<
  z.infer<typeof RpcFrame>,
  { method: string }
>;

export const Initialized = z.object({
  userAgent: id,
  codexHome: id,
  platformFamily: id,
  platformOs: id,
});
export const ConfigRead = z.object({
  config: z.object({
    mcp_servers: z.record(id, z.record(z.string(), z.json())).default({}),
  }),
});
export const ApprovalPolicy = z.object({
  granular: z.object({
    sandbox_approval: z.literal(false),
    rules: z.literal(true),
    skill_approval: z.literal(false),
    request_permissions: z.literal(false),
    mcp_elicitations: z.literal(false),
  }),
});
export const ThreadStarted = z.object({
  thread: z.object({ id }),
  activePermissionProfile: z.object({ id: z.literal("cyclades") }),
  approvalsReviewer: z.literal("user"),
  approvalPolicy: ApprovalPolicy,
  sandbox: z.object({ type: z.literal("workspaceWrite") }),
});
const ItemBase = z.looseObject({ type: id, id });
export const CommandItem = ItemBase.extend({
  type: z.literal("commandExecution"),
  command: id,
  cwd: id,
});
export const FileItem = ItemBase.extend({
  type: z.literal("fileChange"),
  changes: z.array(z.object({ path: id })),
});
export const AgentMessage = ItemBase.extend({
  type: z.literal("agentMessage"),
  text: z.string(),
  phase: z.enum(["commentary", "partial_answer", "final_answer"]).nullish(),
});
const turn = z.object({
  id,
  status: z.enum(["inProgress", "completed", "failed", "interrupted"]),
  items: z.array(ItemBase),
});
const turnScope = { threadId: id, turnId: id };
export const TurnStarted = z.object({
  turn: turn.extend({ status: z.literal("inProgress") }),
});
export const TurnSteered = z.object({ turnId: id });
export const TurnInterrupted = z.strictObject({});
export const Notifications = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("turn/started"),
    params: TurnStarted.extend({ threadId: id }),
  }),
  z.object({
    method: z.literal("turn/completed"),
    params: z.object({ threadId: id, turn }),
  }),
  z.object({
    method: z.literal("item/started"),
    params: z.object({ ...turnScope, item: ItemBase }),
  }),
  z.object({
    method: z.literal("item/completed"),
    params: z.object({ ...turnScope, item: ItemBase }),
  }),
  z.object({
    method: z.literal("thread/tokenUsage/updated"),
    params: z.object({
      ...turnScope,
      tokenUsage: z.object({
        total: z.object({ inputTokens: count, outputTokens: count }),
      }),
    }),
  }),
]);
export const notificationMethods = new Set<string>(
  Notifications.options.map(({ shape }) => shape.method.value),
);
export const Requests = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("item/commandExecution/requestApproval"),
    params: z.object({
      ...turnScope,
      itemId: id,
      kind: z.enum(["command", "humanCommand", "writeStdin"]),
      command: id.nullish(),
      cwd: id.nullish(),
      reason: z.string().nullish(),
      networkApprovalContext: z
        .object({
          host: id,
          protocol: z.enum(["http", "https", "socks5Tcp", "socks5Udp"]),
        })
        .nullish(),
    }),
  }),
  z.object({
    method: z.literal("item/fileChange/requestApproval"),
    params: z.object({
      ...turnScope,
      itemId: id,
      grantRoot: id.nullish(),
      reason: z.string().nullish(),
    }),
  }),
  z.object({
    method: z.literal("item/tool/requestUserInput"),
    params: z.object({
      ...turnScope,
      itemId: id,
      questions: z.array(z.object({ id, question: id, isSecret: z.boolean() })),
    }),
  }),
]);
export type ServerRequest = z.infer<typeof Requests>;

const Output = z.strictObject({
  status: z.enum(["done", "needs_decision", "needs_web"]),
  summary: id.nullable(),
  question: id.nullable(),
  options: z.array(id).nullable(),
  hint: id.nullable(),
  reason: id.nullable(),
});
const { $schema: _schema, ...outputSchema } = z.toJSONSchema(Output, {
  target: "draft-7",
});

export { outputSchema };
export const StructuredOutput = Output.refine((value) => {
  if (value.status === "done") return value.summary !== null;
  if (value.status === "needs_decision") return value.question !== null;
  return value.reason !== null;
});
