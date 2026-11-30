import { expect, test } from "bun:test";
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentIdSchema } from "@cyclades/contract";
import { deploymentIO } from "./deploy";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "cyclades-deploy-io-"));
  return {
    directory,
    [Symbol.asyncDispose]: () =>
      rm(directory, { recursive: true, force: true }),
  };
}

test("request is in place before the oneshot starts and only contains the pinned commit and deployment ID", async () => {
  await using temp = await fixture();
  const { directory } = temp;
  const deploymentId = DeploymentIdSchema.parse(crypto.randomUUID());
  const commit = "a".repeat(64);
  const signal = new AbortController().signal;
  let calls = 0;
  const io = deploymentIO(async (args, receivedSignal) => {
    calls++;
    expect(args).toEqual([
      "sudo",
      "-n",
      "systemctl",
      "start",
      "--no-block",
      "cyclades-deploy.service",
    ]);
    expect(receivedSignal).toBe(signal);
    expect(await Bun.file(join(directory, "request.json")).json()).toEqual({
      deploymentId,
      commit,
    });
    expect(await readdir(directory)).toEqual(["request.json"]);
    return "queued";
  });
  const config = {
    livePath: directory,
    stateDir: directory,
    unit: "cyclades-deploy.service",
  };
  await expect(
    io.requestDeploy(config, { deploymentId, repo: "demo", commit }, signal),
  ).resolves.toBe("queued");
  await expect(
    io.requestDeploy(
      config,
      { deploymentId, repo: "demo", commit: "HEAD" },
      signal,
    ),
  ).rejects.toThrow();
  expect(calls).toBe(1);
});

test("result parsing and an atomic marker survive motu restart without hiding newer outcomes", async () => {
  await using temp = await fixture();
  const { directory } = temp;
  const io = deploymentIO();
  const path = join(directory, "result.json");
  const deploymentId = DeploymentIdSchema.parse(crypto.randomUUID());
  const record = {
    deploymentId,
    status: "rolledBack",
    step: "health-check",
    from: "a".repeat(40),
    to: "b".repeat(40),
  };
  expect(await io.readDeployResult(directory)).toBeUndefined();
  await writeFile(path, JSON.stringify({ ...record, status: "unknown" }));
  await expect(io.readDeployResult(directory)).rejects.toThrow();
  await writeFile(path, JSON.stringify(record));
  const result = await io.readDeployResult(directory);
  if (result === undefined) throw new Error("Expected deployment result.");
  expect(result).toEqual({
    deploymentId,
    status: "rolledBack",
    step: "health-check",
    key: deploymentId,
  });
  await io.markDeployReported(directory, result.key);
  expect(await deploymentIO().readDeployResult(directory)).toBeUndefined();
  expect(await Bun.file(path).json()).toEqual(record);

  const invalid = {
    deploymentId: null,
    status: "failed",
    step: "validate-request",
    from: null,
    to: null,
  };
  const staging = join(directory, "new-result.json");
  await writeFile(staging, JSON.stringify(invalid));
  await rename(staging, path);
  const next = await io.readDeployResult(directory);
  if (next === undefined) throw new Error("Expected a new result.");
  expect(next).toMatchObject({
    deploymentId: null,
    status: "failed",
    step: "validate-request",
  });
  await io.markDeployReported(directory, next.key);
  expect(await deploymentIO().readDeployResult(directory)).toBeUndefined();
  await writeFile(staging, JSON.stringify(invalid));
  await rename(staging, path);
  expect(await io.readDeployResult(directory)).toMatchObject({
    deploymentId: null,
  });
});
