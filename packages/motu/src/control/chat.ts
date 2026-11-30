import type {
  ChatEvent,
  ChatToolCall,
  ChatTrace,
  ExecChatCommand,
  Result,
  SessionId,
} from "@cyclades/contract";
import { chatInstructions, formatChatPrompt } from "../logic/chat";
import { allowedEnvironment, deniedReadPaths } from "../logic/isolation";
import { cleanText } from "../logic/redaction";
import type {
  ChatLink,
  ChatSession,
  CreateArchonMcp,
  MotuPorts,
  MotuSettings,
} from "./ports";

type Turn = Extract<ExecChatCommand, { method: "exec.chat" }>["params"];
type Chat = Pick<Turn, "agent" | "mode"> & {
  web: boolean;
  abort: AbortController;
  workspace?: AsyncDisposable & { path: string };
  server?: ReturnType<CreateArchonMcp>;
  native?: ChatSession;
  turn?: Pick<Turn, "sessionId" | "turnId"> & { link: ChatLink };
  task: Promise<void>;
  closing?: Promise<void>;
};

// Archon (private) keeps the machine-wide web setting; group chat only gets
// read-only web tools when delos marks the group as opted in.
export function chatWeb(
  settings: Pick<MotuSettings, "allowWeb">,
  { mode, web }: Pick<Turn, "mode" | "web">,
): boolean {
  return settings.allowWeb && (mode === "archon" || web === true);
}

const unavailable: Result = {
  ok: false,
  error: { code: "forbidden", message: "No active Archon turn." },
};

export function createMotuChats(
  settings: MotuSettings,
  ports: MotuPorts["chat"],
  secrets: string[],
) {
  const sessions = new Map<SessionId, Chat>();
  const environment = allowedEnvironment(settings.environment, []);

  async function release(chat: Chat) {
    const resources = [chat.server, chat.native, chat.workspace];
    delete chat.server;
    delete chat.native;
    delete chat.workspace;
    for (const resource of resources) {
      try {
        await resource?.[Symbol.asyncDispose]();
      } catch {
        console.warn("motu: chat resource cleanup failed");
      }
    }
  }

  function close(chat: Chat) {
    chat.abort.abort();
    chat.closing ??= chat.task.then(() => release(chat));
    return chat.closing;
  }

  function stop(sessionId: SessionId) {
    const chat = sessions.get(sessionId);
    if (chat === undefined) return Promise.resolve();
    return close(chat).finally(() => {
      if (sessions.get(sessionId) === chat) sessions.delete(sessionId);
    });
  }

  async function run(
    chat: Chat,
    params: Turn,
    link: ChatLink,
    previous: Promise<void> | undefined,
  ) {
    const { sessionId, turnId, agent, mode, model, effort } = params;
    const { signal } = chat.abort;
    const startedAt = Date.now();
    const calls: ChatToolCall[] = [];
    const activeSecrets = () =>
      chat.server === undefined
        ? secrets
        : [...secrets, chat.server.endpoint.token];
    const onCall = (call: ChatToolCall) => {
      if (calls.length >= 100) return;
      const name = cleanText(call.name, activeSecrets()).trim().slice(0, 128);
      if (name === "") return;
      const summary =
        call.summary === undefined
          ? undefined
          : cleanText(call.summary, activeSecrets()).trim().slice(0, 512) ||
            undefined;
      calls.push({
        name,
        ...(summary === undefined ? {} : { summary }),
        status: call.status,
        ...(call.durationMs === undefined
          ? {}
          : { durationMs: Math.max(0, Math.round(call.durationMs)) }),
      });
    };
    const config = settings.agents?.[agent];
    const handoffCount = params.handoff?.length || undefined;
    let event: ChatEvent;
    try {
      await previous;
      signal.throwIfAborted();
      const createSession = ports?.adapters[agent];
      if (ports === undefined || createSession === undefined)
        throw new Error("Chat adapter unavailable.");

      if (chat.native === undefined) {
        chat.workspace = await ports.prepare(sessionId);
        signal.throwIfAborted();
        if (mode === "archon") {
          chat.server = ports.createArchonMcp((command) => {
            const turn = chat.turn;
            if (turn === undefined || signal.aborted)
              return Promise.resolve(unavailable);
            return turn.link.archonCall({
              sessionId: turn.sessionId,
              turnId: turn.turnId,
              command,
            });
          });
        }
        const cwd = chat.workspace.path;
        const agentConfig = settings.agents?.[agent];
        chat.native = createSession({
          cwd,
          mode,
          instructions: chatInstructions(mode, settings.name, chat.web),
          environment,
          deniedPaths: deniedReadPaths(
            settings.home,
            cwd,
            [
              ...settings.deniedPaths,
              ...settings.privatePaths,
              ...Object.values(settings.repos).map(({ path }) => path),
              `${settings.dataDir}/audit`,
              ...(agentConfig?.configDir === undefined
                ? []
                : [agentConfig.configDir]),
            ],
            [],
          ),
          allowWeb: chat.web,
          archonMcp: chat.server?.endpoint,
          binaryPath: agentConfig?.binaryPath,
          configDir: agentConfig?.configDir,
        });
      }

      const raw = await chat.native.run({
        text: formatChatPrompt(params.text, params.handoff),
        model: model ?? config?.model,
        effort: effort ?? config?.effort,
        fast: params.fast,
        signal,
        onCall,
      });
      signal.throwIfAborted();
      const result = typeof raw === "string" ? { reply: raw } : raw;
      const cleaned = cleanText(result.reply, activeSecrets(), {
        maxBytes: 32_768,
      });
      if (cleaned.trim() === "") throw new Error("Chat reply is empty.");
      const resolvedModel = result.model ?? model ?? config?.model;
      const resolvedEffort = effort ?? config?.effort;
      const trace: ChatTrace = {
        agent,
        ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
        ...(resolvedEffort === undefined ? {} : { effort: resolvedEffort }),
        ...(params.fast === true ? { fast: true } : {}),
        mode,
        machine: settings.name,
        ...(handoffCount === undefined ? {} : { handoffCount }),
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(result.turns === undefined ? {} : { turns: result.turns }),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
        calls,
      };
      event = { type: "completed", reply: cleaned, trace };
    } catch (error) {
      const reason = signal.aborted ? "interrupted" : "executionError";
      const detail =
        !signal.aborted && error instanceof Error && error.message.trim()
          ? cleanText(error.message, activeSecrets()).trim().slice(0, 512) ||
            reason
          : reason;
      const resolvedModel = model ?? config?.model;
      const resolvedEffort = effort ?? config?.effort;
      const trace: ChatTrace = {
        agent,
        ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
        ...(resolvedEffort === undefined ? {} : { effort: resolvedEffort }),
        ...(params.fast === true ? { fast: true } : {}),
        mode,
        machine: settings.name,
        ...(handoffCount === undefined ? {} : { handoffCount }),
        durationMs: Math.max(0, Date.now() - startedAt),
        calls,
        error: detail,
      };
      event = { type: "failed", reason, trace };
    }

    delete chat.turn;
    if (event.type === "failed") {
      // Cleanup before reporting, so a retry cannot reuse the failed native session.
      await release(chat);
      if (sessions.get(sessionId) === chat) sessions.delete(sessionId);
    }
    await link.reportChat({ sessionId, turnId, event });
  }

  return {
    command(command: ExecChatCommand, link: ChatLink) {
      const { sessionId } = command.params;
      if (command.method === "exec.chatStop") {
        stop(sessionId).catch(() => console.warn("motu: chat shutdown failed"));
        return;
      }
      const { turnId, agent, mode, resetNativeSession } = command.params;
      const web = chatWeb(settings, command.params);
      const existing = sessions.get(sessionId);
      if (existing?.turn !== undefined && !existing.abort.signal.aborted) {
        if (existing.turn.turnId !== turnId)
          link
            .reportChat({
              sessionId,
              turnId,
              event: { type: "failed", reason: "executionError" },
            })
            .catch(() => console.warn("motu: could not report chat event"));
        return;
      }
      const reuse =
        existing !== undefined &&
        !existing.abort.signal.aborted &&
        !resetNativeSession &&
        existing.agent === agent &&
        existing.mode === mode &&
        existing.web === web;
      const ready =
        !reuse && existing !== undefined ? close(existing) : undefined;
      const chat = reuse
        ? existing
        : ({
            agent,
            mode,
            web,
            abort: new AbortController(),
            task: Promise.resolve(),
          } satisfies Chat);
      sessions.set(sessionId, chat);
      chat.turn = { sessionId, turnId, link };
      chat.task = run(chat, command.params, link, ready).catch(() =>
        console.warn("motu: could not report chat event"),
      );
    },
    async closeAll() {
      await Promise.all([...sessions.keys()].map(stop));
    },
  };
}
