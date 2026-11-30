import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  EffortSchema,
  limitsExhausted,
  ModelNameSchema,
  ModelOptionSchema,
} from "@cyclades/contract";
import { z } from "zod";
import {
  type ChatSession,
  type ChatSessionSettings,
  type ChatTurn,
  type ProbeSettings,
  type Session,
  type SessionSettings,
  summarizeChatToolInput,
  type ToolCall,
  type ToolDecision,
  type Turn,
  type TurnResult,
} from "../../../control/ports";
import { spawnAcp } from "./acp";
import {
  ActionArgs,
  type IncomingCall,
  Initialize,
  knownUpdates,
  NewSession,
  Permission,
  PlainOutput,
  Prompt,
  SessionUpdate,
  type ToolUpdate,
  UpdateEnvelope,
} from "./schema";

export const geminiCapabilities = {
  auditAllToolCalls: true,
  pausableApproval: false,
  steer: true,
  resume: true,
  fork: false,
  structuredOutput: false,
  contextInjection: true,
  usage: "partial",
  isolation: "builtin-sandbox",
  effort: false,
  models: [],
  web: false,
} as const satisfies NonNullable<
  import("@cyclades/contract").Machine["capabilities"]["gemini"]
>;

const failed = { type: "failed", reason: "executionError" } as const;
const interrupted = { type: "failed", reason: "interrupted" } as const;
const limitExceeded = { type: "failed", reason: "limitExceeded" } as const;
const cancelled = { outcome: { outcome: "cancelled" } } as const;
const agentFiles = [
  ".agents/hooks.json",
  ".agents/mcp_config.json",
  ".agents/plugins",
];

type GeminiPolicy = {
  untrustedAgentFiles(trusted: boolean, paths: readonly string[]): string[];
  isSecretEnvName(name: string): boolean;
  shellPathWords(command: string): string[];
  parseOutput(
    text: string,
    decode: (json: unknown) => TurnResult | undefined,
  ): TurnResult;
};
type Call = Omit<ToolCall, "id">;
type Active = {
  turn: Turn;
  chunks: string[];
  queued: string[];
  tools: Map<string, ToolUpdate>;
  audited: Map<string, { signature: string; decision: ToolDecision }>;
  forbidden: Set<string>;
  approved: Map<string, string>;
  waiting: boolean;
};

function instructions(settings: SessionSettings) {
  return [
    "Use one JSON object at the end of each turn.",
    'When done, use {"status":"done","summary":"..."}.',
    'To ask a human, use {"status":"needs_decision","question":"...","options":["...","..."]}. Omit options for a free-text answer.',
    'If a web tool is required, use {"status":"needs_web","reason":"..."}.',
    "Never read secret files, modify Git metadata, or publish branches. Motu publishes the work branch.",
    `Machine: ${settings.machine}`,
    `Working directory: ${settings.worktree.path}`,
    `Work branch: ${settings.worktree.branch}`,
    ...(settings.worktree.baseRef === undefined
      ? []
      : [
          `Latest base ref (refreshed by motu before each turn): ${settings.worktree.baseRef}`,
        ]),
  ].join("\n");
}

function decodeOutput(raw: unknown): TurnResult | undefined {
  const parsed = PlainOutput.safeParse(raw);
  if (!parsed.success) return undefined;
  const value = parsed.data;
  switch (value.status) {
    case "done":
      return { type: "completed", summary: value.summary };
    case "needs_decision":
      return {
        type: "decision",
        question: value.question,
        options: value.options,
        hint: value.hint,
      };
    case "needs_web":
      return { type: "web", reason: value.reason };
    default: {
      const unreachable: never = value;
      return unreachable;
    }
  }
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function exists(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!missing(error)) throw error;
    return undefined;
  }
}

export function createGeminiSession(
  policy: GeminiPolicy,
  settings: SessionSettings,
): Session & { exited: Promise<void> } {
  const ended = Promise.withResolvers<void>();
  const cwd = settings.worktree.path;
  const protocol = new AbortController();
  let rpc: ReturnType<typeof spawnAcp> | undefined;
  let sessionId: string | undefined;
  let defaults: GeminiOptions = {};
  let current: GeminiOptions = {};
  let active: Active | undefined;
  let notifications = Promise.resolve();
  let permissions = Promise.resolve();
  let closed = false;
  const pendingPermissions = new Set<string | number>();

  async function checkRepo(turn: Turn) {
    if (settings.trusted) return true;
    const directory = await exists(resolve(cwd, ".agents"));
    const paths =
      directory === undefined || directory.isSymbolicLink()
        ? []
        : (
            await Promise.all(
              agentFiles.map(async (path) =>
                (await exists(resolve(cwd, path))) === undefined ? [] : [path],
              ),
            )
          ).flat();
    const blocked = policy.untrustedAgentFiles(settings.trusted, paths);
    if (!directory?.isSymbolicLink() && blocked.length === 0) return true;
    await turn.onTool(
      {
        tool: "Read",
        input: { paths: directory?.isSymbolicLink() ? [".agents"] : blocked },
      },
      undefined,
      "Untrusted Gemini workspace contains executable agent configuration.",
    );
    return false;
  }

  function launch() {
    const { args, env } = launchGemini(settings);
    const process = spawnAcp(args, cwd, env, onCall, () => protocol.abort());
    process.exited.then(
      () => {
        if (!closed && !protocol.signal.aborted) ended.resolve();
      },
      () => {
        if (!closed) ended.resolve();
      },
    );
    return process;
  }

  function outside(path: string) {
    const offset = relative(cwd, path);
    return (
      offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)
    );
  }

  function blockedPath(path: string) {
    const offset = relative(cwd, path);
    const parts = offset.split(sep).map((part) => part.toLowerCase());
    return (
      outside(path) ||
      parts.includes(".git") ||
      parts.some(policy.isSecretEnvName) ||
      policy.untrustedAgentFiles(settings.trusted, [offset]).length > 0 ||
      settings.deniedPaths.some(
        (denied) => path === denied || path.startsWith(`${denied}${sep}`),
      )
    );
  }

  async function protectedPath(path: string, base = cwd): Promise<boolean> {
    if (/^[~$]|(?:^|\/)\.(?:\*|(?:env|git)[*?[])/i.test(path)) return true;
    const target = resolve(base, path);
    let candidate = target;
    while (true) {
      if (blockedPath(candidate)) return true;
      try {
        return blockedPath(await realpath(candidate));
      } catch (error) {
        if (!missing(error)) throw error;
        // Unresolved symlinks can point at protected paths that do not exist yet.
        if ((await exists(candidate))?.isSymbolicLink()) return true;
        if (candidate === cwd) return true;
        candidate = dirname(candidate);
      }
    }
  }

  async function inspect(tool: ToolUpdate) {
    const input = ActionArgs.safeParse(tool.rawInput ?? {});
    const args = ActionArgs.safeParse(tool.args ?? {});
    const raw = { ...input.data, ...args.data };
    const command = raw.command ?? raw.CommandLine ?? raw.command_line;
    const base = resolve(cwd, raw.cwd ?? raw.Cwd ?? cwd);
    const explicit = [
      ...(tool.locations?.map(({ path }) => path) ?? []),
      ...(raw.paths ?? []),
      ...[
        raw.path,
        raw.file_path,
        raw.filePath,
        raw.AbsolutePath,
        raw.TargetFile,
        raw.DirectoryPath,
        raw.SourceFile,
        raw.DestinationFile,
        raw.SearchPath,
      ].filter((path) => path !== undefined),
    ];
    const paths =
      command === undefined
        ? explicit
        : [...explicit, ...policy.shellPathWords(command)];
    const kind = tool.kind;
    let name = "unknown";
    if (
      command !== undefined ||
      kind === "execute" ||
      tool.name === "run_command"
    )
      name = "Bash";
    else if (tool.name === "write_to_file" || tool.name === "write_file")
      name = "Write";
    else if (tool.name === "list_dir" || tool.name === "find_by_name")
      name = "Glob";
    else if (kind === "read" || tool.name === "read_file") name = "Read";
    else if (kind === "search" || tool.name === "grep_search") name = "Grep";
    else if (kind === "edit" || kind === "delete" || kind === "move")
      name = "Edit";
    const call: Call = {
      tool: name,
      command,
      path: explicit[0],
      input: { command, paths: explicit },
    };
    const incomplete =
      name === "unknown" ||
      (name === "Bash" ? !command : explicit.length === 0);
    if (incomplete)
      return {
        call,
        incomplete,
        denied: "Gemini tool has no verifiable target.",
      };
    if (
      !input.success ||
      !args.success ||
      (await protectedPath(base)) ||
      (await Promise.all(paths.map((path) => protectedPath(path, base)))).some(
        Boolean,
      )
    )
      return {
        call,
        incomplete,
        denied: "Gemini tool targets a protected path.",
      };
    return { call, incomplete, denied: undefined };
  }

  function recordTool(state: Active, update: ToolUpdate) {
    const tool = { ...state.tools.get(update.toolCallId), ...update };
    state.tools.set(tool.toolCallId, tool);
    return tool;
  }

  async function auditTool(
    state: Active,
    id: string,
    inspected: Awaited<ReturnType<typeof inspect>>,
  ) {
    const signature = JSON.stringify(inspected);
    const previous = state.audited.get(id);
    if (previous?.signature === signature) return previous;
    const decision = await state.turn.onTool(
      inspected.call,
      undefined,
      inspected.denied,
    );
    const audit = { signature, decision };
    state.audited.set(id, audit);
    return audit;
  }

  async function observe(state: Active, update: ToolUpdate) {
    const tool = recordTool(state, update);
    const inspected = await inspect(tool);
    const running =
      tool.status !== undefined &&
      tool.status !== "pending" &&
      tool.status !== "failed";
    if (inspected.incomplete && !running) return;
    if (inspected.denied !== undefined) state.forbidden.add(tool.toolCallId);
    const { decision, signature } = await auditTool(
      state,
      tool.toolCallId,
      inspected,
    );
    if (
      running &&
      (state.forbidden.has(tool.toolCallId) ||
        decision.kind === "deny" ||
        (decision.kind === "approval" &&
          state.approved.get(tool.toolCallId) !== signature))
    )
      throw new Error("Gemini executed an unauthorized tool.");
  }

  async function update(frame: IncomingCall) {
    const envelope = UpdateEnvelope.parse(frame.params);
    const state = active;
    if (
      envelope.sessionId !== sessionId ||
      state === undefined ||
      state.turn.signal.aborted
    )
      return;
    if (!knownUpdates.has(envelope.update.sessionUpdate)) return;
    const { update } = SessionUpdate.parse(frame.params);
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content.type === "text") {
          if (update.content.text === undefined)
            throw new Error("Invalid Gemini message chunk.");
          state.chunks.push(update.content.text);
        }
        return;
      case "tool_call":
      case "tool_call_update":
        await observe(state, update);
        return;
      case "usage_update":
        // used/size represent context-window occupancy, not token deltas.
        return;
      default: {
        const unreachable: never = update;
        return unreachable;
      }
    }
  }

  function onCall(frame: IncomingCall) {
    const id = frame.id;
    if (id === undefined) {
      if (frame.method !== "session/update") return;
      notifications = notifications.then(() => update(frame));
      return notifications;
    }
    const connection = rpc;
    if (connection === undefined)
      throw new Error("Gemini transport is unavailable.");
    if (frame.method !== "session/request_permission") {
      connection.reject(id, -32601);
      return;
    }
    if (pendingPermissions.has(id))
      throw new Error("Duplicate Gemini permission request.");
    pendingPermissions.add(id);
    permissions = permissions
      .then(async () => {
        if (!pendingPermissions.has(id)) return;
        const request = Permission.safeParse(frame.params);
        if (!request.success) {
          pendingPermissions.delete(id);
          connection.reject(id, -32602);
          throw new Error("Invalid Gemini permission request.");
        }
        const state = active;
        if (
          state === undefined ||
          request.data.sessionId !== sessionId ||
          state.turn.signal.aborted
        ) {
          return cancelled;
        }
        try {
          await notifications;
          const id = request.data.toolCall.toolCallId;
          const tool = recordTool(state, request.data.toolCall);
          const inspected = await inspect(tool);
          const { decision, signature } = await auditTool(state, id, inspected);
          let allow = decision.kind === "allow" && !state.forbidden.has(id);
          if (decision.kind === "approval" && !state.forbidden.has(id)) {
            state.waiting = true;
            try {
              const answer = await state.turn.onApproval(
                { kind: "shell", command: inspected.call.command },
                decision.reason,
              );
              allow = answer === "allow";
            } finally {
              state.waiting = false;
            }
          }
          if (!allow) state.approved.delete(id);
          const option = request.data.options.find(
            ({ kind }) => kind === (allow ? "allow_once" : "reject_once"),
          );
          if (allow && option !== undefined) state.approved.set(id, signature);
          return option === undefined
            ? cancelled
            : { outcome: { outcome: "selected", optionId: option.optionId } };
        } catch (error) {
          if (!state.turn.signal.aborted) throw error;
          return cancelled;
        }
      })
      .then((result) => {
        if (result !== undefined && pendingPermissions.delete(id))
          connection.reply(id, result);
      });
    return permissions;
  }

  async function close() {
    closed = true;
    await rpc?.[Symbol.asyncDispose]();
  }

  async function run(turn: Turn): Promise<TurnResult> {
    if (closed || active !== undefined || turn.text === undefined)
      return failed;
    const effort = turn.effort ?? settings.effort;
    if (effort === "off") return failed;
    const state: Active = {
      turn,
      chunks: [],
      queued: [],
      tools: new Map(),
      audited: new Map(),
      forbidden: new Set(),
      approved: new Map(),
      waiting: false,
    };
    active = state;
    try {
      if (!(await checkRepo(turn))) {
        await close();
        return failed;
      }
      const signal = AbortSignal.any([turn.signal, protocol.signal]);
      signal.throwIfAborted();
      rpc ??= launch();
      const connection = rpc;
      if (sessionId === undefined) {
        const startup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        await connection.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "cyclades", version: "0.1.0" },
          },
          Initialize,
          startup,
        );
        const session = await connection.request(
          "session/new",
          {
            cwd,
            mcpServers: [],
            _meta: {
              antigravity: { systemPrompt: { append: instructions(settings) } },
            },
          },
          GeminiNewSession,
          startup,
        );
        sessionId = session.sessionId;
        defaults = readGeminiOptions(session.configOptions);
        current = defaults;
      }
      current = await setGeminiOptions(
        connection,
        sessionId,
        current,
        {
          model: turn.model ?? settings.model ?? defaults.model,
          effort: effort ?? defaults.effort,
        },
        signal,
      );
      turn.onStarted();
      let text = turn.text;
      while (true) {
        if (limitsExhausted(turn.limits)) return limitExceeded;
        state.chunks = [];
        state.tools.clear();
        state.audited.clear();
        state.forbidden.clear();
        state.approved.clear();
        const result = await connection.request(
          "session/prompt",
          {
            sessionId,
            prompt: [{ type: "text", text }],
          },
          Prompt,
          signal,
        );
        await notifications;
        if (state.waiting)
          throw new Error("Gemini ended a turn while approval was pending.");
        await permissions;
        if (!(await checkRepo(turn))) {
          await close();
          return failed;
        }
        signal.throwIfAborted();
        turn.onUsage(
          {
            inputTokens: result.usage?.inputTokens ?? result.usage?.input ?? 0,
            outputTokens:
              result.usage?.outputTokens ?? result.usage?.output ?? 0,
          },
          1,
        );
        if (result.stopReason === "cancelled") return interrupted;
        if (
          result.stopReason === "max_tokens" ||
          result.stopReason === "max_turn_requests"
        )
          return limitExceeded;
        if (result.stopReason !== "end_turn") return failed;
        if (state.queued.length === 0)
          return policy.parseOutput(state.chunks.join(""), decodeOutput);
        text = state.queued.splice(0).join("\n");
      }
    } catch {
      return turn.signal.aborted ? interrupted : failed;
    } finally {
      active = undefined;
    }
  }

  return {
    run,
    exited: ended.promise,
    steer(text) {
      if (active === undefined || active.turn.signal.aborted || closed)
        return false;
      active.queued.push(text);
      return true;
    },
    async interrupt() {
      if (
        rpc === undefined ||
        sessionId === undefined ||
        active === undefined ||
        closed
      )
        return;
      rpc.notify("session/cancel", { sessionId });
      for (const id of pendingPermissions) {
        pendingPermissions.delete(id);
        rpc.reply(id, cancelled);
      }
    },
    [Symbol.dispose]() {
      close().catch(() => console.warn("motu: Gemini shutdown failed"));
    },
    [Symbol.asyncDispose]: close,
  };
}

function launchGemini(
  settings: Pick<SessionSettings, "environment" | "binaryPath" | "configDir">,
) {
  const env = Object.fromEntries(
    Object.entries(settings.environment).filter(
      ([key]) =>
        !/(TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY|^SSH_AUTH_SOCK$|^BASH_ENV$|^ENV$|^ZDOTDIR$)/i.test(
          key,
        ),
    ),
  );
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  const args = [
    settings.binaryPath ?? "agy",
    "acp",
    "--stdio",
    "--sandbox",
    "--disable-telemetry",
    "--include-default-customizations=false",
  ];
  if (settings.configDir !== undefined) {
    // 1.5.19 resolves this name below the Gemini directory and rejects absolute names.
    const geminiRoot = resolve(env.HOME ?? homedir(), ".gemini");
    const dataDir = relative(geminiRoot, settings.configDir);
    if (
      dataDir === ".." ||
      dataDir.startsWith(`..${sep}`) ||
      isAbsolute(dataDir)
    ) {
      throw new Error(
        "Gemini configDir must be inside the user's .gemini directory.",
      );
    }
    args.push("--app-data-dir", dataDir || ".");
  }
  return { args, env };
}

const ConfigOptions = z.object({
  configOptions: z
    .array(
      z.object({
        id: z.string(),
        currentValue: z.string().nullish(),
        options: z
          .array(z.object({ value: z.string(), name: z.string().min(1) }))
          .default([]),
      }),
    )
    .nullish(),
});
const GeminiNewSession = NewSession.extend({
  ...ConfigOptions.shape,
  models: z
    .object({
      availableModels: z.array(z.object({ modelId: z.string() })),
    })
    .nullish(),
});

type GeminiOptions = {
  model?: string | undefined;
  effort?: string | undefined;
};

function readGeminiOptions(
  options: z.infer<typeof ConfigOptions>["configOptions"],
  current: GeminiOptions = {},
): GeminiOptions {
  return {
    model:
      options?.find(({ id }) => id === "model")?.currentValue ?? current.model,
    effort:
      options?.find(({ id }) => id === "thought_level")?.currentValue ??
      current.effort,
  };
}

async function setGeminiOptions(
  rpc: ReturnType<typeof spawnAcp>,
  sessionId: string,
  current: GeminiOptions,
  target: GeminiOptions,
  signal: AbortSignal,
) {
  let applied = current;
  for (const [key, configId] of [
    ["model", "model"],
    ["effort", "thought_level"],
  ] as const) {
    const value = target[key];
    if (value === undefined || value === applied[key]) continue;
    const { configOptions } = await rpc.request(
      "session/set_config_option",
      { sessionId, configId, value },
      ConfigOptions,
      signal,
    );
    applied = readGeminiOptions(configOptions, { ...applied, [key]: value });
  }
  return applied;
}

export async function probeGeminiCapabilities(settings: ProbeSettings) {
  const { signal } = settings;
  signal.throwIfAborted();
  const temporary = await mkdtemp(join(tmpdir(), "cyclades-gemini-probe-"));
  try {
    const cwd = await realpath(temporary);
    signal.throwIfAborted();
    const { args, env } = launchGemini(settings);
    args.push("--log-file", "/dev/null");
    await using rpc = spawnAcp(
      args,
      cwd,
      env,
      ({ id }) => {
        if (id !== undefined) rpc.reject(id, -32601);
      },
      () => {},
    );
    await rpc.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "cyclades", version: "0.1.0" },
      },
      z.object({ protocolVersion: z.literal(1) }),
      signal,
    );
    const session = await rpc.request(
      "session/new",
      { cwd, mcpServers: [] },
      GeminiNewSession,
      signal,
    );
    const model = session.configOptions?.find(({ id }) => id === "model");
    if (!model?.options.length)
      throw new Error("No Gemini model options found.");
    const thought = session.configOptions?.find(
      ({ id }) => id === "thought_level",
    );
    const available = new Set(
      session.models?.availableModels.map(({ modelId }) => modelId),
    );
    const efforts = EffortSchema.options.filter((effort) => effort !== "off");
    const hasModelEfforts = model.options.some(({ value }) =>
      efforts.some((effort) => available.has(`${value}-${effort}`)),
    );
    const modelCatalog = model.options.slice(0, 100).map(({ value, name }) =>
      ModelOptionSchema.parse({
        id: value,
        name: name.slice(0, 128),
        isDefault: value === model.currentValue,
        efforts: efforts.filter((effort) =>
          hasModelEfforts
            ? available.has(`${value}-${effort}`)
            : thought?.options.some(({ value }) => value === effort),
        ),
        supportsFast: false,
      }),
    );
    return {
      models: modelCatalog.map(({ id }) => id),
      modelCatalog,
      effort: modelCatalog.some(({ efforts }) => efforts.length > 0),
      fast: false,
    };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

const ChatInitialize = Initialize.extend({
  agentCapabilities: Initialize.shape.agentCapabilities.extend({
    mcpCapabilities: z.object({ http: z.boolean() }).optional(),
    sessionCapabilities: z
      .object({ close: z.object({}).optional() })
      .optional(),
  }),
});
const ChatClose = z.object({}).or(z.null());
const ToolName =
  /^(?:mcp__?cyclades__?)?cyclades_(?:list_machines|list_works|show_work|start_work|send_work|stop_work|list_groups|add_group|remove_group)$/;

export function createGeminiChatSession(
  settings: ChatSessionSettings,
): ChatSession {
  const { cwd, allowWeb, archonMcp } = settings;
  const protocol = new AbortController();
  let rpc: ReturnType<typeof spawnAcp> | undefined;
  let sessionId: string | undefined;
  let canClose = false;
  let defaults: GeminiOptions = {};
  let current: GeminiOptions = {};
  let active:
    | {
        chunks: string[];
        onCall: ChatTurn["onCall"];
        calls: Map<
          string,
          { name: string; summary?: string; startedAt: number }
        >;
        reported: Set<string>;
      }
    | undefined;
  const toolNames = new Map<string, string>();
  const allowed = (name: string | undefined) =>
    name !== undefined &&
    ((allowWeb && name === "search_web") ||
      (archonMcp !== undefined && ToolName.test(name)));

  function onCall(frame: IncomingCall) {
    if (rpc === undefined)
      throw new Error("Gemini chat transport unavailable.");
    if (frame.id !== undefined) {
      if (frame.method !== "session/request_permission") {
        rpc.reject(frame.id, -32601);
        return;
      }
      const {
        sessionId: id,
        toolCall,
        options,
      } = Permission.parse(frame.params);
      const name = toolCall.name ?? toolNames.get(toolCall.toolCallId);
      const allow = id === sessionId && active !== undefined && allowed(name);
      if (
        !allow &&
        id === sessionId &&
        active !== undefined &&
        name !== undefined &&
        !active.reported.has(toolCall.toolCallId)
      ) {
        active.reported.add(toolCall.toolCallId);
        const summary = summarizeChatToolInput(
          toolCall.rawInput ?? toolCall.args,
        );
        active.onCall?.({
          name,
          ...(summary === undefined ? {} : { summary }),
          status: "denied",
        });
      }
      const choice = options.find(
        ({ kind }) => kind === (allow ? "allow_once" : "reject_once"),
      );
      rpc.reply(
        frame.id,
        choice === undefined
          ? cancelled
          : { outcome: { outcome: "selected", optionId: choice.optionId } },
      );
      return;
    }
    if (frame.method !== "session/update" || active === undefined) return;
    const envelope = UpdateEnvelope.parse(frame.params);
    if (
      envelope.sessionId !== sessionId ||
      !knownUpdates.has(envelope.update.sessionUpdate)
    )
      return;
    const { update } = SessionUpdate.parse(frame.params);
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content.type === "text" && update.content.text !== undefined)
          active.chunks.push(update.content.text);
        return;
      case "tool_call":
      case "tool_call_update": {
        if (update.name !== undefined)
          toolNames.set(update.toolCallId, update.name);
        const name = toolNames.get(update.toolCallId);
        const summary = summarizeChatToolInput(update.rawInput ?? update.args);
        if (name !== undefined && !active.reported.has(update.toolCallId)) {
          const existing = active.calls.get(update.toolCallId);
          if (existing === undefined) {
            active.calls.set(update.toolCallId, {
              name,
              ...(summary === undefined ? {} : { summary }),
              startedAt: Date.now(),
            });
          } else if (summary !== undefined && existing.summary === undefined) {
            existing.summary = summary;
          }
        }
        if (
          update.status !== undefined &&
          update.status !== "pending" &&
          update.status !== "failed" &&
          !allowed(name)
        )
          throw new Error("Gemini attempted a disabled chat tool.");
        if (
          (update.status === "completed" || update.status === "failed") &&
          !active.reported.has(update.toolCallId)
        ) {
          const tracked = active.calls.get(update.toolCallId);
          active.calls.delete(update.toolCallId);
          const resolvedName = name ?? tracked?.name;
          if (resolvedName !== undefined) {
            active.reported.add(update.toolCallId);
            const resolvedSummary = summary ?? tracked?.summary;
            active.onCall?.({
              name: resolvedName,
              ...(resolvedSummary === undefined
                ? {}
                : { summary: resolvedSummary }),
              status: update.status === "failed" ? "error" : "ok",
              ...(tracked === undefined
                ? {}
                : { durationMs: Math.max(0, Date.now() - tracked.startedAt) }),
            });
          }
        }
        return;
      }
      case "usage_update":
        return;
      default: {
        const unreachable: never = update;
        return unreachable;
      }
    }
  }

  return {
    async run(turn) {
      if (turn.fast === true)
        throw new Error("Gemini does not support fast mode.");
      if (turn.effort === "off")
        throw new Error("Gemini does not support off effort.");
      const signal = AbortSignal.any([turn.signal, protocol.signal]);
      signal.throwIfAborted();
      if (rpc === undefined) {
        const profile = resolve(cwd, ".agents", "agents");
        await mkdir(profile, { recursive: true, mode: 0o700 });
        await writeFile(
          resolve(profile, "cyclades-chat.md"),
          [
            "---",
            "name: cyclades-chat",
            "description: Cyclades chat",
            `tools: [${allowWeb ? "search_web" : ""}]`,
            "commandExecutionPolicy: off",
            "subagent: false",
            `inheritMcp: ${archonMcp !== undefined}`,
            "---",
            "Follow the Cyclades chat instructions.",
          ].join("\n"),
          { flag: "wx", mode: 0o600 },
        );
        signal.throwIfAborted();
        const { args, env } = launchGemini(settings);
        args.push(
          "--agent",
          "cyclades-chat",
          "--process-per-session",
          "--log-file",
          "/dev/null",
        );
        rpc = spawnAcp(args, cwd, env, onCall, () => protocol.abort());
        rpc.exited.then(
          () => protocol.abort(),
          () => protocol.abort(),
        );
        const startup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        const { agentCapabilities } = await rpc.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "cyclades", version: "0.1.0" },
          },
          ChatInitialize,
          startup,
        );
        if (
          archonMcp !== undefined &&
          agentCapabilities.mcpCapabilities?.http !== true
        )
          throw new Error("Gemini does not support HTTP MCP.");
        canClose = agentCapabilities.sessionCapabilities?.close !== undefined;
        const session = await rpc.request(
          "session/new",
          {
            cwd,
            mcpServers:
              archonMcp === undefined
                ? []
                : [
                    {
                      name: "cyclades",
                      type: "http",
                      url: archonMcp.url,
                      headers: [
                        {
                          name: "Authorization",
                          value: `Bearer ${archonMcp.token}`,
                        },
                      ],
                    },
                  ],
            _meta: {
              antigravity: { systemPrompt: { append: settings.instructions } },
            },
          },
          GeminiNewSession,
          startup,
        );
        sessionId = session.sessionId;
        defaults = readGeminiOptions(session.configOptions);
        current = defaults;
      }
      if (sessionId === undefined)
        throw new Error("Gemini chat did not initialize.");
      current = await setGeminiOptions(
        rpc,
        sessionId,
        current,
        {
          model: turn.model ?? defaults.model,
          effort: turn.effort ?? defaults.effort,
        },
        signal,
      );
      const state = {
        chunks: [] as string[],
        onCall: turn.onCall,
        calls: new Map<
          string,
          { name: string; summary?: string; startedAt: number }
        >(),
        reported: new Set<string>(),
      };
      active = state;
      let completed = false;
      try {
        const result = await rpc.request(
          "session/prompt",
          {
            sessionId,
            prompt: [{ type: "text", text: turn.text }],
          },
          Prompt,
          signal,
        );
        signal.throwIfAborted();
        if (result.stopReason !== "end_turn")
          throw new Error("Gemini chat failed.");
        completed = true;
        const usage =
          result.usage == null
            ? undefined
            : {
                inputTokens:
                  result.usage.inputTokens ?? result.usage.input ?? 0,
                outputTokens:
                  result.usage.outputTokens ?? result.usage.output ?? 0,
              };
        return {
          reply: state.chunks.join(""),
          model: ModelNameSchema.safeParse(current.model).data,
          ...(usage === undefined ? {} : { usage }),
        };
      } finally {
        const now = Date.now();
        for (const [id, tracked] of state.calls) {
          if (state.reported.has(id)) continue;
          state.onCall?.({
            name: tracked.name,
            ...(tracked.summary === undefined
              ? {}
              : { summary: tracked.summary }),
            status: completed ? "ok" : "error",
            durationMs: Math.max(0, now - tracked.startedAt),
          });
        }
        active = undefined;
        toolNames.clear();
      }
    },
    async [Symbol.asyncDispose]() {
      if (rpc === undefined) return;
      try {
        if (sessionId !== undefined && !protocol.signal.aborted) {
          rpc.notify("session/cancel", { sessionId });
          if (canClose)
            await rpc.request(
              "session/close",
              { sessionId },
              ChatClose,
              AbortSignal.timeout(500),
            );
        }
      } catch {
        // The child may have exited before accepting the cancellation.
        console.warn("motu: Gemini chat cancellation was not acknowledged");
      } finally {
        await rpc[Symbol.asyncDispose]();
      }
    },
  };
}
