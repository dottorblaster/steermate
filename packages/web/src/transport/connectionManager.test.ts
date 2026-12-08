import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROTOCOL_NAME, PROTOCOL_VERSION } from "@steermate/protocol";

import { BrowserClient, type SocketLike } from "./browserClient.js";
import { SteermateConnection, type ConnectionState } from "./connectionManager.js";

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  send(): void {}

  close(code?: number): void {
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: "", wasClean: true } as CloseEvent);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  handshake(): void {
    this.onmessage?.({
      data: JSON.stringify({
        type: "handshake_response",
        requestId: "request-1",
        timestamp: Date.now(),
        protocol: PROTOCOL_NAME,
        version: PROTOCOL_VERSION,
        role: "browser",
        connectionId: "connection-1",
      }),
    } as MessageEvent);
  }

  fail(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "network", wasClean: false } as CloseEvent);
  }
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("browser connection manager", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects once with bounded backoff and stops cleanly", async () => {
    const sockets: FakeSocket[] = [];
    const states: ConnectionState[] = [];
    let connected = 0;

    const manager = new SteermateConnection({
      checkAuth: async () => ({ authenticated: true }),
      createClient: (options) =>
        new BrowserClient({
          ...options,
          webSocketFactory: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
          },
          createRequestId: () => "request-1",
        }),
      onState: (state) => states.push(state),
      onConnected: () => {
        connected += 1;
      },
      onEvent: () => undefined,
      onResync: () => undefined,
      onNotice: () => undefined,
      onAuthRequired: () => undefined,
      initialDelayMs: 100,
      maxDelayMs: 100,
      jitterRatio: 0,
    });

    manager.start();
    await flush();
    expect(sockets).toHaveLength(1);
    sockets[0]?.open();
    sockets[0]?.handshake();
    await flush();
    expect(manager.state).toBe("connected");
    expect(connected).toBe(1);

    sockets[0]?.fail();
    await flush();
    expect(manager.state).toBe("reconnecting");

    vi.advanceTimersByTime(100);
    await flush();
    expect(sockets).toHaveLength(2);
    sockets[1]?.open();
    sockets[1]?.handshake();
    await flush();
    expect(manager.state).toBe("connected");

    manager.stop();
    expect(manager.state).toBe("stopped");
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(sockets).toHaveLength(2);
    expect(states).toContain("connecting");
    expect(states).toContain("reconnecting");
  });

  it("replaces the active socket when reconnect is requested", async () => {
    const sockets: FakeSocket[] = [];
    const manager = new SteermateConnection({
      checkAuth: async () => ({ authenticated: true }),
      createClient: (options) =>
        new BrowserClient({
          ...options,
          webSocketFactory: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
          },
          createRequestId: () => "request-1",
        }),
      onState: () => undefined,
      onConnected: () => undefined,
      onEvent: () => undefined,
      onResync: () => undefined,
      onNotice: () => undefined,
      onAuthRequired: () => undefined,
      initialDelayMs: 100,
      maxDelayMs: 100,
      jitterRatio: 0,
    });

    manager.start();
    await flush();
    sockets[0]?.open();
    sockets[0]?.handshake();
    await flush();
    expect(manager.state).toBe("connected");

    manager.reconnect();
    await flush();
    expect(manager.state).toBe("reconnecting");
    expect(sockets[0]?.readyState).toBe(3);

    vi.advanceTimersByTime(100);
    await flush();
    expect(sockets).toHaveLength(2);
    sockets[1]?.open();
    sockets[1]?.handshake();
    await flush();
    expect(manager.state).toBe("connected");

    manager.stop();
  });

  it("stops retrying when authentication is required", async () => {
    const states: ConnectionState[] = [];
    let authRequired = 0;
    const manager = new SteermateConnection({
      checkAuth: async () => ({ authenticated: false }),
      onState: (state) => states.push(state),
      onConnected: () => undefined,
      onEvent: () => undefined,
      onResync: () => undefined,
      onNotice: () => undefined,
      onAuthRequired: () => {
        authRequired += 1;
      },
    });

    manager.start();
    await flush();
    expect(manager.state).toBe("auth_required");
    expect(authRequired).toBe(1);
    manager.stop();
  });

  it("treats a protocol-incompatible close as terminal", async () => {
    const sockets: FakeSocket[] = [];
    const manager = new SteermateConnection({
      checkAuth: async () => ({ authenticated: true }),
      createClient: (options) =>
        new BrowserClient({
          ...options,
          webSocketFactory: () => {
            const socket = new FakeSocket();
            sockets.push(socket);
            return socket;
          },
          createRequestId: () => "request-1",
        }),
      onState: () => undefined,
      onConnected: () => undefined,
      onEvent: () => undefined,
      onResync: () => undefined,
      onNotice: () => undefined,
      onAuthRequired: () => undefined,
    });

    manager.start();
    await flush();
    sockets[0]?.open();
    sockets[0]?.handshake();
    await flush();
    sockets[0]?.close(4406);
    await flush();
    expect(manager.state).toBe("protocol_incompatible");
    manager.stop();
  });
});
