import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { loadIsolationConfig } from "../motu/isolation";
import { Telegram } from "./telegram";

const absolutePath = z.string().refine((value) => isAbsolute(value) && !/[\x00-\x1f]/.test(value));
const configSchema = z.object({
  telegram: z.object({ botToken: z.string().min(12).regex(/^[\w:-]+$/), userId: z.number().int().positive() }),
  machine: z.string().min(1).max(80),
  repos: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/), z.object({
    path: absolutePath,
    pushRemote: absolutePath.or(z.string().regex(/^(?:https|ssh):\/\/[^\s\x00-\x1f]+$/)).optional(),
  })),
  maxTurns: z.number().int().positive(),
  maxBudgetUsd: z.number().positive(),
  dataDir: absolutePath,
  isolationConfig: absolutePath,
  persona: absolutePath.optional(),
});

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export async function loadConfig(path: string, request: typeof fetch = fetch) {
  const filename = await realpath(path);
  if (contains(await realpath(join(import.meta.dir, "../..")), filename)) throw new Error("herald 設定必須放在 Cyclades repo 外");
  const input = configSchema.safeParse(await Bun.file(filename).json());
  if (!input.success) throw new Error("herald 設定格式不正確");
  const { telegram, repos, isolationConfig, machine, maxBudgetUsd, maxTurns, dataDir, persona } = input.data;
  const personaText = persona ? await loadPersona(persona) : undefined;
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
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([, value]) => !value?.includes(telegram.botToken)));
  return {
    telegram: new Telegram(telegram.botToken, request),
    userId: telegram.userId,
    work: { machine, repos: paths, maxBudgetUsd, maxTurns, isolation },
    motuRemotes: remotes,
    dataDir: cwd,
    env,
    persona: personaText,
  };
}

async function loadPersona(path: string): Promise<string> {
  const file = Bun.file(await realpath(path));
  if (file.size > 16_384) throw new Error("角色設定檔超過 16 KB");
  const text = (await file.text()).trim();
  if (!text || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error("角色設定檔是空的或含控制字元");
  return text;
}
