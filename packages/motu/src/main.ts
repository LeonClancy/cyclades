import { createMotu } from "./control/motu";
import type { MotuPorts, MotuSettings } from "./control/ports";
import { createClaudeSession } from "./io/adapters/claude/session";
import { openAudit } from "./io/audit";
import { readMotuConfig } from "./io/config";
import { linkDelos } from "./io/delos";
import { prepareWorktree, pushWorktree } from "./io/git";

export async function startMotu(
  settings: MotuSettings,
  url: string,
  token: string,
  session: MotuPorts["session"] = createClaudeSession,
) {
  const stop = new AbortController();
  const audit = await openAudit(settings.dataDir);
  const motu = createMotu(settings, {
    session,
    audit: audit.write,
    prepare: (repo, workId, signal) =>
      prepareWorktree(settings.dataDir, repo, workId, signal),
    publish: (repo, worktree, signal) =>
      pushWorktree(settings.dataDir, repo, worktree, signal),
  });
  const done = linkDelos(url, token, motu, stop.signal).catch(() => {
    console.error("motu: delos link stopped unexpectedly");
  });
  return {
    done,
    async [Symbol.asyncDispose]() {
      stop.abort();
      await done;
      try {
        await motu[Symbol.asyncDispose]();
      } finally {
        audit[Symbol.dispose]();
      }
    },
  };
}

if (import.meta.main) {
  try {
    const { settings, url, token } = await readMotuConfig(Bun.argv.slice(2));
    await using motu = await startMotu(settings, url, token);
    const exiting = Promise.withResolvers<void>();
    const stop = () => exiting.resolve();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      await Promise.race([motu.done, exiting.promise]);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } catch {
    console.error(
      "motu: unable to start. Check configuration and file permissions. Keep dataDir outside the configuration and token directories.",
    );
    process.exitCode = 1;
  }
}
