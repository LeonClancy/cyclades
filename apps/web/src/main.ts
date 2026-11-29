import { connectDelos } from "@cyclades/delos/client";
import { createWeb } from "./control/web";
import {
  readConfig,
  readPasswordFile,
  validateTokenFile,
  type WebConfigInput,
  WebConfigSchema,
} from "./io/config";
import { listen } from "./io/http";

export async function startWeb(input: WebConfigInput) {
  const config = WebConfigSchema.parse(input);
  const [password] = await Promise.all([
    readPasswordFile(config.adminPasswordFile),
    validateTokenFile(config.delosTokenFile),
  ]);
  const web = createWeb({
    password,
    sessionTtlMs: config.sessionTtlMs,
    connect: connectDelos,
    url: config.delosUrl,
    tokenFile: config.delosTokenFile,
  });
  try {
    const server = listen(config, web);
    return {
      url: server.url,
      async [Symbol.asyncDispose]() {
        try {
          await web[Symbol.asyncDispose]();
        } finally {
          await server.stop(true);
        }
      },
    };
  } catch (cause) {
    await web[Symbol.asyncDispose]();
    throw new Error("Unable to listen for Web Admin requests.", { cause });
  }
}

if (import.meta.main) {
  try {
    await using web = await startWeb(await readConfig(Bun.argv.slice(2)));
    console.info("Web Admin listening", web.url.href);
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  } catch {
    console.error(
      "Web Admin: startup failed. Check configuration, file permissions and the listen address.",
    );
    process.exitCode = 1;
  }
}
