import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";

import {
  DaemonPairingCreateResultSchema,
  HandshakeResponseSchema,
  NdjsonDecoder,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolError,
  RequestIdSchema,
  ResponseEnvelopeSchema,
  encodeNdjson,
  type BrowserCapability,
} from "@steermate/protocol";

import { readPackageVersion } from "../runtime/packageInfo.js";
import { resolveRuntimePaths } from "../runtime/paths.js";

export interface PairingClientOptions {
  runtimeDirectory?: string;
  socketPath?: string;
  timeoutMs?: number;
}

export interface PairingCodeResult {
  code: string;
  expiresAt: number;
  capabilities: BrowserCapability[];
}

export async function requestPairingCode(
  options: PairingClientOptions = {},
  capabilities: BrowserCapability[] = ["read", "control"],
): Promise<PairingCodeResult> {
  const paths = resolveRuntimePaths({
    runtimeDirectory: options.runtimeDirectory,
    socketPath: options.socketPath,
  });
  const timeoutMs = options.timeoutMs ?? 5_000;
  const packageVersion = readPackageVersion(import.meta.url);
  const socket = await connect(paths.socketPath, timeoutMs);
  const reader = new MessageReader(socket);

  try {
    const handshakeRequestId = RequestIdSchema.parse(randomUUID());
    socket.write(
      encodeNdjson({
        type: "handshake",
        requestId: handshakeRequestId,
        timestamp: Date.now(),
        protocol: PROTOCOL_NAME,
        version: PROTOCOL_VERSION,
        role: "extension",
        client: {
          name: "steermate-pairing-cli",
          ...(packageVersion ? { version: packageVersion } : {}),
        },
      }),
    );
    const handshake = HandshakeResponseSchema.parse(
      await reader.nextFor(handshakeRequestId, timeoutMs),
    );

    if (handshake.protocol !== PROTOCOL_NAME) {
      throw new ProtocolError("invalid_handshake", "Unexpected daemon protocol");
    }

    const requestId = RequestIdSchema.parse(randomUUID());
    socket.write(
      encodeNdjson({
        type: "request",
        requestId,
        timestamp: Date.now(),
        command: {
          type: "daemon.pairing.create",
          payload: { capabilities },
        },
      }),
    );
    const response = ResponseEnvelopeSchema.parse(await reader.nextFor(requestId, timeoutMs));

    if (!response.ok) {
      throw ProtocolError.fromWire(response.error, response.requestId);
    }

    return DaemonPairingCreateResultSchema.parse(response.result);
  } finally {
    reader.close();
    socket.destroy();
  }
}

class MessageReader {
  private readonly decoder = new NdjsonDecoder();
  private readonly messages = new Map<string, unknown>();
  private readonly waiters = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(socket: Socket) {
    socket.on("data", (chunk) => {
      let messages: unknown[];

      try {
        messages = this.decoder.push(chunk);
      } catch (error) {
        this.rejectAll(error instanceof Error ? error : new Error("Failed to decode daemon reply"));
        return;
      }

      for (const message of messages) {
        const requestId = requestIdOf(message);

        if (requestId) {
          const waiter = this.waiters.get(requestId);

          if (waiter) {
            clearTimeout(waiter.timer);
            this.waiters.delete(requestId);
            waiter.resolve(message);
            continue;
          }
        }

        if (requestId) {
          this.messages.set(requestId, message);
        }
      }
    });
    socket.on("error", (error) => {
      this.rejectAll(error);
    });
    socket.on("close", () => {
      this.rejectAll(new Error("Daemon connection closed"));
    });
  }

  nextFor(requestId: string, timeoutMs: number): Promise<unknown> {
    const existing = this.messages.get(requestId);

    if (existing !== undefined) {
      this.messages.delete(requestId);
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        reject(new Error("Timed out waiting for the daemon"));
      }, timeoutMs);
      timer.unref();
      this.waiters.set(requestId, { resolve, reject, timer });
    });
  }

  close(): void {
    this.rejectAll(new Error("Pairing client closed"));
  }

  private rejectAll(error: Error): void {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }

    this.waiters.clear();
  }
}

function connect(socketPath: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Timed out connecting to the Steermate daemon"));
    }, timeoutMs);
    timer.unref();

    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function requestIdOf(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "requestId" in value &&
    typeof value.requestId === "string"
  ) {
    return value.requestId;
  }

  return undefined;
}
