import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkIdSchema } from "@cyclades/contract";
import { z } from "zod";
import type { SessionSettings } from "../../../control/ports";
import { launchArgs } from "./session";

function filesystem(flags: string[]) {
  const rule = flags.find((arg) =>
    arg.startsWith("permissions.cyclades.filesystem="),
  );
  return z
    .object({
      permissions: z.object({
        cyclades: z.object({ filesystem: z.record(z.string(), z.string()) }),
      }),
    })
    .parse(Bun.TOML.parse(rule ?? "")).permissions.cyclades.filesystem;
}

test("Linux Codex exposes explicit roots and leaves the proxy CA to Codex", () => {
  const root = mkdtempSync(join(tmpdir(), "cyclades-codex-permissions-"));
  try {
    const path = (file: string) => join(root, file);
    for (const directory of ["work", "codex", "home"])
      mkdirSync(path(directory));
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    const settings: SessionSettings = {
      workId,
      machine: "fixture",
      trusted: false,
      worktree: {
        path: path("work"),
        cacheDir: path("repo/.git/worktrees/work/cache"),
        branch: `cyclades/${workId}/work`,
        base: "fixture",
        gitCommonDir: path("repo/.git"),
        gitMetadata: [path("work/.git"), path("repo/.git/config")],
        gitWritable: [path("repo/.git/worktrees/work")],
        tracked: [],
      },
      environment: { HOME: path("home") },
      configDir: path("codex"),
      allowedDomains: ["registry.npmjs.org"],
      readablePaths: [path("tools")],
      deniedPaths: [
        path("codex"),
        path("motu"),
        path("work/.env"),
        path("home/.ssh"),
      ],
    };
    const flags = launchArgs(settings, "linux");
    expect(flags).not.toContain('permissions.cyclades.extends=":workspace"');
    expect(filesystem(flags)).toEqual({
      ":minimal": "read",
      [path("work")]: "write",
      [path("repo/.git/refs")]: "read",
      [path("repo/.git/logs")]: "read",
      [path("repo/.git/packed-refs")]: "read",
      [path("repo/.git/shallow")]: "read",
      [path("repo/.git/worktrees/work")]: "write",
      [path("repo/.git/config")]: "read",
      [path("work/.git")]: "read",
      [path("tools")]: "read",
      [path("codex/auth.json")]: "deny",
      [path("home/.codex")]: "deny",
      [path("home/.ssh")]: "deny",
      [path("motu")]: "deny",
      [path("work/.env")]: "deny",
    });
    expect(flags).toContain(
      'permissions.cyclades.network={enabled=true,mode="limited",domains={"registry.npmjs.org"="allow"},allow_local_binding=false,allow_upstream_proxy=false}',
    );
    const macFlags = launchArgs(settings, "darwin");
    expect(macFlags).toContain('permissions.cyclades.extends=":workspace"');
    expect(filesystem(macFlags)[path("codex")]).toBe("deny");
    const systemHome = "/etc/cyclades-codex";
    expect(
      filesystem(launchArgs({ ...settings, configDir: systemHome }, "linux"))[
        systemHome
      ],
    ).toBe("deny");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
