import { addAbortListener } from "node:events";
import {
  type HookCallback,
  type HookPermissionDecision,
  type Options,
  type Query,
  query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type Effort,
  EffortSchema,
  ModelNameSchema,
  ModelOptionSchema,
} from "@cyclades/contract";
import { z } from "zod";
import {
  type ChatSession,
  type ChatSessionSettings,
  type ChatTurn,
  type MotuPorts,
  type ProbeSettings,
  type Session,
  type SessionSettings,
  summarizeChatToolInput,
  type ToolCall,
  type Turn,
  type TurnResult,
} from "../../../control/ports";

export const claudeCapabilities = {
  auditAllToolCalls: true,
  pausableApproval: true,
  steer: true,
  resume: true,
  fork: false,
  structuredOutput: true,
  contextInjection: true,
  usage: "full",
  isolation: "builtin-sandbox",
  web: true,
  effort: true,
} as const satisfies NonNullable<
  MotuPorts["adapters"]["claude"]
>["capabilities"];

const ModelInfo = z.object({
  value: z.string().min(1),
  resolvedModel: z.string().optional(),
  displayName: z.string().min(1),
  description: z.string().optional(),
  supportsThinkingOff: z.boolean().optional(),
  supportedEffortLevels: z.array(z.unknown()).default([]),
  supportsFastMode: z.boolean().optional(),
});

type ModelSdk = (
  request: Parameters<typeof query>[0],
) => Pick<Query, "close"> & { supportedModels(): Promise<unknown> };

export async function probeClaudeCapabilities(
  { cwd, environment, binaryPath, configDir, signal }: ProbeSettings,
  sdk: ModelSdk = query,
) {
  signal.throwIfAborted();
  const driver = sdk({
    prompt: new ReadableStream<SDKUserMessage>(),
    options: {
      cwd,
      settingSources: [],
      persistSession: false,
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      ...(binaryPath === undefined
        ? {}
        : { pathToClaudeCodeExecutable: binaryPath }),
      env: {
        ...environment,
        ...(configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir }),
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      },
    },
  });
  try {
    const abort = Promise.withResolvers<never>();
    using _listener = addAbortListener(signal, () =>
      abort.reject(signal.reason),
    );
    const models = z
      .array(ModelInfo)
      .parse(await Promise.race([driver.supportedModels(), abort.promise]));
    const defaultOption = models.find(({ value }) => value === "default");
    const resolvedDefault = defaultOption?.resolvedModel;
    const canonical =
      resolvedDefault === undefined
        ? undefined
        : models.find(
            ({ value, resolvedModel }) =>
              value !== "default" &&
              (value === resolvedDefault || resolvedModel === resolvedDefault),
          );
    const modelCatalog = models
      .filter(
        ({ value }) =>
          (value !== "default" || canonical === undefined) &&
          ModelNameSchema.safeParse(value).success,
      )
      .slice(0, 100)
      .map((model) => {
        const efforts = model.supportedEffortLevels
          .map((value) => EffortSchema.safeParse(value).data)
          .filter((value) => value !== undefined && value !== "ultra");
        if (model.supportsThinkingOff) efforts.unshift("off");
        return ModelOptionSchema.parse({
          id: model.value,
          name: model.displayName.slice(0, 128),
          description: model.description?.slice(0, 256) || undefined,
          isDefault: model === (canonical ?? defaultOption),
          efforts: [...new Set(efforts)],
          supportsFast: model.supportsFastMode === true,
        });
      });
    if (modelCatalog.length === 0) throw new Error("No Claude models found.");
    return {
      models: modelCatalog.map(({ id }) => id),
      modelCatalog,
      fast: modelCatalog.some(({ supportsFast }) => supportsFast),
    };
  } finally {
    driver.close();
  }
}

const StructuredOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), summary: z.string().min(1) }),
  z.object({
    status: z.literal("needs_decision"),
    question: z.string().min(1),
    options: z.array(z.string()).optional(),
    hint: z.string().optional(),
  }),
  z.object({ status: z.literal("needs_web"), reason: z.string().min(1) }),
]);
const OutputFormat = z.strictObject({
  status: z.enum(["done", "needs_decision", "needs_web"]),
  summary: z.string().optional(),
  question: z.string().optional(),
  options: z.array(z.string()).optional(),
  hint: z.string().optional(),
  reason: z.string().optional(),
});

export function claudePrompt(settings: SessionSettings): string {
  return [
    "End each turn with the structured output requested by the schema.",
    "When the work is complete, return status done with a concise summary.",
    "When you need a human decision, return status needs_decision with a precise question and optional options or hint. Wait for the answer before acting on the decision.",
    "When the work requires web access and web tools are unavailable, return status needs_web with a concise reason.",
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

const InitSchema = z.object({
  type: z.literal("system"),
  subtype: z.literal("init"),
  tools: z.array(z.string()),
});
const UsageSchema = z.object({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  costUSD: z.number().nonnegative(),
});
const RawToolSchema = z.looseObject({
  command: z.string().optional(),
  file_path: z.string().optional(),
  path: z.string().optional(),
  description: z.string().optional(),
  dangerouslyDisableSandbox: z.boolean().optional(),
});
const HookSchema = z.object({
  hook_event_name: z.literal("PreToolUse"),
  tool_name: z.string(),
  tool_use_id: z.string(),
  tool_input: z.unknown(),
});
const ResultSchema = z.object({
  type: z.literal("result"),
  subtype: z.string(),
  session_id: z.string().min(1),
  is_error: z.boolean(),
  stop_reason: z.string().nullable().optional(),
  terminal_reason: z.string().optional(),
  queued_turn_count: z.int().nonnegative().optional(),
  modelUsage: z.record(z.string(), UsageSchema),
  total_cost_usd: z.number().nonnegative(),
  num_turns: z.int().nonnegative(),
  structured_output: z.unknown().optional(),
  deferred_tool_use: z
    .object({
      id: z.string(),
      name: z.string(),
      input: z.object({ command: z.string() }),
    })
    .optional(),
});
const failed = { type: "failed", reason: "executionError" } as const;

type Sdk = (
  request: Parameters<typeof query>[0],
) => Pick<Query, "interrupt" | "close"> & AsyncIterable<unknown>;

function hookDecision(decision: HookPermissionDecision, reason?: string) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      ...(reason === undefined ? {} : { permissionDecisionReason: reason }),
    },
  } as const;
}

function userMessage(text: string): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    session_id: "",
  };
}

export function createClaudeSession(
  effortOptions: (
    effort: Effort | undefined,
  ) => Pick<Options, "effort" | "thinking">,
  settings: SessionSettings,
  sdk: Sdk = query,
): Session {
  let sessionId: string | undefined;
  let deferred: ToolCall | undefined;
  let verifiedTools: string[] = [];
  let active:
    | { driver: ReturnType<Sdk>; enqueue(text: string): void }
    | undefined;

  async function run(turn: Turn): Promise<TurnResult> {
    const { text, tools, limits, answer, signal } = turn;
    if (
      signal.aborted ||
      active !== undefined ||
      (answer !== undefined && deferred === undefined)
    )
      return failed;

    const sdkAbort = new AbortController();
    const abortListener = () => sdkAbort.abort();
    signal.addEventListener("abort", abortListener, { once: true });
    let initialized = false;
    const sameToolSet =
      answer !== undefined &&
      tools.length === verifiedTools.length &&
      tools.every((tool, index) => tool === verifiedTools[index]);
    let pending: ToolCall | undefined;
    let replay = answer === undefined ? undefined : deferred;
    deferred = undefined;

    const preToolUse: HookCallback = async (raw) => {
      const input = HookSchema.safeParse(raw);
      if (!input.success) return hookDecision("deny", "Invalid tool callback.");
      const rawTool = RawToolSchema.safeParse(input.data.tool_input);
      const call: ToolCall = {
        id: input.data.tool_use_id,
        tool: input.data.tool_name,
        input: input.data.tool_input,
        command: rawTool.data?.command,
        path: rawTool.data?.file_path ?? rawTool.data?.path,
        description: rawTool.data?.description,
        unsafe:
          !rawTool.success || rawTool.data.dangerouslyDisableSandbox === true,
      };
      const same =
        replay !== undefined &&
        call.id === replay.id &&
        call.tool === replay.tool &&
        call.command === replay.command;
      // Native defer can replay the approved call before the SDK sends init.
      if ((!initialized && !(same && sameToolSet)) || signal.aborted) {
        const reason = "Tool list was not verified or work stopped.";
        await turn.onTool(call, undefined, reason);
        return hookDecision("deny", reason);
      }
      if (replay !== undefined && !same) {
        await turn.onTool(
          call,
          undefined,
          "Only the pending tool call may resume.",
        );
        return hookDecision("deny", "Only the pending tool call may resume.");
      }
      const decision = await turn.onTool(call, same ? answer : undefined);
      if (same) replay = undefined;
      if (decision.kind !== "approval")
        return hookDecision(decision.kind, decision.reason);
      if (pending !== undefined || call.command === undefined)
        return hookDecision("deny", "Another action is already pending.");
      pending = call;
      return hookDecision("defer", decision.reason);
    };

    const {
      worktree,
      environment,
      deniedPaths,
      readablePaths,
      allowedDomains,
      trusted,
    } = settings;
    const pathRules = deniedPaths.flatMap((path) =>
      ["Read", "Edit", "Write"].flatMap((tool) => [
        `${tool}(/${path})`,
        `${tool}(/${path}/**)`,
      ]),
    );
    const writeDenyRules = [...worktree.gitMetadata, ...readablePaths].flatMap(
      (path) =>
        ["Edit", "Write"].flatMap((tool) => [
          `${tool}(/${path})`,
          `${tool}(/${path}/**)`,
        ]),
    );
    const model = turn.model ?? settings.model;
    const options: Options = {
      ...(model === undefined ? {} : { model }),
      ...effortOptions(turn.effort ?? settings.effort),
      ...(settings.binaryPath === undefined
        ? {}
        : { pathToClaudeCodeExecutable: settings.binaryPath }),
      cwd: worktree.path,
      ...(sessionId === undefined ? {} : { resume: sessionId }),
      tools,
      settingSources: trusted ? ["project"] : [],
      strictMcpConfig: true,
      env: {
        ...environment,
        ...(settings.configDir === undefined
          ? {}
          : { CLAUDE_CONFIG_DIR: settings.configDir }),
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      },
      abortController: sdkAbort,
      permissionMode: "dontAsk",
      allowedTools: tools.filter((tool) => tool !== "Bash"),
      disallowedTools: ["AskUserQuestion", "Agent"],
      settings: {
        autoMemoryEnabled: false,
        disableClaudeAiConnectors: true,
        permissions: {
          allow: readablePaths.flatMap((path) => [
            `Read(/${path})`,
            `Read(/${path}/**)`,
          ]),
          deny: [
            ...pathRules,
            ...writeDenyRules,
            "Bash(git push *)",
            "Bash(git send-pack *)",
          ],
          blockReadsOutsideWorkingDirectories: true,
          blockReadsExemptPaths: readablePaths,
          blockWritesOutsideWorkingDirectories: true,
          disableBypassPermissionsMode: "disable",
        },
      },
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: false,
        filesystem: {
          allowRead: readablePaths,
          allowWrite: worktree.gitWritable,
          denyRead: deniedPaths,
          denyWrite: [
            ...deniedPaths,
            ...worktree.gitMetadata,
            ...readablePaths,
          ],
        },
        network: {
          allowedDomains,
          strictAllowlist: true,
          allowLocalBinding: false,
        },
      },
      ...(limits.maxTurns === undefined ? {} : { maxTurns: limits.maxTurns }),
      ...(limits.maxBudgetUsd === undefined
        ? {}
        : { maxBudgetUsd: limits.maxBudgetUsd }),
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: claudePrompt(settings),
      },
      outputFormat: {
        type: "json_schema",
        schema: z.toJSONSchema(OutputFormat, { target: "draft-7" }),
      },
      hooks: { PreToolUse: [{ hooks: [preToolUse], onFailure: "block" }] },
    };

    let input: ReadableStreamDefaultController<SDKUserMessage> | undefined;
    const stream = new ReadableStream<SDKUserMessage>({
      start(controller) {
        if (text !== undefined) controller.enqueue(userMessage(text));
        input = controller;
      },
    });
    if (input === undefined)
      throw new Error("Claude input stream did not initialize.");
    const controller = input;
    if (signal.aborted) {
      controller.close();
      signal.removeEventListener("abort", abortListener);
      return failed;
    }
    let driver: ReturnType<Sdk> | undefined;
    try {
      // The SDK uses Query.streamInput for this iterable. A second iterable would close stdin.
      driver = sdk({ prompt: stream, options });
      active = {
        driver,
        enqueue(value) {
          controller.enqueue(userMessage(value));
        },
      };
      let previous = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };
      for await (const raw of driver) {
        if (signal.aborted) return failed;
        const init = InitSchema.safeParse(raw);
        if (init.success) {
          const accepted = await turn.onTools(init.data.tools);
          if (!accepted) return failed;
          initialized = true;
          verifiedTools = [...tools];
          continue;
        }
        const result = ResultSchema.safeParse(raw);
        if (!result.success) continue;
        if (!initialized && !(sameToolSet && replay === undefined))
          return failed;

        const data = result.data;
        sessionId = data.session_id;
        const models = Object.values(data.modelUsage);
        const inputTokens = models.reduce(
          (sum, model) => sum + model.inputTokens,
          0,
        );
        const outputTokens = models.reduce(
          (sum, model) => sum + model.outputTokens,
          0,
        );
        const costUsd = Math.max(
          data.total_cost_usd,
          models.reduce((sum, model) => sum + model.costUSD, 0),
        );
        turn.onUsage(
          {
            inputTokens: Math.max(0, inputTokens - previous.inputTokens),
            outputTokens: Math.max(0, outputTokens - previous.outputTokens),
            costUsd: Math.max(0, costUsd - previous.costUsd),
          },
          Math.max(0, data.num_turns - previous.turns),
        );
        previous = {
          inputTokens,
          outputTokens,
          costUsd,
          turns: data.num_turns,
        };
        if (data.subtype !== "success" || data.is_error) {
          if (
            ["error_max_turns", "error_max_budget_usd"].includes(
              data.subtype,
            ) ||
            data.terminal_reason === "max_turns" ||
            data.terminal_reason === "budget_exhausted"
          ) {
            return { type: "failed", reason: "limitExceeded" };
          }
          return failed;
        }
        if (
          data.stop_reason === "tool_deferred" ||
          data.terminal_reason === "tool_deferred"
        ) {
          const call: ToolCall | undefined = pending;
          const reported = data.deferred_tool_use;
          if (
            call === undefined ||
            reported === undefined ||
            call.id !== reported.id ||
            call.tool !== reported.name ||
            call.command !== reported.input.command
          )
            return failed;
          deferred = call;
          return { type: "deferred", call };
        }
        if ((data.queued_turn_count ?? 0) > 0) continue;
        if (replay !== undefined) return failed;
        const output = StructuredOutput.safeParse(data.structured_output);
        if (!output.success) return failed;
        const { data: value } = output;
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
      return failed;
    } finally {
      active = undefined;
      driver?.close();
      // SDK may cancel its reader before we close the controller.
      try {
        controller.close();
      } catch (error) {
        if (!(error instanceof TypeError))
          console.warn("motu: Claude input did not close cleanly");
      }
      signal.removeEventListener("abort", abortListener);
    }
  }

  return {
    run,
    steer(text) {
      if (active === undefined) return false;
      active.enqueue(text);
      return true;
    },
    async interrupt() {
      await active?.driver.interrupt();
    },
    [Symbol.dispose]() {
      active?.driver.close();
    },
  };
}

const ChatResultMessage = z.object({ type: z.literal("result") });
const ChatResultEnvelope = ChatResultMessage.extend({
  subtype: z.string(),
  is_error: z.boolean(),
});
const ChatErrorDetails = z.object({
  errors: z.array(z.string()).optional(),
  result: z.string().optional(),
});
const ChatResult = ChatResultEnvelope.extend({
  subtype: z.literal("success"),
  is_error: z.literal(false),
  result: z.string().min(1),
  modelUsage: z.record(z.string(), UsageSchema).optional(),
  total_cost_usd: z.number().nonnegative().optional(),
  num_turns: z.int().nonnegative().optional(),
});
const ChatToolResultMessage = z.object({
  type: z.literal("user"),
  message: z.object({
    content: z.array(
      z.looseObject({
        type: z.string(),
        tool_use_id: z.string().optional(),
        is_error: z.boolean().optional(),
      }),
    ),
  }),
});
type ChatSdk = (
  request: Parameters<typeof query>[0],
) => Pick<
  Query,
  "close" | "setModel" | "setMaxThinkingTokens" | "applyFlagSettings"
> &
  AsyncIterable<unknown>;

export function createClaudeChatSession(
  effortOptions: (
    effort: Effort | undefined,
  ) => Pick<Options, "effort" | "thinking">,
  settings: ChatSessionSettings,
  sdk: ChatSdk = query,
): ChatSession {
  const lifetime = new AbortController();
  const { cwd, allowWeb, archonMcp } = settings;
  let driver: ReturnType<ChatSdk> | undefined;
  let messages: AsyncIterator<unknown> | undefined;
  let controller: ReadableStreamDefaultController<SDKUserMessage> | undefined;
  let currentModel: ChatTurn["model"];
  let currentEffort: ChatTurn["effort"];
  let currentFast: ChatTurn["fast"];
  let currentOnCall: ChatTurn["onCall"];
  const pendingCalls = new Map<
    string,
    { name: string; summary?: string; startedAt: number }
  >();
  let previous = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };
  let verified = false;
  const webTools = allowWeb ? ["WebSearch", "WebFetch"] : [];
  const allows = (name: string) =>
    webTools.includes(name) ||
    (archonMcp !== undefined && name.startsWith("mcp__cyclades__cyclades_"));

  function flushPending(status: "ok" | "error") {
    const now = Date.now();
    for (const call of pendingCalls.values()) {
      currentOnCall?.({
        name: call.name,
        ...(call.summary === undefined ? {} : { summary: call.summary }),
        status,
        durationMs: Math.max(0, now - call.startedAt),
      });
    }
    pendingCalls.clear();
  }

  function launch(
    { model, fast }: ChatTurn,
    effortSettings: Pick<Options, "effort" | "thinking">,
  ) {
    const input = new ReadableStream<SDKUserMessage>({
      start(stream) {
        controller = stream;
      },
    });
    driver = sdk({
      prompt: input,
      options: {
        cwd,
        ...(model === undefined ? {} : { model }),
        ...effortSettings,
        ...(settings.binaryPath === undefined
          ? {}
          : { pathToClaudeCodeExecutable: settings.binaryPath }),
        systemPrompt: settings.instructions,
        settingSources: [],
        persistSession: false,
        skills: [],
        tools: webTools,
        allowedTools: [
          ...webTools,
          ...(archonMcp === undefined ? [] : ["mcp__cyclades__*"]),
        ],
        disallowedTools: [
          "Read",
          "Edit",
          "Write",
          "Glob",
          "Grep",
          "Bash",
          "Agent",
          ...(allowWeb ? [] : ["WebFetch", "WebSearch"]),
          "AskUserQuestion",
        ],
        permissionMode: "dontAsk",
        strictMcpConfig: true,
        mcpServersDelivery: "initialize",
        mcpServers:
          archonMcp === undefined
            ? {}
            : {
                cyclades: {
                  type: "http",
                  url: archonMcp.url,
                  headers: { Authorization: `Bearer ${archonMcp.token}` },
                },
              },
        env: {
          ...settings.environment,
          ...(settings.configDir === undefined
            ? {}
            : { CLAUDE_CONFIG_DIR: settings.configDir }),
          CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
        },
        abortController: lifetime,
        settings: {
          fastMode: Boolean(fast),
          autoMemoryEnabled: false,
          disableClaudeAiConnectors: true,
          disableBundledSkills: true,
          disableCommandPluginSources: true,
          permissions: {
            blockReadsOutsideWorkingDirectories: true,
            blockWritesOutsideWorkingDirectories: true,
            disableBypassPermissionsMode: "disable",
          },
        },
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          allowUnsandboxedCommands: false,
          filesystem: {
            denyRead: settings.deniedPaths,
            denyWrite: settings.deniedPaths,
          },
          network: {
            allowedDomains: [],
            strictAllowlist: true,
            allowLocalBinding: false,
          },
        },
        hooks: {
          PreToolUse: [
            {
              onFailure: "block",
              hooks: [
                async (raw) => {
                  const call = HookSchema.safeParse(raw);
                  if (!call.success)
                    return hookDecision("deny", "Tool unavailable in chat.");
                  const summary = summarizeChatToolInput(call.data.tool_input);
                  const ok =
                    verified &&
                    allows(call.data.tool_name) &&
                    !lifetime.signal.aborted;
                  if (ok) {
                    pendingCalls.set(call.data.tool_use_id, {
                      name: call.data.tool_name,
                      ...(summary === undefined ? {} : { summary }),
                      startedAt: Date.now(),
                    });
                    return hookDecision("allow");
                  }
                  currentOnCall?.({
                    name: call.data.tool_name,
                    ...(summary === undefined ? {} : { summary }),
                    status: "denied",
                  });
                  return hookDecision("deny", "Tool unavailable in chat.");
                },
              ],
            },
          ],
        },
      },
    });
    messages = driver[Symbol.asyncIterator]();
  }

  return {
    async run(turn) {
      turn.signal.throwIfAborted();
      const abort = () => {
        lifetime.abort();
        driver?.close();
      };
      turn.signal.addEventListener("abort", abort, { once: true });
      currentOnCall = turn.onCall;
      pendingCalls.clear();
      let completed = false;
      try {
        const effortSettings = effortOptions(turn.effort);
        if (driver === undefined) launch(turn, effortSettings);
        else {
          if (turn.model !== currentModel) await driver.setModel(turn.model);
          if (turn.effort !== currentEffort) {
            if (turn.effort === "off" || currentEffort === "off")
              await driver.setMaxThinkingTokens(
                turn.effort === "off" ? 0 : null,
              );
            await driver.applyFlagSettings({
              effortLevel: effortSettings.effort ?? null,
            });
          }
          if (turn.fast !== currentFast)
            await driver.applyFlagSettings({ fastMode: Boolean(turn.fast) });
        }
        currentFast = turn.fast;
        currentModel = turn.model;
        currentEffort = turn.effort;
        if (controller === undefined || messages === undefined)
          throw new Error("Claude chat did not initialize.");
        turn.signal.throwIfAborted();
        controller.enqueue(userMessage(turn.text));
        while (true) {
          const item = await messages.next();
          turn.signal.throwIfAborted();
          if (item.done) throw new Error("Claude chat exited.");
          const init = InitSchema.safeParse(item.value);
          if (init.success) {
            if (!init.data.tools.every(allows))
              throw new Error("Claude exposed a disabled chat tool.");
            verified = true;
            continue;
          }
          const toolResults = ChatToolResultMessage.safeParse(item.value);
          if (toolResults.success) {
            for (const block of toolResults.data.message.content) {
              if (block.type !== "tool_result" || !block.tool_use_id) continue;
              const pending = pendingCalls.get(block.tool_use_id);
              if (pending === undefined) continue;
              pendingCalls.delete(block.tool_use_id);
              currentOnCall?.({
                name: pending.name,
                ...(pending.summary === undefined
                  ? {}
                  : { summary: pending.summary }),
                status: block.is_error ? "error" : "ok",
                durationMs: Math.max(0, Date.now() - pending.startedAt),
              });
            }
            continue;
          }
          if (!ChatResultMessage.safeParse(item.value).success) continue;
          const result = ChatResultEnvelope.parse(item.value);
          if (result.is_error || result.subtype !== "success") {
            const { data } = ChatErrorDetails.safeParse(item.value);
            throw new Error(
              data?.errors?.[0]?.trim() ||
                data?.result?.trim() ||
                "Claude chat failed.",
            );
          }
          if (!verified)
            throw new Error("Claude did not verify its chat tools.");
          const data = ChatResult.parse(item.value);
          flushPending("ok");
          completed = true;
          let usage:
            | { inputTokens: number; outputTokens: number; costUsd?: number }
            | undefined;
          let turns: number | undefined;
          let model: ReturnType<typeof ModelNameSchema.safeParse>["data"];
          if (data.modelUsage !== undefined) {
            const entries = Object.entries(data.modelUsage);
            model = ModelNameSchema.safeParse(entries[0]?.[0]).data;
            const inputTokens = entries.reduce(
              (sum, [, item]) => sum + item.inputTokens,
              0,
            );
            const outputTokens = entries.reduce(
              (sum, [, item]) => sum + item.outputTokens,
              0,
            );
            const costUsd = Math.max(
              data.total_cost_usd ?? 0,
              entries.reduce((sum, [, item]) => sum + item.costUSD, 0),
            );
            usage = {
              inputTokens: Math.max(0, inputTokens - previous.inputTokens),
              outputTokens: Math.max(0, outputTokens - previous.outputTokens),
              costUsd: Math.max(0, costUsd - previous.costUsd),
            };
            const nextTurns = data.num_turns ?? previous.turns;
            turns =
              data.num_turns === undefined
                ? undefined
                : Math.max(0, nextTurns - previous.turns);
            previous = { inputTokens, outputTokens, costUsd, turns: nextTurns };
          } else if (data.num_turns !== undefined) {
            turns = Math.max(0, data.num_turns - previous.turns);
            previous = { ...previous, turns: data.num_turns };
          }
          return {
            reply: data.result,
            ...(model === undefined ? {} : { model }),
            ...(turns === undefined ? {} : { turns }),
            ...(usage === undefined ? {} : { usage }),
          };
        }
      } finally {
        if (!completed) flushPending("error");
        currentOnCall = undefined;
        turn.signal.removeEventListener("abort", abort);
      }
    },
    async [Symbol.asyncDispose]() {
      lifetime.abort();
      driver?.close();
      await messages?.return?.();
    },
  };
}
