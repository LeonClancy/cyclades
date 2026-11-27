import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createDelos } from "./control/delos";
import {
  type DelosConfigInput,
  DelosConfigSchema,
  readLaunch,
} from "./io/config";
import { issueToken } from "./io/credentials";
import { listen } from "./io/server";
import { openStore } from "./store/store";

export function startDelos(input: DelosConfigInput) {
  const config = DelosConfigSchema.parse(input);
  mkdirSync(config.dataDir, { mode: 0o700, recursive: true });
  const store = openStore(join(config.dataDir, "delos.sqlite"));

  try {
    const server = listen(config, createDelos(store));
    return {
      url: new URL("/", server.url.href.replace(/^http/, "ws")).href,
      async [Symbol.asyncDispose]() {
        try {
          await server.stop(true);
        } finally {
          store[Symbol.dispose]();
        }
      },
    };
  } catch (cause) {
    store[Symbol.dispose]();
    throw new Error("Unable to start delos", { cause });
  }
}

if (import.meta.main) {
  try {
    const { launch, config } = await readLaunch(Bun.argv.slice(2));
    if (launch.type === "issue") {
      mkdirSync(config.dataDir, { mode: 0o700, recursive: true });
      using store = openStore(join(config.dataDir, "delos.sqlite"));
      issueToken(launch.out, launch.role, launch.name, store.issueToken);
    } else {
      await using service = startDelos(config);
      console.info("delos listening", service.url);
      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
    }
  } catch {
    console.error(
      "delos: command failed. Check arguments, configuration, and file permissions.",
    );
    process.exitCode = 1;
  }
}
