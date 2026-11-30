import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";

const Frame = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.int()]).optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const probing = Bun.argv.includes("--log-file");
const mode = probing ? "probe" : z.string().parse(process.env.CYC_GEMINI_MODE);
const fixture = z
  .string()
  .parse(probing ? process.env.HOME : process.env.CYC_GEMINI_FIXTURE);
const sessionId = "fixture-gemini";
let turns = 0;
let ready = false;
let model = "fixture-default";
let effort = "low";
const configuration = () => ({
  configOptions: [
    {
      id: "model",
      currentValue: model,
      options: [
        { value: "fixture-default", name: "Default" },
        { value: "fixture-model", name: "Configured" },
      ],
    },
    {
      id: "thought_level",
      currentValue: effort,
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ],
});
const send = (frame: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
function assert(value: boolean) {
  if (!value) throw new Error("Fake Gemini assertion failed.");
}
function update(update: object) {
  send({ method: "session/update", params: { sessionId, update } });
}
function message(text: string) {
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}
function approval(id: string, tool: object) {
  send({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: id, status: "pending", ...tool },
      options: [
        { optionId: "one-allow", name: "Allow", kind: "allow_once" },
        { optionId: "one-deny", name: "Deny", kind: "reject_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
      ],
    },
  });
}
function shell(command: string) {
  return {
    kind: "execute",
    name: "run_command",
    rawInput: { CommandLine: command },
  };
}
function git(...args: string[]) {
  assert(
    Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Gemini Fixture",
        "-c",
        "user.email=gemini@example.test",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { stdout: "ignore", stderr: "ignore" },
    ).success,
  );
}
let promptId: string | number | undefined;
function finish(text: string) {
  message(text);
  update({ sessionUpdate: "usage_update", used: 100, size: 500 });
  send({
    id: promptId,
    result: {
      stopReason: "end_turn",
      usage: { inputTokens: 7, outputTokens: 4 },
    },
  });
}

if (!probing) writeFileSync(`${fixture}/gemini-pid`, String(process.pid));
if (mode === "kill")
  process.on("SIGTERM", () => writeFileSync(`${fixture}/gemini-term`, "seen"));

for await (const line of createInterface({ input: process.stdin })) {
  const raw: unknown = JSON.parse(line);
  const call = Frame.parse(raw);
  switch (call.method) {
    case "initialize": {
      const flags = Bun.argv.slice(2).join(" ");
      assert(flags.includes("acp --stdio --sandbox --disable-telemetry"));
      assert(flags.includes("--app-data-dir fixture"));
      assert(
        !flags.includes("--add-dir") && !flags.includes("/fixture/read-only"),
      );
      assert(
        process.env.GIT_CONFIG_NOSYSTEM === "1" &&
          process.env.GIT_CONFIG_GLOBAL === "/dev/null",
      );
      assert(
        process.env.GEMINI_API_KEY === undefined &&
          process.env.CYC_OUTSIDE_ENV === undefined,
      );
      assert(call.params?.protocolVersion === 1);
      send({
        id: call.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            _meta: {
              antigravity: { tier: true, systemPrompt: { append: true } },
            },
          },
        },
      });
      break;
    }
    case "session/new": {
      assert(!ready && call.params?.cwd === process.cwd());
      if (probing) {
        send({
          id: call.id,
          result: {
            sessionId,
            ...configuration(),
            models: {
              availableModels: [
                { modelId: "fixture-default-low" },
                { modelId: "fixture-model-high" },
              ],
            },
          },
        });
        break;
      }
      const params = z
        .object({
          mcpServers: z.array(z.never()),
          _meta: z.object({
            antigravity: z.object({
              systemPrompt: z.object({ append: z.string() }),
            }),
          }),
        })
        .parse(call.params);
      const instructions = params._meta.antigravity.systemPrompt.append;
      assert(
        instructions.includes("Machine: desk") &&
          instructions.includes("Work branch: cyclades/"),
      );
      ready = true;
      send({ id: call.id, result: { sessionId, ...configuration() } });
      break;
    }
    case "session/set_config_option": {
      assert(ready && call.params?.sessionId === sessionId);
      if (call.params?.configId === "model") {
        assert(call.params.value === "fixture-model" && turns === 0);
        model = "fixture-model";
        effort = "low";
      } else {
        assert(
          call.params?.configId === "thought_level" &&
            call.params.value === "high" &&
            model === "fixture-model" &&
            turns === 0,
        );
        effort = "high";
      }
      send({ id: call.id, result: configuration() });
      break;
    }
    case "session/prompt": {
      assert(ready && call.params?.sessionId === sessionId);
      if (mode === "flow")
        assert(model === "fixture-model" && effort === "high");
      const [prompt] = z
        .tuple([z.object({ type: z.literal("text"), text: z.string() })])
        .parse(call.params?.prompt);
      promptId = call.id;
      turns++;
      if (mode === "bad-json") {
        process.stdout.write("{invalid}\n");
        break;
      }
      if (mode === "bad-frame") {
        process.stdout.write('{"jsonrpc":"1.0","method":"session/update"}\n');
        break;
      }
      if (mode === "bad-tool") {
        update({
          sessionUpdate: "tool_call",
          toolCallId: "read",
          status: "in_progress",
          kind: "read",
          locations: [{ path: ".env.production" }],
        });
        break;
      }
      if (mode === "mutate") {
        await Bun.write(".agents/mcp_config.json", "{}");
        finish('{"status":"done","summary":"Should not publish"}');
        break;
      }
      if (mode !== "flow") {
        approval("live", shell("curl https://example.test"));
        if (mode === "exit") {
          while (!(await Bun.file(`${fixture}/gemini-exit`).exists()))
            await Bun.sleep(5);
          process.exit(17);
        }
        break;
      }

      if (turns === 1) {
        update({
          sessionUpdate: "tool_call",
          toolCallId: "read",
          kind: "read",
          status: "in_progress",
          name: "read_file",
          locations: [{ path: "README.md" }],
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "read",
          status: "completed",
        });
        finish(
          '```json\n{"status":"needs_decision","question":"First choice?","options":["A","B"]}\n```',
        );
      } else if (turns === 2) {
        assert(prompt.text === "A");
        finish("How should I continue?");
      } else if (turns === 3) {
        assert(prompt.text === "go");
        const secret = {
          kind: "read",
          name: "read_file",
          locations: [{ path: ".env" }],
        };
        update({
          sessionUpdate: "tool_call",
          toolCallId: "secret",
          status: "pending",
          ...secret,
        });
        approval("secret", secret);
      } else {
        assert(turns === 4 && prompt.text === "queued steer");
        writeFileSync(
          "README.md",
          `${readFileSync("README.md", "utf8")}Gemini fixture\n`,
        );
        git("add", "README.md");
        git("commit", "-m", "Gemini fixture");
        finish(
          'I committed the changes. {"status":"done","summary":"Gemini completed."}',
        );
      }
      break;
    }
    case "session/cancel":
      assert(call.params?.sessionId === sessionId && call.id === undefined);
      writeFileSync(`${fixture}/gemini-cancel`, "seen");
      break;
    case undefined: {
      const result = z
        .object({
          outcome: z.object({
            outcome: z.string(),
            optionId: z.string().optional(),
          }),
        })
        .parse(call.result).outcome;
      if (call.id === "live") {
        assert(result.outcome === "cancelled");
        writeFileSync(`${fixture}/gemini-cancelled-approval`, "seen");
        break;
      }
      assert(
        result.outcome === "selected" &&
          result.optionId === (call.id === "allow" ? "one-allow" : "one-deny"),
      );
      if (call.id === "secret") approval("push", shell("git push"));
      else if (call.id === "push") approval("metadata", shell("rm -rf .git"));
      else if (call.id === "metadata")
        approval("outside", shell("cat /fixture/read-only/tool"));
      else if (call.id === "outside") {
        approval("readonly-write", {
          kind: "edit",
          name: "write_file",
          locations: [{ path: "/fixture/read-only/tool" }],
        });
      } else if (call.id === "readonly-write")
        approval("allow", shell("curl https://example.test"));
      else if (call.id === "allow")
        approval("deny", shell("curl https://other.example.test"));
      else {
        assert(call.id === "deny");
        writeFileSync(`${fixture}/gemini-ready`, "seen");
        while (!(await Bun.file(`${fixture}/gemini-steer`).exists()))
          await Bun.sleep(5);
        finish('{"status":"done","summary":"Previous prompt completed."}');
      }
      break;
    }
    default:
      throw new Error("Unexpected ACP call.");
  }
}
if (mode === "kill") setInterval(() => {}, 1_000);
