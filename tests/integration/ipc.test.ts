import { rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IpcServer, type IpcServerOptions } from "@steermate/daemon";
import { IpcClient, type IpcClientOptions } from "@steermate/extension";
import {
  DaemonInfoSchema,
  NdjsonDecoder,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolError,
  encodeNdjson,
  type Command,
  type ConnectionId,
  type EventEnvelope,
  type SessionInfo,
} from "@steermate/protocol";

import {
  createTempSocket,
  makeEvent,
  makeSession,
  runCleanups,
  waitFor,
  type Cleanup,
} from "./helpers.js";

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

interface TestServer {
  server: IpcServer;
  socketPath: string;
  dir: string;
}

async function startServer(
  options: Partial<Omit<IpcServerOptions, "socketPath">> = {},
): Promise<TestServer> {
  const temp = await createTempSocket();
  const server = new IpcServer({
    onError: () => undefined,
    ...options,
    socketPath: temp.socketPath,
  });

  await server.start();

  cleanups.push(async () => {
    await server.close();
    await rm(temp.dir, { recursive: true, force: true });
  });

  return { server, socketPath: temp.socketPath, dir: temp.dir };
}

async function connectClient(
  socketPath: string,
  options: Partial<Omit<IpcClientOptions, "socketPath">> = {},
): Promise<IpcClient> {
  const client = new IpcClient({
    onProtocolError: () => undefined,
    onListenerError: () => undefined,
    ...options,
    socketPath,
  });

  cleanups.push(() => client.close());
  await client.connect();
  return client;
}

function identityOf(session: SessionInfo) {
  return {
    instanceId: session.instanceId,
    sessionId: session.sessionId,
    generation: session.generation,
  };
}

function requireConnectionId(connectionId: ConnectionId | undefined): ConnectionId {
  if (!connectionId) {
    throw new Error("Expected a connection id");
  }

  return connectionId;
}

describe("IPC server and client", () => {
  it("handshakes, registers a session, correlates the response, and secures the socket", async () => {
    const session = makeSession();
    const { server, socketPath, dir } = await startServer({
      onRequest: (command, context) => {
        if (command.type !== "extension.register") {
          throw new ProtocolError("unknown_command", "Unexpected command");
        }

        return { accepted: true, connectionId: context.connectionId };
      },
    });

    const client = await connectClient(socketPath);

    expect(client.handshake?.version).toEqual(PROTOCOL_VERSION);
    expect(client.connectionId).toBeDefined();

    const result = await client.request({
      type: "extension.register",
      payload: { session },
    });

    expect(result.accepted).toBe(true);
    expect(result.connectionId).toBe(client.connectionId);
    expect(server.connectionCount).toBe(1);

    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);

    await client.close();
    await waitFor(() => server.connectionCount === 0, 2_000, "client disconnection");
  });

  it("supports multiple clients and routes events per connection", async () => {
    const { server, socketPath } = await startServer({
      onRequest: (command, context) => {
        if (command.type !== "extension.register") {
          throw new ProtocolError("unknown_command", "Unexpected command");
        }

        return { accepted: true, connectionId: context.connectionId };
      },
    });

    const clientA = await connectClient(socketPath);
    const clientB = await connectClient(socketPath);
    const sessionA = makeSession();
    const sessionB = makeSession();

    const registrationA = await clientA.request({
      type: "extension.register",
      payload: { session: sessionA },
    });
    const registrationB = await clientB.request({
      type: "extension.register",
      payload: { session: sessionB },
    });

    const eventsA: EventEnvelope[] = [];
    const eventsB: EventEnvelope[] = [];
    clientA.onEvent((event) => {
      eventsA.push(event);
    });
    clientB.onEvent((event) => {
      eventsB.push(event);
    });

    expect(server.connectionCount).toBe(2);
    expect(server.sendEvent(registrationA.connectionId, makeEvent(sessionA, 1))).toBe(true);
    expect(server.sendEvent(registrationB.connectionId, makeEvent(sessionB, 1))).toBe(true);

    await waitFor(() => eventsA.length === 1 && eventsB.length === 1, 2_000, "session events");

    expect(eventsA[0]?.instanceId).toBe(sessionA.instanceId);
    expect(eventsB[0]?.instanceId).toBe(sessionB.instanceId);
  });

  it("correlates concurrent requests and accepts out-of-order responses", async () => {
    const session = makeSession();
    const pending = new Map<number, (result: { receivedAt: number }) => void>();

    const { socketPath } = await startServer({
      onRequest: (command) => {
        if (command.type !== "extension.heartbeat") {
          throw new ProtocolError("unknown_command", "Unexpected command");
        }

        return new Promise<{ receivedAt: number }>((resolve) => {
          pending.set(command.payload.observedAt, resolve);
        });
      },
    });

    const client = await connectClient(socketPath);
    const target = identityOf(session);

    const first = client.request({
      type: "extension.heartbeat",
      payload: { target, observedAt: 1 },
    });
    const second = client.request({
      type: "extension.heartbeat",
      payload: { target, observedAt: 2 },
    });

    await waitFor(() => pending.has(1) && pending.has(2), 2_000, "concurrent request handlers");

    pending.get(2)?.({ receivedAt: 200 });
    pending.get(1)?.({ receivedAt: 100 });

    expect(await second).toEqual({ receivedAt: 200 });
    expect(await first).toEqual({ receivedAt: 100 });
  });

  it("delivers events while a request is still pending", async () => {
    const session = makeSession();
    const event = makeEvent(session, 7, "event during request");
    let resolveHandler: ((result: { receivedAt: number }) => void) | undefined;
    let handlerStarted = false;

    const { socketPath } = await startServer({
      onRequest: (command, context) => {
        if (command.type !== "extension.heartbeat") {
          throw new ProtocolError("unknown_command", "Unexpected command");
        }

        handlerStarted = true;

        if (!context.sendEvent(event)) {
          throw new ProtocolError("internal_error", "Failed to send event");
        }

        return new Promise<{ receivedAt: number }>((resolve) => {
          resolveHandler = resolve;
        });
      },
    });

    const client = await connectClient(socketPath);
    let receivedEvent: EventEnvelope | undefined;
    let requestSettled = false;

    client.onEvent((message) => {
      receivedEvent = message;
    });

    const request = client
      .request({
        type: "extension.heartbeat",
        payload: { target: identityOf(session), observedAt: 1 },
      })
      .finally(() => {
        requestSettled = true;
      });

    await waitFor(() => handlerStarted, 2_000, "request handler");
    await waitFor(() => receivedEvent !== undefined, 2_000, "event during request");

    expect(receivedEvent?.sequence).toBe(7);
    expect(requestSettled).toBe(false);

    if (!resolveHandler) {
      throw new Error("Expected the handler to be pending");
    }

    resolveHandler({ receivedAt: 123 });
    expect(await request).toEqual({ receivedAt: 123 });
  });

  it("returns safe failed responses for handler protocol errors", async () => {
    const { socketPath } = await startServer({
      onRequest: () => {
        throw new ProtocolError("invalid_session_identity", "Unknown session");
      },
    });
    const client = await connectClient(socketPath);

    await expect(
      client.request({
        type: "extension.heartbeat",
        payload: { target: identityOf(makeSession()), observedAt: 1 },
      }),
    ).rejects.toMatchObject({
      code: "invalid_session_identity",
      message: "Unknown session",
    });
  });

  it("does not expose unexpected handler details over the wire", async () => {
    const { socketPath } = await startServer({
      onRequest: () => {
        throw new Error("secret local detail");
      },
    });
    const client = await connectClient(socketPath);
    const rejection = await client
      .request({
        type: "extension.heartbeat",
        payload: { target: identityOf(makeSession()), observedAt: 1 },
      })
      .catch((error: unknown) => error);

    expect(rejection).toMatchObject({
      code: "internal_error",
      message: "Command handler failed",
    });
    expect(String(rejection)).not.toContain("secret local detail");
  });

  it("times out outstanding requests", async () => {
    const { socketPath } = await startServer({
      onRequest: () => new Promise(() => undefined),
    });

    const client = await connectClient(socketPath, { requestTimeoutMs: 25 });

    await expect(
      client.request(
        {
          type: "extension.heartbeat",
          payload: { target: identityOf(makeSession()), observedAt: 1 },
        },
        { timeoutMs: 25 },
      ),
    ).rejects.toMatchObject({ code: "request_timeout" });
  });

  it("rejects outstanding requests when the server closes", async () => {
    const session = makeSession();
    let handlerStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });

    const { server, socketPath } = await startServer({
      onRequest: () => {
        handlerStarted?.();
        return new Promise(() => undefined);
      },
    });

    const client = await connectClient(socketPath);
    const request = client.request({
      type: "extension.heartbeat",
      payload: { target: identityOf(session), observedAt: 1 },
    });
    const requestRejection = expect(request).rejects.toMatchObject({
      code: "connection_closed",
    });

    await started;
    await server.close();

    await requestRejection;
    expect(client.isConnected).toBe(false);
  });

  it("isolates listener failures", async () => {
    const session = makeSession();
    const listenerError = vi.fn();
    const { server, socketPath } = await startServer();
    const client = await connectClient(socketPath, { onListenerError: listenerError });
    let received = 0;

    client.onEvent(() => {
      throw new Error("listener failed");
    });
    client.onEvent(() => {
      received += 1;
    });

    server.broadcastEvent(makeEvent(session, 1));
    await waitFor(() => received === 1, 2_000, "event listener dispatch");

    expect(listenerError).toHaveBeenCalledTimes(1);
    expect(client.isConnected).toBe(true);
  });

  it("returns a predictable error when the socket is unavailable", async () => {
    const temp = await createTempSocket();
    const client = new IpcClient({
      socketPath: join(temp.dir, "missing.sock"),
      onProtocolError: () => undefined,
    });

    cleanups.push(async () => {
      await client.close();
      await rm(temp.dir, { recursive: true, force: true });
    });

    await expect(client.connect()).rejects.toMatchObject({ code: "connection_closed" });
  });

  it("sends client events to the server event handler", async () => {
    const session = makeSession();
    let received: EventEnvelope | undefined;
    const { socketPath } = await startServer({
      onEvent: (event) => {
        received = event;
      },
    });
    const client = await connectClient(socketPath);
    const event = makeEvent(session, 3, "client event");

    client.sendEvent(event);

    await waitFor(() => received !== undefined, 2_000, "client event delivery");
    expect(received?.instanceId).toBe(session.instanceId);
    expect(received?.event.type).toBe("session.notice");
  });

  it("supports server-initiated requests with client handlers", async () => {
    const { server, socketPath } = await startServer();
    const daemon = DaemonInfoSchema.parse({
      instanceId: "daemon-test",
      pid: process.pid,
      startedAt: 1,
      protocolVersion: PROTOCOL_VERSION,
    });
    const client = await connectClient(socketPath, {
      onRequest: (command) => {
        if (command.type !== "daemon.info") {
          throw new ProtocolError("command_not_available", "Unexpected command");
        }

        return { daemon };
      },
    });

    const result = await server.request(requireConnectionId(client.connectionId), {
      type: "daemon.info",
      payload: {},
    });

    expect(result.daemon.instanceId).toBe(daemon.instanceId);
  });

  it("rejects a server-initiated request when the client handler throws", async () => {
    const { server, socketPath } = await startServer();
    const client = await connectClient(socketPath, {
      onRequest: () => {
        throw new ProtocolError("invalid_session_identity", "No session");
      },
    });

    await expect(
      server.request(requireConnectionId(client.connectionId), {
        type: "daemon.info",
        payload: {},
      }),
    ).rejects.toMatchObject({ code: "invalid_session_identity" });
  });

  it("times out and rejects server-initiated requests on disconnect", async () => {
    const { server, socketPath } = await startServer();
    let handlerStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    const client = await connectClient(socketPath, {
      onRequest: () => {
        handlerStarted?.();
        return new Promise(() => undefined);
      },
    });
    const connectionId = requireConnectionId(client.connectionId);

    await expect(
      server.request(connectionId, { type: "daemon.info", payload: {} }, { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "request_timeout" });

    await started;
    const pending = server.request(connectionId, { type: "daemon.info", payload: {} });
    const rejection = expect(pending).rejects.toMatchObject({ code: "connection_closed" });
    await client.close();
    await rejection;
  });

  it("rejects a client response with an invalid command result", async () => {
    const { server, socketPath } = await startServer();
    const client = await connectClient(socketPath, {
      onRequest: () => ({ daemon: { invalid: true } }),
    });

    await expect(
      server.request(requireConnectionId(client.connectionId), {
        type: "daemon.info",
        payload: {},
      }),
    ).rejects.toMatchObject({ code: "internal_error" });
  });

  it("stops delivering events after a listener unsubscribes", async () => {
    const session = makeSession();
    const { server, socketPath } = await startServer();
    const client = await connectClient(socketPath);
    const firstListener = vi.fn();
    const unsubscribe = client.onEvent(firstListener);

    server.broadcastEvent(makeEvent(session, 1));
    await waitFor(() => firstListener.mock.calls.length === 1, 2_000, "first event");

    unsubscribe();

    const secondEvent = new Promise<EventEnvelope>((resolve) => {
      client.onEvent(resolve);
    });

    server.broadcastEvent(makeEvent(session, 2));
    await secondEvent;

    expect(firstListener).toHaveBeenCalledTimes(1);
  });

  it("rejects outstanding requests when the client closes", async () => {
    const session = makeSession();
    let handlerStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });

    const { socketPath } = await startServer({
      onRequest: () => {
        handlerStarted?.();
        return new Promise(() => undefined);
      },
    });

    const client = await connectClient(socketPath);
    const request = client.request({
      type: "extension.heartbeat",
      payload: { target: identityOf(session), observedAt: 1 },
    });
    const requestRejection = expect(request).rejects.toMatchObject({
      code: "connection_closed",
    });

    await started;
    await client.close();

    await requestRejection;
  });

  it("rejects a server that selects an incompatible protocol version", async () => {
    const temp = await createTempSocket();
    const server = createServer((socket) => {
      const decoder = new NdjsonDecoder();

      socket.on("data", (chunk) => {
        let messages: unknown[];

        try {
          messages = decoder.push(chunk);
        } catch {
          socket.destroy();
          return;
        }

        for (const message of messages) {
          if (
            typeof message === "object" &&
            message !== null &&
            "type" in message &&
            message.type === "handshake" &&
            "requestId" in message &&
            typeof message.requestId === "string"
          ) {
            socket.write(
              encodeNdjson({
                type: "handshake_response",
                requestId: message.requestId,
                timestamp: Date.now(),
                protocol: PROTOCOL_NAME,
                version: { major: 2, minor: 0 },
                role: "extension",
                connectionId: "connection-1",
              }),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(temp.socketPath, () => {
        resolve();
      });
    });

    cleanups.push(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await rm(temp.dir, { recursive: true, force: true });
    });

    const client = new IpcClient({
      socketPath: temp.socketPath,
      onProtocolError: () => undefined,
    });

    cleanups.push(() => client.close());

    await expect(client.connect()).rejects.toMatchObject({
      code: "unsupported_protocol_version",
    });
  });

  it("removes the socket file during shutdown", async () => {
    const { server, socketPath } = await startServer();

    await server.close();

    await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects requests against an unregistered command through the handler boundary", async () => {
    const { socketPath } = await startServer();
    const client = await connectClient(socketPath);
    const command = {
      type: "extension.heartbeat",
      payload: { target: identityOf(makeSession()), observedAt: 1 },
    } satisfies Command;

    await expect(client.request(command)).rejects.toMatchObject({ code: "unknown_command" });
  });

  it("requires callers to supply a valid connection id for targeted events", async () => {
    const { server, socketPath } = await startServer();
    const client = await connectClient(socketPath);

    expect(
      server.sendEvent(requireConnectionId(client.connectionId), makeEvent(makeSession())),
    ).toBe(true);
    expect(server.sendEvent("missing-connection", makeEvent(makeSession()))).toBe(false);
  });
});
