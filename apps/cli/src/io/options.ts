import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type {
  Agent,
  Effort,
  ModelName,
  WorkId,
  WorkProfile,
} from "@cyclades/contract";
import type {
  DelosClient,
  DelosConnectionOptions,
} from "@cyclades/delos/client";
import { z } from "zod";

const WorkIdSchema = z.uuid().brand<"WorkId">();
const Name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const Account = z.string().regex(/^[1-9][0-9]{0,15}$/);
const Text = z.string().min(1);
const ConfigSchema = z.strictObject({ url: z.url(), tokenFile: Text });
const argsSchema = z.object({
  config: Text,
  repo: Name.optional(),
  machine: Name.optional(),
  agent: z
    .enum(["claude", "codex", "gemini"] satisfies Agent[])
    .default("claude"),
  model: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/)
    .optional() satisfies z.ZodType<ModelName | undefined>,
  effort: z
    .enum(["off", "low", "medium", "high"] satisfies Effort[])
    .optional(),
  "max-turns": z.coerce.number().int().positive().default(15),
  "max-budget-usd": z.coerce.number().positive().default(0.5),
  web: z.boolean().default(false),
  bot: Name.optional(),
  account: Account.optional(),
});

export type CliCommand =
  | { type: "machines" | "works" }
  | {
      type: "start";
      repo: string;
      prompt: string;
      profile: WorkProfile;
    }
  | { type: "show" | "stop"; workId: WorkId }
  | { type: "send"; workId: WorkId; text: string }
  | { type: "watch"; workId: WorkId | undefined }
  | Extract<
      Parameters<DelosClient["request"]>[0],
      { type: "createPairing" | "revokePairing" }
    >;

export async function readOptions(
  args: string[],
): Promise<{ command: CliCommand; connection: DelosConnectionOptions }> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      repo: { type: "string" },
      machine: { type: "string" },
      agent: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "max-turns": { type: "string" },
      "max-budget-usd": { type: "string" },
      web: { type: "boolean" },
      bot: { type: "string" },
      account: { type: "string" },
    },
  });
  const [type, ...rest] = positionals;
  for (const key of Object.keys(values)) {
    if (key === "config") continue;
    if (key === "bot" && (type === "pair" || type === "unpair")) continue;
    if (key === "account" && type === "unpair") continue;
    if (key !== "bot" && key !== "account" && type === "start") continue;
    throw new Error("Option is unavailable for this command.");
  }
  const options = argsSchema.parse(values);
  const raw: unknown = JSON.parse(await readFile(options.config, "utf8"));
  const connection = ConfigSchema.parse(raw);
  let command: CliCommand;
  switch (type) {
    case "pair":
    case "unpair": {
      const [channel] = z.tuple([z.literal("telegram")]).parse(rest);
      const bot = Name.parse(options.bot);
      command =
        type === "pair"
          ? { type: "createPairing", channel, bot }
          : { type: "revokePairing", channel, bot, account: options.account };
      break;
    }
    case "machines":
    case "works":
      z.tuple([]).parse(rest);
      command = { type };
      break;
    case "start": {
      const [prompt] = z.tuple([Text]).parse(rest);
      command = {
        type,
        prompt,
        repo: Name.parse(options.repo),
        profile: {
          machine: options.machine,
          agent: options.agent,
          model: options.model,
          effort: options.effort,
          tools: { web: options.web },
          limits: {
            maxTurns: options["max-turns"],
            maxBudgetUsd: options["max-budget-usd"],
          },
        },
      };
      break;
    }
    case "show":
    case "stop": {
      const [workId] = z.tuple([WorkIdSchema]).parse(rest);
      command = { type, workId };
      break;
    }
    case "send": {
      const [workId, text] = z.tuple([WorkIdSchema, Text]).parse(rest);
      command = { type, workId, text };
      break;
    }
    case "watch": {
      const [workId] = z.tuple([WorkIdSchema.optional()]).parse(rest);
      command = { type, workId };
      break;
    }
    default:
      throw new Error("Unknown cyc command.");
  }
  return { command, connection };
}
