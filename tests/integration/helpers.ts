import { randomUUID } from "node:crypto";
import { chmod, mkdtemp } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EventEnvelopeSchema,
  NdjsonDecoder,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  SessionInfoSchema,
  encodeNdjson,
  type EventEnvelope,
  type SessionIdentity,
  type SessionInfo,
} from "@steermate/protocol";

export interface TempSocket {
  dir: string;
  socketPath: string;
}

export type Cleanup = () => Promise<void> | void;

export async function runCleanups(cleanups: Cleanup[]): Promise<void> {
  const errors: unknown[] = [];

  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }

  if (errors.length > 0) {
    throw errors[0];
  }
}

export async function createTempSocket(): Promise<TempSocket> {
  const dir = await mkdtemp(join(tmpdir(), "steermate-ipc-"));
  await chmod(dir, 0o700);
  return { dir, socketPath: join(dir, "daemon.sock") };
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
  description = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return SessionInfoSchema.parse({
    instanceId: `instance-${randomUUID()}`,
    sessionId: `session-${randomUUID()}`,
    generation: 0,
    pid: process.pid,
    cwd: "/tmp/steermate-test",
    state: "idle",
    startedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    ...overrides,
  });
}

export function makeEvent(
  session: SessionInfo,
  sequence = 1,
  message = "test event",
): EventEnvelope {
  return EventEnvelopeSchema.parse({
    type: "event",
    instanceId: session.instanceId,
    sessionId: session.sessionId,
    generation: session.generation,
    sequence,
    timestamp: Date.now(),
    event: { type: "session.notice", level: "info", message },
  });
}

export function makeHandshake(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "handshake",
    requestId: `request-${randomUUID()}`,
    timestamp: Date.now(),
    protocol: PROTOCOL_NAME,
    version: PROTOCOL_VERSION,
    role: "extension",
    client: { name: "steermate-test", version: "0.0.0" },
    ...overrides,
  };
}

interface Waiter {
  resolve: (message: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class RawClient {
  readonly socket: Socket;

  private readonly decoder = new NdjsonDecoder();
  private readonly messages: unknown[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly closeResolvers: Array<() => void> = [];
  private closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;

    socket.on("data", (chunk) => {
      let parsed: unknown[];

      try {
        parsed = this.decoder.push(chunk);
      } catch (error) {
        this.rejectWaiters(error instanceof Error ? error : new Error("decode failed"));
        socket.destroy();
        return;
      }

      for (const message of parsed) {
        this.deliver(message);
      }
    });

    socket.on("close", () => {
      this.closed = true;
      this.rejectWaiters(new Error("socket closed"));

      for (const resolve of this.closeResolvers.splice(0)) {
        resolve();
      }
    });

    socket.on("error", () => undefined);
  }

  static connect(socketPath: string, timeoutMs = 2_000): Promise<RawClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ path: socketPath });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("Timed out connecting to the IPC socket"));
      }, timeoutMs);

      timer.unref();

      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(new RawClient(socket));
      });

      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  send(value: unknown): void {
    this.socket.write(encodeNdjson(value));
  }

  sendRaw(value: string | Uint8Array): void {
    this.socket.write(typeof value === "string" ? new TextEncoder().encode(value) : value);
  }

  nextMessage(timeoutMs = 2_000): Promise<unknown> {
    const message = this.messages.shift();

    if (message !== undefined) {
      return Promise.resolve(message);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);

        if (index >= 0) {
          this.waiters.splice(index, 1);
        }

        reject(new Error("Timed out waiting for an IPC message"));
      }, timeoutMs);

      timer.unref();
      this.waiters.push({ resolve, reject, timer });
    });
  }

  waitForClose(timeoutMs = 2_000): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for the IPC socket to close"));
      }, timeoutMs);

      timer.unref();

      this.closeResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private deliver(message: unknown): void {
    const waiter = this.waiters.shift();

    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }

    this.messages.push(message);
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

export function identityOf(session: SessionInfo): SessionIdentity {
  return {
    instanceId: session.instanceId,
    sessionId: session.sessionId,
    generation: session.generation,
  };
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for ${description}`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
