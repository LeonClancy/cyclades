import { readFile } from "node:fs/promises";
import {
  type ClientInput,
  ClientMessageSchema,
  type EventRecord,
  type RequestId,
  RequestIdSchema,
  type Result,
  ServerMessageSchema,
  TokenSchema,
} from "@cyclades/contract";
import { z } from "zod";
import { decodeFrame } from "./wire";

type Failure = Extract<Result, { ok: false }>;
type Success<T> = { ok: true; value: T };
type Request = Exclude<ClientInput, { type: "subscribe" | "unsubscribe" }>;
type Subscription = Omit<Extract<ClientInput, { type: "subscribe" }>, "type">;
type EventListener = (record: EventRecord) => undefined;

const ConnectionSchema = z.strictObject({
  url: z.url({ protocol: /^wss?$/ }).refine((input) => {
    const url = new URL(input);
    return !url.username && !url.password && !url.search && !url.hash;
  }),
  tokenFile: z.string().min(1),
  signal: z.instanceof(AbortSignal).optional(),
});

export type DelosConnectionOptions = z.input<typeof ConnectionSchema>;

export type DelosClient = Disposable & {
  closed: Promise<void>;
  request(command: Request, signal?: AbortSignal): Promise<Result>;
  subscribe(
    options: Subscription,
    onEvent: EventListener,
    signal?: AbortSignal,
  ): Promise<Success<RequestId> | Failure>;
  unsubscribe(subscriptionId: RequestId, signal?: AbortSignal): Promise<Result>;
};

function unavailable(message: string): Failure {
  return { ok: false, error: { code: "unavailable", message } };
}

export async function connectDelos(
  options: DelosConnectionOptions,
): Promise<Success<DelosClient> | Failure> {
  const input = ConnectionSchema.safeParse(options);
  if (!input.success) {
    return {
      ok: false,
      error: { code: "invalid", message: "Invalid delos connection options." },
    };
  }
  const { url, tokenFile, signal } = input.data;
  const deadline = withDeadline(signal);
  let token: string;
  let socket: WebSocket;
  try {
    const parsed = TokenSchema.safeParse(
      (
        await readFile(tokenFile, { encoding: "utf8", signal: deadline })
      ).trim(),
    );
    if (!parsed.success) return unavailable("Invalid delos token file.");
    if (deadline.aborted) return unavailable("Delos connection canceled.");
    token = parsed.data;
    socket = new WebSocket(url);
  } catch {
    return unavailable("Could not open delos connection.");
  }

  const subscriptions = new Map<RequestId, EventListener>();
  const pending = new Map<RequestId, (result: Result) => void>();
  const connected = Promise.withResolvers<Success<DelosClient> | Failure>();
  const closed = Promise.withResolvers<void>();
  const authHandlers = new AbortController();
  socket.addEventListener("open", transmitToken, {
    signal: authHandlers.signal,
  });
  deadline.addEventListener(
    "abort",
    () => {
      connected.resolve(
        unavailable("Delos authentication canceled or timed out."),
      );
      socket.close();
    },
    { signal: authHandlers.signal },
  );

  socket.addEventListener("close", () => {
    authHandlers.abort();
    const failed = unavailable("Delos connection closed.");
    connected.resolve(failed);
    for (const finish of pending.values()) finish(failed);
    subscriptions.clear();
    closed.resolve();
  });
  socket.addEventListener("error", () => {
    connected.resolve(unavailable("Delos connection failed."));
    socket.close();
  });
  socket.addEventListener("message", (event) => {
    const message = ServerMessageSchema.safeParse(decodeFrame(event.data));
    if (!message.success) {
      console.warn("delos client: invalid message ignored");
      return;
    }
    switch (message.data.type) {
      case "authenticated":
        if (message.data.role === "cli") {
          authHandlers.abort();
          connected.resolve({ ok: true, value: client });
        } else {
          connected.resolve({
            ok: false,
            error: { code: "forbidden", message: "A cli token is required." },
          });
          socket.close();
        }
        break;
      case "result":
        pending.get(message.data.requestId)?.(message.data.result);
        break;
      case "event":
        try {
          subscriptions.get(message.data.subscriptionId)?.(message.data.record);
        } catch {
          console.error("delos client: event listener failed");
        }
        break;
      case "error":
        if (message.data.code === "authentication") {
          connected.resolve({
            ok: false,
            error: { code: "forbidden", message: "Delos rejected the token." },
          });
          socket.close();
        }
        break;
      case "command":
      case "registered":
      case "ready":
        console.warn("delos client: unexpected motu message ignored");
        break;
      default: {
        const unreachable: never = message.data;
        return unreachable;
      }
    }
  });

  function transmitToken() {
    try {
      socket.send(JSON.stringify({ type: "auth", token }));
    } catch {
      connected.resolve(unavailable("Could not authenticate to delos."));
      socket.close();
    } finally {
      token = "";
    }
  }

  function submit(
    requestId: RequestId,
    command: ClientInput,
    signal?: AbortSignal,
  ): Promise<Result> {
    const input = ClientMessageSchema.safeParse({
      type: "request",
      requestId,
      command,
    });
    if (!input.success) {
      return Promise.resolve({
        ok: false,
        error: { code: "invalid", message: "Invalid delos command." },
      });
    }
    const deadline = withDeadline(signal);
    if (deadline.aborted || socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve(unavailable("Delos connection unavailable."));
    }

    return new Promise((resolve) => {
      const waiting = new AbortController();
      function finish(result: Result) {
        waiting.abort();
        pending.delete(requestId);
        resolve(result);
      }
      pending.set(requestId, finish);
      deadline.addEventListener(
        "abort",
        () => finish(unavailable("Delos request canceled or timed out.")),
        {
          signal: waiting.signal,
        },
      );
      try {
        socket.send(JSON.stringify(input.data));
      } catch {
        finish(unavailable("Could not send delos request."));
      }
    });
  }

  const client: DelosClient = {
    closed: closed.promise,
    [Symbol.dispose]() {
      socket.close();
    },
    request(command, signal) {
      return submit(
        RequestIdSchema.parse(crypto.randomUUID()),
        command,
        signal,
      );
    },
    async subscribe(options, onEvent, signal) {
      const id = RequestIdSchema.parse(crypto.randomUUID());
      subscriptions.set(id, onEvent);
      const result = await submit(
        id,
        { type: "subscribe", ...options },
        signal,
      );
      if (result.ok) return { ok: true, value: id };
      subscriptions.delete(id);
      // A canceled subscribe may already be registered remotely.
      if (result.error.code === "unavailable") socket.close();
      return result;
    },
    async unsubscribe(subscriptionId, signal) {
      const result = await submit(
        RequestIdSchema.parse(crypto.randomUUID()),
        { type: "unsubscribe", subscriptionId },
        signal,
      );
      if (result.ok) subscriptions.delete(subscriptionId);
      return result;
    },
  };
  return connected.promise;
}

function withDeadline(signal: AbortSignal | undefined) {
  const timeout = AbortSignal.timeout(5_000);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}
