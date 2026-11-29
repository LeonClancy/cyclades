import { createMotu } from "./control/motu";
import type { AdapterFactory, MotuPorts, MotuSettings } from "./control/ports";
import {
  claudeCapabilities,
  createClaudeChatSession,
  createClaudeSession,
} from "./io/adapters/claude/session";
import {
  codexCapabilities,
  createCodexChatSession,
  createCodexSession,
} from "./io/adapters/codex/session";
import {
  createGeminiChatSession,
  createGeminiSession,
  geminiCapabilities,
} from "./io/adapters/gemini/session";
import { createArchonMcp } from "./io/archon-mcp";
import { openAudit } from "./io/audit";
import { prepareChatWorkspace } from "./io/chat-workspace";
import { readMotuConfig } from "./io/config";
import { linkDelos } from "./io/delos";
import { prepareWorktree, pushWorktree } from "./io/git";
import { parseGeminiOutput } from "./logic/gemini";
import {
  claudeEffortOptions,
  codexEffort,
  isSecretEnvName,
  untrustedAgentFiles,
} from "./logic/isolation";
import { shellPathWords } from "./logic/shell";

export async function startMotu(
  settings: MotuSettings,
  url: string,
  token: string,
  adapters?: AdapterFactory | Partial<MotuPorts["adapters"]>,
  chatAdapters?: NonNullable<MotuPorts["chat"]>["adapters"],
) {
  const stop = new AbortController();
  const audit = await openAudit(settings.dataDir);
  const motu = createMotu(settings, {
    chat: {
      prepare: (sessionId) => prepareChatWorkspace(settings.dataDir, sessionId),
      createArchonMcp,
      adapters: {
        claude:
          settings.agents === undefined || settings.agents.claude?.enabled
            ? createClaudeChatSession.bind(undefined, claudeEffortOptions)
            : undefined,
        codex: settings.agents?.codex?.enabled
          ? createCodexChatSession.bind(undefined, codexEffort)
          : undefined,
        gemini: settings.agents?.gemini?.enabled
          ? createGeminiChatSession
          : undefined,
        ...chatAdapters,
      },
    },
    adapters: {
      claude:
        settings.agents === undefined || settings.agents.claude?.enabled
          ? {
              create:
                typeof adapters === "function"
                  ? adapters
                  : createClaudeSession.bind(undefined, claudeEffortOptions),
              capabilities: claudeCapabilities,
            }
          : undefined,
      codex:
        settings.agents?.codex?.enabled === true
          ? {
              create: createCodexSession.bind(undefined, codexEffort),
              capabilities: codexCapabilities,
            }
          : undefined,
      gemini:
        settings.agents?.gemini?.enabled === true
          ? {
              create: createGeminiSession.bind(undefined, {
                untrustedAgentFiles,
                isSecretEnvName,
                shellPathWords,
                parseOutput: parseGeminiOutput,
              }),
              capabilities: geminiCapabilities,
            }
          : undefined,
      ...(typeof adapters === "function" ? undefined : adapters),
    },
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
