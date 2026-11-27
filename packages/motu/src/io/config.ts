import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  MachineNameSchema,
  RepoNameSchema,
  TokenSchema,
} from "@cyclades/contract";
import { z } from "zod";
import type { MotuSettings } from "../control/ports";

const absolute = z.string().refine(isAbsolute);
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
  pushDestination: absolute,
});
const ConfigSchema = z.strictObject({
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
  repos: z.record(RepoNameSchema, repo),
  extraEnv: z.array(z.string().regex(/^[A-Za-z_]\w*$/)).default([]),
  deniedPaths: z.array(absolute).default([]),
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
  approvalTimeoutMs: z.int().positive().default(1_800_000),
});

export async function readMotuConfig(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { config: { type: "string" } },
  });
  const path = resolve(z.string().min(1).parse(values.config));
  const input: unknown = await Bun.file(path).json();
  const { delosUrl, tokenFile, approvalTimeoutMs, ...config } =
    ConfigSchema.parse(input);
  const realConfig = await realpath(path);
  const realToken = await realpath(tokenFile);
  const privatePaths = [
    path,
    realConfig,
    dirname(path),
    dirname(realConfig),
    tokenFile,
    realToken,
    dirname(tokenFile),
    dirname(realToken),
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
  const settings: MotuSettings = {
    ...config,
    dataDir,
    environment: process.env,
    home: homedir(),
    privatePaths,
  };
  const token = TokenSchema.parse((await Bun.file(tokenFile).text()).trim());
  return { settings, url: delosUrl, token, approvalTimeoutMs };
}
