import { isAbsolute, join } from "node:path";
import { realpathSync } from "node:fs";
import type { IsolationConfig } from "../../contract";

export function parseIsolationConfig(value: unknown): IsolationConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("設定必須是 JSON object");
  const config = value as Record<string, unknown>;
  const list = (key: string): string[] => {
    const values = config[key] ?? [];
    if (!Array.isArray(values) || values.some((item) => typeof item !== "string" || !item.trim() || /[\x00-\x1f]/.test(item))) {
      throw new Error(`設定 ${key} 必須是非空字串的陣列`);
    }
    return values;
  };
  const approvalTimeoutMs = config.approvalTimeoutMs ?? 30 * 60_000;
  if (typeof approvalTimeoutMs !== "number" || !Number.isInteger(approvalTimeoutMs)
    || approvalTimeoutMs < 1 || approvalTimeoutMs > 2_147_483_647) {
    throw new Error("approvalTimeoutMs 超出計時器範圍");
  }
  const extraEnv = list("extraEnv");
  if (extraEnv.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) throw new Error("extraEnv 含無效名稱");
  const trustedRepos = list("trustedRepos");
  if (trustedRepos.some((path) => !isAbsolute(path))) throw new Error("trustedRepos 需要絕對路徑");
  const extraDenyRead = list("extraDenyRead");
  if (extraDenyRead.some((path) => !isAbsolute(path) && !path.startsWith("~/"))) {
    throw new Error("extraDenyRead 需要絕對路徑或 ~/ 路徑");
  }
  const allowedDomains = list("allowedDomains");
  if (allowedDomains.some((domain) => !/^(?:\*\.)?[a-z0-9.-]+$/i.test(domain))) {
    throw new Error("allowedDomains 需要 hostname 或 *.hostname");
  }
  return { extraEnv, extraDenyRead, allowedDomains, trustedRepos, approvalTimeoutMs };
}

export async function loadIsolationConfig(path: string): Promise<IsolationConfig> {
  return parseIsolationConfig(await Bun.file(path).json());
}

const defaultEnv = ["PATH", "HOME", "USER", "SHELL", "LANG", "TERM", "TMPDIR"];

export function allowedEnvironment(config: Pick<IsolationConfig, "extraEnv">, env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries([...new Set([...defaultEnv, ...config.extraEnv])]
    .flatMap((name) => env[name] === undefined ? [] : [[name, env[name]]]));
}

export function deniedReadPaths(config: IsolationConfig, home: string, cwd: string): string[] {
  if (!isAbsolute(home)) throw new Error("HOME 必須是絕對路徑");
  return [...new Set([
    ...[
      ".ssh", ".git-credentials", ".netrc", ".config/gh", ".aws", ".config/gcloud",
      ".kube", ".docker/config.json", ".claude", ".claude.json", ".codex/auth.json",
      ".gemini", ".config/cyclades/motu",
    ].map((path) => join(home, path)),
    ...[".env", ".env.*", "**/.env", "**/.env.*"].map((path) => join(cwd, path)),
    ...config.extraDenyRead.map((path) => path.startsWith("~/") ? join(home, path.slice(2)) : path),
  ])];
}

export function isTrustedRepo(repo: string, config: IsolationConfig): boolean {
  return config.trustedRepos.includes(repo);
}

export function canonicalizeTrustedRepos(config: IsolationConfig): IsolationConfig {
  return { ...config, trustedRepos: config.trustedRepos.flatMap((path) => {
    try {
      return [realpathSync(path)];
    } catch {
      return [];
    }
  }) };
}
