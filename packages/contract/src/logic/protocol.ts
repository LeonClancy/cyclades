import { z } from "zod";
import {
  AgentSchema,
  AnswerApprovalSchema,
  CapabilitiesSchema,
  DecisionIdSchema,
  ExecutionEventSchema,
  LimitsSchema,
  MachineIdSchema,
  MachineNameSchema,
  PublishedEventSchema,
  RepoNameSchema,
  SendSchema,
  StartWorkSchema,
  StatusSchema,
  StopSchema,
  WorkIdSchema,
  WorkStateSchema,
} from "./execution";

const SequenceSchema = z.int().positive();
const CursorSchema = z.int().nonnegative();
export const RequestIdSchema = z.uuid().brand<"RequestId">();

export const RoleSchema = z.enum(["cli", "motu"]);
export const TokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
export type Role = z.infer<typeof RoleSchema>;
export type RequestId = z.infer<typeof RequestIdSchema>;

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
  state: WorkStateSchema,
});
export const EventRecordSchema = z.strictObject({
  seq: SequenceSchema,
  event: PublishedEventSchema,
});
export type Machine = z.infer<typeof MachineSchema>;
export type Work = z.infer<typeof WorkSchema>;
export type EventRecord = z.infer<typeof EventRecordSchema>;

export const ClientCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("machines") }),
  z.strictObject({ type: z.literal("works") }),
  StatusSchema,
  z.strictObject({
    type: z.literal("start"),
    agent: AgentSchema.default("claude"),
    repo: RepoNameSchema,
    machine: MachineNameSchema.optional(),
    prompt: z.string().min(1),
    limits: LimitsSchema.optional(),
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
  z.strictObject({
    type: z.literal("subscribe"),
    workId: WorkIdSchema.optional(),
    afterSeq: CursorSchema.default(0),
  }),
  z.strictObject({
    type: z.literal("unsubscribe"),
    subscriptionId: RequestIdSchema,
  }),
]);
export type ClientCommand = z.infer<typeof ClientCommandSchema>;
export type ClientInput = z.input<typeof ClientCommandSchema>;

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

export const MotuMessageSchema = z.discriminatedUnion("type", [
  RegisterSchema,
  z.strictObject({ type: z.literal("replayDone") }),
  z.strictObject({
    type: z.literal("report"),
    motuSeq: SequenceSchema,
    event: ExecutionEventSchema,
  }),
]);
export const ClientMessageSchema = z.strictObject({
  type: z.literal("request"),
  requestId: RequestIdSchema,
  command: ClientCommandSchema,
});
export const AuthSchema = z.strictObject({
  type: z.literal("auth"),
  token: TokenSchema,
});

const ResponseValueSchema = z.discriminatedUnion("type", [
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
]);
export const ResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: ResponseValueSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({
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
    }),
  }),
]);
export type Result = z.infer<typeof ResultSchema>;

export const ServerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("authenticated"), role: RoleSchema }),
  z.strictObject({
    type: z.literal("result"),
    requestId: RequestIdSchema,
    result: ResultSchema,
  }),
  z.strictObject({
    type: z.literal("event"),
    subscriptionId: RequestIdSchema,
    record: EventRecordSchema,
  }),
  z.strictObject({ type: z.literal("command"), command: MotuCommandSchema }),
  z.strictObject({ type: z.literal("registered"), machineId: MachineIdSchema }),
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({
    type: z.literal("error"),
    code: z.enum(["authentication", "invalid", "forbidden", "conflict"]),
  }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
