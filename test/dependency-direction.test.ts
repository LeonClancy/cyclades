import { expect, test } from "bun:test";
import { isBuiltin } from "node:module";
import { dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";

const transpiler = new Bun.Transpiler({ loader: "tsx" });
const contract = "@cyclades/contract";
const client = "@cyclades/delos/client";
const providerDependencies: ReadonlyMap<string, string> = new Map([
  ["@anthropic-ai/claude-agent-sdk", "claude"],
  ["@anthropic-ai/sdk", "claude"],
  ["@openai/codex", "codex"],
  ["@openai/codex-sdk", "codex"],
  ["openai", "codex"],
  ["@agentclientprotocol/sdk", "gemini"],
  ["@google/genai", "gemini"],
  ["@google/generative-ai", "gemini"],
]);

function imports(source: string): Map<string, "runtime" | "type"> {
  const imports = new Map<string, "runtime" | "type">();
  // Bun's scanner omits type-only imports. Read their literal specifiers separately.
  for (const match of source.matchAll(
    /\b(?:(?:import|export)\s+(?:type\s+[^;"']*?|\{\s*type\s+[^}]*\})\s+from\s+|import\s*\(\s*)["']([^"']+)["']/g,
  )) {
    const specifier = match[1];
    if (specifier !== undefined) imports.set(specifier, "type");
  }
  for (const { path } of transpiler.scanImports(
    source.replace(/^#![^\n]*\n/, ""),
  ))
    imports.set(path, "runtime");
  return imports;
}

const layerTargets: ReadonlyMap<string, readonly string[]> = new Map([
  ["io", ["io", "control"]],
  ["control", ["control", "logic", "store"]],
  ["logic", ["logic"]],
  ["store", ["store"]],
  ["main.ts", ["io", "control", "logic", "store"]],
]);

function violation(
  source: string,
  target: string,
  kind: "runtime" | "type",
): string | undefined {
  const [group, name, , layer] = source.split("/");
  if (target === "bun:test" && source.endsWith(".test.ts")) return undefined;
  if (target.startsWith(".") || target.startsWith("/")) {
    const resolved = posix.resolve("/", dirname(source), target).slice(1);
    const [targetGroup, targetName, src, targetLayer] = resolved.split("/");
    if (targetGroup !== group || targetName !== name || src !== "src") {
      return "Cross-package imports must use a public export.";
    }
    if (
      targetLayer === undefined ||
      !layerTargets.get(layer ?? "")?.includes(targetLayer)
    ) {
      return "Import crosses a layer boundary.";
    }
    const targetAdapter = /^packages\/motu\/src\/io\/adapters\/([^/]+)\//.exec(
      resolved,
    )?.[1];
    if (
      targetAdapter !== undefined &&
      source !== "packages/motu/src/main.ts" &&
      !source.startsWith(`packages/motu/src/io/adapters/${targetAdapter}/`)
    ) {
      return "Only motu main can assemble provider adapters.";
    }
    return undefined;
  }

  const dependency = target
    .split("/")
    .slice(0, target.startsWith("@") ? 2 : 1)
    .join("/");
  const provider = providerDependencies.get(dependency);
  if (provider !== undefined) {
    if (!source.startsWith(`packages/motu/src/io/adapters/${provider}/`)) {
      return "Agent SDK imports belong in their motu provider adapter.";
    }
    return undefined;
  }
  if (
    dependency === "drizzle-orm" ||
    dependency === "drizzle-kit" ||
    target === "bun:sqlite"
  ) {
    return ((group === "packages" && name === "delos") ||
      (group === "apps" && name === "telegram")) &&
      layer === "store"
      ? undefined
      : "SQLite and Drizzle imports belong in the delos or Telegram store.";
  }
  if (group === "apps" && name === "web") {
    if (layer === "logic")
      return target === contract || target === "zod"
        ? undefined
        : "Web Admin logic must be pure.";
    if (layer === "control")
      return target === contract ||
        target === "node:crypto" ||
        (target === client && kind === "type")
        ? undefined
        : "Web Admin control uses the injected client and cannot import IO dependencies.";
    return target === client ||
      target === contract ||
      target === "zod" ||
      isBuiltin(target)
      ? undefined
      : "Web Admin only uses the delos client, contract, zod and platform dependencies.";
  }
  if (target.startsWith("@cyclades/")) {
    if (group === "apps") {
      return target === client ||
        (target === contract && (name === "telegram" || kind === "type"))
        ? undefined
        : "Apps can import the delos client and contract types.";
    }
    return (name === "delos" || name === "motu") && target === contract
      ? undefined
      : "Packages can only import the public contract.";
  }
  if (name === "contract")
    return target === "zod" ? undefined : "Contract only depends on zod.";
  if (layer === "logic") return "Logic must be pure.";
  if (layer === "control") return "Control cannot import IO dependencies.";
  const builtin =
    target === "bun" || target.startsWith("node:") || target.startsWith("bun:");
  if (group === "apps" && name === "telegram" && target !== "zod" && !builtin) {
    return "Telegram only uses the delos client, contract, zod, Drizzle and platform dependencies.";
  }
  if (
    name === "delos" &&
    group === "packages" &&
    target !== "zod" &&
    !builtin
  ) {
    return "Delos only uses contract, zod, Drizzle and platform dependencies.";
  }
  return undefined;
}

test("workspace imports follow package and layer directions", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const glob = new Bun.Glob(
    "{packages,apps}/*/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  );
  const violations: string[] = [];
  for await (const source of glob.scan({ cwd: root })) {
    const code = await Bun.file(posix.join(root, source)).text();
    if (
      source.startsWith("apps/telegram/src/") &&
      source !== "apps/telegram/src/io/bot-api.ts" &&
      !source.endsWith(".test.ts") &&
      /\bfetch\s*\(/.test(code)
    ) {
      violations.push(
        `${source} → Telegram fetch calls belong in io/bot-api.ts.`,
      );
    }
    for (const [target, kind] of imports(code)) {
      const reason = violation(source, target, kind);
      if (reason !== undefined)
        violations.push(`${source} → ${target}: ${reason}`);
    }
  }
  expect(violations).toEqual([]);
});

test("direction rules cover app imports, aliases, provider adapters and type imports", () => {
  const sdk = "@anthropic-ai/claude-agent-sdk";
  const examples = [
    ["apps/cli/src/io/main.ts", "@cyclades/delos/client", true],
    ["apps/telegram/src/io/main.ts", "@cyclades/delos/server", false],
    ["apps/telegram/src/io/main.ts", client, true],
    ["apps/telegram/src/io/main.ts", contract, true],
    ["apps/telegram/src/io/main.ts", "@cyclades/motu", false],
    ["apps/telegram/src/io/main.ts", "drizzle-orm", false],
    ["apps/telegram/src/store/store.ts", "drizzle-orm/bun-sqlite", true],
    ["apps/telegram/src/io/main.ts", "telegraf", false],
    ["apps/web/src/main.ts", client, true],
    ["apps/web/src/io/http.ts", contract, true],
    ["apps/web/src/io/http.ts", "@cyclades/delos/server", false],
    ["apps/web/src/io/http.ts", "@cyclades/motu", false],
    ["apps/web/src/io/http.ts", "drizzle-orm", false],
    ["apps/web/src/io/http.ts", "bun:sqlite", false],
    ["apps/web/src/io/http.ts", sdk, false],
    ["apps/web/src/io/http.ts", "node:unknown", false],
    ["apps/web/src/io/config.ts", "node:fs/promises", true],
    ["apps/web/src/logic/auth.ts", "node:fs", false],
    ["apps/web/src/logic/auth.ts", client, false],
    ["apps/web/src/control/web.ts", "node:crypto", true],
    ["apps/web/src/control/web.ts", "../io/http", false],
    [
      "apps/web/src/io/http.ts",
      "../../../../packages/delos/src/io/client",
      false,
    ],
    ["apps/cli/src/io/main.ts", "@cyclades/motu", false],
    ["apps/cli/src/io/main.ts", contract, false],
    ["packages/motu/src/control/session.ts", sdk, false],
    ["packages/motu/src/io/adapters/gemini/run.ts", sdk, false],
    ["packages/motu/src/io/adapters/claude/run.ts", sdk, true],
    ["packages/motu/src/io/adapters/gemini/session.ts", "../codex/rpc", false],
    ["packages/motu/src/io/adapters/codex/session.ts", "../gemini/acp", false],
    [
      "packages/motu/src/io/adapters/gemini/session.ts",
      "../claude/session",
      false,
    ],
    ["packages/motu/src/io/connection.ts", client, false],
    ["packages/motu/src/main.ts", "./io/adapters/claude/session", true],
    ["packages/motu/src/io/connection.ts", "./adapters/claude/session", false],
    [
      "packages/motu/src/io/adapters/claude/session.ts",
      "../codex/session",
      false,
    ],
    [
      "packages/motu/src/io/adapters/claude/session.ts",
      "../../../control/ports",
      true,
    ],
    ["packages/contract/src/logic/work.ts", sdk, false],
    ["packages/contract/src/logic/work.ts", client, false],
    ["packages/delos/src/io/server.ts", sdk, false],
    ["packages/delos/src/logic/work.ts", "../store/store", false],
    ["packages/delos/src/control/work.ts", "../io/server", false],
    ["packages/delos/src/control/work.ts", "drizzle-orm", false],
    ["packages/delos/src/store/store.ts", "drizzle-orm/bun-sqlite", true],
    [
      "apps/cli/src/io/main.ts",
      "../../../../packages/delos/src/io/client",
      false,
    ],
  ] as const;
  for (const [source, target, allowed] of examples) {
    expect(violation(source, target, "runtime") === undefined).toBe(allowed);
  }
  const typeImports = imports(
    'import type { Work } from "@cyclades/contract"; export { type Server } from "@cyclades/delos/server";',
  );
  expect(typeImports.get(contract)).toBe("type");
  expect(
    violation("apps/cli/src/io/main.ts", contract, "type"),
  ).toBeUndefined();
  expect(
    violation("apps/cli/src/io/main.ts", "@cyclades/delos/server", "type"),
  ).toBeDefined();
  expect(typeImports.get("@cyclades/delos/server")).toBe("type");
});
