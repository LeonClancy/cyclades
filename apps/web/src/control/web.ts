import { timingSafeEqual } from "node:crypto";
import type {
  ChatNotification,
  DeployUpdate,
  EventRecord,
  MergeUpdate,
  Result,
  SessionId,
  WorkId,
} from "@cyclades/contract";
import type { connectDelos, DelosClient } from "@cyclades/delos/client";
import { isSessionValid } from "../logic/auth";

export { isSafeWriteOrigin, parseCookie } from "../logic/auth";

type Connect = typeof connectDelos;
type Connection = { client: DelosClient; ended: AbortController };
const unavailable = {
  ok: false,
  error: { code: "unavailable", message: "Delos is unavailable." },
} as const;

function passwordDigest(password: string) {
  return new Bun.CryptoHasher("sha256").update(password).digest();
}

export function createWeb({
  password,
  sessionTtlMs,
  connect,
  url,
  tokenFile,
}: {
  password: string;
  sessionTtlMs: number;
  connect: Connect;
  url: string;
  tokenFile: string;
}) {
  const passwordHash = /^\$(?:argon2(?:id|i|d)|2[aby])\$/.test(password)
    ? password
    : undefined;
  const digest =
    passwordHash === undefined ? passwordDigest(password) : undefined;
  const sessions = new Map<
    string,
    { expiresAt: number; signal: AbortSignal; end: AbortController }
  >();
  const stopping = new AbortController();
  const chatSubscribers = new Map<
    SessionId,
    Set<(notification: ChatNotification) => undefined>
  >();
  let active: Connection | undefined;
  let connecting: Promise<Connection | undefined> | undefined;

  const reconnecting = maintainConnection();

  function dispatchChat(notification: ChatNotification): undefined {
    const listeners = chatSubscribers.get(notification.sessionId);
    if (listeners === undefined) return undefined;
    for (const listener of listeners) listener(notification);
    return undefined;
  }

  async function maintainConnection() {
    while (!stopping.signal.aborted) {
      connecting = connect({
        url,
        tokenFile,
        role: "admin",
        signal: stopping.signal,
      })
        .then(async (result) => {
          if (!result.ok) return undefined;
          const subscribed = await result.value.subscribeChat(
            dispatchChat,
            stopping.signal,
          );
          if (!subscribed.ok) {
            result.value[Symbol.dispose]();
            return undefined;
          }
          return { client: result.value, ended: new AbortController() };
        })
        .catch(() => {
          console.warn("Web Admin: delos connection failed.");
          return undefined;
        });
      const connection = await connecting;
      connecting = undefined;
      if (connection !== undefined) {
        active = connection;
        if (stopping.signal.aborted) connection.client[Symbol.dispose]();
        await connection.client.closed;
        active = undefined;
        connection.ended.abort();
      }
      if (!stopping.signal.aborted) await Bun.sleep(500);
    }
  }

  async function subscribe(
    options: Parameters<DelosClient["subscribe"]>[0],
    onEvent: (event: EventRecord) => undefined,
    signal: AbortSignal,
  ) {
    const connection = active ?? (await connecting);
    if (connection === undefined || stopping.signal.aborted || signal.aborted)
      return unavailable;
    const { client, ended } = connection;
    // Canceling an in-flight subscribe closes the shared socket.
    const subscribed = await client.subscribe(
      options,
      onEvent,
      stopping.signal,
    );
    if (!subscribed.ok) return subscribed;
    const close = () => {
      if (ended.signal.aborted || stopping.signal.aborted) return;
      client
        .unsubscribe(subscribed.value)
        .then((result) => {
          if (!result.ok && result.error.code !== "notFound")
            client[Symbol.dispose]();
        })
        .catch(() => client[Symbol.dispose]());
    };
    return { ok: true, value: { signal: ended.signal, close } } as const;
  }

  return {
    async login(candidate: string): Promise<string | undefined> {
      const verified =
        digest !== undefined
          ? timingSafeEqual(passwordDigest(candidate), digest)
          : await Bun.password
              .verify(candidate, passwordHash ?? "")
              .catch(() => false);
      if (!verified || stopping.signal.aborted) return undefined;
      const id = crypto.getRandomValues(new Uint8Array(32)).toHex();
      const end = new AbortController();
      const signal = AbortSignal.any([
        end.signal,
        AbortSignal.timeout(sessionTtlMs),
      ]);
      sessions.set(id, { expiresAt: Date.now() + sessionTtlMs, end, signal });
      signal.addEventListener("abort", () => sessions.delete(id), {
        once: true,
      });
      return id;
    },
    session(id: string | undefined): AbortSignal | undefined {
      if (id === undefined) return undefined;
      const session = sessions.get(id);
      if (session === undefined) return undefined;
      if (!isSessionValid(session.expiresAt, Date.now())) session.end.abort();
      return session.signal.aborted ? undefined : session.signal;
    },
    logout(id: string | undefined) {
      if (id !== undefined) sessions.get(id)?.end.abort();
    },
    async request(
      command: Parameters<DelosClient["request"]>[0],
      signal: AbortSignal,
    ): Promise<Result> {
      const connection = active ?? (await connecting);
      if (connection === undefined || stopping.signal.aborted || signal.aborted)
        return unavailable;
      return connection.client.request(command, signal);
    },
    subscribe(
      workId: WorkId,
      afterSeq: number,
      onEvent: (event: EventRecord) => undefined,
      onMerge: (update: MergeUpdate) => undefined,
      signal: AbortSignal,
    ) {
      return subscribe({ workId, afterSeq, onMerge }, onEvent, signal);
    },
    subscribeDeploy(
      onDeploy: (update: DeployUpdate) => undefined,
      signal: AbortSignal,
    ) {
      return subscribe(
        { onDeploy, workEvents: false },
        () => undefined,
        signal,
      );
    },
    async subscribeChat(
      sessionId: SessionId,
      onNotification: (notification: ChatNotification) => undefined,
      signal: AbortSignal,
    ) {
      const connection = active ?? (await connecting);
      if (connection === undefined || stopping.signal.aborted || signal.aborted)
        return unavailable;
      const check = await connection.client.request(
        { type: "chatHistory", sessionId, limit: 1 },
        signal,
      );
      if (!check.ok) return check;
      let listeners = chatSubscribers.get(sessionId);
      if (listeners === undefined) {
        listeners = new Set();
        chatSubscribers.set(sessionId, listeners);
      }
      listeners.add(onNotification);
      const close = () => {
        const current = chatSubscribers.get(sessionId);
        if (current === undefined) return;
        current.delete(onNotification);
        if (current.size === 0) chatSubscribers.delete(sessionId);
      };
      return {
        ok: true,
        value: { signal: connection.ended.signal, close },
      } as const;
    },
    async [Symbol.asyncDispose]() {
      stopping.abort();
      for (const { end } of sessions.values()) end.abort();
      active?.client[Symbol.dispose]();
      await reconnecting;
    },
  };
}
