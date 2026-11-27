import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { loadIsolationConfig } from "../motu/isolation";
import { Telegram } from "./telegram";

const absolutePath = z.string().refine((value) => isAbsolute(value) && !/[\x00-\x1f]/.test(value));
const telegramSchema = z.object({
  userId: z.number().int().positive(),
  bots: z.array(z.object({
    name: z.string().min(1).refine((name) => !/[^a-zA-Z0-9_-]/.test(name)),
    botToken: z.string().min(12).refine((token) => !/[^\w:-]/.test(token)),
  })).min(1),
}).refine(({ bots }) => new Set(bots.map(({ name }) => name)).size === bots.length
  && new Set(bots.map(({ botToken }) => botToken)).size === bots.length);

const configSchema = z.object({
  telegram: z.unknown(),
  machine: z.string().min(1).max(80),
  repos: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/), z.object({
    path: absolutePath,
    pushRemote: absolutePath.or(z.string().regex(/^(?:https|ssh):\/\/[^\s\x00-\x1f]+$/)).optional(),
  })),
  maxTurns: z.number().int().positive(),
  maxBudgetUsd: z.number().positive(),
  dataDir: absolutePath,
  isolationConfig: absolutePath,
});

export function configureTelegram(value: unknown, environment: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
  const input = telegramSchema.safeParse(value);
  if (!input.success) throw new Error("Telegram 設定格式不正確");
  const { bots, userId } = input.data;
  const env = Object.fromEntries(Object.entries(environment)
    .filter(([key, value]) => !bots.some(({ botToken }) => key.includes(botToken) || value?.includes(botToken))));
  return {
    userId,
    bots: bots.map(({ name, botToken }, index) => ({
      name, receivesUnassigned: index === 0, telegram: new Telegram(botToken, request),
    })),
    env,
  };
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export async function loadConfig(path: string, request: typeof fetch = fetch) {
  const filename = await realpath(path);
  if (contains(await realpath(join(import.meta.dir, "../..")), filename)) throw new Error("herald 設定必須放在 Cyclades repo 外");
  const input = configSchema.safeParse(await Bun.file(filename).json());
  if (!input.success) throw new Error("herald 設定格式不正確");
  const { telegram, repos, isolationConfig, machine, maxBudgetUsd, maxTurns, dataDir } = input.data;
  const telegramConfig = configureTelegram(telegram, process.env, request);
  const paths = new Map<string, string>();
  const remotes = new Map<string, string>();
  const isolation = await loadIsolationConfig(isolationConfig);
  for (const [name, { path, pushRemote }] of Object.entries(repos)) {
    const cwd = await realpath(path);
    if (contains(cwd, filename)) throw new Error("herald 設定必須放在工作 repo 外");
    if ([...paths.values()].includes(cwd)) throw new Error("同一個 checkout 只能設定一次");
    paths.set(name, cwd);
    if (pushRemote) remotes.set(cwd, pushRemote);
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const cwd = await realpath(dataDir);
  if ([...paths.values()].some((path) => contains(path, cwd) || contains(cwd, path))) {
    throw new Error("delos 資料目錄和工作 repo 必須分開");
  }
  isolation.extraDenyRead.push(filename, cwd);
  return {
    ...telegramConfig,
    work: { machine, repos: paths, maxBudgetUsd, maxTurns, isolation },
    motuRemotes: remotes,
    dataDir: cwd,
  };
}
