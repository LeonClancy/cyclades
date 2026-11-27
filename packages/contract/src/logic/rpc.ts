import { z } from "zod";
import {
  AnswerApprovalSchema,
  MachineIdSchema,
  RepoNameSchema,
  SendSchema,
  StartWorkSchema,
  StopSchema,
} from "./execution";
import { EventRecordSchema, RequestIdSchema, RoleSchema } from "./protocol";

const version = z.literal("2.0");
const call = {
  jsonrpc: version,
  method: z.string(),
  params: z.unknown().optional(),
};
export const RpcIdSchema = z.union([z.string(), z.number(), z.null()]);
export const RpcRequestSchema = z.strictObject({ ...call, id: RpcIdSchema });
export const RpcNotificationSchema = z.strictObject(call);
export const RpcCallSchema = z.union([RpcRequestSchema, RpcNotificationSchema]);
export type RpcCall = z.infer<typeof RpcCallSchema>;
export type RpcRequest = z.infer<typeof RpcRequestSchema>;
export type RpcId = z.infer<typeof RpcIdSchema>;

export const RpcErrorSchema = z.strictObject({
  code: z.int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export const RpcResponseSchema = z.union([
  z.strictObject({ jsonrpc: version, id: RpcIdSchema, result: z.json() }),
  z.strictObject({ jsonrpc: version, id: RpcIdSchema, error: RpcErrorSchema }),
]);
export type RpcError = z.infer<typeof RpcErrorSchema>;

export const RpcCode = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  domain: -32000,
} as const;

export const AuthResultSchema = z.strictObject({ role: RoleSchema });
export const MotuRegisterResultSchema = z.strictObject({
  machineId: MachineIdSchema,
});
export const EventPushSchema = z.strictObject({
  jsonrpc: version,
  method: z.literal("events.push"),
  params: z.strictObject({
    subscriptionId: RequestIdSchema,
    record: EventRecordSchema,
  }),
});

const motuCursor = { motuSeq: z.int().nonnegative() };
export const ExecCommandSchema = z.discriminatedUnion("method", [
  z.strictObject({
    jsonrpc: version,
    method: z.literal("exec.start"),
    params: StartWorkSchema.extend({
      repo: RepoNameSchema,
      ...motuCursor,
    }).omit({
      type: true,
    }),
  }),
  z.strictObject({
    jsonrpc: version,
    method: z.literal("exec.send"),
    params: SendSchema.omit({ type: true }).extend(motuCursor),
  }),
  z.strictObject({
    jsonrpc: version,
    method: z.literal("exec.answerApproval"),
    params: AnswerApprovalSchema.omit({ type: true }).extend(motuCursor),
  }),
  z.strictObject({
    jsonrpc: version,
    method: z.literal("exec.stop"),
    params: StopSchema.omit({ type: true }).extend(motuCursor),
  }),
]);
export type ExecCommand = z.infer<typeof ExecCommandSchema>;
