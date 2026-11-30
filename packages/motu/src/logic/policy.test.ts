import { expect, test } from "bun:test";
import { WorkIdSchema } from "@cyclades/contract";
import { parseGeminiOutput } from "./gemini";
import {
  allowedEnvironment,
  claudeEffortOptions,
  codexEffort,
  deniedReadPaths,
  enabledTools,
  isTrustedRepo,
  toolsMatch,
  trackedEnvFiles,
  untrustedAgentFiles,
} from "./isolation";
import { nextReport, pendingReplay } from "./outbox";
import { auditValue, cleanText, redact } from "./redaction";
import { classifyShell, validWorkBranch } from "./shell";
import { decideTool, toolSummary } from "./tools";

test("shell classification handles quoting, absolute commands, wrappers and dynamic substitutions", () => {
  expect(classifyShell('g"i"t push -u origin main', "/work")).toBe("publish");
  expect(classifyShell("/usr/bin/git push", "/work")).toBe("publish");
  expect(classifyShell("bash -c 'git pu\\sh'", "/work")).toBe("publish");
  expect(classifyShell("gh pr create --fill", "/work")).toBe("publish");
  expect(classifyShell("gh pr merge 123", "/work")).toBe("publish");
  expect(
    classifyShell("git status && /usr/bin/curl http://localhost", "/work"),
  ).toBe("approval");
  expect(classifyShell("echo $(curl http://localhost)", "/work")).toBe(
    "approval",
  );
  expect(classifyShell("test -f README.md | grep data", "/work")).toBe("allow");
  expect(classifyShell("git commit -m 'curl example'", "/work")).toBe("allow");
  expect(classifyShell("rm ../outside.txt", "/work")).toBe("approval");
  expect(classifyShell("rm cache/entry", "/work")).toBe("allow");
  expect(classifyShell("cat nested/.env", "/work")).toBe("deny");
});

test("shell policy leaves ordinary expansion and Git commands to the sandbox", () => {
  for (const command of [
    "echo $PATH",
    "bun test $(git diff --name-only)",
    "echo `pwd`",
    "echo 'incomplete",
    "sh -c 'echo $PATH'",
    "git checkout -b x",
    "git -C /work status",
    "git stash",
    "git fetch",
    "git merge work",
    "git status -uno",
  ]) {
    expect(classifyShell(command, "/work")).toBe("allow");
  }
  for (const command of [
    "curl $(cat x)",
    "$(echo git) push",
    'echo "$(/usr/bin/curl x)"',
    "git -c core.sshCommand=x fetch",
    "git --config-env=core.sshCommand=COMMAND fetch",
    "git --exec-path=/tmp/tool fetch",
    "git fetch --upload-pack=value",
    "git fetch --receive-pack=value",
    "git clone -u value target",
    "git config core.sshCommand value",
    "GIT_SSH_COMMAND=value git fetch",
    "git fetch 'incomplete",
    "git fetch $arguments",
  ]) {
    expect(classifyShell(command, "/work")).toBe("approval");
  }
  expect(classifyShell("git -c core.sshCommand=x push", "/work")).toBe(
    "publish",
  );
  expect(classifyShell("git --config-env X send-pack", "/work")).toBe(
    "publish",
  );
});

test("shell and tracked path rules allow environment examples and protect secrets", () => {
  const examples = [
    ".env.example",
    "nested/.env.sample",
    ".env.template",
    ".env.dist",
  ];
  for (const path of examples)
    expect(classifyShell(`cat "${path}"`, "/work")).toBe("allow");
  for (const path of [".env", "nested/.env.local", ".env.example.backup"]) {
    expect(classifyShell(`sort <"${path}"`, "/work")).toBe("deny");
  }
  expect(trackedEnvFiles([...examples, ".env", "nested/.env.local"])).toEqual([
    ".env",
    "nested/.env.local",
  ]);
});

test("tool summaries keep a known subcommand or path and omit arguments", () => {
  const call = {
    tool: "Bash",
    id: "tool",
    input: { secret: "sentinel" },
    command: "git commit -m 'private content'",
  };
  expect(toolSummary(call, ["Bash"], [])).toBe("git commit");
  expect(
    toolSummary(
      { ...call, command: "bun test file.ts -t private" },
      ["Bash"],
      [],
    ),
  ).toBe("bun test");
  expect(
    toolSummary(
      { ...call, tool: "Edit", path: "/work/readme.md" },
      ["Edit"],
      [],
    ),
  ).toBe("Edit /work/readme.md");
  expect(
    toolSummary(
      { ...call, tool: "Edit", path: "first\nsecond\tthird" },
      ["Edit"],
      [],
    ),
  ).toBe("Edit first second third");
  expect(decideTool({ ...call, tool: "Agent" }, ["Bash"], "/work").kind).toBe(
    "deny",
  );
  expect(decideTool({ ...call, unsafe: true }, ["Bash"], "/work").kind).toBe(
    "deny",
  );
  expect(decideTool(call, ["Bash"], "/work").kind).toBe("allow");
  const push = decideTool(
    { ...call, command: "git push origin main" },
    ["Bash"],
    "/work",
  );
  expect(push.kind).toBe("deny");
  expect(push.reason).toContain("automatically pushes the work branch");
  expect(push.reason).toContain("tell the operator in your structured output");
});

test("redaction handles both secret sources while leaving ordinary text readable", () => {
  const secrets = ["fixture-private-value"];
  const raw = [
    "Bearer fixture_token",
    "token=abcd",
    "password='two words'",
    "sk-123456789012",
    "ghp_123456789012",
    `github_pat_${"A".repeat(22)}_${"B".repeat(59)}`,
    "glpat-fixture-GitLab-123",
    ...["a", "b", "p", "r", "s"].map((kind) => `xox${kind}-12345-fixture`),
    `AIza${"A".repeat(34)}-`,
    "AKIA1234567890123456",
    "https://user:secret@example.test",
    "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----",
    "fixture-private-value",
  ];
  for (const secret of raw) {
    expect(redact(`prefix ${secret} suffix`, secrets)).not.toContain(secret);
  }
  for (const text of [
    "github_pat_ and glpat- are token prefixes",
    "xoxz-12345-fixture",
    `AIza${"A".repeat(34)}`,
    `AIza${"A".repeat(36)}`,
  ]) {
    expect(redact(text, secrets)).toBe(text);
  }
  expect(redact("Report status and run bun test", secrets)).toBe(
    "Report status and run bun test",
  );
  expect(auditValue({ token: "fixture", content: "safe" }, secrets)).toEqual({
    token: "[redacted]",
    content: "safe",
  });
  expect(cleanText(`${String.fromCharCode(27)}[31mhello`, secrets)).toBe(
    "hello",
  );
  expect(
    new TextEncoder().encode(cleanText("測".repeat(2_000), secrets)).length,
  ).toBeLessThanOrEqual(4096);
});

test("long text keeps newlines and tabs while stripping terminal controls", () => {
  const ansiEscape = String.fromCharCode(27);
  const bell = String.fromCharCode(7);
  const text = `first\n\t${ansiEscape}[31msecond${ansiEscape}[0m${bell}third`;
  expect(cleanText(text, [])).toBe("first\n\tsecond third");
  expect(cleanText(text, [], { maxBytes: 200, singleLine: true })).toBe(
    "first  second third",
  );
  expect(cleanText(`${"測".repeat(1_365)}\n\tx`, [])).toBe(
    `${"測".repeat(1_365)}\n`,
  );
});

test("isolation only takes the allowed environment and resolves tracked environment file policy", () => {
  expect(
    allowedEnvironment({ PATH: "/bin", PRIVATE: "secret", EXTRA: "fixture" }, [
      "EXTRA",
    ]),
  ).toEqual({ PATH: "/bin", EXTRA: "fixture" });
  const tracked = trackedEnvFiles([
    ".env",
    "services/app/.env.prod",
    ".env.example",
    "local.env",
    "readme",
  ]);
  expect(tracked).toEqual([".env", "services/app/.env.prod"]);
  expect(deniedReadPaths("/home", "/work", ["/private"], tracked)).toEqual(
    expect.arrayContaining([
      "/home/.ssh",
      "/home/.codex/auth.json",
      "/work/services/app/.env.prod",
      "/private",
    ]),
  );
  expect(isTrustedRepo({ trusted: false })).toBe(false);
  expect(isTrustedRepo({ trusted: true })).toBe(true);
  const tools = enabledTools(true, ["Write", "WebFetch"]);
  expect(tools).toContain("WebSearch");
  expect(tools).not.toContain("WebFetch");
  expect(toolsMatch(tools, [...tools, "StructuredOutput"], true)).toBe(true);
  expect(toolsMatch(tools, [...tools, "StructuredOutput"], false)).toBe(false);
  expect(toolsMatch(tools, [...tools, "Agent"], true)).toBe(false);
  expect(toolsMatch(tools, tools.slice(1), true)).toBe(false);
});

test("shell policy accepts the local work branch and leaves publication to Motu", () => {
  const remote = `cyclades/${crypto.randomUUID()}`;
  const local = `${remote}/work`;
  expect(validWorkBranch(local)).toBe(true);
  expect(validWorkBranch(remote)).toBe(false);
  expect(validWorkBranch(`${local}\n`)).toBe(false);
  expect(validWorkBranch(`${local}; git push`)).toBe(false);
  expect(classifyShell(`git switch ${local}`, "/work")).toBe("allow");
  expect(classifyShell(`git push origin ${local}`, "/work")).toBe("publish");
});

test("outbox uses the last local and acknowledged cursors", () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const first = nextReport({ type: "started", workId }, 0, 0);
  const next = nextReport(
    { type: "failed", workId, reason: "executionError" },
    0,
    3,
  );
  expect(first.motuSeq).toBe(1);
  expect(next.motuSeq).toBe(4);
  expect(pendingReplay([first, next])).toEqual([{ workId, motuSeq: 4 }]);
});

test("untrusted repo filtering matches agent configuration paths even for a directory entry alone", () => {
  const blocked = [
    ".agents/hooks.json",
    ".agents/mcp_config.json",
    ".agents/plugins",
    ".agents/plugins/fixture/entry",
  ];
  const paths = [
    ...blocked,
    ".agents/skills/example",
    ".agents/plugins-example",
    "nested/.agents/hooks.json",
  ];
  expect(untrustedAgentFiles(false, paths)).toEqual(blocked);
  expect(untrustedAgentFiles(true, paths)).toEqual([]);
});

test("Claude effort maps off to disabled thinking and rejects unsupported ultra", () => {
  expect(claudeEffortOptions(undefined)).toEqual({});
  expect(claudeEffortOptions("off")).toEqual({
    thinking: { type: "disabled" },
  });
  for (const effort of ["low", "medium", "high", "xhigh", "max"] as const)
    expect(claudeEffortOptions(effort)).toEqual({ effort });
  expect(() => claudeEffortOptions("ultra")).toThrow(
    "Claude does not support ultra effort.",
  );
});

test("Codex effort uses none for off and preserves the supported levels", () => {
  expect(codexEffort(undefined)).toBeUndefined();
  expect(codexEffort("off")).toBe("none");
  for (const effort of [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ] as const)
    expect(codexEffort(effort)).toBe(effort);
});

test("Gemini parses fenced and plain JSON, falls back to a question, and rejects empty output", () => {
  const decode = (value: unknown) =>
    value === "done" ? { type: "completed", summary: "Done" } : undefined;
  expect(parseGeminiOutput('"done"', decode)).toEqual({
    type: "completed",
    summary: "Done",
  });
  expect(parseGeminiOutput('```json\n"done"\n```', decode)).toEqual({
    type: "completed",
    summary: "Done",
  });
  for (const value of [
    " How should I proceed? ",
    '{"status":"unknown"}',
    "```json\ninvalid\n```",
  ])
    expect(parseGeminiOutput(value, decode)).toEqual({
      type: "decision",
      question: value.trim(),
    });
  expect(parseGeminiOutput(" \n", decode)).toEqual({
    type: "failed",
    reason: "executionError",
  });
});

test("Gemini decodes the last valid JSON object at the end of a response", () => {
  const decode = (value: unknown) =>
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    value.status === "done" &&
    "summary" in value &&
    typeof value.summary === "string"
      ? value.summary
      : undefined;
  const done = '{"status":"done","summary":"Finished"}';
  expect(parseGeminiOutput(done, decode)).toBe("Finished");
  expect(
    parseGeminiOutput(`Report:\n\`\`\`json\n${done}\n\`\`\``, decode),
  ).toBe("Finished");
  expect(parseGeminiOutput(`Changes committed.  ${done} \n`, decode)).toBe(
    "Finished",
  );
  expect(
    parseGeminiOutput(
      'Summary: {"status":"done","summary":"Closed } and opened {"}',
      decode,
    ),
  ).toBe("Closed } and opened {");
  expect(
    parseGeminiOutput(
      `Previous: ${done}\n{"status":"done","summary":"Latest"}`,
      decode,
    ),
  ).toBe("Latest");

  for (const text of [
    `Previous: ${done}\nWhat next?`,
    `Previous: ${done}\n{"status":"unknown"}`,
    "Incomplete {",
  ]) {
    expect(parseGeminiOutput(text, decode)).toEqual({
      type: "decision",
      question: text,
    });
  }
});
