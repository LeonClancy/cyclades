import {
  ActorSchema,
  AuthParamsSchema,
  ClientCommandSchema,
  ClientMethods,
  type DomainErrorSchema,
  type MachineId,
  MotuArchonCallParamsSchema,
  MotuChatReportParamsSchema,
  MotuDeployReportParamsSchema,
  MotuMergeReportParamsSchema,
  MotuRegisterParamsSchema,
  MotuReportParamsSchema,
  type Result,
  type RpcCall,
  RpcCallSchema,
  RpcCode,
  type RpcError,
  SubscribeParamsSchema,
} from "@cyclades/contract";
import type { ServerWebSocket } from "bun";
import { z } from "zod";
import { type createDelos, hashCredential } from "../control/delos";
import type { DelosConfigSchema } from "./config";
import { decodeFrame, encodeFrame } from "./wire";

type Delos = ReturnType<typeof createDelos>;
type Peer = Parameters<Delos["query"]>[0];
type SocketData = {
  auth: ReturnType<Delos["authenticate"]>;
  authDeadline: AbortController;
  replayDeadline: AbortController;
  machineId: MachineId | undefined;
  peer: Peer | undefined;
};

const invalidParams = {
  error: { code: RpcCode.invalidParams, message: "Invalid params" },
};
const wrongCallKind = {
  error: { code: RpcCode.invalidRequest, message: "Invalid request" },
};
const ok = { result: { type: "ok" } };
const NoParamsSchema = z.strictObject({});
const ClientParamsSchema = z.looseObject({
  type: z.never().optional(),
  actor: ActorSchema.optional(),
});

function domainFailure(
  code: z.infer<typeof DomainErrorSchema>["code"],
  message: string,
) {
  return { error: { code: RpcCode.domain, message, data: { code } } };
}

function resultReply(result: Result) {
  return result.ok
    ? { result: result.value }
    : domainFailure(result.error.code, result.error.message);
}

export function listen(
  config: ReturnType<typeof DelosConfigSchema.parse>,
  delos: Delos,
) {
  return Bun.serve<SocketData>({
    hostname: config.host,
    port: config.port,
    fetch(request, server) {
      if (new URL(request.url).pathname !== "/")
        return new Response(null, { status: 404 });
      if (
        server.upgrade(request, {
          data: {
            auth: undefined,
            machineId: undefined,
            peer: undefined,
            authDeadline: new AbortController(),
            replayDeadline: new AbortController(),
          },
        })
      )
        return undefined;
      return new Response(null, { status: 426 });
    },
    websocket: {
      idleTimeout: 0,
      maxPayloadLength: 1024 * 1024,
      closeOnBackpressureLimit: true,
      open(socket) {
        socket.data.peer = {
          close() {
            try {
              disconnect(socket);
            } finally {
              socket.close(1008, "Token revoked");
            }
          },
          sendChatReply(params) {
            return send(socket, { method: "chat.reply", params });
          },
          sendChatCommand({ type, ...params }) {
            return send(socket, { method: `exec.${type}`, params });
          },
          sendDeployCommand({ method, params }) {
            return send(socket, { method, params });
          },
          sendDeployUpdate(subscriptionId, update) {
            return send(socket, {
              method: "deploy.update",
              params: { subscriptionId, update },
            });
          },
          sendMergeCommand(params) {
            return send(socket, { method: "exec.merge", params });
          },
          sendMergeUpdate(params) {
            return send(socket, { method: "merge.update", params });
          },
          sendEvent(subscriptionId, record) {
            return send(socket, {
              method: "events.push",
              params: { subscriptionId, record },
            });
          },
          sendCommand(command, motuSeq) {
            const { type, ...params } = command;
            return send(socket, {
              method: `exec.${type}`,
              params: { ...params, motuSeq },
            });
          },
        };
        AbortSignal.timeout(config.authTimeoutMs).addEventListener(
          "abort",
          () => {
            socket.close(1008, "Authentication required");
          },
          { signal: socket.data.authDeadline.signal },
        );
      },
      message(socket, frame) {
        if (socket.data.peer === undefined) return;
        try {
          const decoded = decodeFrame(frame);
          const call = decoded.ok
            ? RpcCallSchema.safeParse(decoded.value)
            : undefined;
          if (!decoded.ok) {
            console.warn("delos: RPC parse error");
            send(socket, {
              id: null,
              error: { code: RpcCode.parseError, message: "Parse error" },
            });
          } else if (!call?.success) {
            console.warn("delos: invalid RPC request");
            send(socket, { id: null, ...wrongCallKind });
          } else {
            const reply = handleCall(socket, call.data);
            if ("error" in reply)
              console.warn("delos: RPC rejected", reply.error.code);
            if ("id" in call.data) send(socket, { id: call.data.id, ...reply });
          }
          if (socket.data.auth === undefined)
            socket.close(1008, "Authentication required");
        } catch {
          console.error("delos: message handling failed");
          socket.close(1011, "Internal error");
        }
      },
      close: disconnect,
    },
  });

  function disconnect(socket: ServerWebSocket<SocketData>) {
    const { authDeadline, replayDeadline, peer, machineId } = socket.data;
    socket.data.peer = undefined;
    authDeadline.abort();
    replayDeadline.abort();
    if (peer !== undefined) delos.disconnect(peer, machineId);
  }

  function handleCall(
    socket: ServerWebSocket<SocketData>,
    call: RpcCall,
  ): { result: unknown } | { error: RpcError } {
    const { auth, peer, machineId, replayDeadline } = socket.data;
    if (peer === undefined) throw new Error("Socket not initialized");
    const { method } = call;
    const params = call.params === undefined ? {} : call.params;
    const request = "id" in call;

    if (auth === undefined) {
      if (method !== "auth.login" || !request)
        return domainFailure("forbidden", "Authentication required.");
      const input = AuthParamsSchema.safeParse(params);
      if (!input.success) return invalidParams;
      const identity = delos.authenticate(
        peer,
        hashCredential(input.data.token),
      );
      if (identity === undefined)
        return domainFailure("forbidden", "Delos rejected the token.");
      socket.data.auth = identity;
      socket.data.authDeadline.abort();
      return { result: { role: identity.role } };
    }

    if (method === "auth.login")
      return domainFailure("forbidden", "Connection is already authenticated.");

    if (
      method === "motu.register" ||
      method === "motu.report" ||
      method === "motu.replayDone" ||
      method === "motu.chatReport" ||
      method === "motu.mergeReport" ||
      method === "motu.deployReport" ||
      method === "motu.archonCall"
    ) {
      if (!delos.allows(auth.role, "report"))
        return domainFailure("forbidden", "Role cannot call this method.");
      if (method === "motu.deployReport") {
        if (!request) return wrongCallKind;
        if (machineId === undefined)
          return domainFailure("forbidden", "Machine registration required.");
        const input = MotuDeployReportParamsSchema.safeParse(params);
        return input.success
          ? resultReply(delos.deployReport(peer, machineId, input.data))
          : invalidParams;
      }
      if (method === "motu.mergeReport") {
        if (!request) return wrongCallKind;
        if (machineId === undefined)
          return domainFailure("forbidden", "Machine registration required.");
        const input = MotuMergeReportParamsSchema.safeParse(params);
        return input.success
          ? resultReply(delos.mergeReport(machineId, input.data))
          : invalidParams;
      }
      if (method === "motu.chatReport" || method === "motu.archonCall") {
        if (!request) return wrongCallKind;
        if (machineId === undefined)
          return domainFailure("forbidden", "Machine registration required.");
        if (method === "motu.chatReport") {
          const input = MotuChatReportParamsSchema.safeParse(params);
          return input.success
            ? resultReply(delos.chatReport(machineId, input.data))
            : invalidParams;
        }
        const input = MotuArchonCallParamsSchema.safeParse(params);
        return input.success
          ? resultReply(delos.archonCall(machineId, input.data))
          : invalidParams;
      }
      if (method === "motu.report") {
        if (!request) return wrongCallKind;
        const input = MotuReportParamsSchema.safeParse(params);
        if (!input.success) return invalidParams;
        const { motuSeq, event } = input.data;
        return machineId !== undefined &&
          delos.report(machineId, motuSeq, event)
          ? ok
          : domainFailure("conflict", "Work event rejected.");
      }

      if (method === "motu.replayDone") {
        if (request) return wrongCallKind;
        if (!NoParamsSchema.safeParse(params).success) return invalidParams;
        if (machineId === undefined || !delos.replayDone(machineId, false))
          return domainFailure("conflict", "Replay is incomplete.");
        replayDeadline.abort();
        send(socket, { method: "motu.ready" });
        return ok;
      }

      if (!request) return wrongCallKind;
      const input = MotuRegisterParamsSchema.safeParse(params);
      if (!input.success) return invalidParams;
      const id =
        machineId === undefined &&
        delos.register(peer, auth.name, { type: "register", ...input.data });
      if (!id)
        return domainFailure("conflict", "Machine registration rejected.");
      socket.data.machineId = id;
      AbortSignal.timeout(config.replayTimeoutMs).addEventListener(
        "abort",
        () => onReplayTimeout(socket, id),
        { signal: replayDeadline.signal },
      );
      return { result: { machineId: id } };
    }

    const entry = Object.entries(ClientMethods).find(
      ([, candidate]) => candidate === method,
    );
    if (entry === undefined)
      return {
        error: { code: RpcCode.methodNotFound, message: "Method not found" },
      };
    if (!request) return wrongCallKind;
    if (auth.role === "motu")
      return domainFailure("forbidden", "Role cannot call this method.");

    const [type] = entry;
    const input = ClientParamsSchema.safeParse(params);
    if (!input.success) return invalidParams;
    const { actor, ...commandParams } = input.data;
    const command =
      type === "subscribe"
        ? SubscribeParamsSchema.safeParse(commandParams)
        : ClientCommandSchema.safeParse({ ...commandParams, type });
    if (!command.success) return invalidParams;
    const query =
      "type" in command.data
        ? command.data
        : ({ type: "subscribe", ...command.data } as const);
    if (query.type === "subscribe" && !("subscriptionId" in query))
      return invalidParams;
    return resultReply(delos.query(peer, auth, actor, query));
  }

  function onReplayTimeout(socket: ServerWebSocket<SocketData>, id: MachineId) {
    try {
      console.warn("delos: motu replay timed out");
      if (delos.replayDone(id, true)) send(socket, { method: "motu.ready" });
    } catch {
      console.error("delos: motu replay reconciliation failed");
      socket.close(1011, "Internal error");
    }
  }
}

function send(socket: ServerWebSocket<SocketData>, message: object): boolean {
  return socket.send(encodeFrame(message)) !== 0;
}
