import {
  type ChatNotification,
  type ClientCommand,
  ClientCommandSchema,
  type DeployUpdate,
  type EventRecord,
  type MergeUpdate,
  type Result,
  SessionIdSchema,
  WorkIdSchema,
} from "@cyclades/contract";
import { z } from "zod";
import { type createWeb, isSafeWriteOrigin, parseCookie } from "../control/web";
import type { WebConfigInput } from "./config";
import { assets } from "./ui";

type Web = ReturnType<typeof createWeb>;
type ErrorCode = Extract<Result, { ok: false }>["error"]["code"];
const cookieName = "cyclades_session";
const SessionCookieSchema = z.string().regex(/^[a-f0-9]{64}$/);
const LoginSchema = z.strictObject({ password: z.string().min(1).max(1024) });
const ObjectSchema = z.record(z.string(), z.unknown());
const EmptyBodySchema = z.strictObject({});
const CursorSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .transform(Number)
  .pipe(z.int().nonnegative());

const securityHeaders = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
const eventHeaders = {
  ...securityHeaders,
  "Content-Type": "text/event-stream; charset=utf-8",
  "X-Accel-Buffering": "no",
};
const errorDetails = {
  forbidden: [403, "This operation is forbidden."],
  invalid: [400, "Invalid request."],
  notFound: [404, "Resource not found."],
  offline: [409, "Machine is offline."],
  conflict: [409, "The current state prevents this operation."],
  alreadyAnswered: [409, "This question has already been answered."],
  useAnswerDecision: [409, "Use the decision form to answer this question."],
  unavailable: [503, "Delos is unavailable."],
} as const satisfies Record<ErrorCode, readonly [number, string]>;

function json(data: unknown, status = 200, headers?: Record<string, string>) {
  return Response.json(data, {
    status,
    headers: { ...securityHeaders, ...headers },
  });
}

function error(code: ErrorCode) {
  const [status, message] = errorDetails[code];
  return json({ error: { code, message } }, status);
}

function unauthorized() {
  return json(
    { error: { code: "unauthorized", message: "Sign in to continue." } },
    401,
  );
}

function sessionCookie(value: string, secure: boolean, clear: boolean) {
  return {
    "Set-Cookie": `${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/${secure ? "; Secure" : ""}${clear ? "; Max-Age=0" : ""}`,
  };
}

async function readJson(request: Request): Promise<unknown> {
  if (request.body === null) return {};
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
    "application/json"
  )
    return null;
  try {
    const reader = request.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 64 * 1024) {
          await reader.cancel();
          return null;
        }
        text += decoder.decode(value, { stream: true });
      }
      return JSON.parse(text + decoder.decode());
    } finally {
      reader.releaseLock();
    }
  } catch {
    return null;
  }
}

const commands: ReadonlyMap<string, ClientCommand["type"]> = new Map([
  ["GET /api/machines", "machines"],
  ["POST /api/deployments", "deployPrepare"],
  ["POST /api/deployments/confirm", "deployConfirm"],
  ["POST /api/deployments/cancel", "deployCancel"],
  ["POST /api/deployments/reset", "deployReset"],
  ["GET /api/works", "works"],
  ["POST /api/works", "start"],
  ["GET /api/sessions", "chatList"],
  ["POST /api/sessions/switch", "chatSwitch"],
  ["POST /api/sessions/new", "chatNew"],
  ["GET /api/bindings", "listBindings"],
  ["POST /api/bindings", "createBinding"],
  ["DELETE /api/bindings", "revokePairing"],
  ["POST /api/pairings", "createPairing"],
  ["GET /api/groups", "listGroups"],
  ["POST /api/groups", "upsertGroup"],
  ["DELETE /api/groups", "removeGroup"],
  ["GET /api/tokens", "listTokens"],
  ["POST /api/tokens", "issueToken"],
]);
const workCommands: ReadonlyMap<string, ClientCommand["type"]> = new Map([
  ["GET ", "status"],
  ["POST decision", "answerDecision"],
  ["POST approval", "answerApproval"],
  ["POST stop", "stop"],
  ["POST merge", "merge"],
]);

function route(method: string, pathname: string) {
  const type = commands.get(`${method} ${pathname}`);
  if (type !== undefined) return { type };
  const work =
    /^\/api\/works\/([^/]+)(?:\/(decision|approval|stop|merge))?$/.exec(
      pathname,
    );
  if (work !== null) {
    const operation = workCommands.get(`${method} ${work[2] ?? ""}`);
    if (operation !== undefined) return { type: operation, workId: work[1] };
  }
  const [, , resource, id, action, extra] = pathname.split("/");
  if (id === undefined || extra !== undefined) return undefined;
  if (method === "GET" && resource === "sessions" && action === "messages")
    return { type: "chatHistory", sessionId: id };
  if (method === "DELETE" && resource === "tokens" && action === undefined)
    return { type: "revokeToken", tokenId: id };
}

async function streamEvents(
  web: Web,
  request: Request,
  id: string | undefined,
  session: AbortSignal,
) {
  const work = WorkIdSchema.safeParse(id);
  const cursor = CursorSchema.safeParse(
    request.headers.get("last-event-id") ?? "0",
  );
  if (!work.success || !cursor.success) return error("invalid");
  const ended = new AbortController();
  const lifetime = AbortSignal.any([session, request.signal, ended.signal]);
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
      },
      cancel() {
        streamController = undefined;
        ended.abort();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 2 * 1024 * 1024 }),
  );

  function finish() {
    streamController?.close();
    streamController = undefined;
    ended.abort();
  }
  function enqueueFrame(text: string) {
    if (streamController === undefined || lifetime.aborted) return undefined;
    const frame = encoder.encode(text);
    if ((streamController.desiredSize ?? 0) < frame.byteLength) {
      // Closing lets EventSource pick up from the last event the browser received.
      finish();
      return undefined;
    }
    streamController.enqueue(frame);
    return undefined;
  }
  function enqueue(record: EventRecord) {
    return enqueueFrame(
      `id: ${record.seq}\ndata: ${JSON.stringify(record)}\n\n`,
    );
  }
  function enqueueMerge(update: MergeUpdate) {
    return enqueueFrame(
      `event: merge.update\ndata: ${JSON.stringify(update)}\n\n`,
    );
  }
  lifetime.addEventListener("abort", finish, { once: true });
  const result = await web.subscribe(
    work.data,
    cursor.data,
    enqueue,
    enqueueMerge,
    lifetime,
  );
  if (!result.ok) {
    // EventSource does not retry a failed HTTP status.
    const retry = result.error.code === "unavailable" && !lifetime.aborted;
    finish();
    if (retry)
      return new Response("retry: 1000\n\n", { headers: eventHeaders });
    return error(result.error.code);
  }
  const subscription = result.value;
  if (lifetime.aborted) subscription.close();
  else {
    const closing = AbortSignal.any([lifetime, subscription.signal]);
    const cleanup = () => {
      finish();
      subscription.close();
    };
    if (closing.aborted) cleanup();
    else closing.addEventListener("abort", cleanup, { once: true });
  }
  streamController?.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
  return new Response(stream, { headers: eventHeaders });
}

async function streamNotifications<Notification>(
  request: Request,
  session: AbortSignal,
  subscribe: (
    enqueue: (notification: Notification) => undefined,
    lifetime: AbortSignal,
  ) => ReturnType<Web["subscribeChat"]>,
) {
  const ended = new AbortController();
  const lifetime = AbortSignal.any([session, request.signal, ended.signal]);
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
      },
      cancel() {
        streamController = undefined;
        ended.abort();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 }),
  );

  function finish() {
    streamController?.close();
    streamController = undefined;
    ended.abort();
  }
  function enqueue(notification: Notification) {
    if (streamController === undefined || lifetime.aborted) return undefined;
    const frame = encoder.encode(`data: ${JSON.stringify(notification)}\n\n`);
    if ((streamController.desiredSize ?? 0) < frame.byteLength) {
      finish();
      return undefined;
    }
    streamController.enqueue(frame);
    return undefined;
  }
  lifetime.addEventListener("abort", finish, { once: true });
  const result = await subscribe(enqueue, lifetime);
  if (!result.ok) {
    const retry = result.error.code === "unavailable" && !lifetime.aborted;
    finish();
    if (retry)
      return new Response("retry: 1000\n\n", { headers: eventHeaders });
    return error(result.error.code);
  }
  const subscription = result.value;
  if (lifetime.aborted) subscription.close();
  else {
    const closing = AbortSignal.any([lifetime, subscription.signal]);
    const cleanup = () => {
      finish();
      subscription.close();
    };
    if (closing.aborted) cleanup();
    else closing.addEventListener("abort", cleanup, { once: true });
  }
  streamController?.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
  return new Response(stream, { headers: eventHeaders });
}

export function listen(
  config: Pick<WebConfigInput, "host" | "port">,
  web: Web,
) {
  return Bun.serve({
    hostname: config.host ?? "127.0.0.1",
    port: config.port ?? 7822,
    async fetch(request, server) {
      try {
        const url = new URL(request.url);
        const { method, headers } = request;
        const path = url.pathname;
        if (method === "GET" || method === "HEAD") {
          const asset = assets.get(path);
          if (asset !== undefined)
            return new Response(method === "GET" ? asset.file : null, {
              headers: { ...securityHeaders, "Content-Type": asset.type },
            });
        }
        if (!path.startsWith("/api/")) return error("notFound");
        const id = SessionCookieSchema.safeParse(
          parseCookie(headers.get("cookie"), cookieName),
        ).data;
        const login = method === "POST" && path === "/api/login";
        const session = web.session(id);
        if (!login && session === undefined) return unauthorized();
        if (
          method !== "GET" &&
          method !== "HEAD" &&
          !isSafeWriteOrigin(
            headers.get("origin"),
            headers.get("host"),
            headers.get("sec-fetch-site"),
          )
        )
          return error("forbidden");

        const secure = url.protocol === "https:";
        if (login) {
          const body = LoginSchema.safeParse(await readJson(request));
          if (!body.success) return error("invalid");
          const next = await web.login(body.data.password);
          if (next === undefined) return unauthorized();
          web.logout(id);
          return json(
            { authenticated: true },
            200,
            sessionCookie(next, secure, false),
          );
        }
        if (session === undefined) return unauthorized();
        if (method === "POST" && path === "/api/logout") {
          if (!EmptyBodySchema.safeParse(await readJson(request)).success)
            return error("invalid");
          web.logout(id);
          return json(
            { authenticated: false },
            200,
            sessionCookie("", secure, true),
          );
        }
        if (method === "GET" && path === "/api/me")
          return json({ authenticated: true });

        const eventRoute = /^\/api\/works\/([^/]+)\/events$/.exec(path);
        if (method === "GET" && eventRoute !== null) {
          server.timeout(request, 0);
          return await streamEvents(web, request, eventRoute[1], session);
        }
        const sessionEventRoute = /^\/api\/sessions\/([^/]+)\/events$/.exec(
          path,
        );
        if (method === "GET" && sessionEventRoute !== null) {
          server.timeout(request, 0);
          const parsed = SessionIdSchema.safeParse(sessionEventRoute[1]);
          if (!parsed.success) return error("invalid");
          return await streamNotifications<ChatNotification>(
            request,
            session,
            (enqueue, lifetime) =>
              web.subscribeChat(parsed.data, enqueue, lifetime),
          );
        }
        if (method === "GET" && path === "/api/deployments/events") {
          server.timeout(request, 0);
          return await streamNotifications<DeployUpdate>(
            request,
            session,
            web.subscribeDeploy,
          );
        }

        const operation = route(method, path);
        if (operation === undefined) return error("notFound");
        const body = ObjectSchema.safeParse(
          method === "GET" ? {} : await readJson(request),
        );
        if (
          !body.success ||
          Object.keys(operation).some((key) => Object.hasOwn(body.data, key))
        )
          return error("invalid");
        const command = ClientCommandSchema.safeParse({
          ...body.data,
          ...operation,
        });
        if (
          !command.success ||
          command.data.type === "subscribe" ||
          command.data.type === "unsubscribe" ||
          command.data.type === "chatSubscribe"
        )
          return error("invalid");
        const result = await web.request(
          command.data,
          AbortSignal.any([request.signal, session]),
        );
        return result.ok ? json(result.value) : error(result.error.code);
      } catch {
        console.error("Web Admin: request failed.");
        return json(
          { error: { code: "internal", message: "The request failed." } },
          500,
        );
      }
    },
  });
}
