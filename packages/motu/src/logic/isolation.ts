import type { Effort } from "@cyclades/contract";

export function untrustedAgentFiles(
  trusted: boolean,
  paths: readonly string[],
): string[] {
  if (trusted) return [];
  return paths.filter(
    (path) =>
      path === ".agents/hooks.json" ||
      path === ".agents/mcp_config.json" ||
      path === ".agents/plugins" ||
      path.startsWith(".agents/plugins/"),
  );
}

export function claudeEffortOptions(effort: Effort | undefined) {
  // shortcut: Claude SDK 0.3.332 has no ultra effort, remove once the SDK supports it.
  if (effort === "ultra")
    throw new Error("Claude does not support ultra effort.");
  if (effort === "off") return { thinking: { type: "disabled" } } as const;
  return effort === undefined ? {} : { effort };
}

export function codexEffort(effort: Effort | undefined) {
  return effort === "off" ? "none" : effort;
}

const defaultEnvironment = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "TERM",
  "TMPDIR",
];

export function allowedEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  extra: string[],
) {
  const entries = [...new Set([...defaultEnvironment, ...extra])].flatMap(
    (key) => {
      const value = source[key];
      return value === undefined ? [] : [[key, value] as const];
    },
  );
  return Object.fromEntries(entries);
}

export function isSecretEnvName(name: string): boolean {
  return (
    /^\.env(?:\.|$)/.test(name) &&
    !/\.(?:example|sample|template|dist)$/i.test(name)
  );
}

export function trackedEnvFiles(paths: string[]): string[] {
  return paths.filter((path) => isSecretEnvName(path.split("/").at(-1) ?? ""));
}

export function machineDeniedReadPaths(home: string) {
  return [
    ".ssh",
    ".git-credentials",
    ".netrc",
    ".config/gh",
    ".config/cyclades",
    ".aws",
    ".config/gcloud",
    ".kube",
    ".docker/config.json",
    ".claude/.credentials.json",
    ".claude/credentials.json",
    ".claude.json",
    ".codex/auth.json",
    ".gemini",
  ].map((path) => `${home}/${path}`);
}

export function pathsOverlap(first: string, second: string) {
  return (
    first === second ||
    first === "/" ||
    second === "/" ||
    first.startsWith(`${second}/`) ||
    second.startsWith(`${first}/`)
  );
}

export function deniedReadPaths(
  home: string,
  worktree: string,
  extra: string[],
  tracked: string[],
) {
  return [
    ...new Set([
      ...machineDeniedReadPaths(home),
      `${worktree}/.env`,
      `${worktree}/**/.env`,
      ...tracked.map((file) => `${worktree}/${file}`),
      ...extra,
    ]),
  ];
}

export function isTrustedRepo(repo: { trusted: boolean }): boolean {
  return repo.trusted;
}

export const baseTools = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash",
] as const;

export function enabledTools(web: boolean, disabled: string[]): string[] {
  return [...baseTools, ...(web ? ["WebFetch", "WebSearch"] : [])].filter(
    (tool) => !disabled.includes(tool),
  );
}

export function toolsMatch(
  expected: string[],
  actual: string[],
  outputFormat: boolean,
): boolean {
  const ordinary = outputFormat
    ? actual.filter((tool) => tool !== "StructuredOutput")
    : actual;
  return (
    ordinary.length === expected.length &&
    new Set(ordinary).size === ordinary.length &&
    ordinary.every((tool) => expected.includes(tool)) &&
    actual.filter((tool) => tool === "StructuredOutput").length <= 1
  );
}
