import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type {
  Agent,
  DeploymentId,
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

const DeploymentIdSchema = z.uuid().brand<"DeploymentId">();
const WorkIdSchema = z.uuid().brand<"WorkId">();
const WorkPrefixSchema = z.string().regex(/^[a-f0-9-]{8,36}$/i);
const Name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const Account = z.string().regex(/^[1-9][0-9]{0,15}$/);
const GroupChatId = z.string().regex(/^-[1-9][0-9]{0,18}$/);
const Text = z.string().min(1);
const ConfigSchema = z.strictObject({ url: z.url(), tokenFile: Text });
const argsSchema = z.object({
  config: Text.optional(),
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
  "max-turns": z.coerce.number().int().positive().optional(),
  "max-budget-usd": z.coerce.number().positive().optional(),
  web: z.boolean().default(false),
  bot: Name.optional(),
  account: Account.optional(),
  chat: GroupChatId.optional(),
  title: z.string().min(1).max(256).optional(),
  trigger: z.enum(["mention", "always"]).default("mention"),
  help: z.boolean().default(false),
});

export const usage = [
  "Usage: cyc [options] <command> [args]",
  "",
  "Commands:",
  "  machines                                     List machines and agent capabilities",
  "  works                                        List works",
  "  start --repo <name> [flags] <prompt>         Start a new work",
  "  show <work-id|prefix>                        Show work status and events",
  "  watch [work-id|prefix]                       Stream events and answer interactively",
  "  send <work-id|prefix> <text>                 Send follow-up text or steer a work",
  "  stop <work-id|prefix>                        Stop a work",
  "  deploy <machine> <repo>                     Confirm a deployment interactively",
  "  deploy-reset <deployment-id>               Clear a stuck deployment",
  "  merge <work-id|prefix>                       Confirm a fast-forward merge interactively",
  "  pair telegram --bot <name>                   Create a Telegram pairing code",
  "  unpair telegram --bot <name> [--account id]  Revoke Telegram bindings and codes",
  "  bind telegram --bot <name> --account <id>   Bind a Telegram account directly",
  "  bindings                                     List Telegram bindings",
  "  groups [--bot <name>]                        List allowlisted Telegram groups",
  "  group add telegram --bot <name> --chat <chatId> [--title <text>]",
  "      [--trigger mention|always] [--agent claude|codex|gemini]",
  "      [--model <name>] [--effort off|low|medium|high] [--machine <name>] [--web]",
  "      Add or update an allowlisted group (defaults: mention, claude, no web)",
  "      --web enables read-only web search and fetch in the group chat",
  "  group remove telegram --bot <name> --chat <chatId>",
  "      Remove an allowlisted group",
  "  help                                         Show this help message",
  "",
  "Global options:",
  "  -c, --config <path>   Path to cyc.json (default: $CYCLADES_CONFIG or ~/.config/cyclades/cyc.json)",
  "  -h, --help            Show this help message",
  "",
  "Start options:",
  "  --repo <name>         Target repository name (required)",
  "  --machine <name>      Target machine name",
  "  --agent <name>        claude | codex | gemini (default: claude)",
  "  --model <name>        Model override",
  "  --effort <level>      off | low | medium | high",
  "  --max-turns <n>       Maximum turns (default: no limit)",
  "  --max-budget-usd <n>  Maximum budget in USD (default: no limit)",
  "  --web                 Enable web tools",
].join("\n");

export class CliOptionError extends Error {}

export type WorkRef =
  | { kind: "id"; workId: WorkId }
  | { kind: "prefix"; prefix: string };

export type CliCommand =
  | { type: "machines" | "works" }
  | {
      type: "start";
      repo: string;
      prompt: string;
      profile: WorkProfile;
    }
  | { type: "deploy"; machine: string; repo: string }
  | {
      type: "deployReset";
      deploymentId: DeploymentId;
    }
  | { type: "show" | "stop" | "merge"; work: WorkRef }
  | { type: "send"; work: WorkRef; text: string }
  | { type: "watch"; work: WorkRef | undefined }
  | Extract<
      Parameters<DelosClient["request"]>[0],
      {
        type:
          | "createPairing"
          | "revokePairing"
          | "createBinding"
          | "listBindings"
          | "listGroups"
          | "upsertGroup"
          | "removeGroup";
      }
    >;

export type ParsedOptions =
  | { type: "help" }
  | {
      type: "run";
      command: CliCommand;
      connection: DelosConnectionOptions;
    };

function parseWorkRef(raw: string | undefined): WorkRef {
  const full = WorkIdSchema.safeParse(raw);
  if (full.success) return { kind: "id", workId: full.data };
  const prefix = WorkPrefixSchema.safeParse(raw);
  if (prefix.success)
    return { kind: "prefix", prefix: prefix.data.toLowerCase() };
  throw new CliOptionError(
    "Invalid work ID. Provide a UUID or an 8+ character hex prefix.",
  );
}

function resolveConfigPath(
  flag: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const fromEnv = env.CYCLADES_CONFIG?.trim();
  const raw =
    flag ??
    (fromEnv ? fromEnv : undefined) ??
    join(home, ".config", "cyclades", "cyc.json");
  return resolve(Text.parse(raw));
}

function parseCommand(
  type: string | undefined,
  rest: string[],
  options: z.infer<typeof argsSchema>,
): CliCommand {
  switch (type) {
    case "bind": {
      const [channel] = z.tuple([z.literal("telegram")]).parse(rest);
      return {
        type: "createBinding",
        channel,
        bot: Name.parse(options.bot),
        account: Account.parse(options.account),
      };
    }
    case "bindings":
      z.tuple([]).parse(rest);
      return { type: "listBindings" };
    case "groups":
      z.tuple([]).parse(rest);
      return { type: "listGroups", channel: "telegram", bot: options.bot };
    case "group": {
      const [action, channel] = z
        .tuple([z.enum(["add", "remove"]), z.literal("telegram")])
        .parse(rest);
      const bot = Name.parse(options.bot);
      const chatId = GroupChatId.parse(options.chat);
      if (action === "remove")
        return { type: "removeGroup", channel, bot, chatId };
      return {
        type: "upsertGroup",
        channel,
        bot,
        chatId,
        title: options.title,
        trigger: options.trigger,
        defaultAgent: options.agent,
        defaultModel: options.model,
        defaultEffort: options.effort,
        machine: options.machine,
        webSearch: options.web,
      };
    }
    case "pair":
    case "unpair": {
      const [channel] = z.tuple([z.literal("telegram")]).parse(rest);
      const bot = Name.parse(options.bot);
      return type === "pair"
        ? { type: "createPairing", channel, bot }
        : { type: "revokePairing", channel, bot, account: options.account };
    }
    case "machines":
    case "works":
      z.tuple([]).parse(rest);
      return { type };
    case "start": {
      const [prompt] = z.tuple([Text]).parse(rest);
      return {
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
    }
    case "deploy": {
      const [machine, repo] = z.tuple([Name, Name]).parse(rest);
      return { type, machine, repo };
    }
    case "deploy-reset": {
      const [deploymentId] = z.tuple([DeploymentIdSchema]).parse(rest);
      return { type: "deployReset", deploymentId };
    }
    case "show":
    case "merge":
    case "stop": {
      const [raw] = z.tuple([Text]).parse(rest);
      return { type, work: parseWorkRef(raw) };
    }
    case "send": {
      const [raw, text] = z.tuple([Text, Text]).parse(rest);
      return { type, work: parseWorkRef(raw), text };
    }
    case "watch": {
      const [raw] = z.tuple([Text.optional()]).parse(rest);
      return {
        type,
        work: raw === undefined ? undefined : parseWorkRef(raw),
      };
    }
    default:
      throw new CliOptionError("Unknown cyc command.");
  }
}

export async function readOptions(
  args: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): Promise<ParsedOptions> {
  const normalized = [...args];
  // parseArgs treats a separate negative chat ID as an option.
  for (
    let index = 0;
    index < normalized.length && normalized[index] !== "--";
    index++
  ) {
    const next = normalized[index + 1];
    if (
      normalized[index] === "--chat" &&
      next !== undefined &&
      /^-\d+$/.test(next)
    )
      normalized.splice(index, 2, `--chat=${next}`);
  }
  const { values, positionals } = parseArgs({
    args: normalized,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      help: { type: "boolean", short: "h" },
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
      chat: { type: "string" },
      title: { type: "string" },
      trigger: { type: "string" },
    },
  });
  const [type, ...rest] = positionals;
  if (values.help === true || type === "help" || type === undefined) {
    return { type: "help" };
  }
  const allowed =
    type === "start"
      ? [
          "repo",
          "machine",
          "agent",
          "model",
          "effort",
          "max-turns",
          "max-budget-usd",
          "web",
        ]
      : type === "bind" || type === "unpair"
        ? ["bot", "account"]
        : type === "pair" || type === "groups"
          ? ["bot"]
          : type === "group" && rest[0] === "add"
            ? [
                "bot",
                "chat",
                "title",
                "trigger",
                "agent",
                "model",
                "effort",
                "machine",
                "web",
              ]
            : type === "group"
              ? ["bot", "chat"]
              : [];
  for (const key of Object.keys(values)) {
    if (key === "config" || key === "help") continue;
    if (allowed.includes(key)) continue;
    throw new CliOptionError(`Option --${key} is unavailable for ${type}.`);
  }
  const options = argsSchema.parse(values);
  const command = parseCommand(type, rest, options);
  const configPath = resolveConfigPath(options.config, env, home);
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new CliOptionError(
        `Config file not found: ${configPath}. Pass --config, set CYCLADES_CONFIG, or create ~/.config/cyclades/cyc.json.`,
      );
    }
    throw new CliOptionError(`Unable to read config file: ${configPath}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CliOptionError(`Invalid JSON in config file: ${configPath}.`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliOptionError(`Invalid cyc config schema: ${configPath}.`);
  }
  return { type: "run", command, connection: parsed.data };
}
