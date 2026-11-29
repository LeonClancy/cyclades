import { RepoNameSchema, WorkProfileSchema } from "@cyclades/contract";

const NewOptions = WorkProfileSchema.pick({
  agent: true,
  model: true,
  effort: true,
});

function parseNew(args: string) {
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
  const options = NewOptions.safeParse({ agent: "claude", ...flags });
  if (!repo.success || !options.success || !prompt) return undefined;
  return {
    type: "new",
    repo: repo.data,
    prompt,
    ...options.data,
    web: web === true,
  } as const;
}

export function parseCommand(text: string) {
  const match = /^(\/[^\s]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const args = match?.[2] ?? "";
  switch (match?.[1]) {
    case "/pair":
      if (/^\S+$/.test(args)) return { type: "pair", code: args } as const;
      break;
    case "/new":
      return parseNew(args) ?? { type: "help" as const };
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
    case "/works":
    case "/machines":
      if (args.length === 0)
        return { type: match[1] === "/works" ? "works" : "machines" } as const;
      break;
  }
  return { type: "help" } as const;
}
