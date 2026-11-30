import { readFile } from "node:fs/promises";
import {
  type ActorInput,
  ActorSchema,
  AuthResultSchema,
  type ChatNotification,
  ChatReplySchema,
  ClientCommandSchema,
  type ClientInput,
  ClientMethods,
  type DeploymentId,
  type DeployUpdate,
  DeployUpdateNotificationSchema,
  DomainErrorSchema,
  EventPushSchema,
  type EventRecord,
  type MergeUpdate,
  MergeUpdateNotificationSchema,
  type RequestId,
  RequestIdSchema,
  ResponseValueSchema,
  type Result,
  RpcCode,
  type RpcError,
  type RpcId,
  RpcResponseSchema,
  TokenSchema,
  type WorkId,
} from "@cyclades/contract";
import { z } from "zod";
import { decodeFrame, encodeFrame } from "./wire";

type Failure = Extract<Result, { ok: false }>;
type Success<T> = { ok: true; value: T };
type WithActor = { actor?: ActorInput | undefined };
type Request = Exclude<
  ClientInput,
  { type: "subscribe" | "unsubscribe" | "chatSubscribe" }
> &
  WithActor;
type Subscription = Omit<
  Extract<ClientInput, { type: "subscribe" }>,
  "type" | "mergeUpdates" | "deployUpdates"
> &
  WithActor & {
    onMerge?: (update: MergeUpdate) => undefined;
    onDeploy?: (update: DeployUpdate) => undefined;
  };
type EventListener = (record: EventRecord) => undefined;

type ChatListener = (notification: ChatNotification) => undefined;

const ConnectionSchema = z.strictObject({
  url: z.url({ protocol: /^wss?$/ }).refine((input) => {
    const url = new URL(input);
    return !url.username && !url.password && !url.search && !url.hash;
  }),
  tokenFile: z.string().min(1),
  role: z.enum(["cli", "telegram", "admin"]).default("cli"),
  signal: z.instanceof(AbortSignal).optional(),
});

export type DelosConnectionOptions = z.input<typeof ConnectionSchema>;

export type DelosClient = Disposable & {
  closed: Promise<void>;
  request(command: Request, signal?: AbortSignal): Promise<Result>;
  merge(
    workId: WorkId,
    commit: string,
    signal?: AbortSignal,
    actor?: ActorInput,
  ): Promise<Result>;
  deployPrepare(
    machine: string,
    repo: string,
    signal?: AbortSignal,
    actor?: ActorInput,
  ): Promise<Result>;
  deployConfirm(
    deploymentId: DeploymentId,
    signal?: AbortSignal,
    actor?: ActorInput,
  ): Promise<Result>;
  deployCancel(
    deploymentId: DeploymentId,
    signal?: AbortSignal,
    actor?: ActorInput,
  ): Promise<Result>;
  deployReset(
    deploymentId: DeploymentId,
    signal?: AbortSignal,
    actor?: ActorInput,
  ): Promise<Result>;
  subscribe(
    options: Subscription,
    onEvent: EventListener,
    signal?: AbortSignal,
  ): Promise<Success<RequestId> | Failure>;
  subscribeChat(onReply: ChatListener, signal?: AbortSignal): Promise<Result>;
  unsubscribe(
    subscriptionId: RequestId,
    signal?: AbortSignal,
    actor?: ActorInput,
  ): Promise<Result>;
};

function unavailable(message: string): Failure {
  return { ok: false, error: { code: "unavailable", message } };
}

const DomainErrorDataSchema = DomainErrorSchema.pick({ code: true });

function rpcFailure(error: RpcError): Failure {
  switch (error.code) {
    case RpcCode.domain: {
      const data = DomainErrorDataSchema.safeParse(error.data);
      if (data.success)
        return {
          ok: false,
          error: { code: data.data.code, message: error.message },
        };
      break;
    }
    case RpcCode.parseError:
    case RpcCode.invalidRequest:
    case RpcCode.methodNotFound:
    case RpcCode.invalidParams:
      return {
        ok: false,
        error: { code: "invalid", message: "Invalid delos command." },
      };
  }
  return unavailable("Delos returned an unexpected error.");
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
  const { url, tokenFile, role, signal } = input.data;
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

  let chatListener: ChatListener | undefined;
  const subscriptions = new Map<
    RequestId,
    {
      onEvent: EventListener;
      onMerge: Subscription["onMerge"];
      onDeploy: Subscription["onDeploy"];
      workId: Subscription["workId"];
    }
  >();
  const pending = new Map<RpcId, (result: Result) => void>();
  const connected = Promise.withResolvers<Success<DelosClient> | Failure>();
  const closed = Promise.withResolvers<void>();
  const authHandlers = new AbortController();
  const authId = RequestIdSchema.parse(crypto.randomUUID());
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
    chatListener = undefined;
    closed.resolve();
  });
  socket.addEventListener("error", () => {
    connected.resolve(unavailable("Delos connection failed."));
    socket.close();
  });
  socket.addEventListener("message", (event) => {
    const decoded = decodeFrame(event.data);
    const response = decoded.ok
      ? RpcResponseSchema.safeParse(decoded.value)
      : undefined;
    if (response?.success) {
      const message = response.data;
      if (message.id === authId && !authHandlers.signal.aborted) {
        authHandlers.abort();
        if ("error" in message) {
          connected.resolve(rpcFailure(message.error));
          socket.close();
          return;
        }
        const identity = AuthResultSchema.safeParse(message.result);
        if (identity.success && identity.data.role === role) {
          connected.resolve({ ok: true, value: client });
          return;
        }
        connected.resolve({
          ok: false,
          error: { code: "forbidden", message: `A ${role} token is required.` },
        });
        socket.close();
        return;
      }
      const finish = pending.get(message.id);
      if (finish === undefined) return;
      if ("error" in message) {
        finish(rpcFailure(message.error));
        return;
      }
      const result = ResponseValueSchema.safeParse(message.result);
      finish(
        result.success
          ? { ok: true, value: result.data }
          : unavailable("Invalid delos response."),
      );
      return;
    }
    if (decoded.ok) {
      try {
        const push = EventPushSchema.safeParse(decoded.value);
        if (push.success) {
          const { subscriptionId, record } = push.data.params;
          subscriptions.get(subscriptionId)?.onEvent(record);
          return;
        }
        const deploy = DeployUpdateNotificationSchema.safeParse(decoded.value);
        if (deploy.success) {
          const { subscriptionId, update } = deploy.data.params;
          subscriptions.get(subscriptionId)?.onDeploy?.(update);
          return;
        }
        const merge = MergeUpdateNotificationSchema.safeParse(decoded.value);
        if (merge.success) {
          const update = merge.data.params;
          for (const { onMerge, workId } of subscriptions.values()) {
            if (workId === undefined || workId === update.workId)
              onMerge?.(update);
          }
          return;
        }
        const reply = ChatReplySchema.safeParse(decoded.value);
        if (reply.success) {
          chatListener?.(reply.data.params);
          return;
        }
      } catch {
        console.error("delos client: notification listener failed");
        return;
      }
    }
    console.warn("delos client: invalid message ignored");
  });

  function transmitToken() {
    try {
      socket.send(
        encodeFrame({
          id: authId,
          method: "auth.login",
          params: { token },
        }),
      );
    } catch {
      connected.resolve(unavailable("Could not authenticate to delos."));
      socket.close();
    } finally {
      token = "";
    }
  }

  function submit(
    requestId: RequestId,
    { actor, ...command }: ClientInput & WithActor,
    signal?: AbortSignal,
  ): Promise<Result> {
    const input = ClientCommandSchema.safeParse(command);
    const parsedActor = ActorSchema.optional().safeParse(actor);
    if (!input.success || !parsedActor.success) {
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
        const { type, ...params } = input.data;
        socket.send(
          encodeFrame({
            id: requestId,
            method: ClientMethods[type],
            params:
              type === "subscribe"
                ? {
                    ...params,
                    actor: parsedActor.data,
                    subscriptionId: requestId,
                  }
                : { ...params, actor: parsedActor.data },
          }),
        );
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
    merge(workId, commit, signal, actor) {
      return client.request({ type: "merge", workId, commit, actor }, signal);
    },
    deployPrepare(machine, repo, signal, actor) {
      return client.request(
        { type: "deployPrepare", machine, repo, actor },
        signal,
      );
    },
    deployConfirm(deploymentId, signal, actor) {
      return client.request(
        { type: "deployConfirm", deploymentId, actor },
        signal,
      );
    },
    deployCancel(deploymentId, signal, actor) {
      return client.request(
        { type: "deployCancel", deploymentId, actor },
        signal,
      );
    },
    deployReset(deploymentId, signal, actor) {
      return client.request(
        { type: "deployReset", deploymentId, actor },
        signal,
      );
    },
    async subscribe({ onMerge, onDeploy, ...options }, onEvent, signal) {
      const id = RequestIdSchema.parse(crypto.randomUUID());
      subscriptions.set(id, {
        onEvent,
        onMerge,
        onDeploy,
        workId: options.workId,
      });
      const result = await submit(
        id,
        {
          type: "subscribe",
          ...options,
          ...(onDeploy === undefined ? {} : { deployUpdates: true }),
          ...(onMerge === undefined ? {} : { mergeUpdates: true }),
        },
        signal,
      );
      if (result.ok) return { ok: true, value: id };
      subscriptions.delete(id);
      // A canceled subscribe may already be registered remotely.
      if (result.error.code === "unavailable") socket.close();
      return result;
    },
    async subscribeChat(onReply, signal) {
      if (chatListener !== undefined)
        return {
          ok: false,
          error: {
            code: "conflict",
            message: "Already subscribed to chat replies.",
          },
        };
      chatListener = onReply;
      const result = await submit(
        RequestIdSchema.parse(crypto.randomUUID()),
        { type: "chatSubscribe" },
        signal,
      );
      if (!result.ok) {
        chatListener = undefined;
        if (result.error.code === "unavailable") socket.close();
      }
      return result;
    },
    async unsubscribe(subscriptionId, signal, actor) {
      const result = await submit(
        RequestIdSchema.parse(crypto.randomUUID()),
        { type: "unsubscribe", subscriptionId, actor },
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
