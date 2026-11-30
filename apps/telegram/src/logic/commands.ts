import {
  AgentSchema,
  DeploymentIdSchema,
  EffortSchema,
  ModelNameSchema,
  RepoNameSchema,
  WorkProfileSchema,
} from "@cyclades/contract";

export type BotCommand = {
  readonly command: string;
  readonly description: string;
};

export type ChatMenuKind = "provider" | "model" | "effort" | "fast";

export const botCommands: readonly BotCommand[] = [
  { command: "new", description: "開啟新的聊天" },
  { command: "session", description: "查看目前聊天設定" },
  { command: "provider", description: "切換供應商（claude / codex / gemini）" },
  { command: "model", description: "切換模型或設回 default" },
  {
    command: "effort",
    description: "調整 effort 或開啟選單",
  },
  { command: "fast", description: "切換快速模式（on / off）" },
  { command: "deploy", description: "預覽或重設部署" },
  { command: "work", description: "派工到指定 repo" },
  { command: "works", description: "列出所有工作" },
  { command: "show", description: "查看指定工作詳情" },
  { command: "send", description: "傳送訊息給工作" },
  { command: "stop", description: "停止指定工作" },
  { command: "machines", description: "查看上線機器與能力" },
  { command: "pair", description: "使用配對碼綁定帳號" },
  { command: "help", description: "顯示完整指令用法" },
];

const WorkOptions = WorkProfileSchema.pick({
  agent: true,
  model: true,
  effort: true,
});

function parseWork(args: string) {
  const values: Record<string, unknown> = {};
  let rest = args;
  while (rest.startsWith("--")) {
    const flag = /^--(agent|model|effort|web)(?:\s+|$)/.exec(rest);
    const key = flag?.[1];
    if (flag === null || key === undefined || Object.hasOwn(values, key))
      return undefined;
    rest = rest.slice(flag[0].length);
    if (key === "web") {
      values.web = true;
      continue;
    }
    const value = /^(\S+)(?:\s+|$)/.exec(rest);
    if (value?.[1] === undefined) return undefined;
    values[key] = value[1];
    rest = rest.slice(value[0].length);
  }
  const parsed = /^(\S+)\s+([\s\S]+)$/.exec(rest);
  const repo = RepoNameSchema.safeParse(parsed?.[1]);
  const prompt = parsed?.[2];
  const { web, ...flags } = values;
  const options = WorkOptions.safeParse({ agent: "claude", ...flags });
  if (!repo.success || !options.success || !prompt) return undefined;
  return {
    type: "work",
    repo: repo.data,
    prompt,
    ...options.data,
    web: web === true,
  } as const;
}

export function parseCommand(text: string) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return { type: "chat", text: trimmed } as const;
  const match = /^(\/[^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const args = match?.[2] ?? "";
  switch (match?.[1]) {
    case "/pair":
      if (/^\S+$/.test(args)) return { type: "pair", code: args } as const;
      break;
    case "/deploy": {
      if (args === "reset") return { type: "deployReset" } as const;
      if (args.startsWith("reset ")) {
        const parsed = DeploymentIdSchema.safeParse(args.slice(6));
        if (parsed.success)
          return { type: "deployReset", deploymentId: parsed.data } as const;
        break;
      }
      if (args === "") return { type: "deploy" } as const;
      const repo = RepoNameSchema.safeParse(args);
      if (repo.success) return { type: "deploy", repo: repo.data } as const;
      break;
    }
    case "/work":
      return parseWork(args) ?? { type: "help" as const };
    case "/provider": {
      if (args === "") return { type: "menu", kind: "provider" } as const;
      const agent = AgentSchema.safeParse(args);
      if (agent.success) return { type: "switch", agent: agent.data } as const;
      break;
    }
    case "/model": {
      if (args === "") return { type: "menu", kind: "model" } as const;
      const model = ModelNameSchema.nullable().safeParse(
        args === "default" ? null : args,
      );
      if (model.success) return { type: "switch", model: model.data } as const;
      break;
    }
    case "/effort": {
      if (args === "") return { type: "menu", kind: "effort" } as const;
      const effort = EffortSchema.nullable().safeParse(
        args === "default" ? null : args,
      );
      if (effort.success)
        return { type: "switch", effort: effort.data } as const;
      break;
    }
    case "/fast":
      if (args === "") return { type: "menu", kind: "fast" } as const;
      if (args === "on" || args === "off" || args === "default")
        return { type: "switch", fast: args === "on" } as const;
      break;
    case "/show":
    case "/stop":
      if (/^[a-f0-9-]{8,36}$/i.test(args)) {
        return {
          type: match[1] === "/show" ? "show" : "stop",
          prefix: args.toLowerCase(),
        } as const;
      }
      break;
    case "/send": {
      const parsed = /^([a-f0-9-]{8,36})\s+([\s\S]+)$/i.exec(args);
      const prefix = parsed?.[1];
      const message = parsed?.[2];
      if (prefix !== undefined && message)
        return {
          type: "send",
          prefix: prefix.toLowerCase(),
          text: message,
        } as const;
      break;
    }
    case "/new":
      if (args.length === 0) return { type: "new" } as const;
      break;
    case "/session":
      if (args.length === 0) return { type: "session" } as const;
      break;
    case "/works":
    case "/machines":
      if (args.length === 0)
        return { type: match[1] === "/works" ? "works" : "machines" } as const;
      break;
  }
  return { type: "help" } as const;
}
