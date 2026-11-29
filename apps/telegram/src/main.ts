#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { connectDelos } from "@cyclades/delos/client";
import { runTelegram } from "./control/telegram";
import { openBotApi } from "./io/bot-api";
import {
  readConfig,
  type TelegramConfig,
  TelegramConfigSchema,
} from "./io/config";
import { botCommands } from "./logic/commands";
import { openTelegramStore } from "./store/store";

export async function startTelegram(
  input: TelegramConfig,
  apiBaseUrl?: string,
) {
  const config = TelegramConfigSchema.parse(input);
  const bot = await openBotApi(config.botTokenFile, apiBaseUrl);
  const shutdown = new AbortController();
  const identity = await bot.getMe(shutdown.signal);
  try {
    await bot.setCommands(botCommands, shutdown.signal);
  } catch {
    if (shutdown.signal.aborted) throw new Error("Telegram startup canceled.");
    console.warn("Telegram bot commands could not be registered.");
  }
  await mkdir(config.dataDir, { mode: 0o700, recursive: true });
  const done = (async () => {
    using store = openTelegramStore(
      join(config.dataDir, `telegram-${config.bot}.sqlite`),
    );
    await runTelegram(
      (signal) =>
        connectDelos({
          url: config.delosUrl,
          tokenFile: config.delosTokenFile,
          role: "telegram",
          signal,
        }),
      bot,
      { ...identity, name: config.bot },
      store,
      shutdown.signal,
    );
  })();
  return {
    done,
    async [Symbol.asyncDispose]() {
      shutdown.abort();
      await done;
    },
  };
}

if (import.meta.main) {
  try {
    await using telegram = await startTelegram(
      await readConfig(Bun.argv.slice(2)),
    );
    const stop = Promise.withResolvers<void>();
    process.once("SIGINT", stop.resolve);
    process.once("SIGTERM", stop.resolve);
    try {
      await Promise.race([stop.promise, telegram.done]);
    } finally {
      process.off("SIGINT", stop.resolve);
      process.off("SIGTERM", stop.resolve);
    }
  } catch {
    console.error(
      "Telegram could not start or stopped unexpectedly. Check configuration and credential permissions.",
    );
    process.exitCode = 1;
  }
}
