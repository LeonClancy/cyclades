import { z } from "zod";
import {
  AgentSchema,
  AnswerApprovalSchema,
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

const SequenceSchema = z.int().positive();
const CursorSchema = z.int().nonnegative();
export const RequestIdSchema = z.uuid().brand<"RequestId">();

export const RoleSchema = z.enum(["cli", "motu", "telegram"]);
export const TokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
export type Role = z.infer<typeof RoleSchema>;
export type RequestId = z.infer<typeof RequestIdSchema>;

const TelegramChannelSchema = z.literal("telegram");
export const TelegramAccountSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/)
  .brand<"TelegramAccount">();
export type TelegramAccount = z.infer<typeof TelegramAccountSchema>;
export const ActorSchema = z.strictObject({
  channel: TelegramChannelSchema,
  account: TelegramAccountSchema,
});
export type Actor = z.infer<typeof ActorSchema>;
export type ActorInput = z.input<typeof ActorSchema>;

const WorkOriginSchema = z.strictObject({
  role: RoleSchema.exclude(["motu"]),
  name: z.string().min(1),
});
export type WorkOrigin = z.infer<typeof WorkOriginSchema>;

export const MachineSchema = z.strictObject({
  id: MachineIdSchema,
  name: MachineNameSchema,
  capabilities: z.partialRecord(AgentSchema, CapabilitiesSchema),
  repos: z.array(RepoNameSchema),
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
});
export const SubscribeParamsSchema = SubscribeSchema.omit({
  type: true,
}).extend({
  subscriptionId: RequestIdSchema,
});

export const ClientCommandSchema = z.discriminatedUnion("type", [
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
  z.strictObject({
    type: z.literal("answerDecision"),
    workId: WorkIdSchema,
    decisionId: DecisionIdSchema,
    text: z.string().min(1),
  }),
  AnswerApprovalSchema,
  StopSchema,
  z.strictObject({
    type: z.literal("events"),
    workId: WorkIdSchema,
    afterSeq: CursorSchema.default(0),
  }),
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
  events: "events.list",
  subscribe: "events.subscribe",
  unsubscribe: "events.unsubscribe",
  createPairing: "pairing.create",
  redeemPairing: "pairing.redeem",
  revokePairing: "pairing.revoke",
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
export const AuthParamsSchema = z.strictObject({
  token: TokenSchema,
});

export const ResponseValueSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ok") }),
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
