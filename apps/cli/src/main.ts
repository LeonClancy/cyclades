#!/usr/bin/env bun
import { connectDelos } from "@cyclades/delos/client";
import { runCyc } from "./control/cyc";
import { readOptions } from "./io/options";
import { ask, delay, error, print, showEvent } from "./io/terminal";

const stop = new AbortController();
const exiting = () => stop.abort();
process.on("SIGINT", exiting);
process.on("SIGTERM", exiting);
try {
  const { command, connection } = await readOptions(Bun.argv.slice(2));
  const ok = await runCyc(
    command,
    connection,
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
} catch {
  error("cyc: check --config <path>, command and arguments.");
  process.exitCode = 1;
} finally {
  process.off("SIGINT", exiting);
  process.off("SIGTERM", exiting);
}
