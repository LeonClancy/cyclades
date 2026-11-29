import type { z } from "zod";
import { type IncomingCall, RpcFrame } from "./schema";

const maxFrame = 16 * 1024 * 1024;

export function spawnAcp(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  onCall: (call: IncomingCall) => Promise<void> | void,
  onProtocolError: () => void,
) {
  const child = Bun.spawn(argv, {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    detached: process.platform !== "win32",
  });
  const pending = new Map<number, PromiseWithResolvers<unknown>>();
  const exited = child.exited.then(() => {
    for (const reply of pending.values())
      reply.reject(new Error("Gemini exited."));
  });
  let nextId = 0;
  let closing: Promise<void> | undefined;

  function send(frame: object) {
    if (
      closing !== undefined ||
      child.exitCode !== null ||
      child.signalCode !== null
    )
      throw new Error("Gemini stdio is closed.");
    child.stdin.write(`${JSON.stringify(frame)}\n`);
    child.stdin.flush();
  }

  async function request<T>(
    method: string,
    params: object,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted();
    const id = ++nextId;
    const reply = Promise.withResolvers<unknown>();
    const abort = () => reply.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.set(id, reply);
    try {
      send({ jsonrpc: "2.0", id, method, params });
      const value = schema.safeParse(await reply.promise);
      if (!value.success) throw new Error("Invalid Gemini RPC result.");
      return value.data;
    } finally {
      signal.removeEventListener("abort", abort);
      pending.delete(id);
    }
  }

  function signalChild(signal: "SIGTERM" | "SIGKILL") {
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) throw error;
    }
  }

  function close() {
    closing ??= (async () => {
      const wait = async (ms: number) => {
        const signal = AbortSignal.timeout(ms);
        const held = Promise.withResolvers<false>();
        const timeout = () => held.resolve(false);
        signal.addEventListener("abort", timeout, { once: true });
        try {
          return await Promise.race([exited.then(() => true), held.promise]);
        } finally {
          signal.removeEventListener("abort", timeout);
        }
      };
      try {
        child.stdin.end();
      } catch {
        // The child may have already closed its read end.
      }
      if (await wait(200)) return;
      signalChild("SIGTERM");
      if (await wait(400)) return;
      signalChild("SIGKILL");
      await exited;
    })();
    return closing;
  }

  function protocolError() {
    if (closing !== undefined) return;
    onProtocolError();
    for (const reply of pending.values())
      reply.reject(new Error("Invalid ACP message."));
    close().catch(() => console.warn("motu: Gemini shutdown failed"));
  }

  function handle(line: string) {
    const raw: unknown = JSON.parse(line);
    const frame = RpcFrame.safeParse(raw);
    if (!frame.success) throw new Error("Invalid Gemini RPC frame.");
    const message = frame.data;
    if ("method" in message) {
      Promise.resolve(onCall(message)).catch(protocolError);
      return;
    }
    if (typeof message.id !== "number")
      throw new Error("Invalid Gemini response ID.");
    const reply = pending.get(message.id);
    // Responses may arrive after a request was cancelled.
    if (reply === undefined) return;
    if ("result" in message) reply.resolve(message.result);
    else reply.reject(new Error("Gemini RPC request failed."));
  }

  async function read() {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        if (newline > maxFrame) throw new Error("Oversized Gemini RPC frame.");
        handle(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
      if (buffer.length > maxFrame)
        throw new Error("Oversized Gemini RPC frame.");
    }
    if (buffer.length > 0 || decoder.decode().length > 0)
      throw new Error("Truncated Gemini RPC frame.");
  }

  read()
    .then(close, protocolError)
    .catch(() => console.warn("motu: Gemini shutdown failed"));
  return {
    request,
    notify(method: string, params: object) {
      send({ jsonrpc: "2.0", method, params });
    },
    reply(id: string | number, result: object) {
      send({ jsonrpc: "2.0", id, result });
    },
    reject(id: string | number, code: number) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code, message: "Unsupported or invalid Gemini request." },
      });
    },
    exited,
    [Symbol.asyncDispose]: close,
  };
}
