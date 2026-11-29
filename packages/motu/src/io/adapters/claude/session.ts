import {
  type HookCallback,
  type HookPermissionDecision,
  type Options,
  type Query,
  query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Effort } from "@cyclades/contract";
import { z } from "zod";
import type {
  MotuPorts,
  Session,
  SessionSettings,
  ToolCall,
  Turn,
  TurnResult,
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

    const { worktree, environment, deniedPaths, allowedDomains, trusted } =
      settings;
    const pathRules = deniedPaths.flatMap((path) =>
      ["Read", "Edit", "Write"].flatMap((tool) => [
        `${tool}(/${path})`,
        `${tool}(/${path}/**)`,
      ]),
    );
    const gitRules = worktree.gitMetadata.flatMap((path) =>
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
          deny: [
            ...pathRules,
            ...gitRules,
            "Bash(git push *)",
            "Bash(git send-pack *)",
          ],
          blockReadsOutsideWorkingDirectories: true,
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
          allowWrite: worktree.gitWritable,
          denyRead: deniedPaths,
          denyWrite: [...deniedPaths, ...worktree.gitMetadata],
        },
        network: {
          allowedDomains,
          strictAllowlist: true,
          allowLocalBinding: false,
        },
      },
      maxTurns: limits.maxTurns,
      maxBudgetUsd: limits.maxBudgetUsd,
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
