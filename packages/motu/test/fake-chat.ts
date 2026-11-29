import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

const codex = Bun.argv.includes("app-server");
const provider = codex ? "codex" : "gemini";
const nativeId = `${provider}-${process.pid}`;
const home = z.string().parse(process.env.HOME);
const trace = join(home, `${provider}-chat.json`);
const config = z.object({
  mcp_servers: z.record(
    z.string(),
    z.object({
      enabled: z.boolean().optional(),
      url: z.string().optional(),
      bearer_token_env_var: z.string().optional(),
    }),
  ),
});
const GeminiServer = z.object({
  name: z.literal("cyclades"),
  type: z.literal("http"),
  url: z.string(),
  headers: z.tuple([
    z.object({ name: z.literal("Authorization"), value: z.string() }),
  ]),
});
const Thread = z.object({
  ephemeral: z.literal(true),
  environments: z.tuple([]),
  sandbox: z.literal("read-only"),
  approvalPolicy: z.literal("never"),
  config,
  developerInstructions: z.string(),
});
const CodexTurn = z.object({
  threadId: z.string(),
  input: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
  outputSchema: z.never().optional(),
  model: z.string(),
  effort: z.string().optional(),
});
const GeminiTurn = z.object({
  sessionId: z.string(),
  prompt: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
});
const Frame = z.object({
  id: z.int().optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
let round = 0;
let mcp: { url: string; authorization: string } | undefined;
const send = (frame: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
const notify = (method: string, params: object) =>
  send({ method, params, ...(codex ? { emittedAtMs: Date.now() } : {}) });
function require(value: boolean) {
  if (!value) throw new Error(`Unexpected fake ${provider} request.`);
}
async function mcpListMachines(endpoint: NonNullable<typeof mcp>) {
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: {
      Authorization: endpoint.authorization,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "cyclades_list_machines" },
    }),
  });
  return z
    .object({ result: z.object({ isError: z.literal(false) }) })
    .parse(await response.json());
}

for await (const line of createInterface({ input: process.stdin })) {
  const raw: unknown = JSON.parse(line);
  const { id, method, params } = Frame.parse(raw);
  switch (method) {
    case "initialize": {
      if (codex) {
        require(readdirSync(process.cwd()).length === 0);
        require(
          Bun.argv.includes("features.shell_tool=false") &&
            Bun.argv.includes('web_search="live"'),
        );
      } else {
        require(
          Bun.argv.includes("--sandbox") &&
            Bun.argv.includes("--process-per-session") &&
            Bun.argv.includes("--agent"),
        );
        const profile = readFileSync(".agents/agents/cyclades-chat.md", "utf8");
        require(
          profile.includes("tools: [search_web]") &&
            profile.includes("commandExecutionPolicy: off"),
        );
        require(readdirSync(process.cwd()).join() === ".agents");
      }
      require(process.env.EXTRA === undefined);
      send({
        id,
        result: codex
          ? {
              userAgent: "fake",
              codexHome: home,
              platformFamily: "unix",
              platformOs: "test",
            }
          : {
              protocolVersion: 1,
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { close: {} },
                _meta: { antigravity: { systemPrompt: { append: true } } },
              },
            },
      });
      break;
    }
    case "initialized":
      break;
    case "config/read":
      send({
        id,
        result: { config: { mcp_servers: { user: { command: "unused" } } } },
      });
      break;
    case "thread/start": {
      const start = Thread.parse(params);
      require(start.config.mcp_servers.user?.enabled === false);
      const http = start.config.mcp_servers.cyclades;
      if (http?.url !== undefined) {
        const env = z.string().parse(http.bearer_token_env_var);
        mcp = {
          url: http.url,
          authorization: `Bearer ${z.string().parse(process.env[env])}`,
        };
      }
      require(start.developerInstructions.includes("no local file"));
      send({
        id,
        result: {
          thread: { id: nativeId },
          model: "fixture-default",
          reasoningEffort: null,
          approvalPolicy: "never",
          sandbox: { type: "readOnly", networkAccess: false },
        },
      });
      break;
    }
    case "session/new": {
      const start = z
        .object({ mcpServers: z.array(GeminiServer).max(1) })
        .parse(params);
      const http = start.mcpServers[0];
      if (http !== undefined)
        mcp = { url: http.url, authorization: http.headers[0].value };
      const profile = readFileSync(".agents/agents/cyclades-chat.md", "utf8");
      require(profile.includes(`inheritMcp: ${mcp !== undefined}`));
      send({ id, result: { sessionId: nativeId } });
      break;
    }
    case "session/cancel":
      break;
    case "session/close":
      send({ id, result: {} });
      break;
    case "turn/start":
    case "session/prompt": {
      round++;
      const request = codex
        ? CodexTurn.parse(params)
        : GeminiTurn.parse(params);
      const text =
        "input" in request ? request.input[0].text : request.prompt[0].text;
      require(
        ("threadId" in request ? request.threadId : request.sessionId) ===
          nativeId,
      );
      const turnId = `turn-${round}`;
      writeFileSync(
        trace,
        JSON.stringify({
          pid: process.pid,
          round,
          text,
          url: mcp?.url,
          cwd: process.cwd(),
        }),
      );
      if (codex) {
        send({
          id,
          result: { turn: { id: turnId, status: "inProgress", items: [] } },
        });
        notify("turn/started", {
          threadId: nativeId,
          turn: { id: turnId, status: "inProgress", items: [] },
        });
      }
      if (text.endsWith("hold")) break;
      if (mcp !== undefined) await mcpListMachines(mcp);
      const reply = `${provider} reply ${round}`;
      if (codex) {
        notify("item/completed", {
          threadId: nativeId,
          turnId,
          item: {
            type: "agentMessage",
            id: "answer",
            text: reply,
            phase: "final_answer",
          },
        });
        notify("turn/completed", {
          threadId: nativeId,
          turn: { id: turnId, status: "completed", items: [] },
        });
      } else {
        notify("session/update", {
          sessionId: nativeId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        });
        send({ id, result: { stopReason: "end_turn" } });
      }
      break;
    }
    default:
      throw new Error("Unexpected fake chat message.");
  }
}
