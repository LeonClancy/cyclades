import { expect, test } from "bun:test";
import { DecisionIdSchema, WorkIdSchema } from "@cyclades/contract";
import { approvalButton, decisionButton, parseCallback } from "./callback";
import { botCommands, parseCommand } from "./commands";
import { boundedText, eventMessage, help } from "./messages";

test("Telegram commands preserve prompts, validate repo names and use /work", () => {
  expect(parseCommand("/work --web demo line one\nline two")).toEqual({
    type: "work",
    agent: "claude",
    web: true,
    repo: "demo",
    prompt: "line one\nline two",
  });
  expect(parseCommand("/send ABCDEF00 keep going")).toEqual({
    type: "send",
    prefix: "abcdef00",
    text: "keep going",
  });
  expect(parseCommand("/stop ABCDEF00")).toEqual({
    type: "stop",
    prefix: "abcdef00",
  });
  expect(parseCommand("/work ../demo hello")).toEqual({ type: "help" });
  expect(parseCommand("/start demo hello")).toEqual({ type: "help" });
});

test("botCommands match Telegram BotCommand format and stay aligned with help", () => {
  const names = botCommands.map(({ command }) => command);
  expect(new Set(names).size).toBe(names.length);
  for (const { command, description } of botCommands) {
    expect(command).toMatch(/^[a-z0-9_]{1,32}$/);
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(256);
    expect(help).toContain(`/${command}`);
  }
});

test("Telegram /work accepts leading flags in any order and rejects malformed flags", () => {
  expect(
    parseCommand(
      "/work --effort high --web --model vendor/model:1 --agent codex demo keep --web in prompt",
    ),
  ).toEqual({
    type: "work",
    repo: "demo",
    prompt: "keep --web in prompt",
    agent: "codex",
    model: "vendor/model:1",
    effort: "high",
    web: true,
  });
  for (const flags of [
    "--agent unknown",
    "--model -option",
    "--effort max",
    "--foo",
    "--model --web",
    "--web --web",
    "--agent codex --agent claude",
  ]) {
    expect(parseCommand(`/work ${flags} demo go`)).toEqual({ type: "help" });
  }
});

test("Telegram chat text and session commands map to chat operations", () => {
  for (const [input, expected] of [
    ["/new", { type: "new" }],
    ["/new repo prompt", { type: "help" }],
    ["/session", { type: "session" }],
    ["/provider gemini", { type: "switch", agent: "gemini" }],
    ["/provider other", { type: "help" }],
    ["/model vendor/model:2", { type: "switch", model: "vendor/model:2" }],
    ["/model default", { type: "switch", model: null }],
    ["/effort off", { type: "switch", effort: "off" }],
    ["/effort default", { type: "switch", effort: null }],
    ["/effort max", { type: "help" }],
    ["hello\nagain", { type: "chat", text: "hello\nagain" }],
  ] as const)
    expect(parseCommand(input)).toEqual(expected);
});

test("callback ids are bounded and fail closed for unsupported choices", () => {
  expect(parseCallback(decisionButton(12))).toEqual({
    type: "decision",
    index: 12,
  });
  expect(parseCallback(approvalButton("deny"))).toEqual({
    type: "approval",
    answer: "deny",
  });
  expect(parseCallback("d:-1")).toBeUndefined();
  expect(parseCallback("a:yes")).toBeUndefined();
  expect(parseCallback(`d:${"1".repeat(63)}`)).toBeUndefined();
});

test("agent content is labeled, cleaned and truncated within the Telegram limit", () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const message = eventMessage({
    type: "needsDecision",
    workId,
    decisionId: DecisionIdSchema.parse(crypto.randomUUID()),
    question: `\u001b[31mChoose\u0000 \n${"🔖".repeat(2_100)}`,
    options: ["A", "B"],
  });
  if (message === undefined) throw new Error("Test decision was not rendered.");
  const text = boundedText(message.text, workId);
  expect(text.length).toBeLessThanOrEqual(4096);
  expect(text).toContain("Agent 提問\nChoose \n");
  expect(text).toContain(`cyc show ${workId}`);
  expect(text).not.toContain("\u001b");
  expect(text).not.toContain("\u0000");
  expect(text).not.toContain("\ufffd");
  expect(text.isWellFormed()).toBe(true);
  expect(boundedText("🧪".repeat(2_100))).toMatch(/內容已截斷/);
  expect(message.markup).toEqual({
    inline_keyboard: [
      [{ text: "1. A", callback_data: "d:0" }],
      [{ text: "2. B", callback_data: "d:1" }],
    ],
  });
});
