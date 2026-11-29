import { z } from "zod";

const id = z.string().min(1);
const count = z.int().nonnegative();
const rpcId = z.union([z.int(), id]);
const version = { jsonrpc: z.literal("2.0") };

export const RpcFrame = z.union([
  z.strictObject({ ...version, id: rpcId, result: z.json() }),
  z.strictObject({
    ...version,
    id: rpcId.nullable(),
    error: z.object({
      code: z.int(),
      message: z.string(),
      data: z.json().optional(),
    }),
  }),
  z.strictObject({
    ...version,
    id: rpcId.optional(),
    method: id,
    params: z.json().optional(),
  }),
]);
export type IncomingCall = Extract<
  z.infer<typeof RpcFrame>,
  { method: string }
>;

export const Initialize = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({
    _meta: z.object({
      antigravity: z.object({
        systemPrompt: z.object({ append: z.literal(true) }),
      }),
    }),
  }),
});
export const NewSession = z.object({ sessionId: id });
const Tokens = z.object({
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  input: count.optional(),
  output: count.optional(),
});
export const Prompt = z.object({
  stopReason: z.enum([
    "end_turn",
    "max_tokens",
    "max_turn_requests",
    "refusal",
    "cancelled",
  ]),
  usage: Tokens.nullish(),
});
const ToolFields = z.object({
  toolCallId: id,
  title: z.string().optional(),
  kind: z.string().optional(),
  status: z.enum(["pending", "in_progress", "completed", "failed"]).optional(),
  locations: z.array(z.object({ path: id, line: count.nullish() })).nullish(),
  name: id.optional(),
  args: z.json().optional(),
  rawInput: z.json().optional(),
});
const ToolContent = z.discriminatedUnion("sessionUpdate", [
  z.object({
    sessionUpdate: z.literal("agent_message_chunk"),
    content: z.looseObject({ type: id, text: z.string().optional() }),
  }),
  ToolFields.extend({ sessionUpdate: z.literal("tool_call") }),
  ToolFields.extend({ sessionUpdate: z.literal("tool_call_update") }),
  z.object({
    sessionUpdate: z.literal("usage_update"),
    used: count,
    size: count,
    cost: z.json().optional(),
  }),
]);
export const knownUpdates = new Set<string>(
  ToolContent.options.map(({ shape }) => shape.sessionUpdate.value),
);
export const UpdateEnvelope = z.object({
  sessionId: id,
  update: z.object({ sessionUpdate: id }),
});
export const SessionUpdate = z.object({ sessionId: id, update: ToolContent });
export const Permission = z.object({
  sessionId: id,
  toolCall: ToolFields,
  options: z
    .array(
      z.object({
        optionId: id,
        name: id,
        kind: z.enum([
          "allow_once",
          "allow_always",
          "reject_once",
          "reject_always",
        ]),
      }),
    )
    .min(1),
});
export type ToolUpdate = z.infer<typeof ToolFields>;
export const ActionArgs = z.looseObject({
  command: z.string().optional(),
  CommandLine: z.string().optional(),
  command_line: z.string().optional(),
  cwd: id.optional(),
  Cwd: id.optional(),
  path: id.optional(),
  file_path: id.optional(),
  filePath: id.optional(),
  AbsolutePath: id.optional(),
  TargetFile: id.optional(),
  DirectoryPath: id.optional(),
  SourceFile: id.optional(),
  DestinationFile: id.optional(),
  SearchPath: id.optional(),
  paths: z.array(id).optional(),
});
export const PlainOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), summary: id }),
  z.object({
    status: z.literal("needs_decision"),
    question: id,
    options: z.array(id).min(2).optional(),
    hint: id.optional(),
  }),
  z.object({ status: z.literal("needs_web"), reason: id }),
]);
