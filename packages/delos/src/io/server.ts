import {
  AuthSchema,
  ClientMessageSchema,
  type MachineId,
  MotuMessageSchema,
  type Role,
  type ServerMessage,
} from "@cyclades/contract";
import type { ServerWebSocket } from "bun";
import type { createDelos } from "../control/delos";
import type { DelosConfigSchema } from "./config";
import { tokenHash } from "./credentials";
import { decodeFrame } from "./wire";

type Delos = ReturnType<typeof createDelos>;
type Peer = Parameters<Delos["query"]>[0];
type SocketData = {
  auth: { role: Role; name: string } | undefined;
  authDeadline: AbortController;
  replayDeadline: AbortController;
  machineId: MachineId | undefined;
  peer: Peer | undefined;
};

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
          send(message: ServerMessage) {
            return socket.send(JSON.stringify(message)) !== 0;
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
        try {
          handleMessage(socket, decodeFrame(frame));
        } catch {
          console.error("delos: message handling failed");
          socket.close(1011, "Internal error");
        }
      },
      close(socket) {
        const { authDeadline, replayDeadline, peer, machineId } = socket.data;
        authDeadline.abort();
        replayDeadline.abort();
        if (peer !== undefined) delos.disconnect(peer, machineId);
      },
    },
  });

  function handleMessage(
    socket: ServerWebSocket<SocketData>,
    message: unknown,
  ) {
    const { auth, peer } = socket.data;
    if (peer === undefined) throw new Error("Socket not initialized");
    if (auth === undefined) {
      const input = AuthSchema.safeParse(message);
      const identity =
        input.success && delos.authenticate(tokenHash(input.data.token));
      if (!identity) {
        peer.send({ type: "error", code: "authentication" });
        socket.close(1008, "Authentication required");
        return;
      }
      socket.data.auth = identity;
      socket.data.authDeadline.abort();
      peer.send({ type: "authenticated", role: identity.role });
      return;
    }

    const client = ClientMessageSchema.safeParse(message);
    if (client.success && delos.allows(auth.role, "client")) {
      const { requestId, command } = client.data;
      peer.send({
        type: "result",
        requestId,
        result: delos.query(peer, requestId, command),
      });
      return;
    }
    const motu = MotuMessageSchema.safeParse(message);
    if (motu.success && delos.allows(auth.role, "report")) {
      if (!handleMotu(socket, peer, auth.name, motu.data))
        peer.send({ type: "error", code: "conflict" });
      return;
    }
    const forbidden = client.success || motu.success;
    console.warn(
      forbidden ? "delos: role rejected" : "delos: invalid message ignored",
    );
    peer.send({ type: "error", code: forbidden ? "forbidden" : "invalid" });
  }

  function handleMotu(
    socket: ServerWebSocket<SocketData>,
    peer: Peer,
    name: string,
    message: ReturnType<typeof MotuMessageSchema.parse>,
  ): boolean {
    const { machineId, replayDeadline } = socket.data;
    switch (message.type) {
      case "register": {
        if (machineId !== undefined) return false;
        const id = delos.register(peer, name, message);
        if (id === undefined) return false;
        socket.data.machineId = id;
        peer.send({ type: "registered", machineId: id });
        AbortSignal.timeout(config.replayTimeoutMs).addEventListener(
          "abort",
          () => {
            try {
              console.warn("delos: motu replay timed out");
              if (delos.replayDone(id, true)) peer.send({ type: "ready" });
            } catch {
              console.error("delos: motu replay reconciliation failed");
              socket.close(1011, "Internal error");
            }
          },
          { signal: replayDeadline.signal },
        );
        return true;
      }
      case "replayDone":
        if (machineId === undefined || !delos.replayDone(machineId, false))
          return false;
        replayDeadline.abort();
        peer.send({ type: "ready" });
        return true;
      case "report":
        return (
          machineId !== undefined &&
          delos.report(machineId, message.motuSeq, message.event)
        );
      default: {
        const unreachable: never = message;
        return unreachable;
      }
    }
  }
}
