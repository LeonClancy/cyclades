import { expect, test } from "bun:test";
import {
  DecisionIdSchema,
  MachineIdSchema,
  MachineSchema,
  WorkIdSchema,
} from "@cyclades/contract";
import {
  approvalButton,
  decisionButton,
  parseCallback,
  settingButton,
} from "./callback";
import { botCommands, parseCommand } from "./commands";
import { boundedText, chatMenu, eventMessage, help } from "./messages";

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
    "--effort highest",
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
    ["/provider", { type: "menu", kind: "provider" }],
    ["/model", { type: "menu", kind: "model" }],
    ["/effort", { type: "menu", kind: "effort" }],
    ["/fast", { type: "menu", kind: "fast" }],
    ["/fast on", { type: "switch", fast: true }],
    ["/fast off", { type: "switch", fast: false }],
    ["/fast default", { type: "switch", fast: false }],
    ["/fast yes", { type: "help" }],
    ["/provider gemini", { type: "switch", agent: "gemini" }],
    ["/provider other", { type: "help" }],
    ["/model vendor/model:2", { type: "switch", model: "vendor/model:2" }],
    ["/model default", { type: "switch", model: null }],
    ["/effort off", { type: "switch", effort: "off" }],
    ["/effort default", { type: "switch", effort: null }],
    ["/effort max", { type: "switch", effort: "max" }],
    ["/effort highest", { type: "help" }],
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

test("settings callbacks round trip and reject malformed and oversized values", () => {
  const longest = "a".repeat(61);
  for (const [kind, value, data, fields] of [
    ["provider", "codex", "cp:codex", { agent: "codex" }],
    ["model", "default", "cm:default", { model: null }],
    ["model", "opus[1m]", "cm:opus[1m]", { model: "opus[1m]" }],
    ["model", longest, `cm:${longest}`, { model: longest }],
    ["effort", "ultra", "ce:ultra", { effort: "ultra" }],
    ["effort", "default", "ce:default", { effort: null }],
    ["fast", "1", "cf:1", { fast: true }],
    ["fast", "0", "cf:0", { fast: false }],
  ] as const) {
    expect(settingButton(kind, value)).toBe(data);
    expect(parseCallback(data)).toEqual({ type: "switch", ...fields });
  }
  for (const data of [
    "cp:other",
    "cm:bad id",
    "cm:\n",
    "ce:highest",
    "cf:on",
    `cm:${longest}a`,
    `cm:${"🧪".repeat(16)}`,
  ])
    expect(parseCallback(data)).toBeUndefined();
});

test("chat menus use the active machine and show a text command for long model IDs", () => {
  const longId = "m".repeat(62);
  const machine = MachineSchema.parse({
    id: MachineIdSchema.parse(crypto.randomUUID()),
    name: "desk",
    repos: [],
    online: true,
    capabilities: {
      codex: {
        auditAllToolCalls: true,
        pausableApproval: false,
        steer: true,
        resume: true,
        fork: false,
        structuredOutput: true,
        contextInjection: true,
        usage: "full",
        isolation: "builtin-sandbox",
        fast: true,
        modelCatalog: [
          {
            id: "quick",
            name: "Quick",
            isDefault: true,
            efforts: ["max"],
            supportsFast: true,
          },
          { id: longId, name: "Slow", efforts: ["low"] },
        ],
      },
    },
  });
  const session = {
    agent: "codex",
    effort: "max",
    model: null,
    fast: false,
    machineId: machine.id,
  } as const;
  const menu = chatMenu("model", session, [machine], null, "claude");
  expect(menu.text).toContain(`/model ${longId}`);
  expect(menu.markup).toEqual({
    inline_keyboard: [
      [{ text: "✓ 預設", callback_data: "cm:default" }],
      [{ text: "Quick (quick)（預設）", callback_data: "cm:quick" }],
    ],
  });
  expect(chatMenu("effort", session, [machine], null, "claude").markup).toEqual(
    {
      inline_keyboard: [
        [{ text: "預設", callback_data: "ce:default" }],
        [{ text: "✓ max", callback_data: "ce:max" }],
      ],
    },
  );
  expect(
    chatMenu("fast", { ...session, model: longId }, [machine], null, "claude"),
  ).toEqual({
    text: "快速模式\n目前的模型不支援快速模式。",
  });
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

test("Telegram completion shows a short commit and optional diff statistics", () => {
  const workId = WorkIdSchema.parse(crypto.randomUUID());
  const event = {
    type: "completed",
    workId,
    summary: "Fixture done.",
  } as const;
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const message = eventMessage({
    ...event,
    output: {
      branch: `cyclades/${workId}`,
      commit,
      diffStat: { files: 3, insertions: 0, deletions: 7 },
    },
  });
  expect(message?.text).toContain(`Branch　cyclades/${workId}`);
  expect(message?.text).toContain("Commit　01234567\n");
  expect(message?.text).toContain("3 個檔案，+0／-7");
  expect(eventMessage({ ...event, output: {} })?.text).toBe(
    `工作 ${workId.slice(0, 8)} 已完成。\n\nAgent 摘要\nFixture done.`,
  );
});
