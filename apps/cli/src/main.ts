#!/usr/bin/env bun
import { connectDelos } from "@cyclades/delos/client";
import { runCyc } from "./control/cyc";
import { CliOptionError, readOptions, usage } from "./io/options";
import { ask, delay, error, print, showEvent } from "./io/terminal";

const stop = new AbortController();
const exiting = () => stop.abort();
process.on("SIGINT", exiting);
process.on("SIGTERM", exiting);
try {
  const parsed = await readOptions(Bun.argv.slice(2));
  if (parsed.type === "help") {
    for (const line of usage.split("\n")) print(line);
  } else {
    const ok = await runCyc(
      parsed.command,
      parsed.connection,
      {
        connect: connectDelos,
        event: showEvent,
        print,
        error,
        delay,
        ask: process.stdin.isTTY ? ask : undefined,
      },
      stop.signal,
    );
    if (!ok) process.exitCode = 1;
  }
} catch (cause) {
  if (cause instanceof CliOptionError) {
    error(`cyc: ${cause.message}`);
  } else {
    error('cyc: invalid options or arguments. Run "cyc --help" for usage.');
  }
  process.exitCode = 1;
} finally {
  process.off("SIGINT", exiting);
  process.off("SIGTERM", exiting);
}
