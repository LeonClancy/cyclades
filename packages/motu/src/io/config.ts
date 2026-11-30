import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  AgentSchema,
  EffortSchema,
  MachineNameSchema,
  ModelNameSchema,
  RepoNameSchema,
  TokenSchema,
} from "@cyclades/contract";
import { z } from "zod";
import {
  type MotuSettings,
  machineDeniedReadPaths,
  pathsOverlap,
} from "../control/ports";

const absolute = z.string().refine(isAbsolute);
const sshPath = absolute.regex(/^[A-Za-z0-9._/-]+$/);
const pathPattern = /[*?[\]{}]/;
const literalReadPath = absolute.refine(
  (path) =>
    !pathPattern.test(path) && !/[()\\]/.test(path) && path === path.trim(),
  "Use a literal path for readablePaths.",
);
const remote = z.strictObject({
  url: z
    .string()
    .regex(
      /^git@[A-Za-z0-9][A-Za-z0-9.-]*:[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+\.git$/,
    ),
  baseBranch: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/)
    .refine(
      (branch) =>
        branch !== "HEAD" &&
        !branch.includes("..") &&
        !branch.endsWith(".") &&
        branch
          .split("/")
          .every(
            (part) => part && !part.startsWith(".") && !part.endsWith(".lock"),
          ),
    ),
  sshKeyFile: sshPath,
  knownHostsFile: sshPath,
});
const repo = z.strictObject({
  path: absolute,
  trusted: z.boolean().default(false),
  allowWeb: z.boolean().default(true),
  disabledTools: z
    .array(
      z.enum([
        "Read",
        "Edit",
        "Write",
        "Glob",
        "Grep",
        "Bash",
        "WebFetch",
        "WebSearch",
      ]),
    )
    .default([]),
  pushDestination: absolute.optional(),
  remote: remote.optional(),
  deploy: z
    .strictObject({
      livePath: literalReadPath,
      unit: z
        .string()
        .regex(/^[a-z0-9-]+\.service$/)
        .default("cyclades-deploy.service"),
      stateDir: literalReadPath,
    })
    .optional(),
});
const agent = z.strictObject({
  enabled: z.boolean().default(true),
  model: ModelNameSchema.optional(),
  effort: EffortSchema.optional(),
  binaryPath: absolute.optional(),
  configDir: absolute.optional(),
});
const ConfigSchema = z
  .strictObject({
    agents: z
      .partialRecord(AgentSchema, agent)
      .default({ claude: { enabled: true } }),
    delosUrl: z.url({ protocol: /^ws$/ }).refine((value) => {
      const url = new URL(value);
      return (
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    }),
    tokenFile: absolute,
    name: MachineNameSchema,
    dataDir: absolute,
    repos: z.record(
      RepoNameSchema,
      repo.refine(
        ({ pushDestination, remote }) =>
          pushDestination !== undefined || remote !== undefined,
        "Configure remote or pushDestination.",
      ),
    ),
    extraEnv: z.array(z.string().regex(/^[A-Za-z_]\w*$/)).default([]),
    deniedPaths: z.array(absolute).default([]),
    readablePaths: z.array(literalReadPath).default([]),
    allowedDomains: z
      .array(z.string().regex(/^(?:\*\.)?[\w.-]+$/))
      .default([
        "registry.npmjs.org",
        "pypi.org",
        "files.pythonhosted.org",
        "packagist.org",
        "crates.io",
        "github.com",
      ]),
    allowWeb: z.boolean().default(true),
  })
  // Older files can still contain the retired setting.
  .extend({ approvalTimeoutMs: z.unknown().optional() })
  .transform(({ approvalTimeoutMs: _retired, ...config }) => config);

async function canonicalProtectedPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) ||
      path === dirname(path)
    )
      throw error;
    return join(await canonicalProtectedPath(dirname(path)), basename(path));
  }
}

export async function readMotuConfig(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { config: { type: "string" } },
  });
  const path = resolve(z.string().min(1).parse(values.config));
  const input: unknown = await Bun.file(path).json();
  const { delosUrl, tokenFile, ...config } = ConfigSchema.parse(input);
  const home = homedir();
  const realConfig = await realpath(path);
  const realToken = await realpath(tokenFile);
  const agentConfigDirs = Object.values(config.agents).flatMap(
    ({ enabled, configDir }) =>
      enabled && configDir !== undefined ? [configDir] : [],
  );
  const remotePaths: string[] = [];
  for (const { remote } of Object.values(config.repos)) {
    if (remote === undefined) continue;
    const [sshKeyFile, knownHostsFile] = await Promise.all([
      realpath(remote.sshKeyFile),
      realpath(remote.knownHostsFile),
    ]);
    remotePaths.push(
      remote.sshKeyFile,
      remote.knownHostsFile,
      sshKeyFile,
      knownHostsFile,
    );
    remote.sshKeyFile = sshPath.parse(sshKeyFile);
    remote.knownHostsFile = sshPath.parse(knownHostsFile);
  }
  const deployPaths = Object.values(config.repos).flatMap(({ deploy }) =>
    deploy === undefined ? [] : [deploy.stateDir],
  );
  const privatePaths = [
    ...deployPaths,
    ...(await Promise.all(deployPaths.map(canonicalProtectedPath))),
    path,
    realConfig,
    dirname(path),
    dirname(realConfig),
    tokenFile,
    realToken,
    dirname(tokenFile),
    dirname(realToken),
    ...agentConfigDirs,
    ...remotePaths,
    ...(await Promise.all(
      agentConfigDirs.map((directory) => realpath(directory)),
    )),
  ];
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const dataDir = await realpath(config.dataDir);
  if (
    privatePaths.some(
      (path) => dataDir === path || dataDir.startsWith(`${path}/`),
    )
  )
    throw new Error(
      "Motu dataDir must be outside the configuration and token directories.",
    );
  const readablePaths = await Promise.all(
    config.readablePaths.map(async (path) =>
      literalReadPath.parse(await realpath(path)),
    ),
  );
  if (readablePaths.length > 0) {
    const protectedPaths = [
      ...privatePaths,
      ...machineDeniedReadPaths(home),
      join(home, ".claude"),
      join(home, ".codex"),
      ...Object.values(config.agents).flatMap(({ configDir }) =>
        configDir === undefined ? [] : [configDir],
      ),
      join(dataDir, "audit"),
      join(dataDir, "worktrees"),
      // A sandbox read allowance takes precedence over deny globs.
      ...config.deniedPaths.map((path) => {
        const parts = path.split(sep);
        const pattern = parts.findIndex((part) => pathPattern.test(part));
        return pattern === -1 ? path : parts.slice(0, pattern).join(sep) || sep;
      }),
    ];
    const canonical = await Promise.all(
      protectedPaths.map(canonicalProtectedPath),
    );
    const blocked = [
      ...protectedPaths.map((path) => resolve(path)),
      ...canonical,
    ];
    if (
      [
        ...readablePaths,
        ...config.readablePaths.map((path) => resolve(path)),
      ].some((path) =>
        blocked.some((protectedPath) => pathsOverlap(path, protectedPath)),
      )
    )
      throw new Error("Motu readablePaths must be outside protected paths.");
  }
  const settings: MotuSettings = {
    ...config,
    dataDir,
    readablePaths,
    environment: process.env,
    home,
    privatePaths,
  };
  const token = TokenSchema.parse((await Bun.file(tokenFile).text()).trim());
  return { settings, url: delosUrl, token };
}
