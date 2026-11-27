import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { WorkId } from "@cyclades/contract";
import { z } from "zod";
import type { Audit } from "../control/ports";

const FinishedSchema = z.object({
  kind: z.literal("finished"),
  time: z.iso.datetime(),
});
const dayMs = 24 * 60 * 60 * 1000;

export async function openAudit(dataDir: string) {
  const directory = join(dataDir, "audit");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await prune(directory);
  const timer = setInterval(() => {
    prune(directory).catch(() => console.error("motu: audit retention failed"));
  }, dayMs);
  timer.unref();
  return {
    async write(workId: WorkId, entry: Audit) {
      await using file = await open(
        join(directory, `${workId}.jsonl`),
        constants.O_WRONLY |
          constants.O_APPEND |
          constants.O_CREAT |
          constants.O_NOFOLLOW,
        0o600,
      );
      await file.chmod(0o600);
      await file.writeFile(`${JSON.stringify(entry)}\n`);
    },
    [Symbol.dispose]() {
      clearInterval(timer);
    },
  };
}

async function prune(directory: string) {
  const cutoff = Date.now() - 30 * dayMs;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const path = join(directory, entry.name);
    if ((await stat(path)).mtimeMs >= cutoff) continue;
    const text = await readFile(path, "utf8");
    const last = text.trimEnd().split("\n").at(-1);
    if (last === undefined) continue;
    try {
      const record: unknown = JSON.parse(last);
      const finished = FinishedSchema.safeParse(record);
      if (finished.success && Date.parse(finished.data.time) < cutoff)
        await unlink(path);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}
