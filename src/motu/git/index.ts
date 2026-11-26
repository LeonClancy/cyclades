const branchPattern = /^cyclades\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isWorkBranch(branch: string): boolean {
  return branchPattern.test(branch) && !branch.includes("\n");
}

export function workBranch(workId: string): string {
  const branch = `cyclades/${workId}`;
  if (!isWorkBranch(branch)) throw new Error("無效的工作 branch");
  return branch;
}

export async function git(repoPath: string, args: string[], env?: Record<string, string | undefined>): Promise<string> {
  const process = Bun.spawn(["git", "-C", repoPath, ...args], { stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `git 結束碼 ${code}`);
  return stdout.trim();
}

async function optionalFile(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile() || await realpath(path) !== path) throw new Error(`不安全的 Git 路徑 ${path}`);
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function workBranchCommit(repoPath: string, workId: string): Promise<string> {
  const ref = `refs/heads/${workBranch(workId)}`;
  const gitDir = join(await realpath(repoPath), ".git");
  if (await realpath(gitDir) !== gitDir || !(await lstat(gitDir)).isDirectory()) throw new Error("需要 repo 內獨立的 .git 目錄");
  const loose = await optionalFile(join(gitDir, ref));
  const packed = loose === undefined ? await optionalFile(join(gitDir, "packed-refs")) : undefined;
  const oid = loose?.trim() ?? packed?.split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
  if (!oid || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(oid)) throw new Error("找不到有效的工作 branch commit");
  return oid;
}

export async function pushWorkBranch(repoPath: string, workId: string, remote: string, environment = process.env): Promise<void> {
  const ref = `refs/heads/${workBranch(workId)}`;
  if (/[\x00-\x1f\x7f]/.test(remote) || !(isAbsolute(remote) || /^https:\/\/|^ssh:\/\//.test(remote))) {
    throw new Error("push remote 必須是 motu 指定的絕對路徑、HTTPS 或 SSH URL");
  }
  const oid = await workBranchCommit(repoPath, workId);
  const objects = join(await realpath(repoPath), ".git", "objects");
  if (/[\r\n]/.test(objects) || await realpath(objects) !== objects || !(await lstat(objects)).isDirectory()) {
    throw new Error("不安全的 Git objects 路徑");
  }
  for (const file of ["alternates", "http-alternates"]) {
    if (await optionalFile(join(objects, "info", file)) !== undefined) throw new Error("push 不支援共用 Git object store");
  }

  // Run Git with an empty config stack and borrow only the source object store.
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: isAbsolute(remote) ? "file" : remote.startsWith("https:") ? "https" : "ssh",
    GIT_TERMINAL_PROMPT: "0",
  });
  const temporary = await mkdtemp(join(tmpdir(), "cyclades-push-"));
  try {
    await git(temporary, ["init", "--quiet", "--bare", "--template=", `--object-format=${oid.length === 64 ? "sha256" : "sha1"}`], env);
    await Bun.write(join(temporary, "objects", "info", "alternates"), `${objects}\n`);
    await git(temporary, [
      "-c", "core.hooksPath=/dev/null", "-c", "core.sshCommand=ssh", "-c", "credential.helper=",
      "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never",
      "push", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "--", remote, `${oid}:${ref}`,
    ], env);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

