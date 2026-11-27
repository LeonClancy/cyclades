import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { WorkId } from "@cyclades/contract";
import { z } from "zod";
import type { Repo, Worktree } from "../control/ports";

const OidSchema = z.string().regex(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/);
const OutputPath = z.string().startsWith("/");
const safeGit = [
  "git",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "credential.helper=",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "protocol.file.allow=always",
  "-c",
  "submodule.recurse=false",
];
const gitEnvironment = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_ALLOW_PROTOCOL: "file",
};

async function git(cwd: string, args: string[], signal: AbortSignal) {
  const child = Bun.spawn([...safeGit, ...args], {
    cwd,
    env: gitEnvironment,
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [code, output] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  if (code !== 0) throw new Error("Git operation failed.");
  return output;
}

export async function prepareWorktree(
  dataDir: string,
  repo: Repo,
  workId: WorkId,
  signal: AbortSignal,
): Promise<Worktree> {
  const directory = join(dataDir, "worktrees");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(await realpath(directory), workId);
  const branch = `cyclades/${workId}`;
  const root = await realpath(repo.path);
  const base = OidSchema.parse(
    (
      await git(root, ["rev-parse", "--verify", "HEAD^{commit}"], signal)
    ).trim(),
  );
  await git(root, ["worktree", "add", "-b", branch, "--", path, base], signal);
  const common = OutputPath.parse(
    (
      await git(
        path,
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        signal,
      )
    ).trim(),
  );
  const workGit = OutputPath.parse(
    (await git(path, ["rev-parse", "--absolute-git-dir"], signal)).trim(),
  );
  const protectedFiles = [
    "config",
    "config.worktree",
    "hooks",
    "info",
    "objects/info",
  ];
  const gitMetadata = [
    join(path, ".git"),
    ...[common, workGit].flatMap((directory) =>
      protectedFiles.map((file) => join(directory, file)),
    ),
  ];
  const tracked = z
    .array(z.string())
    .parse(
      (await git(path, ["ls-files", "-z"], signal)).split("\0").filter(Boolean),
    );
  const ref = join(common, "refs", "heads", branch);
  const gitWritable = [
    workGit,
    join(common, "objects"),
    ref,
    `${ref}.lock`,
    join(common, "logs", "refs", "heads", branch),
  ];
  return { path, branch, base, gitMetadata, gitWritable, tracked };
}

export async function pushWorktree(
  dataDir: string,
  repo: Repo,
  worktree: Worktree,
  signal: AbortSignal,
) {
  const { path, branch, base } = worktree;
  const ref = `refs/heads/${branch}`;
  const commit = OidSchema.parse(
    (await git(path, ["rev-parse", "--verify", ref], signal)).trim(),
  );
  if (commit === base) return { branch };
  const destination = await realpath(repo.pushDestination);
  const bare = await git(
    destination,
    ["rev-parse", "--is-bare-repository"],
    signal,
  );
  if (bare.trim() !== "true")
    throw new Error("Push destination must be a bare repository.");
  const sender = await mkdtemp(join(dataDir, "push-"));
  try {
    await git(sender, ["init", "--bare", "--template="], signal);
    await git(
      sender,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        path,
        `${ref}:${ref}`,
      ],
      signal,
    );
    await git(sender, ["push", "--", destination, `${ref}:${ref}`], signal);
    return { branch, commit };
  } finally {
    await rm(sender, { recursive: true, force: true });
  }
}
