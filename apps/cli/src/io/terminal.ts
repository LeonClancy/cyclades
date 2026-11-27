import { createInterface } from "node:readline/promises";
import { setTimeout } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { EventRecord } from "@cyclades/contract";

function safe(text: string): string {
  return (
    stripVTControlCharacters(text)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: agent text must not control the terminal
      .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
  );
}

export function showEvent({ seq, event }: EventRecord) {
  const source = [
    "needsDecision",
    "needsApproval",
    "completed",
    "toolCall",
  ].includes(event.type)
    ? " agent"
    : "";
  process.stdout.write(
    seq +
      source +
      " " +
      JSON.stringify(event, (_, value: unknown) =>
        typeof value === "string" ? safe(value) : value,
      ) +
      "\n",
  );
}

export function print(text: string) {
  process.stdout.write(`${safe(text)}\n`);
}

export function error(text: string) {
  process.stderr.write(`${safe(text)}\n`);
}

export async function ask(question: string, signal: AbortSignal) {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  try {
    return await terminal.question(question, { signal });
  } finally {
    terminal.close();
  }
}

export async function delay(ms: number, signal: AbortSignal) {
  try {
    await setTimeout(ms, undefined, { signal });
  } catch (failure) {
    if (!signal.aborted) throw failure;
  }
}
