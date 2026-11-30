import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type DiffStat,
  type ExecMergeParams,
  type MergeResult,
  OidSchema,
  type WorkId,
  WorkIdSchema,
} from "@cyclades/contract";
import { z } from "zod";
import type {
  GitFailure,
  GitRemote,
  mergeFailure,
  RefreshBaseResult,
  Repo,
  Worktree,
} from "../control/ports";

const OutputPath = z.string().startsWith("/");
const ObjectFormat = z.enum(["sha1", "sha256"]);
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
  "submodule.recurse=false",
];
const gitEnvironment = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_ALLOW_PROTOCOL: "file",
  LC_ALL: "C",
};

type RemoteEnvironment = (
  remote: GitRemote,
) =>
  | { GIT_ALLOW_PROTOCOL: "ssh"; GIT_SSH_COMMAND: string }
  | { GIT_ALLOW_PROTOCOL: "file" };

type RemoteGit = {
  environment: RemoteEnvironment;
  parseShortstat(output: string): DiffStat | undefined;
};

function baseRef(remote: GitRemote) {
  return `refs/cyclades/base/${remote.baseBranch}`;
}

async function runGit(
  cwd: string,
  args: string[],
  signal: AbortSignal,
  remote?: ReturnType<RemoteEnvironment>,
) {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(remote === undefined ? 30_000 : 120_000),
  ]);
  const processGroup = remote !== undefined && process.platform !== "win32";
  deadline.throwIfAborted();
  await using child = Bun.spawn([...safeGit, ...args], {
    cwd,
    env: { ...gitEnvironment, ...remote },
    ...(processGroup ? {} : { signal: deadline }),
    detached: processGroup,
    stdin: "ignore",
    stdout: "pipe",
    stderr: remote === undefined ? "ignore" : "pipe",
  });
  function abortGroup() {
    try {
      // SSH can keep Git's pipes open after Git itself exits.
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ESRCH")
      )
        console.error("motu: could not stop Git process group");
    }
  }
  if (processGroup)
    deadline.addEventListener("abort", abortGroup, { once: true });
  try {
    const [code, output, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, output, stderr };
  } finally {
    if (processGroup) deadline.removeEventListener("abort", abortGroup);
  }
}

async function git(cwd: string, args: string[], signal: AbortSignal) {
  const { code, output } = await runGit(cwd, args, signal);
  if (code !== 0) throw new Error("Git operation failed.");
  return output;
}

export async function gitHead(path: string, signal: AbortSignal) {
  return OidSchema.parse(
    (
      await git(path, ["rev-parse", "--verify", "HEAD^{commit}"], signal)
    ).trim(),
  );
}

export async function deploymentGit(
  path: string,
  from: string,
  to: string,
  signal: AbortSignal,
) {
  const output = await git(
    path,
    [
      "log",
      "--no-notes",
      "--no-show-signature",
      "--no-color",
      "--format=%s",
      "--max-count=20",
      `${from}..${to}`,
      "--",
    ],
    signal,
  );
  return output.trimEnd() === "" ? [] : output.trimEnd().split("\n");
}

async function temporaryGit(dataDir: string, operation: string) {
  const path = await mkdtemp(join(dataDir, operation));
  return {
    path,
    [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }),
  };
}

function initBare(path: string, objectFormat: string, signal: AbortSignal) {
  return git(
    path,
    ["init", "--bare", "--template=", `--object-format=${objectFormat}`],
    signal,
  );
}

const refreshing = new Map<string, Promise<RefreshBaseResult>>();

export async function refreshBase(
  dataDir: string,
  environment: RemoteEnvironment,
  repo: Repo,
  signal: AbortSignal,
  onFailure?: GitFailure,
): Promise<RefreshBaseResult> {
  const root = await realpath(repo.path);
  const remote = repo.remote;
  if (remote === undefined) {
    return { ok: true, base: await gitHead(root, signal) };
  }
  const ref = baseRef(remote);
  const previous = refreshing.get(root);
  // Serialize refreshes so a slow fetch cannot replace a newer base.
  const task = (async (): Promise<RefreshBaseResult> => {
    await previous?.catch(() => undefined);
    if (signal.aborted) return { ok: false, reason: "network" };
    await using receiver = await temporaryGit(dataDir, "base-");
    const format = ObjectFormat.parse(
      (await git(root, ["rev-parse", "--show-object-format"], signal)).trim(),
    );
    await initBare(receiver.path, format, signal);
    // Keep the repository's own Git configuration out of the SSH process.
    const result = await runGit(
      receiver.path,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        remote.url,
        `refs/heads/${remote.baseBranch}:${ref}`,
      ],
      signal,
      environment(remote),
    );
    if (result.code !== 0) {
      await onFailure?.(result.stderr.trim() || "Git fetch did not complete.");
      const rejected =
        /couldn't find remote ref|permission denied|host key verification failed|repository not found|\[rejected\]/i.test(
          result.stderr,
        );
      return { ok: false, reason: rejected ? "rejected" : "network" };
    }
    await git(
      root,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--",
        receiver.path,
        `+${ref}:${ref}`,
      ],
      signal,
    );
    const base = OidSchema.parse(
      (
        await git(root, ["rev-parse", "--verify", `${ref}^{commit}`], signal)
      ).trim(),
    );
    return { ok: true, base };
  })();
  refreshing.set(root, task);
  try {
    return await task;
  } finally {
    if (refreshing.get(root) === task) refreshing.delete(root);
  }
}

export async function fastForwardBase(
  dataDir: string,
  environment: RemoteEnvironment,
  checkMerge: typeof mergeFailure,
  repo: Repo,
  { branch, commit }: Pick<ExecMergeParams, "branch" | "commit">,
  signal: AbortSignal,
  onFailure?: GitFailure,
): Promise<MergeResult> {
  const remote = repo.remote;
  if (remote === undefined) return "notConfigured";
  await using checkout = await temporaryGit(dataDir, "merge-");
  await initBare(
    checkout.path,
    commit.length === 40 ? "sha1" : "sha256",
    signal,
  );
  const base = `refs/heads/${remote.baseBranch}`;
  const work = `refs/heads/${branch}`;
  const remoteEnv = environment(remote);
  const fetch = await runGit(
    checkout.path,
    [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      remote.url,
      `${base}:refs/cyclades/base`,
      `${work}:refs/cyclades/work`,
    ],
    signal,
    remoteEnv,
  );
  if (fetch.code !== 0) {
    await onFailure?.(fetch.stderr.trim() || "Git fetch did not complete.");
    return fetch.stderr.includes(`couldn't find remote ref ${work}`)
      ? "commitMismatch"
      : "pushFailed";
  }
  const tip = OidSchema.parse(
    (
      await git(
        checkout.path,
        ["rev-parse", "--verify", "refs/cyclades/work"],
        signal,
      )
    ).trim(),
  );
  const ancestry =
    tip === commit
      ? await runGit(
          checkout.path,
          ["merge-base", "--is-ancestor", "refs/cyclades/base", commit],
          signal,
        )
      : undefined;
  const failure = checkMerge(tip, commit, ancestry?.code);
  if (failure !== undefined) return failure;

  const push = await runGit(
    checkout.path,
    ["push", "--", remote.url, `${commit}:${base}`],
    signal,
    remoteEnv,
  );
  if (push.code === 0) return "merged";
  await onFailure?.(push.stderr.trim() || "Git push did not complete.");
  return /\[(?:rejected|remote rejected)\].*\((?:non-fast-forward|fetch first)\)/.test(
    push.stderr,
  )
    ? "notFastForward"
    : "pushFailed";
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
  const branch = `cyclades/${workId}/work`;
  const root = await realpath(repo.path);
  const refName = repo.remote === undefined ? undefined : baseRef(repo.remote);
  const base = OidSchema.parse(
    (
      await git(
        root,
        ["rev-parse", "--verify", `${refName ?? "HEAD"}^{commit}`],
        signal,
      )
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
    ...(refName === undefined
      ? []
      : [
          join(common, "refs", "cyclades", "base"),
          join(common, "packed-refs"),
        ]),
  ];
  const tracked = z
    .array(z.string())
    .parse(
      (await git(path, ["ls-files", "-z"], signal)).split("\0").filter(Boolean),
    );
  const branchDirectory = join("refs", "heads", "cyclades", workId);
  const gitWritable = [
    workGit,
    join(common, "objects"),
    join(common, branchDirectory),
    join(common, "logs", branchDirectory),
  ];
  // The linked gitdir is already writable for this work and is outside the checkout.
  const cacheDir = join(workGit, "cyclades-cache");
  // Bubblewrap needs the parent of the protected objects/info mount to exist.
  await Promise.all(
    [...gitWritable, join(workGit, "objects", "info")].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  await mkdir(cacheDir, { mode: 0o700 });
  return {
    path,
    cacheDir,
    branch,
    base,
    gitCommonDir: common,
    gitMetadata,
    gitWritable,
    tracked,
    ...(refName === undefined ? {} : { baseRef: refName }),
  };
}

export async function pushWorktree(
  dataDir: string,
  remoteGit: RemoteGit,
  repo: Repo,
  worktree: Worktree,
  signal: AbortSignal,
  onFailure?: GitFailure,
) {
  const { path, branch: localBranch, base, baseRef } = worktree;
  const workId = WorkIdSchema.safeParse(localBranch.split("/")[1]);
  if (!workId.success || localBranch !== `cyclades/${workId.data}/work`)
    throw new Error("Invalid work branch.");
  const branch = `cyclades/${workId.data}`;
  const localRef = `refs/heads/${localBranch}`;
  const remoteRef = `refs/heads/${branch}`;
  const remote = repo.remote;
  if (remote !== undefined) {
    if (baseRef === undefined)
      throw new Error("Worktree is missing its base ref.");
    await using sender = await temporaryGit(dataDir, "push-");
    const format = ObjectFormat.parse(
      (await git(path, ["rev-parse", "--show-object-format"], signal)).trim(),
    );
    await initBare(sender.path, format, signal);
    await git(
      sender.path,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        path,
        `${localRef}:${remoteRef}`,
        `${baseRef}:${baseRef}`,
      ],
      signal,
    );
    const commit = OidSchema.parse(
      (
        await git(
          sender.path,
          ["rev-parse", "--verify", `${remoteRef}^{commit}`],
          signal,
        )
      ).trim(),
    );
    if (commit === base) return { branch };
    const shortstat = await git(
      sender.path,
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--shortstat",
        baseRef,
        commit,
        "--",
      ],
      signal,
    );
    const diffStat = remoteGit.parseShortstat(shortstat);
    if (diffStat === undefined)
      throw new Error("Git diff statistics are invalid.");
    const result = await runGit(
      sender.path,
      ["push", "--", remote.url, `+${commit}:${remoteRef}`],
      signal,
      remoteGit.environment(remote),
    );
    if (result.code !== 0) {
      await onFailure?.(result.stderr.trim() || "Git push did not complete.");
      throw new Error("Git operation failed.");
    }
    return { branch, commit, diffStat };
  }
  const commit = OidSchema.parse(
    (await git(path, ["rev-parse", "--verify", localRef], signal)).trim(),
  );
  if (commit === base) return { branch };
  if (repo.pushDestination === undefined)
    throw new Error("Push destination is missing.");
  const destination = await realpath(repo.pushDestination);
  const bare = await git(
    destination,
    ["rev-parse", "--is-bare-repository"],
    signal,
  );
  if (bare.trim() !== "true")
    throw new Error("Push destination must be a bare repository.");
  await using sender = await temporaryGit(dataDir, "push-");
  await git(sender.path, ["init", "--bare", "--template="], signal);
  await git(
    sender.path,
    [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      path,
      `${localRef}:${remoteRef}`,
    ],
    signal,
  );
  await git(
    sender.path,
    ["push", "--", destination, `${remoteRef}:${remoteRef}`],
    signal,
  );
  return { branch, commit };
}
