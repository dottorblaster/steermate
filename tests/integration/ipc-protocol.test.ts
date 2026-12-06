import { rm } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { IpcServer, type IpcServerOptions } from "@steermate/daemon";
import { PROTOCOL_VERSION, type SessionInfo } from "@steermate/protocol";

import {
  RawClient,
  createTempSocket,
  makeHandshake,
  makeSession,
  runCleanups,
  type Cleanup,
} from "./helpers.js";

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

async function startServer(
  options: Partial<Omit<IpcServerOptions, "socketPath">> = {},
): Promise<string> {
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

  return temp.socketPath;
}

async function connectRaw(socketPath: string): Promise<RawClient> {
  const client = await RawClient.connect(socketPath);
  cleanups.push(() => client.close());
  return client;
}

function identityOf(session: SessionInfo) {
  return {
    instanceId: session.instanceId,
    sessionId: session.sessionId,
    generation: session.generation,
  };
}

function requestEnvelope(
  requestId: string,
  command: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "request",
    requestId,
    timestamp: Date.now(),
    command,
  };
}

describe("IPC protocol failures", () => {
  it("rejects an incompatible protocol version", async () => {
    const socketPath = await startServer();
    const client = await connectRaw(socketPath);

    client.send(
      makeHandshake({
        version: { major: 2, minor: 0 },
      }),
    );

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      error: { code: "unsupported_protocol_version" },
    });
    await client.waitForClose();
  });

  it("rejects a newer minor protocol version", async () => {
    const socketPath = await startServer();
    const client = await connectRaw(socketPath);

    client.send(
      makeHandshake({
        version: { major: PROTOCOL_VERSION.major, minor: PROTOCOL_VERSION.minor + 1 },
      }),
    );

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      error: { code: "unsupported_protocol_version" },
    });
    await client.waitForClose();
  });

  it("rejects a browser role on the extension socket", async () => {
    const socketPath = await startServer();
    const client = await connectRaw(socketPath);

    client.send(makeHandshake({ role: "browser" }));

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      error: { code: "invalid_handshake" },
    });
    await client.waitForClose();
  });

  it("requires a handshake before application messages", async () => {
    const socketPath = await startServer();
    const client = await connectRaw(socketPath);

    client.send(
      requestEnvelope("request-before-handshake", {
        type: "extension.register",
        payload: { session: makeSession() },
      }),
    );

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      requestId: "request-before-handshake",
      error: { code: "invalid_handshake" },
    });
    await client.waitForClose();
  });

  it("rejects malformed JSON and closes the connection", async () => {
    const socketPath = await startServer();
    const client = await connectRaw(socketPath);

    client.sendRaw('{"type":"handshake"\n');

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      error: { code: "invalid_json" },
    });
    await client.waitForClose();
  });

  it("rejects invalid UTF-8 and closes the connection", async () => {
    const socketPath = await startServer();
    const client = await connectRaw(socketPath);

    client.sendRaw(new Uint8Array([0xff, 0xfe, 0x0a]));

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      error: { code: "invalid_encoding" },
    });
    await client.waitForClose();
  });

  it("rejects oversized frames and closes the connection", async () => {
    const socketPath = await startServer({
      maxFrameBytes: 32,
      maxBufferBytes: 256,
    });
    const client = await connectRaw(socketPath);

    client.sendRaw(`{"value":"${"x".repeat(100)}"}\n`);

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      error: { code: "message_too_large" },
    });
    await client.waitForClose();
  });

  it("times out connections that never complete the handshake", async () => {
    const socketPath = await startServer({
      handshakeTimeoutMs: 30,
    });
    const client = await connectRaw(socketPath);

    expect(await client.nextMessage(1_000)).toMatchObject({
      type: "protocol_error",
      error: { code: "invalid_handshake" },
    });
    await client.waitForClose();
  });

  it("reports unknown commands without closing a handshaken connection", async () => {
    const session = makeSession();
    const socketPath = await startServer({
      onRequest: (command) => {
        if (command.type !== "extension.heartbeat") {
          throw new Error("unexpected command");
        }

        return { receivedAt: 42 };
      },
    });
    const client = await connectRaw(socketPath);

    const handshake = makeHandshake();
    client.send(handshake);
    expect(await client.nextMessage()).toMatchObject({
      type: "handshake_response",
      version: PROTOCOL_VERSION,
    });

    client.send(
      requestEnvelope("request-unknown", {
        type: "extension.unknown",
        payload: {},
      }),
    );

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      requestId: "request-unknown",
      error: { code: "unknown_command" },
    });

    client.send(
      requestEnvelope("request-heartbeat", {
        type: "extension.heartbeat",
        payload: { target: identityOf(session), observedAt: 1 },
      }),
    );

    expect(await client.nextMessage()).toMatchObject({
      type: "response",
      requestId: "request-heartbeat",
      ok: true,
      result: { receivedAt: 42 },
    });
  });

  it("reports malformed application messages without closing a handshaken connection", async () => {
    const socketPath = await startServer({
      onRequest: () => ({ receivedAt: 1 }),
    });
    const client = await connectRaw(socketPath);

    client.send(makeHandshake());
    await client.nextMessage();

    client.send({
      type: "request",
      requestId: "request-invalid",
      timestamp: Date.now(),
    });

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      requestId: "request-invalid",
      error: { code: "invalid_message" },
    });

    client.send(
      requestEnvelope("request-heartbeat", {
        type: "extension.heartbeat",
        payload: { target: identityOf(makeSession()), observedAt: 1 },
      }),
    );

    expect(await client.nextMessage()).toMatchObject({
      type: "response",
      requestId: "request-heartbeat",
      ok: true,
    });
  });

  it("rejects a malformed handshake", async () => {
    const socketPath = await startServer();
    const client = await connectRaw(socketPath);

    client.send({ ...makeHandshake(), role: undefined });

    expect(await client.nextMessage()).toMatchObject({
      type: "protocol_error",
      error: { code: "invalid_handshake" },
    });
    await client.waitForClose();
  });
});
