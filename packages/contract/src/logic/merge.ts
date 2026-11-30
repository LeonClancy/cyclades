import { z } from "zod";
import { OidSchema, RepoNameSchema, WorkIdSchema } from "./execution";

export const MergeIdSchema = z.uuid().brand<"MergeId">();
export type MergeId = z.infer<typeof MergeIdSchema>;

const target = { workId: WorkIdSchema, commit: OidSchema };
export const MergeSchema = z.strictObject({
  type: z.literal("merge"),
  ...target,
});
export const ExecMergeParamsSchema = z.strictObject({
  ...target,
  mergeId: MergeIdSchema,
  repo: RepoNameSchema,
  branch: z.string().min(1),
});
export type ExecMergeParams = z.infer<typeof ExecMergeParamsSchema>;

const MergeResultSchema = z.enum([
  "merged",
  "notFastForward",
  "commitMismatch",
  "pushFailed",
  "notConfigured",
]);
export type MergeResult = z.infer<typeof MergeResultSchema>;
export const MotuMergeReportParamsSchema = z.strictObject({
  mergeId: MergeIdSchema,
  result: MergeResultSchema,
});
export type MotuMergeReportParams = z.infer<typeof MotuMergeReportParamsSchema>;

const attempt = { ...target, mergeId: MergeIdSchema };
export const MergeUpdateSchema = z.discriminatedUnion("state", [
  z.strictObject({ ...attempt, state: z.literal("requested") }),
  z.strictObject({ ...attempt, state: z.literal("merged") }),
  z.strictObject({
    ...attempt,
    state: z.literal("failed"),
    reason: z.enum([
      ...MergeResultSchema.exclude(["merged"]).options,
      "interrupted",
    ]),
  }),
]);
export type MergeUpdate = z.infer<typeof MergeUpdateSchema>;
