import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { Action } from "../../../contract";

type ToolPolicy = { kind: "automatic" | "deny" } | { kind: "approval"; action: Action; reason?: string };

export function toolInput(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// shortcut: approve complex shell syntax as a whole, use a shell AST if more commands need auto-approval.
const simpleWords = /^[\w./:=@%+, -]+$/;
const safeGitRead = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "branch"]);
const safeShell = new Set(["pwd", "ls", "cat", "head", "tail", "wc", "find", "grep", "rg", "printenv", "env"]);
const remoteWriters = new Set(["scp", "sftp", "rsync", "ssh", "docker", "kubectl", "aws", "gcloud", "az"]);
const gitPush = /(?:^|[\s;|&()])["']?(?:[\w./-]*\/)?git["']?[ \t]+(?:[^\n;|&()]*?[ \t]+)?["']?(?:push|send-pack)["']?(?=$|[\s;|&()])/;

export function toolPolicy(name: string, value: unknown, cwd: string): ToolPolicy {
  if (name !== "Bash" && name !== "PowerShell") return { kind: "automatic" };
  const input = toolInput(value);
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command || input.dangerouslyDisableSandbox === true) return { kind: "deny" };
  if (/(?:^|[\s/'"=<>])\.env(?:\.[^\s/'";|&<>]*)?(?=$|[\s/'";|&<>])/.test(command)) return { kind: "deny" };

  const words = command.split(/\s+/);
  const executable = basename(words[0]);
  const reason = typeof input.description === "string" ? input.description : undefined;
  // Claude also applies Bash(git push *) as a native per-command deny rule.
  if (gitPush.test(command) || executable === "git-send-pack") {
    return { kind: "deny" };
  }

  const remoteWrite = executable === "gh" || remoteWriters.has(executable)
    || (executable === "npm" && words[1] === "publish")
    || (executable === "curl" && /(?:--data|--upload|-X|--request|-d|-T|-F)/.test(command));
  if (remoteWrite) {
    const endpoint = words.find((word) => /^https?:\/\//.test(word));
    let domain: string | undefined;
    try {
      if (endpoint) domain = new URL(endpoint).hostname;
    } catch {
      // The exact command is still shown to the approver.
    }
    return { kind: "approval", action: { kind: "remoteWrite", command, domain }, reason };
  }

  if (name === "Bash" && simpleWords.test(command) && !words[0].includes("/")) {
    if (executable === "rm") {
      const paths = words.slice(1).filter((word) => !word.startsWith("-"));
      const outside = paths.find((path) => {
        const fromWork = relative(cwd, resolve(cwd, path));
        return fromWork === "" || fromWork === ".." || fromWork.startsWith(`..${sep}`) || isAbsolute(fromWork);
      });
      if (outside) return { kind: "approval", action: { kind: "externalDelete", command, path: outside }, reason };
      if (paths.length && !words.some((word) => word.startsWith("--") && word !== "--")) return { kind: "automatic" };
    }
    if (safeShell.has(executable) && !words.slice(1).some((word) => word.startsWith("-") || word.includes("="))) {
      // env may launch another program. Only the argument-free probe is automatic.
      if (executable !== "env" || words.length === 1) return { kind: "automatic" };
    }
    if (executable === "git" && (safeGitRead.has(words[1]) || words[1] === "add")
      && !words.slice(2).some((word) => word.startsWith("-") && !["--", "--short", "--stat", "--cached", "--oneline"].includes(word))) {
      return { kind: "automatic" };
    }
  }
  if (name === "Bash" && /^git commit -m (?:'[^'\r\n]*'|"[^"`$\\\r\n]*")$/.test(command)) {
    return { kind: "automatic" };
  }
  return { kind: "approval", action: { kind: "shell", command }, reason };
}

export function toolSummary(value: unknown): string {
  const input = toolInput(value);
  const target = input.command ?? input.file_path ?? input.path ?? input.pattern;
  return typeof target === "string" ? target.slice(0, 200) : Object.keys(input).join(", ").slice(0, 200);
}
