import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { TokenSchema } from "@cyclades/contract";
import { z } from "zod";

const AbsolutePathSchema = z.string().refine(isAbsolute);
export const WebConfigSchema = z.strictObject({
  host: z.string().min(1).default("127.0.0.1"),
  port: z.int().min(0).max(65535).default(7822),
  delosUrl: z.url({ protocol: /^wss?$/ }).refine((input) => {
    const url = new URL(input);
    return !url.username && !url.password && !url.search && !url.hash;
  }),
  delosTokenFile: AbsolutePathSchema,
  adminPasswordFile: AbsolutePathSchema,
  sessionTtlMs: z
    .int()
    .positive()
    .max(2_147_483_647)
    .default(12 * 60 * 60 * 1000),
});
export type WebConfigInput = z.input<typeof WebConfigSchema>;

async function readPrivateFile(path: string): Promise<string> {
  // Check before opening to avoid blocking on a pipe, and verify the opened file too.
  if (!(await lstat(path)).isFile())
    throw new Error("Invalid credential file.");
  await using file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const info = await file.stat();
  if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.size > 8192)
    throw new Error("Invalid credential file.");
  return file.readFile("utf8");
}

export async function validateTokenFile(path: string): Promise<void> {
  try {
    TokenSchema.parse((await readPrivateFile(path)).trim());
  } catch {
    throw new Error(
      "Web Admin delos credential must be a readable 0600 token file.",
    );
  }
}

export async function readPasswordFile(path: string): Promise<string> {
  try {
    return z
      .string()
      .min(1)
      .max(1024)
      .parse((await readPrivateFile(path)).replace(/\r?\n$/, ""));
  } catch {
    throw new Error(
      "Web Admin credential must be a readable 0600 password file.",
    );
  }
}

export async function readConfig(args: string[]) {
  try {
    const { values } = parseArgs({
      args,
      options: { config: { type: "string" } },
    });
    const path = z.string().min(1).parse(values.config);
    const input: unknown = await Bun.file(path).json();
    return WebConfigSchema.parse(input);
  } catch {
    throw new Error("Invalid Web Admin configuration.");
  }
}
