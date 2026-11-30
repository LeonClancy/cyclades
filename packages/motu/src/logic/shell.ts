import { WorkIdSchema } from "@cyclades/contract";
import { isSecretEnvName } from "./isolation";

const shell = /^(?:bash|dash|sh|zsh|ksh)$/;
const outside = new Set([
  "gh",
  "ssh",
  "scp",
  "curl",
  "wget",
  "docker",
  "podman",
  "aws",
  "gcloud",
  "az",
  "kubectl",
  "sudo",
  "rsync",
  "sftp",
  "terraform",
]);
const gitCommands = new Set([
  "status",
  "diff",
  "show",
  "log",
  "branch",
  "add",
  "commit",
  "rev-parse",
  "ls-files",
  "push",
  "send-pack",
  "merge",
  "checkout",
  "switch",
  "stash",
  "restore",
  "fetch",
  "reset",
  "rebase",
  "tag",
  "worktree",
]);
const indirect = new Set(["eval", "source", "."]);
const gitOptionValues = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

function programName(value: string): string {
  return value.split("/").at(-1) ?? "";
}

function words(command: string) {
  const sections: string[][] = [];
  let current: string[] = [];
  let word = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let dynamic = false;
  const flush = () => {
    if (word.length > 0) current.push(word);
    word = "";
  };
  const separate = () => {
    flush();
    if (current.length > 0) sections.push(current);
    current = [];
  };

  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (character === undefined) break;
    if (escaped) {
      if (character !== "\n") word += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else word += character;
      if (
        quote !== "'" &&
        (character === "\u0060" ||
          (character === "$" && command[index + 1] === "("))
      )
        dynamic = true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (
      character === "\u0060" ||
      character === "$" ||
      character === "(" ||
      character === ")"
    )
      dynamic = true;
    if (/[|&;\n()`]/.test(character)) separate();
    else if (/\s/.test(character)) flush();
    else word += character;
  }
  separate();
  return { sections, dynamic, incomplete: quote !== undefined || escaped };
}

export function shellPathWords(command: string): string[] {
  return words(command).sections.flatMap((section) =>
    section.flatMap((token, index) => {
      const value = token.replace(/^(?:--?[\w-]+=|[<>]+)/, "");
      if (value.startsWith("file://")) return [value.slice("file://".length)];
      if (index === 0 && /^\/(?:usr\/)?bin\/[\w.-]+$/.test(value)) return [];
      return value === ".." ||
        /^\.(?:\*|(?:git|env)(?:[.*?[]|$))/i.test(value) ||
        (value.includes("/") && !value.includes("://"))
        ? [value]
        : [];
    }),
  );
}

function head(section: string[]) {
  let offset = 0;
  for (const token of section) {
    if (
      !/^[A-Za-z_]\w*=/.test(token) &&
      !["env", "command", "exec", "builtin", "nohup", "--"].includes(
        programName(token),
      )
    )
      break;
    offset++;
  }
  return {
    program: programName(section[offset] ?? ""),
    args: section.slice(offset + 1),
    leading: section.slice(0, offset),
  };
}

function gitActionIndex(args: string[]) {
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === undefined) break;
    if (gitOptionValues.has(argument)) {
      index++;
      continue;
    }
    if (!argument.startsWith("-")) return index;
  }
  return args.length;
}

function riskyGit(args: string[], actionIndex: number, leading: string[]) {
  const action = args[actionIndex];
  const firstLiteral = args.indexOf("--");
  const options = firstLiteral < 0 ? args : args.slice(0, firstLiteral);
  return (
    args
      .slice(0, actionIndex)
      .some((arg) => /^-c|^--config-env(?:=|$)/.test(arg)) ||
    options.some((arg) =>
      /^--(?:exec-path|upload-pack|receive-pack)(?:=|$)/.test(arg),
    ) ||
    ((action === "clone" || action === "fetch") &&
      options.slice(actionIndex + 1).some((arg) => /^-u/.test(arg))) ||
    (action === "config" &&
      options.some((arg) =>
        /^core\.(?:sshcommand|gitproxy|hookspath|fsmonitor)(?:=|$)/i.test(arg),
      )) ||
    leading.some((arg) =>
      /^GIT_(?:SSH(?:_COMMAND)?|PROXY_COMMAND|EXEC_PATH|CONFIG\w*)=/.test(arg),
    )
  );
}

function mentionsRisk(words: string[]) {
  return words.some((word) =>
    word.split(/[\s$()`{}=]+/).some((part) => {
      const name = programName(part);
      return (
        name === "git" ||
        outside.has(name) ||
        indirect.has(name) ||
        shell.test(name)
      );
    }),
  );
}

function within(path: string, cwd: string): boolean {
  const relative = path.startsWith("/") ? path : `${cwd}/${path}`;
  const components: string[] = [];
  for (const part of relative.split("/")) {
    if (part === "..") components.pop();
    else if (part && part !== ".") components.push(part);
  }
  const normalized = `/${components.join("/")}`;
  return normalized === cwd || normalized.startsWith(`${cwd}/`);
}

export type ShellDecision = "allow" | "approval" | "publish" | "deny";
export function classifyShell(
  command: string,
  cwd: string,
  depth = 0,
): ShellDecision {
  if (depth >= 6) return "approval";
  const { sections, dynamic, incomplete } = words(command);
  let rule: ShellDecision = "allow";
  for (const section of sections) {
    if (section.some((item) => item.split(/[<>/]/).some(isSecretEnvName)))
      return "deny";
    const { program, args, leading } = head(section);
    if (
      program === "gh" &&
      args[0] === "pr" &&
      ["create", "merge"].includes(args[1] ?? "")
    )
      return "publish";
    if (program === "git") {
      const actionIndex = gitActionIndex(args);
      const action = args[actionIndex];
      if (action === "push" || action === "send-pack") return "publish";
      if (
        riskyGit(args, actionIndex, leading) ||
        incomplete ||
        (dynamic &&
          (action === undefined ||
            args.some((arg) => /[$()`]/.test(arg)) ||
            mentionsRisk(args)))
      )
        rule = "approval";
      continue;
    }
    if (outside.has(program) || indirect.has(program)) rule = "approval";
    if (
      ["rm", "rmdir", "unlink"].includes(program) &&
      args.some((path) => !path.startsWith("-") && !within(path, cwd))
    )
      rule = "approval";
    if (shell.test(program)) {
      const option = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
      const nested = option < 0 ? undefined : args[option + 1];
      const action =
        nested === undefined
          ? "approval"
          : classifyShell(nested, cwd, depth + 1);
      if (action === "publish" || action === "deny") return action;
      if (action === "approval") rule = "approval";
      continue;
    }
    if ((dynamic || incomplete) && mentionsRisk(section)) rule = "approval";
  }
  return rule;
}

const knownPrograms = new Set([
  "git",
  "bun",
  "npm",
  "pnpm",
  "yarn",
  "node",
  "python",
  "python3",
  "go",
  "cargo",
  "ls",
  "pwd",
  "cat",
  "echo",
  "printf",
  "mkdir",
  "rm",
  "rmdir",
  "cp",
  "mv",
  "sed",
  "awk",
  "find",
  "rg",
  "grep",
  "test",
  "bash",
  "sh",
  "zsh",
  ...outside,
]);
const packageCommands = new Set([
  "test",
  "run",
  "check",
  "build",
  "lint",
  "install",
  "format",
]);
export function commandSummary(command: string): string {
  const first = words(command).sections[0];
  if (first === undefined) return "Bash";
  const { program, args } = head(first);
  if (!knownPrograms.has(program)) return "Bash";
  const action =
    program === "git"
      ? args[gitActionIndex(args)]
      : ["bun", "npm", "pnpm", "yarn", "go", "cargo"].includes(program)
        ? args[0]
        : undefined;
  if (
    action !== undefined &&
    (program === "git" ? gitCommands : packageCommands).has(action)
  )
    return `${program} ${action}`;
  return program;
}

export function validWorkBranch(branch: string): boolean {
  const workId = branch.split("/")[1];
  return (
    WorkIdSchema.safeParse(workId).success &&
    branch === `cyclades/${workId}/work`
  );
}
