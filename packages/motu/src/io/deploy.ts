import { constants } from "node:fs";
import { mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DeploymentIdSchema,
  DeploymentResultSchema,
  ExecDeployParamsSchema,
  OidSchema,
} from "@cyclades/contract";
import { z } from "zod";
import type { MotuPorts } from "../control/ports";
import { deploymentGit, gitHead } from "./git";

const ResultFileSchema = z.strictObject({
  deploymentId: DeploymentIdSchema.nullable(),
  status: DeploymentResultSchema,
  step: z.string().min(1).nullable(),
  from: OidSchema.nullable(),
  to: OidSchema.nullable(),
});

async function atomicWrite(directory: string, name: string, text: string) {
  const staging = await mkdtemp(join(directory, ".motu-"));
  try {
    const temporary = join(staging, name);
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await rename(temporary, join(directory, name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function readFile(path: string) {
  try {
    await using file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > 16_384n)
      throw new Error("Invalid deployment state file.");
    return {
      text: await file.readFile("utf8"),
      key: `${stat.ino}:${stat.mtimeNs}`,
    };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

async function runUnit(
  args: string[],
  signal: AbortSignal,
): ReturnType<MotuPorts["requestDeploy"]> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  deadline.throwIfAborted();
  await using child = Bun.spawn(args, {
    env: { PATH: "/usr/bin:/bin" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    signal: deadline,
  });
  if ((await child.exited) === 0) return "queued";
  // systemd may have accepted the start job before the caller timed out.
  return deadline.aborted ? "unknown" : "rejected";
}

export function deploymentIO(
  execute = runUnit,
): Pick<
  MotuPorts,
  "readLive" | "requestDeploy" | "readDeployResult" | "markDeployReported"
> {
  return {
    async readLive(repo, to, signal) {
      const from = await gitHead(repo.deploy.livePath, signal);
      const titles = await deploymentGit(repo.path, from, to, signal);
      return { from, titles };
    },
    async requestDeploy(config, { deploymentId, commit }, signal) {
      signal.throwIfAborted();
      const request = ExecDeployParamsSchema.pick({
        deploymentId: true,
        commit: true,
      }).parse({ deploymentId, commit });
      await atomicWrite(
        config.stateDir,
        "request.json",
        JSON.stringify(request),
      );
      signal.throwIfAborted();
      return execute(
        ["sudo", "-n", "systemctl", "start", "--no-block", config.unit],
        signal,
      );
    },
    async readDeployResult(directory) {
      const file = await readFile(join(directory, "result.json"));
      if (file === undefined) return undefined;
      const decoded: unknown = JSON.parse(file.text);
      const { deploymentId, status, step } = ResultFileSchema.parse(decoded);
      const key = deploymentId ?? file.key;
      if ((await readFile(join(directory, "reported")))?.text === key)
        return undefined;
      return { deploymentId, status, step, key };
    },
    markDeployReported(directory, key) {
      // The directory is sticky on the VM and result.json is root-owned.
      return atomicWrite(directory, "reported", key);
    },
  };
}
