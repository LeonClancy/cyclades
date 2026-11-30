import { setTimeout as wait } from "node:timers/promises";
import {
  AuthResultSchema,
  DomainErrorSchema,
  ExecChatCommandSchema,
  ExecCommandSchema,
  ExecDeployCommandSchema,
  type ExecMergeParams,
  ExecMergeSchema,
  type MotuDeployReportParams,
  MotuRegisterResultSchema,
  ResponseValueSchema,
  RpcCode,
  type RpcId,
  RpcNotificationSchema,
  RpcResponseSchema,
} from "@cyclades/contract";
import type { createMotu } from "../control/motu";
import type { ChatLink } from "../control/ports";

type Motu = ReturnType<typeof createMotu>;
type Response = ReturnType<typeof RpcResponseSchema.parse>;

export async function linkDelos(
  url: string,
  token: string,
  motu: Motu,
  signal: AbortSignal,
) {
  let backoff = 100;
  while (!signal.aborted) {
    try {
      await connect(url, token, motu, signal, () => {
        backoff = 100;
      });
    } catch {
      console.warn("motu: delos connection failed");
    }
    if (signal.aborted) return;
    try {
      await wait(backoff, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    backoff = Math.min(5_000, backoff * 2);
  }
}

async function connect(
  url: string,
  token: string,
  motu: Motu,
  signal: AbortSignal,
  online: () => void,
) {
  const socket = new WebSocket(url);
  const disconnected = new AbortController();
  const stopped = AbortSignal.any([signal, disconnected.signal]);
  const pending = new Map<RpcId, (response: Response | undefined) => void>();
  const tasks = new Set<Promise<void>>();
  const open = Promise.withResolvers<boolean>();
  const ready = Promise.withResolvers<boolean>();
  let canDispatch = false;
  let wake: (() => void) | undefined;
  motu.onReport(() => wake?.());
  const chatLink: ChatLink = {
    async reportChat(params) {
      try {
        const response = await rpc("motu.chatReport", params);
        if (
          response !== undefined &&
          ("result" in response
            ? ResponseValueSchema.safeParse(response.result).data?.type === "ok"
            : DomainErrorSchema.pick({ code: true }).safeParse(
                response.error.data,
              ).data?.code === "conflict")
        )
          return;
      } catch {
        console.warn("motu: could not send chat event");
      }
      // A missing acknowledgement must not leave an active turn stuck in delos.
      disconnected.abort();
    },
    async archonCall(params) {
      const response = await rpc("motu.archonCall", params);
      if (response !== undefined && "result" in response) {
        const result = ResponseValueSchema.safeParse(response.result);
        if (result.success) return { ok: true, value: result.data };
      }
      if (
        response !== undefined &&
        "error" in response &&
        response.error.code === RpcCode.domain
      ) {
        const data = DomainErrorSchema.pick({ code: true }).safeParse(
          response.error.data,
        );
        if (data.success)
          return {
            ok: false,
            error: { ...data.data, message: response.error.message },
          };
      }
      return {
        ok: false,
        error: {
          code: "unavailable",
          message: "Delos did not complete the Archon request.",
        },
      };
    },
  };

  socket.addEventListener("open", () => open.resolve(true), {
    signal: stopped,
  });
  socket.addEventListener("error", () => disconnected.abort(), {
    signal: stopped,
  });
  socket.addEventListener("close", () => disconnected.abort(), {
    signal: stopped,
  });
  socket.addEventListener(
    "message",
    ({ data }) => {
      try {
        const value: unknown = JSON.parse(typeof data === "string" ? data : "");
        const response = RpcResponseSchema.safeParse(value);
        if (response.success) {
          pending.get(response.data.id)?.(response.data);
          return;
        }
        const notification = RpcNotificationSchema.safeParse(value);
        if (
          notification.success &&
          notification.data.method === "motu.ready" &&
          notification.data.params === undefined
        ) {
          canDispatch = true;
          ready.resolve(true);
          return;
        }
        const command = ExecCommandSchema.safeParse(value);
        if (command.success && canDispatch) {
          motu.command(command.data);
          return;
        }
        const deployment = ExecDeployCommandSchema.safeParse(value);
        if (deployment.success && canDispatch) {
          const task = motu
            .commandDeployment(deployment.data, reportDeployment, stopped)
            .catch(() => console.warn("motu: deployment command failed"))
            .finally(() => tasks.delete(task));
          tasks.add(task);
          return;
        }
        const merge = ExecMergeSchema.safeParse(value);
        if (merge.success && canDispatch) {
          const task = reportMerge(merge.data.params)
            .catch(() => {
              console.warn("motu: could not send merge result");
              disconnected.abort();
            })
            .finally(() => tasks.delete(task));
          tasks.add(task);
          return;
        }
        const chat = ExecChatCommandSchema.safeParse(value);
        if (chat.success && canDispatch) motu.chatCommand(chat.data, chatLink);
        else console.warn("motu: invalid delos message ignored");
      } catch {
        console.warn("motu: invalid delos message ignored");
      }
    },
    { signal: stopped },
  );

  try {
    if (!(await beforeDeadline(open, stopped))) return;
    const auth = await rpc("auth.login", { token });
    if (
      auth === undefined ||
      "error" in auth ||
      AuthResultSchema.safeParse(auth.result).data?.role !== "motu"
    ) {
      console.warn("motu: delos authentication rejected");
      return;
    }
    const registration = await rpc("motu.register", motu.registration());
    if (
      registration === undefined ||
      "error" in registration ||
      !MotuRegisterResultSchema.safeParse(registration.result).success
    ) {
      console.warn("motu: delos registration rejected");
      return;
    }
    if (!(await flush())) return;
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "motu.replayDone" }));
    if (!(await beforeDeadline(ready, stopped))) return;
    online();
    const watcher = motu
      .watchDeployments(
        reportDeployment,
        (signal) => wait(5_000, undefined, { signal }),
        stopped,
      )
      .catch(() => {
        console.warn("motu: deployment result watcher stopped unexpectedly");
        disconnected.abort();
      })
      .finally(() => tasks.delete(watcher));
    tasks.add(watcher);
    while (!stopped.aborted) {
      if (!(await flush())) return;
      if (motu.peek() !== undefined) continue;
      await new Promise<void>((resolve) => {
        const done = () => {
          stopped.removeEventListener("abort", done);
          wake = undefined;
          resolve();
        };
        if (stopped.aborted) done();
        else {
          wake = done;
          stopped.addEventListener("abort", done, { once: true });
        }
      });
    }
  } finally {
    disconnected.abort();
    wake?.();
    socket.close();
    await Promise.all([motu.closeChats(), ...tasks]);
  }

  async function reportDeployment(params: MotuDeployReportParams) {
    const response = await rpc("motu.deployReport", params);
    if (
      response !== undefined &&
      ("result" in response
        ? ResponseValueSchema.safeParse(response.result).data?.type === "ok"
        : // Manual runs, duplicates, and late results after reset cannot be applied.
          DomainErrorSchema.pick({ code: true }).safeParse(response.error.data)
            .data?.code === "conflict")
    )
      return true;
    if (!stopped.aborted) {
      console.warn("motu: delos did not acknowledge the deployment event");
      disconnected.abort();
    }
    return false;
  }

  async function reportMerge(target: ExecMergeParams) {
    const result = await motu.merge(target, stopped);
    if (stopped.aborted) return;
    const response = await rpc("motu.mergeReport", {
      mergeId: target.mergeId,
      result,
    });
    if (
      response !== undefined &&
      ("result" in response
        ? ResponseValueSchema.safeParse(response.result).data?.type === "ok"
        : DomainErrorSchema.pick({ code: true }).safeParse(response.error.data)
            .data?.code === "conflict")
    )
      return;
    console.warn("motu: delos did not acknowledge the merge result");
    disconnected.abort();
  }

  async function rpc(
    method: string,
    params: object,
  ): Promise<Response | undefined> {
    if (stopped.aborted || socket.readyState !== WebSocket.OPEN)
      return undefined;
    const id = crypto.randomUUID();
    const result = Promise.withResolvers<Response | undefined>();
    const deadline = AbortSignal.any([stopped, AbortSignal.timeout(5_000)]);
    const cancel = () => result.resolve(undefined);
    pending.set(id, result.resolve);
    deadline.addEventListener("abort", cancel, { once: true });
    try {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return await result.promise;
    } finally {
      pending.delete(id);
      deadline.removeEventListener("abort", cancel);
    }
  }

  async function flush(): Promise<boolean> {
    while (!stopped.aborted) {
      const next = motu.peek();
      if (next === undefined) return true;
      const response = await rpc("motu.report", next);
      if (response === undefined) return false;
      const accepted =
        "result" in response &&
        ResponseValueSchema.safeParse(response.result).data?.type === "ok";
      if (!accepted) console.warn("motu: delos rejected a work event");
      motu.acknowledge(next, accepted);
    }
    return false;
  }
}

async function beforeDeadline(
  result: PromiseWithResolvers<boolean>,
  signal: AbortSignal,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  if (deadline.aborted) return false;
  const cancel = () => result.resolve(false);
  deadline.addEventListener("abort", cancel, { once: true });
  try {
    return await result.promise;
  } finally {
    deadline.removeEventListener("abort", cancel);
  }
}
