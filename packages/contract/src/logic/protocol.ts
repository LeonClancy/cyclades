import { z } from "zod";
import {
  ChatCommandSchemas,
  ChatEventSchema,
  ChatMessageSchema,
  ChatSessionSchema,
  ChatTurnIdSchema,
  ListGroupsSchema,
  RemoveGroupSchema,
  SessionIdSchema,
  TelegramGroupSchema,
  UpsertGroupSchema,
} from "./chat";
import { DeployCommandSchemas, DeploymentIdSchema } from "./deploy";
import {
  AgentSchema,
  AnswerApprovalSchema,
  ApprovalIdSchema,
  CapabilitiesSchema,
  DecisionIdSchema,
  EffortSchema,
  ExecutionEventSchema,
  LimitsSchema,
  MachineIdSchema,
  MachineNameSchema,
  ModelNameSchema,
  PublishedEventSchema,
  RepoNameSchema,
  SendSchema,
  StartWorkSchema,
  StatusSchema,
  StopSchema,
  WorkIdSchema,
  WorkProfileSchema,
  WorkStateSchema,
} from "./execution";
import {
  IdentityBindingSchema,
  TelegramAccountSchema,
  TelegramChannelSchema,
} from "./identity";
import { MergeIdSchema, MergeSchema } from "./merge";

const SequenceSchema = z.int().positive();
const CursorSchema = z.int().nonnegative();
export const RequestIdSchema = z.uuid().brand<"RequestId">();

export const TokenRoleSchema = z.enum(["cli", "motu", "telegram", "admin"]);
export const RoleSchema = z.enum([...TokenRoleSchema.options, "archon"]);
export type TokenRole = z.infer<typeof TokenRoleSchema>;
export const TokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const TokenIdSchema = z.uuid().brand<"TokenId">();
export type TokenId = z.infer<typeof TokenIdSchema>;
export const TokenSummarySchema = z.strictObject({
  id: TokenIdSchema,
  role: TokenRoleSchema,
  name: MachineNameSchema,
  createdAt: z.iso.datetime(),
});
export type TokenSummary = z.infer<typeof TokenSummarySchema>;
export type Role = z.infer<typeof RoleSchema>;
export type RequestId = z.infer<typeof RequestIdSchema>;

export const ActorSchema = z.strictObject({
  channel: TelegramChannelSchema,
  account: TelegramAccountSchema,
});
export type Actor = z.infer<typeof ActorSchema>;
export type ActorInput = z.input<typeof ActorSchema>;

const WorkOriginSchema = z.strictObject({
  role: TokenRoleSchema.exclude(["motu"]),
  name: z.string().min(1),
});
export type WorkOrigin = z.infer<typeof WorkOriginSchema>;
export const DeploymentOriginSchema = WorkOriginSchema.extend({
  actor: ActorSchema.optional(),
});
export type DeploymentOrigin = z.infer<typeof DeploymentOriginSchema>;

export const RepoFeaturesSchema = z.record(
  RepoNameSchema,
  z.strictObject({
    merge: z.boolean(),
    deploy: z.boolean(),
    autonomous: z.boolean(),
  }),
);
export const MachineSchema = z.strictObject({
  id: MachineIdSchema,
  name: MachineNameSchema,
  capabilities: z.partialRecord(AgentSchema, CapabilitiesSchema),
  repos: z.array(RepoNameSchema),
  repoFeatures: RepoFeaturesSchema.default({}),
  online: z.boolean(),
});
export const WorkSchema = z.strictObject({
  id: WorkIdSchema,
  machineId: MachineIdSchema,
  repo: RepoNameSchema,
  agent: AgentSchema,
  model: ModelNameSchema.nullable().default(null),
  effort: EffortSchema.nullable().default(null),
  state: WorkStateSchema,
  origin: WorkOriginSchema.nullable().default(null),
});
export const EventRecordSchema = z.strictObject({
  seq: SequenceSchema,
  event: PublishedEventSchema,
});
export type Machine = z.infer<typeof MachineSchema>;
export type Work = z.infer<typeof WorkSchema>;
export type EventRecord = z.infer<typeof EventRecordSchema>;

const SubscribeSchema = z.strictObject({
  type: z.literal("subscribe"),
  workId: WorkIdSchema.optional(),
  afterSeq: CursorSchema.default(0),
  origin: z.literal("self").optional(),
  workEvents: z.literal(false).optional(),
  deployUpdates: z.literal(true).optional(),
  mergeUpdates: z.literal(true).optional(),
});
export const SubscribeParamsSchema = SubscribeSchema.omit({
  type: true,
}).extend({
  subscriptionId: RequestIdSchema,
});

const archonWorkSchemas = [
  z.strictObject({ type: z.literal("machines") }),
  z.strictObject({ type: z.literal("works") }),
  StatusSchema,
  z.strictObject({
    type: z.literal("start"),
    agent: AgentSchema.default("claude"),
    model: ModelNameSchema.optional(),
    effort: EffortSchema.optional(),
    repo: RepoNameSchema,
    machine: MachineNameSchema.optional(),
    prompt: z.string().min(1),
    limits: LimitsSchema.optional(),
    profile: WorkProfileSchema.optional(),
  }),
  SendSchema,
  StopSchema,
  z.strictObject({
    type: z.literal("events"),
    workId: WorkIdSchema,
    afterSeq: CursorSchema.default(0),
  }),
] as const;
const groupSchemas = [
  UpsertGroupSchema,
  RemoveGroupSchema,
  ListGroupsSchema,
] as const;
export const ArchonCommandSchema = z.discriminatedUnion("type", [
  ...archonWorkSchemas,
  ...groupSchemas,
]);
export type ArchonCommand = z.infer<typeof ArchonCommandSchema>;

export const ClientCommandSchema = z.discriminatedUnion("type", [
  ...archonWorkSchemas,
  ...groupSchemas,
  MergeSchema,
  ...DeployCommandSchemas,
  z.strictObject({
    type: z.literal("answerDecision"),
    workId: WorkIdSchema,
    decisionId: DecisionIdSchema,
    text: z.string().min(1),
  }),
  AnswerApprovalSchema.partial({ workId: true }),
  SubscribeSchema,
  z.strictObject({
    type: z.literal("unsubscribe"),
    subscriptionId: RequestIdSchema,
  }),
  z.strictObject({
    type: z.literal("createPairing"),
    channel: TelegramChannelSchema,
    bot: MachineNameSchema,
  }),
  z.strictObject({
    type: z.literal("redeemPairing"),
    code: z.string(),
  }),
  z.strictObject({
    type: z.literal("revokePairing"),
    channel: TelegramChannelSchema,
    bot: MachineNameSchema,
    account: TelegramAccountSchema.optional(),
  }),
  ...ChatCommandSchemas,
  z.strictObject({ type: z.literal("listTokens") }),
  z.strictObject({
    type: z.literal("issueToken"),
    role: TokenRoleSchema,
    name: MachineNameSchema,
  }),
  z.strictObject({ type: z.literal("revokeToken"), tokenId: TokenIdSchema }),
]);
export type ClientCommand = z.infer<typeof ClientCommandSchema>;
export type ClientInput = z.input<typeof ClientCommandSchema>;

export const ClientMethods = {
  machines: "machines.list",
  works: "works.list",
  status: "work.status",
  start: "work.start",
  send: "work.send",
  answerDecision: "work.answerDecision",
  answerApproval: "work.answerApproval",
  stop: "work.stop",
  merge: "work.merge",
  deployPrepare: "deploy.prepare",
  deployConfirm: "deploy.confirm",
  deployCancel: "deploy.cancel",
  deployReset: "deploy.reset",
  events: "events.list",
  subscribe: "events.subscribe",
  unsubscribe: "events.unsubscribe",
  createPairing: "pairing.create",
  redeemPairing: "pairing.redeem",
  revokePairing: "pairing.revoke",
  chatSend: "chat.send",
  chatSwitch: "chat.switch",
  chatNew: "chat.new",
  chatStatus: "chat.status",
  chatList: "chat.list",
  chatHistory: "chat.history",
  chatSubscribe: "chat.subscribe",
  createBinding: "binding.create",
  listBindings: "binding.list",
  upsertGroup: "group.upsert",
  removeGroup: "group.remove",
  listGroups: "group.list",
  listTokens: "tokens.list",
  issueToken: "tokens.issue",
  revokeToken: "tokens.revoke",
} as const satisfies Record<ClientCommand["type"], string>;

export const MotuCommandSchema = z.discriminatedUnion("type", [
  StartWorkSchema.extend({ repo: RepoNameSchema }),
  SendSchema,
  AnswerApprovalSchema,
  StopSchema,
]);
export type MotuCommand = z.infer<typeof MotuCommandSchema>;

export const RegisterSchema = z.strictObject({
  type: z.literal("register"),
  name: MachineNameSchema,
  capabilities: MachineSchema.shape.capabilities,
  repos: MachineSchema.shape.repos,
  repoFeatures: RepoFeaturesSchema.optional(),
  activeWorkIds: z.array(WorkIdSchema),
  pendingReplay: z.array(
    z.strictObject({ workId: WorkIdSchema, motuSeq: SequenceSchema }),
  ),
});
export type Register = z.infer<typeof RegisterSchema>;

export const MotuRegisterParamsSchema = RegisterSchema.omit({ type: true });
export const MotuReportParamsSchema = z.strictObject({
  motuSeq: SequenceSchema,
  event: ExecutionEventSchema,
});
const chatTurnFields = { sessionId: SessionIdSchema, turnId: ChatTurnIdSchema };
export const MotuChatReportParamsSchema = z.strictObject({
  ...chatTurnFields,
  event: ChatEventSchema,
});
export const MotuArchonCallParamsSchema = z.strictObject({
  ...chatTurnFields,
  command: ArchonCommandSchema,
});
export type MotuChatReportParams = z.infer<typeof MotuChatReportParamsSchema>;
export type MotuArchonCallParams = z.infer<typeof MotuArchonCallParamsSchema>;

export const AuthParamsSchema = z.strictObject({
  token: TokenSchema,
});

export const ResponseValueSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ok") }),
  z.strictObject({
    type: z.literal("deployRequested"),
    deploymentId: DeploymentIdSchema,
  }),
  z.strictObject({ type: z.literal("mergeRequested"), mergeId: MergeIdSchema }),
  z.strictObject({
    type: z.literal("machines"),
    machines: z.array(MachineSchema),
  }),
  z.strictObject({ type: z.literal("works"), works: z.array(WorkSchema) }),
  z.strictObject({ type: z.literal("work"), work: WorkSchema }),
  z.strictObject({
    type: z.literal("events"),
    events: z.array(EventRecordSchema),
  }),
  z.strictObject({
    type: z.literal("pairing"),
    code: z.string(),
    expiresAt: z.iso.datetime(),
  }),
  z.strictObject({
    type: z.literal("chatTurn"),
    sessionId: SessionIdSchema,
    turnId: ChatTurnIdSchema,
  }),
  z.strictObject({
    type: z.literal("chatSession"),
    session: ChatSessionSchema,
  }),
  z.strictObject({
    type: z.literal("chatSessions"),
    sessions: z.array(ChatSessionSchema),
  }),
  z.strictObject({
    type: z.literal("chatHistory"),
    messages: z.array(ChatMessageSchema),
  }),
  z.strictObject({
    type: z.literal("binding"),
    binding: IdentityBindingSchema,
  }),
  z.strictObject({
    type: z.literal("bindings"),
    bindings: z.array(IdentityBindingSchema),
  }),
  z.strictObject({
    type: z.literal("approvalPending"),
    approvalId: ApprovalIdSchema,
  }),
  z.strictObject({ type: z.literal("group"), group: TelegramGroupSchema }),
  z.strictObject({
    type: z.literal("groups"),
    groups: z.array(TelegramGroupSchema),
  }),
  z.strictObject({
    type: z.literal("tokens"),
    tokens: z.array(TokenSummarySchema),
  }),
  z.strictObject({
    type: z.literal("issuedToken"),
    summary: TokenSummarySchema,
    token: TokenSchema,
  }),
]);
export const DomainErrorSchema = z.strictObject({
  code: z.enum([
    "forbidden",
    "invalid",
    "notFound",
    "offline",
    "conflict",
    "alreadyAnswered",
    "useAnswerDecision",
    "unavailable",
  ]),
  message: z.string(),
});
const ResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: ResponseValueSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: DomainErrorSchema,
  }),
]);
export type Result = z.infer<typeof ResultSchema>;
