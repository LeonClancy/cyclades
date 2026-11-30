import type { Agent, Machine } from "@cyclades/contract";
import { createMotu } from "./control/motu";
import type {
  AdapterFactory,
  MotuPorts,
  MotuSettings,
  ProbeSettings,
  SessionSettings,
} from "./control/ports";
import {
  claudeCapabilities,
  createClaudeChatSession,
  createClaudeSession,
  probeClaudeCapabilities,
} from "./io/adapters/claude/session";
import {
  codexCapabilities,
  createCodexChatSession,
  createCodexSession,
  probeCodexCapabilities,
} from "./io/adapters/codex/session";
import {
  createGeminiChatSession,
  createGeminiSession,
  geminiCapabilities,
  probeGeminiCapabilities,
} from "./io/adapters/gemini/session";
import { createArchonMcp } from "./io/archon-mcp";
import { openAudit } from "./io/audit";
import { prepareChatWorkspace } from "./io/chat-workspace";
import { readMotuConfig } from "./io/config";
import { linkDelos } from "./io/delos";
import { deploymentIO } from "./io/deploy";
import {
  fastForwardBase,
  prepareWorktree,
  pushWorktree,
  refreshBase,
} from "./io/git";
import { parseGeminiOutput } from "./logic/gemini";
import { gitSshCommand, parseShortstat } from "./logic/git-remote";
import {
  allowedEnvironment,
  claudeEffortOptions,
  codexEffort,
  isSecretEnvName,
  untrustedAgentFiles,
} from "./logic/isolation";
import { mergeFailure } from "./logic/merge";
import { shellPathWords } from "./logic/shell";

function withWorkCache(settings: SessionSettings): SessionSettings {
  return {
    ...settings,
    environment: {
      ...settings.environment,
      BUN_INSTALL_CACHE_DIR: settings.worktree.cacheDir,
    },
  };
}

export async function startMotu(
  settings: MotuSettings,
  url: string,
  token: string,
  adapters?: AdapterFactory | Partial<MotuPorts["adapters"]>,
  chatAdapters?: NonNullable<MotuPorts["chat"]>["adapters"],
) {
  const stop = new AbortController();
  const audit = await openAudit(settings.dataDir);
  const claudeEnabled =
    settings.agents === undefined || settings.agents.claude?.enabled === true;
  const probeEnvironment = allowedEnvironment(settings.environment, []);
  async function discover(
    agent: Agent,
    enabled: boolean | undefined,
    probe: (
      settings: ProbeSettings,
    ) => Promise<
      Pick<
        NonNullable<Machine["capabilities"][Agent]>,
        "models" | "modelCatalog" | "fast" | "effort"
      >
    >,
  ) {
    if (
      !enabled ||
      (typeof adapters === "function"
        ? agent === "claude"
        : Object.hasOwn(adapters ?? {}, agent)) ||
      Object.hasOwn(chatAdapters ?? {}, agent)
    )
      return undefined;
    const config = settings.agents?.[agent];
    try {
      return await probe({
        cwd: settings.dataDir,
        environment: probeEnvironment,
        binaryPath: config?.binaryPath,
        configDir: config?.configDir,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      console.warn(
        `motu: ${agent} capability discovery failed; using static capabilities`,
      );
      return undefined;
    }
  }
  const [claude, codex, gemini] = await Promise.all([
    discover("claude", claudeEnabled, probeClaudeCapabilities),
    discover("codex", settings.agents?.codex?.enabled, probeCodexCapabilities),
    discover(
      "gemini",
      settings.agents?.gemini?.enabled,
      probeGeminiCapabilities,
    ),
  ]);
  const remoteEnvironment: Parameters<typeof refreshBase>[1] = (remote) => ({
    GIT_ALLOW_PROTOCOL: "ssh",
    GIT_SSH_COMMAND: gitSshCommand(remote),
  });
  const motu = createMotu(settings, {
    ...deploymentIO(),
    chat: {
      prepare: (sessionId) => prepareChatWorkspace(settings.dataDir, sessionId),
      createArchonMcp,
      adapters: {
        claude: claudeEnabled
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
      claude: claudeEnabled
        ? {
            create:
              typeof adapters === "function"
                ? adapters
                : (work) =>
                    createClaudeSession(
                      claudeEffortOptions,
                      withWorkCache(work),
                    ),
            capabilities: { ...claudeCapabilities, ...claude },
          }
        : undefined,
      codex:
        settings.agents?.codex?.enabled === true
          ? {
              create: (work) =>
                createCodexSession(codexEffort, withWorkCache(work)),
              capabilities: { ...codexCapabilities, ...codex },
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
              capabilities: { ...geminiCapabilities, ...gemini },
            }
          : undefined,
      ...(typeof adapters === "function" ? undefined : adapters),
    },
    audit: audit.write,
    prepare: (repo, workId, signal) =>
      prepareWorktree(settings.dataDir, repo, workId, signal),
    refreshBase: (repo, signal, onFailure) =>
      refreshBase(settings.dataDir, remoteEnvironment, repo, signal, onFailure),
    fastForwardBase: (repo, target, signal, onFailure) =>
      fastForwardBase(
        settings.dataDir,
        remoteEnvironment,
        mergeFailure,
        repo,
        target,
        signal,
        onFailure,
      ),
    publish: (repo, worktree, signal, onFailure) =>
      pushWorktree(
        settings.dataDir,
        { environment: remoteEnvironment, parseShortstat },
        repo,
        worktree,
        signal,
        onFailure,
      ),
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
