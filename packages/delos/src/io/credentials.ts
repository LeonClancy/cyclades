import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import type { TokenId, TokenRole } from "@cyclades/contract";
import { createToken } from "../control/delos";

export function issueToken(
  path: string,
  role: TokenRole,
  name: string,
  save: (
    id: TokenId,
    hash: string,
    role: TokenRole,
    name: string,
    createdAt: number,
  ) => void,
) {
  const { id, token, hash, createdAt } = createToken();
  const file = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(file, token);
    } finally {
      closeSync(file);
    }
    save(id, hash, role, name, createdAt);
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
