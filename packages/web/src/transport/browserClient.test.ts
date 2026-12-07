import { describe, expect, it } from "vitest";

import { BrowserStreamIdentitySchema, PROTOCOL_NAME, PROTOCOL_VERSION } from "@steermate/protocol";

import { BrowserClient, type SocketLike } from "./browserClient.js";
import { SteermateError } from "../lib/errors.js";

const stream = BrowserStreamIdentitySchema.parse({
  daemonInstanceId: "daemon-1",
  instanceId: "instance-1",
  sessionId: "session-1",
  generation: 1,
});

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sendCalls: unknown[] = [];
  closeCode: number | undefined;

  send(data: string): void {
    this.sendCalls.push(JSON.parse(data));
  }

  close(code?: number): void {
    this.closeCode = code;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: "", wasClean: true } as CloseEvent);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent);
  }

  respondHandshake(requestId = "request-1"): void {
    this.message({
      type: "handshake_response",
      requestId,
      timestamp: Date.now(),
      protocol: PROTOCOL_NAME,
      version: PROTOCOL_VERSION,
      role: "browser",
      connectionId: "connection-1",
    });
  }

  failClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: "network", wasClean: false } as CloseEvent);
  }
}

function makeClient(
  socket: FakeSocket,
  overrides: Partial<ConstructorParameters<typeof BrowserClient>[0]> = {},
) {
  let counter = 0;
  return new BrowserClient({
    url: "ws://test/ws",
    webSocketFactory: () => socket,
    createRequestId: () => `request-${++counter}`,
    ...overrides,
  });
}

describe("browser transport client", () => {
  it("performs the handshake and correlates requests", async () => {
    const socket = new FakeSocket();
    const client = makeClient(socket);
    const connected = client.connect();
    socket.open();
    socket.respondHandshake();
    await connected;
    expect(client.isReady).toBe(true);

    const request = client.request({ type: "sessions.list", payload: {} });
    const sent = socket.sendCalls.at(-1) as {
      requestId: string;
      command: { type: string };
    };
    expect(sent.command.type).toBe("sessions.list");
    socket.message({
      type: "response",
      requestId: sent.requestId,
      timestamp: Date.now(),
      ok: true,
      result: { sessions: [] },
    });
    await expect(request).resolves.toEqual({ sessions: [] });
    client.close();
  });

  it("rejects structured command errors", async () => {
    const socket = new FakeSocket();
    const client = makeClient(socket);
    const connected = client.connect();
    socket.open();
    socket.respondHandshake();
    await connected;

    const request = client.request({ type: "sessions.list", payload: {} });
    const sent = socket.sendCalls.at(-1) as { requestId: string };
    socket.message({
      type: "response",
      requestId: sent.requestId,
      timestamp: Date.now(),
      ok: false,
      error: { code: "not_authorized", message: "No" },
    });
    await expect(request).rejects.toMatchObject({ code: "not_authorized" });
    client.close();
  });

  it("times out requests with an uncertain outcome", async () => {
    const socket = new FakeSocket();
    const client = makeClient(socket);
    const connected = client.connect();
    socket.open();
    socket.respondHandshake();
    await connected;

    const request = client.request(
      { type: "session.steer", payload: { target: stream, message: "go" } as never },
      { timeoutMs: 10 },
    );
    await expect(request).rejects.toMatchObject({ code: "request_timeout", uncertain: true });
    client.close();
  });

  it("dispatches validated events, resync messages, and notices", async () => {
    const socket = new FakeSocket();
    const events: string[] = [];
    const resyncs: string[] = [];
    const notices: string[] = [];
    const client = makeClient(socket, {
      onEvent: (event) => events.push(event.event.type),
      onResync: (message) => resyncs.push(message.reason),
      onNotice: (message) => notices.push(message.code),
    });
    const connected = client.connect();
    socket.open();
    socket.respondHandshake();
    await connected;

    socket.message({
      type: "session_event",
      subscriptionId: "sub-1",
      stream,
      sequence: 1,
      timestamp: Date.now(),
      event: { type: "agent.started" },
    });
    socket.message({
      type: "session.resync_required",
      subscriptionId: "sub-1",
      reason: "replay_gap",
    });
    socket.message({
      type: "browser.notice",
      level: "warning",
      code: "daemon_shutdown",
      message: "bye",
    });
    expect(events).toEqual(["agent.started"]);
    expect(resyncs).toEqual(["replay_gap"]);
    expect(notices).toEqual(["daemon_shutdown"]);
    client.close();
  });

  it("rejects incompatible protocol versions", async () => {
    const socket = new FakeSocket();
    const client = makeClient(socket);
    const connected = client.connect();
    socket.open();
    socket.message({
      type: "handshake_response",
      requestId: "request-1",
      timestamp: Date.now(),
      protocol: PROTOCOL_NAME,
      version: { major: 1, minor: 2 },
      role: "browser",
      connectionId: "connection-1",
    });
    await expect(connected).rejects.toMatchObject({ code: "unsupported_protocol_version" });
  });

  it("rejects pending requests when the socket closes", async () => {
    const socket = new FakeSocket();
    const client = makeClient(socket);
    const connected = client.connect();
    socket.open();
    socket.respondHandshake();
    await connected;

    const request = client.request({ type: "sessions.list", payload: {} });
    socket.failClose();
    await expect(request).rejects.toMatchObject({ code: "connection_closed" });
    expect(client.isReady).toBe(false);
  });

  it("reports malformed incoming envelopes without trusting them", async () => {
    const socket = new FakeSocket();
    const protocolErrors: string[] = [];
    const client = makeClient(socket, {
      onProtocolError: (code) => protocolErrors.push(code),
    });
    const connected = client.connect();
    socket.open();
    socket.respondHandshake();
    await connected;
    socket.onmessage?.({ data: JSON.stringify({ type: "not-real" }) } as MessageEvent);
    expect(protocolErrors).toEqual(["invalid_message"]);
    client.close();
  });

  it("does not retry commands by itself", async () => {
    const socket = new FakeSocket();
    const client = makeClient(socket);
    const connected = client.connect();
    socket.open();
    socket.respondHandshake();
    await connected;
    const request = client.request({ type: "sessions.list", payload: {} }, { timeoutMs: 5 });
    await expect(request).rejects.toBeInstanceOf(SteermateError);
    expect(socket.sendCalls.filter((value) => "command" in (value as object))).toHaveLength(1);
    client.close();
  });
});
