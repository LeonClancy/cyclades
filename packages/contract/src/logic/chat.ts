import { z } from "zod";
import {
  AgentSchema,
  ApprovalIdSchema,
  EffortSchema,
  MachineIdSchema,
  MachineNameSchema,
  ModelNameSchema,
} from "./execution";
import { IdentityBindingSchema, TelegramChannelSchema } from "./identity";

export const SessionIdSchema = z.uuid().brand<"SessionId">();
export const ChatTurnIdSchema = z.uuid().brand<"ChatTurnId">();
export const ChatMessageIdSchema = z.uuid().brand<"ChatMessageId">();
export const TelegramChatIdSchema = z
  .string()
  .regex(/^-?[1-9][0-9]{0,18}$/)
  .brand<"TelegramChatId">();
export const TelegramGroupChatIdSchema = z
  .string()
  .regex(/^-[1-9][0-9]{0,18}$/)
  .brand<"TelegramChatId">();
export const ChatModeSchema = z.enum(["chat", "archon"]);
export const GroupTriggerSchema = z.enum(["mention", "always"]);
export type SessionId = z.infer<typeof SessionIdSchema>;
export type ChatTurnId = z.infer<typeof ChatTurnIdSchema>;
export type ChatMessageId = z.infer<typeof ChatMessageIdSchema>;
export type TelegramChatId = z.infer<typeof TelegramChatIdSchema>;
export type ChatMode = z.infer<typeof ChatModeSchema>;
export type GroupTrigger = z.infer<typeof GroupTriggerSchema>;

const groupKey = {
  channel: TelegramChannelSchema,
  bot: MachineNameSchema,
  chatId: TelegramChatIdSchema,
};
export const TelegramGroupSchema = z.strictObject({
  ...groupKey,
  title: z.string().min(1).max(256).nullable(),
  trigger: GroupTriggerSchema,
  defaultAgent: AgentSchema,
  defaultModel: ModelNameSchema.nullable(),
  defaultEffort: EffortSchema.nullable(),
  defaultFast: z.boolean().default(false),
  machine: MachineNameSchema.nullable(),
  webSearch: z.boolean().default(false),
});
export const ChatScopeSchema = z.strictObject({
  ...groupKey,
  kind: z.enum(["private", "group"]),
});
export const ChatSessionSchema = z.strictObject({
  id: SessionIdSchema,
  scope: ChatScopeSchema,
  agent: AgentSchema,
  model: ModelNameSchema.nullable(),
  effort: EffortSchema.nullable(),
  fast: z.boolean().default(false),
  machineId: MachineIdSchema.nullable(),
  mode: ChatModeSchema,
  active: z.boolean(),
  updatedAt: z.iso.datetime(),
});
export const ChatHandoffMessageSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  speaker: z.string().min(1).max(128).optional(),
  text: z.string().min(1),
});
export const ChatToolCallSchema = z.strictObject({
  name: z.string().min(1).max(128),
  summary: z.string().min(1).max(512).optional(),
  status: z.enum(["ok", "error", "denied"]),
  durationMs: z.int().nonnegative().optional(),
});
export const ChatUsageSchema = z.strictObject({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});
export const ChatTraceSchema = z.strictObject({
  agent: AgentSchema,
  model: ModelNameSchema.optional(),
  effort: EffortSchema.optional(),
  fast: z.boolean().optional(),
  mode: ChatModeSchema,
  machine: MachineNameSchema.optional(),
  handoffCount: z.int().nonnegative().optional(),
  durationMs: z.int().nonnegative(),
  turns: z.int().nonnegative().optional(),
  usage: ChatUsageSchema.optional(),
  calls: z.array(ChatToolCallSchema).max(100),
  error: z.string().min(1).max(512).optional(),
});
export const ChatMessageSchema = ChatHandoffMessageSchema.extend({
  id: ChatMessageIdSchema,
  sessionId: SessionIdSchema,
  agent: AgentSchema,
  createdAt: z.iso.datetime(),
  failed: z.boolean().optional(),
  trace: ChatTraceSchema.optional(),
});
export const ChatEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("completed"),
    reply: z.string().min(1),
    trace: ChatTraceSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("failed"),
    reason: z.string().min(1),
    trace: ChatTraceSchema.optional(),
  }),
]);
const turn = { sessionId: SessionIdSchema, turnId: ChatTurnIdSchema };
export const UpsertGroupSchema = TelegramGroupSchema.extend({
  type: z.literal("upsertGroup"),
  chatId: TelegramGroupChatIdSchema,
  title: z.string().min(1).max(256).optional(),
  defaultModel: ModelNameSchema.nullable().optional(),
  defaultEffort: EffortSchema.nullable().optional(),
  defaultFast: z.boolean().optional(),
  machine: MachineNameSchema.nullable().optional(),
  webSearch: z.boolean().optional(),
});
export const RemoveGroupSchema = z.strictObject({
  type: z.literal("removeGroup"),
  ...groupKey,
  chatId: TelegramGroupChatIdSchema,
});
export const ListGroupsSchema = z.strictObject({
  type: z.literal("listGroups"),
  channel: TelegramChannelSchema.optional(),
  bot: MachineNameSchema.optional(),
});
export const GroupChangeSchema = z.discriminatedUnion("type", [
  UpsertGroupSchema,
  RemoveGroupSchema,
]);
export type GroupChange = z.infer<typeof GroupChangeSchema>;
const notification = { ...turn, scope: ChatScopeSchema };
export const ChatNotificationSchema = z.union([
  z.strictObject({ ...notification, text: z.string().min(1) }),
  z.strictObject({ ...notification, error: z.string().min(1) }),
  z.strictObject({
    ...notification,
    approval: z.strictObject({
      approvalId: ApprovalIdSchema,
      change: GroupChangeSchema,
    }),
  }),
  z.strictObject({ ...notification, started: z.literal(true) }),
]);
export type TelegramGroup = z.infer<typeof TelegramGroupSchema>;
export type ChatScope = z.infer<typeof ChatScopeSchema>;
export type ChatSession = z.infer<typeof ChatSessionSchema>;
export type ChatToolCall = z.infer<typeof ChatToolCallSchema>;
export type ChatUsage = z.infer<typeof ChatUsageSchema>;
export type ChatTrace = z.infer<typeof ChatTraceSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type ChatHandoffMessage = z.infer<typeof ChatHandoffMessageSchema>;
export type ChatEvent = z.infer<typeof ChatEventSchema>;
export type ChatNotification = z.infer<typeof ChatNotificationSchema>;

export const ChatCommandSchemas = [
  z.strictObject({
    type: z.literal("chatSend"),
    scope: ChatScopeSchema,
    text: z.string().min(1),
    speaker: ChatHandoffMessageSchema.shape.speaker,
  }),
  z.strictObject({
    type: z.literal("chatSwitch"),
    scope: ChatScopeSchema,
    agent: AgentSchema.optional(),
    model: ModelNameSchema.nullable().optional(),
    effort: EffortSchema.nullable().optional(),
    fast: z.boolean().optional(),
    machine: MachineNameSchema.nullable().optional(),
  }),
  z.strictObject({ type: z.literal("chatNew"), scope: ChatScopeSchema }),
  z.strictObject({ type: z.literal("chatStatus"), scope: ChatScopeSchema }),
  z.strictObject({ type: z.literal("chatList") }),
  z.strictObject({
    type: z.literal("chatHistory"),
    sessionId: SessionIdSchema,
    limit: z.int().positive().max(1000).default(50),
  }),
  z.strictObject({ type: z.literal("chatSubscribe") }),
  IdentityBindingSchema.omit({ createdAt: true }).extend({
    type: z.literal("createBinding"),
  }),
  z.strictObject({ type: z.literal("listBindings") }),
] as const;

export const ChatExecuteSchema = z.strictObject({
  type: z.literal("chat"),
  ...turn,
  agent: AgentSchema,
  model: ModelNameSchema.optional(),
  effort: EffortSchema.optional(),
  fast: z.boolean().optional(),
  mode: ChatModeSchema,
  // Group chat only: read-only web tools enabled for this allowlisted group.
  web: z.literal(true).optional(),
  text: z.string().min(1),
  handoff: z.array(ChatHandoffMessageSchema).max(30).optional(),
  resetNativeSession: z.boolean(),
});
export const ChatStopSchema = z.strictObject({
  type: z.literal("chatStop"),
  sessionId: SessionIdSchema,
});
export const MotuChatCommandSchema = z.discriminatedUnion("type", [
  ChatExecuteSchema,
  ChatStopSchema,
]);
export type MotuChatCommand = z.infer<typeof MotuChatCommandSchema>;
