import { z } from "zod";
import {
  MachineIdSchema,
  MachineNameSchema,
  OidSchema,
  RepoNameSchema,
  WorkIdSchema,
} from "./execution";

export const DeploymentIdSchema = z.uuid().brand<"DeploymentId">();
export type DeploymentId = z.infer<typeof DeploymentIdSchema>;

export const DeployCommandSchemas = [
  z.strictObject({
    type: z.literal("deployPrepare"),
    machine: MachineNameSchema,
    repo: RepoNameSchema,
  }),
  z.strictObject({
    type: z.literal("deployConfirm"),
    deploymentId: DeploymentIdSchema,
  }),
  z.strictObject({
    type: z.literal("deployCancel"),
    deploymentId: DeploymentIdSchema,
  }),
  z.strictObject({
    type: z.literal("deployReset"),
    deploymentId: DeploymentIdSchema,
  }),
] as const;

export const ExecDeployPrepareParamsSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  repo: RepoNameSchema,
});
export const ExecDeployParamsSchema = ExecDeployPrepareParamsSchema.extend({
  commit: OidSchema,
});

export const DeploymentPreviewSchema = z.strictObject({
  from: OidSchema,
  to: OidSchema,
  titles: z.array(z.string()).max(20),
  activeWorkIds: z.array(WorkIdSchema),
});
export type DeploymentPreview = z.infer<typeof DeploymentPreviewSchema>;
export const DeploymentResultSchema = z.enum([
  "succeeded",
  "rolledBack",
  "failed",
]);
export const DeploymentReportSchema = z.discriminatedUnion("type", [
  DeploymentPreviewSchema.extend({ type: z.literal("prepared") }),
  z.strictObject({ type: z.literal("started") }),
  z.strictObject({
    type: z.literal("finished"),
    status: DeploymentResultSchema,
    step: z.string().min(1).nullable(),
  }),
]);
export type DeploymentReport = z.infer<typeof DeploymentReportSchema>;
export const MotuDeployReportParamsSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  event: DeploymentReportSchema,
});
export type MotuDeployReportParams = z.infer<
  typeof MotuDeployReportParamsSchema
>;

export const DeployUpdateSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  machineId: MachineIdSchema,
  repo: RepoNameSchema,
  state: z.enum([
    "preparing",
    "ready",
    "deploying",
    ...DeploymentResultSchema.options,
    "cancelled",
  ]),
  preview: DeploymentPreviewSchema.nullable(),
  step: z.string().min(1).nullable(),
});
export type DeployUpdate = z.infer<typeof DeployUpdateSchema>;
