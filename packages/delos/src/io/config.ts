import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { MachineNameSchema, TokenRoleSchema } from "@cyclades/contract";
import { z } from "zod";

export const DelosConfigSchema = z.strictObject({
  host: z.string().min(1).default("127.0.0.1"),
  port: z.int().min(0).max(65535).default(7821),
  dataDir: z.string().refine(isAbsolute),
  authTimeoutMs: z.int().positive().max(120_000).default(5_000),
  replayTimeoutMs: z.int().positive().max(600_000).default(30_000),
});
export type DelosConfigInput = z.input<typeof DelosConfigSchema>;

const LaunchSchema = z.union([
  z.strictObject({ type: z.literal("serve") }),
  z.strictObject({
    type: z.literal("issue"),
    role: z.literal("cli"),
    name: z.string().trim().min(1).max(128),
    out: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal("issue"),
    role: TokenRoleSchema.exclude(["cli"]),
    name: MachineNameSchema,
    out: z.string().min(1),
  }),
]);

export async function readLaunch(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      role: { type: "string" },
      name: { type: "string" },
      out: { type: "string" },
    },
  });
  const { config, ...options } = values;
  const type =
    positionals.length === 0
      ? "serve"
      : positionals.join(" ") === "token issue"
        ? "issue"
        : undefined;
  // Keep validation errors at the process boundary, where no configuration values are logged.
  const launch = LaunchSchema.parse({ type, ...options });
  const path = z
    .string()
    .min(1)
    .parse(
      config ?? join(homedir(), ".config", "cyclades", "delos.config.json"),
    );
  const raw: unknown = await Bun.file(path).json();
  return { launch, config: DelosConfigSchema.parse(raw) };
}
