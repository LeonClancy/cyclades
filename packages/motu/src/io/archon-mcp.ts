import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  AgentSchema,
  type ArchonCommand,
  ArchonCommandSchema,
  EffortSchema,
  ListGroupsSchema,
  MachineNameSchema,
  ModelNameSchema,
  RemoveGroupSchema,
  RepoNameSchema,
  RpcCallSchema,
  RpcCode,
  type RpcId,
  UpsertGroupSchema,
  WorkIdSchema,
} from "@cyclades/contract";
import { z } from "zod";
import type { CreateArchonMcp } from "../control/ports";

const empty = z.strictObject({});
const work = z.strictObject({ workId: WorkIdSchema });
const start = z.strictObject({
  repo: RepoNameSchema,
  prompt: z.string().min(1),
  agent: AgentSchema.optional(),
  machine: MachineNameSchema.optional(),
  model: ModelNameSchema.optional(),
  effort: EffortSchema.optional(),
  web: z.boolean().optional(),
});

const addGroup = UpsertGroupSchema.omit({
  type: true,
  channel: true,
  defaultAgent: true,
  defaultModel: true,
  defaultEffort: true,
})
  .extend({
    trigger: UpsertGroupSchema.shape.trigger.default("mention"),
    agent: UpsertGroupSchema.shape.defaultAgent.default("claude"),
    model: UpsertGroupSchema.shape.defaultModel,
    effort: UpsertGroupSchema.shape.defaultEffort,
  })
  .transform(({ agent, model, effort, ...group }) => ({
    ...group,
    channel: "telegram" as const,
    defaultAgent: agent,
    defaultModel: model,
    defaultEffort: effort,
  }));
const tools = [
  {
    name: "cyclades_list_machines",
    description: "List machines and registered repositories.",
    input: empty,
    command: "machines",
  },
  {
    name: "cyclades_list_works",
    description: "List work and its state.",
    input: empty,
    command: "works",
  },
  {
    name: "cyclades_show_work",
    description: "Show work status and recent events.",
    input: work,
    command: "status",
  },
  {
    name: "cyclades_start_work",
    description: "Dispatch work for a registered repository.",
    input: start,
    command: "start",
  },
  {
    name: "cyclades_send_work",
    description: "Send a message to work.",
    input: work.extend({ text: z.string().min(1) }),
    command: "send",
  },
  {
    name: "cyclades_stop_work",
    description: "Stop work.",
    input: work,
    command: "stop",
  },
  {
    name: "cyclades_list_groups",
    description:
      "List allowlisted Telegram groups, optionally filtered by bot name.",
    input: ListGroupsSchema.pick({ bot: true }),
    command: "listGroups",
  },
  {
    name: "cyclades_add_group",
    description:
      "Request private Telegram confirmation to add or update an allowlisted group. chatId must be a negative integer string. Set webSearch to true only when the operator asks to enable read-only web search and fetch in that group chat; it defaults to off and every call replaces the group's settings.",
    input: addGroup,
    command: "upsertGroup",
  },
  {
    name: "cyclades_remove_group",
    description:
      "Request private Telegram confirmation to remove an allowlisted group. chatId must be a negative integer string.",
    input: RemoveGroupSchema.pick({ bot: true, chatId: true }).transform(
      (group) => ({
        ...group,
        channel: "telegram" as const,
      }),
    ),
    command: "removeGroup",
  },
] as const;
const catalog = tools.map(({ name, description, input }) => ({
  name,
  description,
  inputSchema: z.toJSONSchema(input, { target: "draft-7", io: "input" }),
}));
const Initialize = z.looseObject({
  protocolVersion: z.string(),
  capabilities: z.object({}),
  clientInfo: z.object({ name: z.string(), version: z.string() }),
});
const ToolCall = z.looseObject({
  name: z.string(),
  arguments: z.unknown().optional(),
});
const latestProtocol = "2025-11-25";
const protocolVersions = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  latestProtocol,
]);

function rpcResult(id: RpcId, result: object) {
  return Response.json({ jsonrpc: "2.0", id, result });
}
function rpcError(id: RpcId, code: number, message: string) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } });
}
function toolResult(value: unknown, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError };
}

export const createArchonMcp: CreateArchonMcp = (callDelos) => {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1024 * 1024,
    async fetch(request, listener) {
      if (new URL(request.url).pathname !== "/mcp")
        return new Response(null, { status: 404 });
      const actual = Buffer.from(request.headers.get("authorization") ?? "");
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        return new Response(null, {
          status: 401,
          headers: { "WWW-Authenticate": "Bearer" },
        });
      const origin = request.headers.get("origin");
      if (origin !== null && origin !== listener.url.origin)
        return new Response(null, { status: 403 });
      if (request.method !== "POST")
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      const version = request.headers.get("mcp-protocol-version");
      if (version !== null && !protocolVersions.has(version))
        return new Response(null, { status: 400 });

      let raw: unknown;
      try {
        raw = await request.json();
      } catch {
        return rpcError(null, RpcCode.parseError, "Parse error");
      }
      const call = RpcCallSchema.safeParse(raw);
      if (!call.success)
        return rpcError(null, RpcCode.invalidRequest, "Invalid request");
      const { method, params } = call.data;
      if (!("id" in call.data)) return new Response(null, { status: 202 });
      const { id } = call.data;
      if (method === "initialize") {
        const init = Initialize.safeParse(params);
        if (!init.success)
          return rpcError(
            id,
            RpcCode.invalidParams,
            "Invalid initialize params",
          );
        return rpcResult(id, {
          protocolVersion: protocolVersions.has(init.data.protocolVersion)
            ? init.data.protocolVersion
            : latestProtocol,
          capabilities: { tools: {} },
          serverInfo: { name: "cyclades", version: "0.1.0" },
        });
      }
      if (method === "tools/list") return rpcResult(id, { tools: catalog });
      if (method !== "tools/call")
        return rpcError(id, RpcCode.methodNotFound, "Method not found");

      const input = ToolCall.safeParse(params);
      const tool = input.success
        ? tools.find(({ name }) => name === input.data.name)
        : undefined;
      if (!input.success || tool === undefined)
        return rpcError(id, RpcCode.invalidParams, "Unknown or invalid tool");
      const args = tool.input.safeParse(input.data.arguments ?? {});
      if (!args.success)
        return rpcError(id, RpcCode.invalidParams, "Invalid tool arguments");

      try {
        const { web, ...arguments_ } =
          "web" in args.data ? args.data : { ...args.data, web: undefined };
        let command: ArchonCommand = ArchonCommandSchema.parse({
          type: tool.command,
          ...arguments_,
        });
        if (command.type === "start" && web !== undefined) {
          command = {
            ...command,
            profile: {
              agent: command.agent,
              tools: { web },
              limits: {},
            },
          };
        }
        const result = await callDelos(command);
        if (!result.ok) return rpcResult(id, toolResult(result.error, true));
        if (command.type !== "status")
          return rpcResult(id, toolResult(result.value));
        const events = await callDelos({
          type: "events",
          workId: command.workId,
          afterSeq: 0,
        });
        return rpcResult(
          id,
          events.ok
            ? toolResult({
                status: result.value,
                events:
                  events.value.type === "events"
                    ? events.value.events.slice(-20)
                    : [],
              })
            : toolResult(events.error, true),
        );
      } catch {
        return rpcError(id, -32603, "Internal error");
      }
    },
  });
  return {
    endpoint: { url: new URL("/mcp", server.url).href, token },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
};
