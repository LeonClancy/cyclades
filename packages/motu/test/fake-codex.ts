import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

const frame = z.object({
  id: z.union([z.int(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const Run = z.object({
  threadId: z.literal("fixture-thread"),
  model: z.literal("fixture-model"),
  effort: z.literal("none"),
  input: z.tuple([
    z.object({
      type: z.literal("text"),
      text: z.string(),
      text_elements: z.array(z.never()),
    }),
  ]),
  outputSchema: z.object({
    additionalProperties: z.literal(false),
    required: z.array(z.string()),
  }),
});
const answer = z.object({ decision: z.enum(["accept", "decline"]) });
const fixture = z.string().parse(process.env.CYC_CODEX_FIXTURE);
const mode = z.string().parse(process.env.CYC_CODEX_MODE);
const threadId = "fixture-thread";
let turns = 0;
let initialized = false;
let current = "";
let outcome = "";
let phase = "";
const send = (value: object) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
const notify = (method: string, params: object) => send({ method, params });
const check = (value: boolean) => {
  if (!value) throw new Error("Fake Codex assertion failed.");
};

writeFileSync(`${fixture}/pid`, String(process.pid));
if (mode === "kill") {
  process.on("SIGTERM", () => writeFileSync(`${fixture}/term`, "seen"));
}

function requestApproval(id: string, command: string, domain?: string) {
  send({
    jsonrpc: "2.0",
    id,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId,
      turnId: current,
      itemId: id,
      kind: "command",
      command,
      cwd: process.cwd(),
      reason: "Fixture operator approval.",
      networkApprovalContext:
        domain === undefined ? null : { host: domain, protocol: "https" },
    },
  });
}

function finish(status: string, values: object) {
  notify("item/completed", {
    threadId,
    turnId: current,
    item: {
      type: "agentMessage",
      id: `out-${current}`,
      phase: "final_answer",
      text: JSON.stringify({
        status,
        summary: null,
        question: null,
        options: null,
        hint: null,
        reason: null,
        ...values,
      }),
    },
  });
  notify("thread/tokenUsage/updated", {
    threadId,
    turnId: current,
    tokenUsage: { total: { inputTokens: 10 * turns, outputTokens: 2 * turns } },
  });
  notify("turn/completed", {
    threadId,
    turn: { id: current, status: "completed", items: [] },
  });
}

function git(...args: string[]) {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Codex Fixture",
      "-c",
      "user.email=codex@example.test",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  check(result.success);
}

for await (const line of createInterface({ input: process.stdin })) {
  const raw: unknown = JSON.parse(line);
  const call = frame.parse(raw);
  switch (call.method) {
    case "initialize": {
      const flags = Bun.argv.slice(2);
      const args = flags.join(" ");
      check(args.includes("app-server --stdio --strict-config"));
      check(args.includes('inherit="none",ignore_default_excludes=false'));
      check(args.includes("features.default_mode_request_user_input=false"));
      check(args.includes('web_search="disabled"'));
      check(args.includes('trust_level="untrusted"'));
      check(args.includes("sandbox_approval=false"));
      const filesystemArg = flags.find((flag) =>
        flag.startsWith("permissions.cyclades.filesystem="),
      );
      const {
        permissions: {
          cyclades: { filesystem },
        },
      } = z
        .object({
          permissions: z.object({
            cyclades: z.object({
              filesystem: z.record(
                z.string(),
                z.enum(["read", "write", "deny"]),
              ),
            }),
          }),
        })
        .parse(Bun.TOML.parse(filesystemArg ?? ""));
      check(filesystem[join(fixture, ".codex")] === "deny");
      check(filesystem[join(fixture, ".codex", "auth.json")] === undefined);
      if (mode === "flow") {
        const writable = Object.entries(filesystem)
          .filter(([, access]) => access === "write")
          .map(([path]) => path);
        check(writable.length === (process.platform === "linux" ? 5 : 4));
        check(writable.every((path) => statSync(path).isDirectory()));
        check(filesystem[join(process.cwd(), ".git")] === "read");
        check(filesystem[join(process.cwd(), ".env")] === "deny");
        const cache = z.string().parse(process.env.BUN_INSTALL_CACHE_DIR);
        check(statSync(cache).isDirectory());
        check(writable.some((path) => cache === join(path, "cyclades-cache")));
        check(
          args.includes(`"BUN_INSTALL_CACHE_DIR"=${JSON.stringify(cache)}`),
        );
        if (process.platform === "linux") {
          const temporary = z.string().parse(process.env.TMPDIR);
          check(statSync(temporary).isDirectory());
          check(
            writable.some((path) =>
              temporary.startsWith(`${path}/cyclades-tmp-`),
            ),
          );
          check(args.includes(`"TMPDIR"=${JSON.stringify(temporary)}`));
        }
      }
      check(args.includes('"/fixture/protected"="deny"'));
      check(args.includes('"/fixture/read-only"="read"'));
      check(!args.includes("fixture-api-key"));
      check(process.env.CODEX_HOME === join(fixture, "codex-home"));
      check(process.env.CYC_ENV_NOT_WHITELISTED === undefined);
      send({
        id: call.id,
        result: {
          userAgent: "fixture",
          codexHome: fixture,
          platformFamily: "unix",
          platformOs: "macos",
        },
      });
      break;
    }
    case "initialized":
      initialized = true;
      break;
    case "config/read":
      check(initialized);
      send({
        id: call.id,
        result: {
          config: { mcp_servers: { fixture: { command: "unexpected" } } },
        },
      });
      break;
    case "thread/start": {
      check(initialized && turns === 0);
      const params = z
        .object({
          permissions: z.literal("cyclades"),
          ephemeral: z.literal(true),
          config: z.object({
            mcp_servers: z.record(
              z.string(),
              z.object({ enabled: z.boolean() }),
            ),
          }),
          developerInstructions: z.string(),
        })
        .parse(call.params);
      check(params.config.mcp_servers.fixture?.enabled === false);
      check(
        params.developerInstructions.includes("Machine: desk") &&
          params.developerInstructions.includes(process.cwd()) &&
          /^Work branch: cyclades\/[0-9a-f-]+\/work$/m.test(
            params.developerInstructions,
          ),
      );
      send({
        id: call.id,
        result: {
          thread: { id: threadId },
          activePermissionProfile: { id: "cyclades" },
          approvalsReviewer: "user",
          approvalPolicy: {
            granular: {
              sandbox_approval: false,
              rules: true,
              skill_approval: false,
              request_permissions: false,
              mcp_elicitations: false,
            },
          },
          sandbox: { type: "workspaceWrite" },
        },
      });
      break;
    }
    case "turn/start": {
      const params = Run.parse(call.params);
      check(params.outputSchema.required.includes("status"));
      turns++;
      current = `fixture-turn-${turns}`;
      const turn = { id: current, status: "inProgress", items: [] };
      notify("turn/started", { threadId, turn });
      send({ id: call.id, result: { turn } });
      if (mode === "bad-json") {
        process.stdout.write("{invalid}\n");
        break;
      }
      if (mode === "bad-approval") {
        send({
          id: "invalid",
          method: "item/commandExecution/requestApproval",
          params: {
            threadId,
            turnId: current,
            itemId: "invalid",
            command: ["not a string"],
          },
        });
        break;
      }
      if (mode === "bad-event") {
        notify("turn/completed", {
          threadId,
          turn: { id: current, status: "surprise" },
        });
        break;
      }
      if (mode === "flow" && turns === 1) {
        notify("item/started", {
          threadId,
          turnId: current,
          item: {
            type: "commandExecution",
            id: "read",
            command: "git status",
            cwd: process.cwd(),
          },
        });
        send({
          id: "questions",
          method: "item/tool/requestUserInput",
          params: {
            threadId,
            turnId: current,
            itemId: "questions",
            questions: [{ id: "q", question: "Fixture?", isSecret: false }],
          },
        });
        break;
      }
      if (mode === "flow") check(params.input[0].text === "Formal");
      requestApproval("allow", "curl https://example.test");
      break;
    }
    case "turn/steer": {
      check(
        call.params?.threadId === threadId &&
          call.params?.expectedTurnId === current,
      );
      const [message] = z
        .tuple([z.object({ text: z.string() })])
        .parse(call.params?.input);
      check(message.text === "final steer" && outcome === "denied");
      send({ id: call.id, result: { turnId: current } });
      writeFileSync(
        "README.md",
        `${readFileSync("README.md", "utf8")}Codex fixture\n`,
      );
      git("add", "README.md");
      git("commit", "-m", "Fixture");
      finish("done", { summary: "Codex completed." });
      break;
    }
    case "turn/interrupt":
      check(
        call.params?.threadId === threadId && call.params?.turnId === current,
      );
      writeFileSync(`${fixture}/interrupt`, current);
      if (mode !== "kill") send({ id: call.id, result: {} });
      break;
    case undefined:
      if (call.id === "invalid") {
        check(call.error !== undefined && call.result === undefined);
      } else if (call.id === "questions") {
        check(JSON.stringify(call.result) === '{"answers":{}}');
        finish("needs_decision", {
          question: "Tone?",
          options: ["Formal", "Casual"],
        });
      } else if (call.id === "allow") {
        phase = answer.parse(call.result).decision;
        check(phase === "accept" && mode === "flow");
        requestApproval(
          "deny",
          "curl https://other.example.test",
          "other.example.test",
        );
      } else if (call.id === "deny") {
        check(
          answer.parse(call.result).decision === "decline" &&
            phase === "accept",
        );
        outcome = "denied";
        writeFileSync(`${fixture}/ready`, "steer");
      } else {
        throw new Error("Unexpected fake Codex reply.");
      }
      break;
    default:
      throw new Error("Unexpected fake Codex request.");
  }
  if (mode === "exit" && call.method === "turn/start") {
    // The parent triggers the crash after it has actually published the approval.
    while (!(await Bun.file(`${fixture}/exit`).exists())) await Bun.sleep(5);
    process.exit(17);
  }
}
if (mode === "kill") setInterval(() => {}, 1_000);
