import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SessionId } from "@cyclades/contract";

export async function prepareChatWorkspace(
  dataDir: string,
  sessionId: SessionId,
) {
  const root = join(dataDir, "chats");
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory())
    throw new Error("Invalid chat workspace root.");
  const path = join(root, sessionId);
  const remove = () => rm(path, { recursive: true, force: true });
  // A previous process may have exited without disposing its workspace.
  await remove();
  await mkdir(path, { mode: 0o700 });
  return { path, [Symbol.asyncDispose]: remove };
}
