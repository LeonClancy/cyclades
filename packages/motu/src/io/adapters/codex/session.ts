import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  type ProbeSettings,
  type Session,
  type SessionSettings,
  summarizeChatToolInput,
  type Turn,
  type TurnResult,
} from "../../../control/ports";
import { spawnCodexRpc } from "./rpc";
import {
  AgentMessage,
  type ApprovalPolicy,
  CommandItem,
  ConfigRead,
  FileItem,
  type IncomingCall,
  Initialized,
  Notifications,
  notificationMethods,
  outputSchema,
  Requests,
  type ServerRequest,
  StructuredOutput,
  ThreadStarted,
  TurnInterrupted,
  TurnStarted,
  TurnSteered,
} from "./schema";

export const codexCapabilities = {
  auditAllToolCalls: true,
  pausableApproval: false,
  steer: true,
  resume: true,
  fork: false,
  structuredOutput: true,
  contextInjection: true,
  usage: "full",
  isolation: "builtin-sandbox",
  effort: true,
  web: false,
} as const;

const ModelList = z.object({
  data: z.array(
    z.object({
      model: ModelNameSchema,
      displayName: z.string().min(1),
      description: z.string().nullish(),
      hidden: z.boolean().optional(),
      isDefault: z.boolean().optional(),
      supportedReasoningEfforts: z
        .array(z.object({ reasoningEffort: z.unknown() }))
        .default([]),
      additionalSpeedTiers: z.array(z.string()).nullish(),
      serviceTiers: z.array(z.object({ id: z.string() })).nullish(),
    }),
  ),
});

export async function probeCodexCapabilities({
  cwd,
  environment,
  binaryPath,
  configDir,
  signal,
}: ProbeSettings) {
  signal.throwIfAborted();
  await using rpc = spawnCodexRpc(
    [binaryPath ?? "codex", "app-server", "--stdio"],
    cwd,
    {
      ...environment,
      ...(configDir === undefined ? {} : { CODEX_HOME: configDir }),
    },
    ({ id }) => {
      if (id !== undefined) rpc.reject(id, -32601);
    },
    () => {},
  );
  await rpc.request(
    "initialize",
    {
      clientInfo: { name: "cyclades", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    },
    Initialized,
    signal,
  );
  rpc.notify("initialized");
  const { data } = await rpc.request(
    "model/list",
    { includeHidden: false, limit: 100 },
    ModelList,
    signal,
  );
  const modelCatalog = data
    .filter(({ hidden }) => hidden !== true)
    .slice(0, 100)
    .map((item) =>
      ModelOptionSchema.parse({
        id: item.model,
        name: item.displayName.slice(0, 128),
        description: item.description?.slice(0, 256) || undefined,
        isDefault: item.isDefault === true,
        efforts: [
          ...new Set(
            item.supportedReasoningEfforts
              .map(
                ({ reasoningEffort }) =>
                  EffortSchema.safeParse(reasoningEffort).data,
              )
              .filter((effort) => effort !== undefined),
          ),
        ],
        supportsFast: Boolean(
          item.additionalSpeedTiers?.includes("fast") ||
            item.serviceTiers?.some(({ id }) => id === "priority"),
        ),
      }),
    );
  if (modelCatalog.length === 0) throw new Error("No Codex models found.");
  return {
    models: modelCatalog.map(({ id }) => id),
    modelCatalog,
    fast: modelCatalog.some(({ supportsFast }) => supportsFast),
  };
}

const executionError = { type: "failed", reason: "executionError" } as const;
const interrupted = { type: "failed", reason: "interrupted" } as const;
const approvalPolicy = {
  granular: {
    sandbox_approval: false,
    rules: true,
    skill_approval: false,
    request_permissions: false,
    mcp_elicitations: false,
  },
} satisfies typeof ApprovalPolicy._output;

function tomlTable(entries: Iterable<readonly [string, string]>) {
  return `{${Array.from(entries, ([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`).join(",")}}`;
}

const pathGlob = /[[\]*?]/;
// The platform roots included in Codex 0.172's Linux :minimal policy.
const linuxSystemRoots = [
  "/bin",
  "/sbin",
  "/usr",
  "/etc",
  "/lib",
  "/lib64",
  "/nix/store",
  "/run/current-system/sw",
];

function below(path: string, root: string) {
  return (
    path !== root && path.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

function filesystemPermissions(settings: SessionSettings, linux: boolean) {
  const { worktree, environment } = settings;
  const paths = new Map<string, string>();
  const writableRoots = [worktree.path, ...worktree.gitWritable];
  if (linux) {
    paths.set(":minimal", "read");
    paths.set(worktree.path, "write");
    for (const entry of ["refs", "logs", "packed-refs", "shallow"])
      paths.set(join(worktree.gitCommonDir, entry), "read");
  }
  for (const path of worktree.gitWritable) paths.set(path, "write");
  for (const path of worktree.gitMetadata) paths.set(path, "read");
  for (const path of settings.readablePaths) paths.set(path, "read");

  const denied = [...settings.deniedPaths];
  if (settings.configDir !== undefined) denied.push(settings.configDir);
  const defaultHome =
    environment.HOME === undefined
      ? undefined
      : resolve(environment.HOME, ".codex");
  if (defaultHome !== undefined) denied.push(defaultHome);
  const codexHome = settings.configDir ?? defaultHome;
  const isolatedCodexHomes = new Set<string>();
  if (linux && codexHome !== undefined) {
    const homes = [resolve(codexHome)];
    if (existsSync(codexHome)) homes.push(realpathSync(codexHome));
    // Codex adds one exact read mount for its generated public CA. The
    // parent deny can be omitted only if no other grant exposes its contents.
    const roots = [...linuxSystemRoots, ...paths.keys()].filter(isAbsolute);
    if (
      !homes.some((home) =>
        roots.some(
          (root) => home === root || below(home, root) || below(root, home),
        ),
      )
    )
      for (const home of homes) isolatedCodexHomes.add(home);
    denied.push(join(codexHome, "auth.json"));
  }
  const targets = new Set<string>();
  for (let path of denied) {
    if (isolatedCodexHomes.has(resolve(path))) continue;
    if (
      linux &&
      !pathGlob.test(path) &&
      writableRoots.some((root) => below(path, root))
    ) {
      // Bubblewrap masks the first missing component. Emit it only once when
      // multiple rules refer to absent children of the same directory.
      while (dirname(path) !== path && !existsSync(dirname(path)))
        path = dirname(path);
    }
    targets.add(path);
  }
  const exactTargets = [...targets].filter((path) => !pathGlob.test(path));
  for (const path of targets) {
    // Avoid mounting beneath a denied parent unless a writable root reopens it.
    const covered = exactTargets.some(
      (parent) =>
        below(path, parent) &&
        !writableRoots.some(
          (root) => below(root, parent) && (path === root || below(path, root)),
        ),
    );
    if (!covered) paths.set(path, "deny");
  }
  return tomlTable(paths);
}

export function launchArgs(
  settings: SessionSettings,
  platform = process.platform,
) {
  const linux = platform === "linux";
  const { worktree, allowedDomains, environment } = settings;
  const shellEnv = Object.entries(environment).filter(
    ([name]) =>
      !/^(?:OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|CODEX_HOME|SSH_AUTH_SOCK|GH_TOKEN|GITHUB_TOKEN)$/.test(
        name,
      ),
  );
  shellEnv.push(
    ["GIT_CONFIG_NOSYSTEM", "1"],
    ["GIT_CONFIG_GLOBAL", "/dev/null"],
  );
  const domains = tomlTable(allowedDomains.map((domain) => [domain, "allow"]));
  const options = [
    'default_permissions="cyclades"',
    ...(linux ? [] : ['permissions.cyclades.extends=":workspace"']),
    `permissions.cyclades.filesystem=${filesystemPermissions(settings, linux)}`,
    `permissions.cyclades.network={enabled=true,mode="limited",domains=${domains},allow_local_binding=false,allow_upstream_proxy=false}`,
    "features.network_proxy=true",
    `approval_policy={granular={${Object.entries(approvalPolicy.granular)
      .map(([key, value]) => `${key}=${value}`)
      .join(",")}}}`,
    'approvals_reviewer="user"',
    `shell_environment_policy={inherit="none",ignore_default_excludes=false,set=${tomlTable(new Map(shellEnv))}}`,
    "allow_login_shell=false",
    "features.shell_snapshot=false",
    "features.default_mode_request_user_input=false",
    "features.request_permissions_tool=false",
    "features.hooks=false",
    "features.apps=false",
    "features.plugins=false",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    'web_search="disabled"',
    `projects={${JSON.stringify(worktree.path)}={trust_level="untrusted"}}`,
  ];
  return [
    settings.binaryPath ?? "codex",
    "app-server",
    "--stdio",
    "--strict-config",
    ...options.flatMap((value) => ["-c", value]),
  ];
}

function instructions(settings: SessionSettings) {
  return [
    "Use the final JSON response to end the turn. Set unused fields to null.",
    "Use status done with summary when finished.",
    "Use status needs_decision with question, optional options and hint, then wait.",
    "Use status needs_web with reason when the task requires a web tool.",
    "Only modify and commit work in the assigned worktree. Motu publishes the work branch.",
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

function textInput(text: string) {
  return [{ type: "text", text, text_elements: [] }];
}

function turnOutput(text: string | undefined): TurnResult {
  if (text === undefined) return executionError;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return executionError;
  }
  const output = StructuredOutput.safeParse(raw);
  if (!output.success) return executionError;
  const value = output.data;
  if (value.status === "done" && value.summary !== null)
    return { type: "completed", summary: value.summary };
  if (value.status === "needs_decision" && value.question !== null)
    return {
      type: "decision",
      question: value.question,
      options:
        value.options !== null && value.options.length >= 2
          ? value.options
          : undefined,
      hint: value.hint ?? undefined,
    };
  if (value.status === "needs_web" && value.reason !== null)
    return { type: "web", reason: value.reason };
  return executionError;
}

type ActiveTurn = {
  turn: Turn;
  id: string | undefined;
  finished: PromiseWithResolvers<TurnResult>;
  text: string | undefined;
  audited: Set<string>;
  edits: Map<string, string[]>;
  steer: string[];
};

export function createCodexSession(
  effortFor: (effort: Effort | undefined) => string | undefined,
  settings: SessionSettings,
): Session & { exited: Promise<void> } {
  let threadId: string | undefined;
  let active: ActiveTurn | undefined;
  let notifications = Promise.resolve();
  let approvals = Promise.resolve();
  let usage = { inputTokens: 0, outputTokens: 0 };
  const cwd = settings.worktree.path;
  const env = { ...settings.environment };
  if (process.platform === "linux") {
    // Keep temporary files inside the existing per-work Git write grant.
    env.TMPDIR = mkdtempSync(
      join(dirname(settings.worktree.cacheDir), "cyclades-tmp-"),
    );
  }
  const args = launchArgs({ ...settings, environment: env });
  if (settings.configDir !== undefined) env.CODEX_HOME = settings.configDir;
  else delete env.CODEX_HOME;
  const rpc = spawnCodexRpc(args, cwd, env, onCall, () => {
    active?.finished.resolve(executionError);
  });

  function within(path: string) {
    const target = relative(cwd, resolve(cwd, path));
    return (
      target !== ".." && !target.startsWith(`..${sep}`) && !isAbsolute(target)
    );
  }

  async function approve(call: ServerRequest, state: ActiveTurn) {
    const { turn } = state;
    const { params } = call;
    if (call.method === "item/tool/requestUserInput") return { answers: {} };
    if (turn.signal.aborted) return { decision: "cancel" };
    if (call.method === "item/fileChange/requestApproval") {
      // Wait for queued item/started notifications so state.edits is populated first.
      await notifications.catch(() => {});
      if (turn.signal.aborted) return { decision: "cancel" };
      const paths = state.edits.get(params.itemId);
      if (
        call.params.grantRoot != null ||
        paths?.length !== 1 ||
        !paths.every(within)
      )
        return { decision: "decline" };
      const answer = await turn.onApproval(
        { kind: "write", path: paths[0] },
        call.params.reason ?? "Codex requested a file change.",
      );
      return { decision: answer === "allow" ? "accept" : "decline" };
    }
    const {
      command,
      cwd: commandCwd,
      kind,
      networkApprovalContext,
      reason,
    } = call.params;
    if (kind === "writeStdin" || (commandCwd != null && !within(commandCwd)))
      return { decision: "decline" };
    if (command != null) {
      state.audited.add(params.itemId);
      const decision = await turn.onTool({
        tool: "Bash",
        command,
        input: { command, cwd: commandCwd },
      });
      if (decision.kind === "deny") return { decision: "decline" };
    } else if (networkApprovalContext == null) {
      return { decision: "decline" };
    }
    // Granular policy permits command rules and proxy approvals while blocking sandbox escalation.
    const action =
      networkApprovalContext == null
        ? { kind: "shell" as const, command: command ?? undefined }
        : {
            kind: "network" as const,
            domain: networkApprovalContext.host,
            command: command ?? undefined,
          };
    const answer = await turn.onApproval(
      action,
      reason ?? "Codex requested approval.",
    );
    return { decision: answer === "allow" ? "accept" : "decline" };
  }

  async function notify(frame: IncomingCall) {
    if (!notificationMethods.has(frame.method)) return;
    const event = Notifications.safeParse(frame);
    if (!event.success) throw new Error("Invalid Codex notification.");
    const state = active;
    const { params } = event.data;
    if (
      state === undefined ||
      state.turn.signal.aborted ||
      params.threadId !== threadId
    )
      return;
    switch (event.data.method) {
      case "turn/started":
        setTurnId(state, event.data.params.turn.id);
        return;
      case "turn/completed": {
        const { turn } = event.data.params;
        if (turn.id !== state.id) return;
        if (turn.status === "inProgress")
          throw new Error("Invalid completed Codex turn.");
        for (const item of turn.items) captureMessage(state, item);
        state.turn.onUsage({ inputTokens: 0, outputTokens: 0 }, 1);
        state.finished.resolve(
          turn.status === "completed"
            ? turnOutput(state.text)
            : turn.status === "interrupted"
              ? interrupted
              : executionError,
        );
        return;
      }
      case "thread/tokenUsage/updated": {
        if (event.data.params.turnId !== state.id) return;
        const total = event.data.params.tokenUsage.total;
        state.turn.onUsage(
          {
            inputTokens: Math.max(0, total.inputTokens - usage.inputTokens),
            outputTokens: Math.max(0, total.outputTokens - usage.outputTokens),
          },
          0,
        );
        usage = total;
        return;
      }
      case "item/completed":
        if (event.data.params.turnId === state.id)
          captureMessage(state, event.data.params.item);
        return;
      case "item/started": {
        if (event.data.params.turnId !== state.id) return;
        const item = event.data.params.item;
        if (item.type === "fileChange") {
          const { changes } = FileItem.parse(item);
          const paths = changes.map(({ path }) => path);
          state.edits.set(item.id, paths);
          for (const path of paths) {
            const outside = !within(path);
            await state.turn.onTool(
              { tool: "Edit", path, input: { path } },
              undefined,
              outside ? "File change is outside the worktree." : undefined,
            );
            if (outside)
              throw new Error(
                "Codex attempted a file change outside the worktree.",
              );
          }
        } else if (item.type === "commandExecution") {
          const { command, cwd } = CommandItem.parse(item);
          if (!state.audited.has(item.id)) {
            state.audited.add(item.id);
            const decision = await state.turn.onTool(
              { tool: "Bash", command, input: { command, cwd } },
              undefined,
              within(cwd) ? undefined : "Command is outside the worktree.",
            );
            if (decision.kind === "deny")
              throw new Error("Codex started a denied command.");
          }
        } else if (
          [
            "mcpToolCall",
            "dynamicToolCall",
            "collabAgentToolCall",
            "webSearch",
            "imageGeneration",
          ].includes(item.type)
        ) {
          throw new Error("Codex started a disabled tool.");
        }
        return;
      }
      default: {
        const unreachable: never = event.data;
        return unreachable;
      }
    }
  }

  function captureMessage(state: ActiveTurn, item: { type: string }) {
    if (item.type !== "agentMessage") return;
    const message = AgentMessage.parse(item);
    if (message.phase == null || message.phase === "final_answer")
      state.text = message.text;
  }

  function onCall(frame: IncomingCall) {
    const { id } = frame;
    if (id === undefined) {
      notifications = notifications.then(() => notify(frame));
      return notifications;
    }
    // Native requests must not hold up the notification stream or interrupt responses.
    approvals = approvals.then(async () => {
      const request = Requests.safeParse(frame);
      const state = active;
      if (!request.success) {
        const recognized = Requests.options.some(
          ({ shape }) => shape.method.value === frame.method,
        );
        rpc.reject(id, recognized ? -32602 : -32601);
        if (recognized) throw new Error("Invalid Codex approval request.");
        return;
      }
      if (
        state === undefined ||
        request.data.params.threadId !== threadId ||
        request.data.params.turnId !== state.id
      ) {
        rpc.reject(id, -32602);
        return;
      }
      try {
        rpc.reply(id, await approve(request.data, state));
      } catch (error) {
        if (!state.turn.signal.aborted) throw error;
      }
    });
    return approvals;
  }

  function setTurnId(state: ActiveTurn, id: string) {
    if (state.id !== undefined && state.id !== id)
      throw new Error("Codex turn ID changed.");
    if (state.id === undefined) state.turn.onStarted();
    state.id = id;
    for (const text of state.steer.splice(0)) steer(state, text);
  }

  function steer(state: ActiveTurn, text: string) {
    if (state.id === undefined || threadId === undefined) {
      state.steer.push(text);
      return;
    }
    const signal = AbortSignal.any([
      state.turn.signal,
      AbortSignal.timeout(5_000),
    ]);
    rpc
      .request(
        "turn/steer",
        {
          threadId,
          expectedTurnId: state.id,
          input: textInput(text),
        },
        TurnSteered,
        signal,
      )
      .catch(() => {
        if (!state.turn.signal.aborted && active === state)
          console.warn("motu: Codex could not accept steering");
      });
  }

  async function run(turn: Turn): Promise<TurnResult> {
    if (active !== undefined || turn.text === undefined || turn.signal.aborted)
      return executionError;
    if (
      ["Bash", "Edit", "Write", "Read", "Glob", "Grep"].some(
        (tool) => !turn.tools.includes(tool),
      )
    )
      return executionError;
    const state: ActiveTurn = {
      turn,
      id: undefined,
      finished: Promise.withResolvers<TurnResult>(),
      text: undefined,
      audited: new Set(),
      edits: new Map(),
      steer: [],
    };
    active = state;
    const aborted = () => state.finished.resolve(interrupted);
    turn.signal.addEventListener("abort", aborted, { once: true });
    const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(15_000)]);
    const model = turn.model ?? settings.model;
    try {
      if (threadId === undefined) {
        await rpc.request(
          "initialize",
          {
            clientInfo: { name: "cyclades", version: "0.1.0" },
            capabilities: {
              experimentalApi: true,
              requestAttestation: false,
              requiredHumanApproval: true,
            },
          },
          Initialized,
          signal,
        );
        rpc.notify("initialized");
        const { config } = await rpc.request(
          "config/read",
          { cwd },
          ConfigRead,
          signal,
        );
        const disabledMcp = Object.fromEntries(
          Object.entries(config.mcp_servers).map(([name, server]) => [
            name,
            { ...server, enabled: false },
          ]),
        );
        const started = await rpc.request(
          "thread/start",
          {
            cwd,
            model,
            ephemeral: true,
            permissions: "cyclades",
            approvalPolicy,
            approvalsReviewer: "user",
            config: { mcp_servers: disabledMcp },
            developerInstructions: instructions(settings),
          },
          ThreadStarted,
          signal,
        );
        threadId = started.thread.id;
      }
      const started = await rpc.request(
        "turn/start",
        {
          threadId,
          model,
          effort: effortFor(turn.effort ?? settings.effort),
          input: textInput(turn.text),
          outputSchema,
        },
        TurnStarted,
        signal,
      );
      setTurnId(state, started.turn.id);
      return await state.finished.promise;
    } finally {
      active = undefined;
      turn.signal.removeEventListener("abort", aborted);
    }
  }

  return {
    run,
    exited: rpc.exited,
    steer(text) {
      if (active === undefined || active.turn.signal.aborted) return false;
      steer(active, text);
      return true;
    },
    async interrupt() {
      const turnId = active?.id;
      if (threadId !== undefined && turnId !== undefined)
        await rpc.request(
          "turn/interrupt",
          { threadId, turnId },
          TurnInterrupted,
          AbortSignal.timeout(1_000),
        );
    },
    [Symbol.dispose]() {
      rpc[Symbol.asyncDispose]().catch(() =>
        console.warn("motu: Codex shutdown failed"),
      );
    },
    [Symbol.asyncDispose]: rpc[Symbol.asyncDispose],
  };
}

const ChatThread = z.object({
  thread: z.object({ id: z.string().min(1) }),
  sandbox: z.object({
    type: z.literal("readOnly"),
    networkAccess: z.literal(false),
  }),
  approvalPolicy: z.literal("never"),
  model: z.string().min(1),
  reasoningEffort: z
    .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
    .nullish(),
});
const ChatMcpItem = z.looseObject({
  server: z.literal("cyclades"),
  tool: z.string().startsWith("cyclades_"),
  arguments: z.unknown().optional(),
  status: z.string().optional(),
  error: z.unknown().optional(),
});
const ChatWebSearchItem = z.looseObject({
  query: z.string().optional(),
  action: z.unknown().optional(),
  status: z.string().optional(),
});
const localChatItems = new Set([
  "commandExecution",
  "fileChange",
  "imageGeneration",
  "dynamicToolCall",
  "collabAgentToolCall",
]);
const archonTokenEnv = "CYCLADES_ARCHON_MCP_TOKEN";

export function createCodexChatSession(
  effortFor: (effort: Effort | undefined) => string | undefined,
  settings: ChatSessionSettings,
): ChatSession {
  const { cwd, allowWeb, archonMcp } = settings;
  const protocol = new AbortController();
  let thread: z.infer<typeof ChatThread> | undefined;
  let usageTotal = { inputTokens: 0, outputTokens: 0 };
  let active:
    | {
        id: string | undefined;
        reply: string | undefined;
        onCall: ChatTurn["onCall"];
        calls: Map<
          string,
          { name: string; summary?: string; startedAt: number }
        >;
        usage: { inputTokens: number; outputTokens: number };
        hasUsage: boolean;
        result: PromiseWithResolvers<string | undefined>;
      }
    | undefined;
  const flags = [
    'sandbox_mode="read-only"',
    'approval_policy="never"',
    allowWeb ? 'web_search="live"' : 'web_search="disabled"',
    "allow_login_shell=false",
    "features.shell_tool=false",
    "features.shell_snapshot=false",
    "features.view_image=false",
    "features.apply_patch_freeform=false",
    "features.browser_use=false",
    "features.default_mode_request_user_input=false",
    "features.request_permissions_tool=false",
    "features.hooks=false",
    "features.apps=false",
    "features.plugins=false",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    "features.skip_host_skill_discovery=true",
    `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`,
  ];
  const rpc = spawnCodexRpc(
    [
      settings.binaryPath ?? "codex",
      "app-server",
      "--stdio",
      "--strict-config",
      ...flags.flatMap((flag) => ["-c", flag]),
    ],
    cwd,
    {
      ...settings.environment,
      ...(settings.configDir === undefined
        ? {}
        : { CODEX_HOME: settings.configDir }),
      ...(archonMcp === undefined ? {} : { [archonTokenEnv]: archonMcp.token }),
    },
    (frame) => {
      if (frame.id !== undefined) {
        rpc.reject(frame.id, -32601);
        return;
      }
      const state = active;
      if (
        thread === undefined ||
        state === undefined ||
        !notificationMethods.has(frame.method)
      )
        return;
      const event = Notifications.parse(frame);
      if (event.params.threadId !== thread.thread.id) return;
      if (event.method === "turn/started") {
        state.id ??= event.params.turn.id;
        return;
      }
      if (event.method === "thread/tokenUsage/updated") {
        if (event.params.turnId !== state.id) return;
        const total = event.params.tokenUsage.total;
        state.usage.inputTokens += Math.max(
          0,
          total.inputTokens - usageTotal.inputTokens,
        );
        state.usage.outputTokens += Math.max(
          0,
          total.outputTokens - usageTotal.outputTokens,
        );
        state.hasUsage = true;
        usageTotal = total;
        return;
      }
      if (
        event.method === "item/started" ||
        event.method === "item/completed"
      ) {
        if (event.params.turnId !== state.id) return;
        const item = event.params.item;
        if (
          localChatItems.has(item.type) ||
          (!allowWeb && item.type === "webSearch") ||
          (item.type === "mcpToolCall" &&
            (archonMcp === undefined || !ChatMcpItem.safeParse(item).success))
        )
          throw new Error("Codex attempted a disabled chat tool.");
        if (item.type === "webSearch" || item.type === "mcpToolCall") {
          const parsedMcp =
            item.type === "mcpToolCall" ? ChatMcpItem.parse(item) : undefined;
          const parsedWeb =
            item.type === "webSearch"
              ? ChatWebSearchItem.safeParse(item).data
              : undefined;
          const name = parsedMcp ? parsedMcp.tool : "web_search";
          const summary = parsedMcp
            ? summarizeChatToolInput(parsedMcp.arguments)
            : summarizeChatToolInput(parsedWeb?.query ?? parsedWeb?.action);
          if (event.method === "item/started") {
            state.calls.set(item.id, {
              name,
              ...(summary === undefined ? {} : { summary }),
              startedAt: Date.now(),
            });
          } else {
            const started = state.calls.get(item.id);
            state.calls.delete(item.id);
            const failed =
              (parsedMcp !== undefined &&
                (parsedMcp.status === "failed" || parsedMcp.error != null)) ||
              parsedWeb?.status === "failed";
            const resolvedSummary = summary ?? started?.summary;
            state.onCall?.({
              name,
              ...(resolvedSummary === undefined
                ? {}
                : { summary: resolvedSummary }),
              status: failed ? "error" : "ok",
              ...(started === undefined
                ? {}
                : { durationMs: Math.max(0, Date.now() - started.startedAt) }),
            });
          }
        }
        if (item.type === "agentMessage" && event.method === "item/completed") {
          const message = AgentMessage.parse(item);
          if (message.phase == null || message.phase === "final_answer")
            state.reply = message.text;
        }
      }
      if (
        event.method === "turn/completed" &&
        event.params.turn.id === state.id
      ) {
        state.result.resolve(
          event.params.turn.status === "completed" ? state.reply : undefined,
        );
      }
    },
    () => protocol.abort(),
  );
  rpc.exited.then(
    () => protocol.abort(),
    () => protocol.abort(),
  );

  return {
    async run(turn) {
      const signal = AbortSignal.any([turn.signal, protocol.signal]);
      signal.throwIfAborted();
      const result = Promise.withResolvers<string | undefined>();
      const abort = () => result.resolve(undefined);
      signal.addEventListener("abort", abort, { once: true });
      const state: NonNullable<typeof active> = {
        result,
        id: undefined,
        reply: undefined,
        onCall: turn.onCall,
        calls: new Map(),
        usage: { inputTokens: 0, outputTokens: 0 },
        hasUsage: false,
      };
      active = state;
      let completed = false;
      try {
        if (thread === undefined) {
          const startup = AbortSignal.any([
            signal,
            AbortSignal.timeout(15_000),
          ]);
          await rpc.request(
            "initialize",
            {
              clientInfo: { name: "cyclades", version: "0.1.0" },
              capabilities: {
                experimentalApi: true,
                requestAttestation: false,
              },
            },
            Initialized,
            startup,
          );
          rpc.notify("initialized");
          const { config } = await rpc.request(
            "config/read",
            { cwd },
            ConfigRead,
            startup,
          );
          const disabled = Object.fromEntries(
            Object.entries(config.mcp_servers).map(([name, server]) => [
              name,
              { ...server, enabled: false },
            ]),
          );
          if (archonMcp !== undefined && Object.hasOwn(disabled, "cyclades"))
            throw new Error("Codex config already uses the Cyclades MCP name.");
          thread = await rpc.request(
            "thread/start",
            {
              cwd,
              ephemeral: true,
              environments: [],
              sandbox: "read-only",
              approvalPolicy: "never",
              developerInstructions: settings.instructions,
              config: {
                mcp_servers:
                  archonMcp === undefined
                    ? disabled
                    : {
                        ...disabled,
                        cyclades: {
                          url: archonMcp.url,
                          bearer_token_env_var: archonTokenEnv,
                          required: true,
                        },
                      },
              },
            },
            ChatThread,
            startup,
          );
        }
        const started = await rpc.request(
          "turn/start",
          {
            threadId: thread.thread.id,
            model: turn.model ?? thread.model,
            serviceTier: turn.fast ? "fast" : null,
            effort:
              effortFor(turn.effort) ?? thread.reasoningEffort ?? undefined,
            input: textInput(turn.text),
          },
          TurnStarted,
          signal,
        );
        if (state.id !== undefined && started.turn.id !== state.id)
          throw new Error("Codex chat turn ID changed.");
        state.id = started.turn.id;
        const reply = await result.promise;
        signal.throwIfAborted();
        if (reply === undefined) throw new Error("Codex chat failed.");
        completed = true;
        const resolvedModel = ModelNameSchema.safeParse(
          turn.model ?? thread.model,
        ).data;
        return {
          reply,
          ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
          ...(state.hasUsage ? { usage: state.usage } : {}),
        };
      } finally {
        if (!completed) {
          const now = Date.now();
          for (const pending of state.calls.values()) {
            state.onCall?.({
              name: pending.name,
              ...(pending.summary === undefined
                ? {}
                : { summary: pending.summary }),
              status: "error",
              durationMs: Math.max(0, now - pending.startedAt),
            });
          }
        }
        state.calls.clear();
        signal.removeEventListener("abort", abort);
        active = undefined;
      }
    },
    [Symbol.asyncDispose]: rpc[Symbol.asyncDispose],
  };
}
