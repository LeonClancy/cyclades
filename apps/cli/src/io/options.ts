import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { WorkId } from "@cyclades/contract";
import type { DelosConnectionOptions } from "@cyclades/delos/client";
import { z } from "zod";

const WorkIdSchema = z.uuid().brand<"WorkId">();
const Name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const Text = z.string().min(1);
const ConfigSchema = z.strictObject({ url: z.url(), tokenFile: Text });
const argsSchema = z.object({
  config: Text,
  repo: Name.optional(),
  machine: Name.optional(),
  "max-turns": z.coerce.number().int().positive().default(15),
  "max-budget-usd": z.coerce.number().positive().default(0.5),
  web: z.boolean().default(false),
});

export type CliCommand =
  | { type: "machines" | "works" }
  | {
      type: "start";
      repo: string;
      prompt: string;
      profile: {
        machine: string | undefined;
        agent: "claude";
        tools: { web: boolean };
        limits: { maxTurns: number; maxBudgetUsd: number };
      };
    }
  | { type: "events" | "stop"; workId: WorkId }
  | { type: "send"; workId: WorkId; text: string }
  | { type: "watch"; workId: WorkId | undefined };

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
      "max-turns": { type: "string" },
      "max-budget-usd": { type: "string" },
      web: { type: "boolean" },
    },
  });
  const [type, ...rest] = positionals;
  if (type !== "start" && Object.keys(values).some((key) => key !== "config"))
    throw new Error("Dispatch options apply to cyc start.");
  const options = argsSchema.parse(values);
  const raw: unknown = JSON.parse(await readFile(options.config, "utf8"));
  const connection = ConfigSchema.parse(raw);
  let command: CliCommand;
  switch (type) {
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
          agent: "claude",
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
      command = { type: type === "show" ? "events" : type, workId };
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
