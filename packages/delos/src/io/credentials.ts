import { randomBytes } from "node:crypto";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import type { Role } from "@cyclades/contract";

export function tokenHash(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

export function issueToken(
  path: string,
  role: Role,
  name: string,
  save: (hash: string, role: Role, name: string) => void,
) {
  const token = randomBytes(32).toString("hex");
  const file = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(file, token);
    } finally {
      closeSync(file);
    }
    save(tokenHash(token), role, name);
  } catch (cause) {
    try {
      unlinkSync(path);
    } catch (cleanupFailure) {
      throw new AggregateError(
        [cause, cleanupFailure],
        "Token issuance and cleanup failed",
      );
    }
    throw new Error("Token issuance failed", { cause });
  }
}
