import { randomUUID } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";

import {
  ClientMessageSchema,
  ConnectionIdSchema,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_WRITE_QUEUE_BYTES,
  EventEnvelopeSchema,
  HandshakeRequestSchema,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolError,
  RequestIdSchema,
  formatProtocolVersion,
  isCommandType,
  isCompatibleProtocolVersion,
  parseCommandResult,
  type Command,
  type ConnectionId,
  type EventEnvelope,
  type HandshakeRequest,
  type PeerRole,
  type RequestId,
} from "@steermate/protocol";

import { ServerConnection, type ServerConnectionCallbacks } from "./connection.js";

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 1_000;

export interface IpcRequestContext {
  connectionId: ConnectionId;
  role: PeerRole;
  sendEvent: (event: EventEnvelope) => boolean;
}

export type IpcRequestHandler = (
  command: Command,
  context: IpcRequestContext,
) => Promise<unknown> | unknown;

export type IpcEventHandler = (
  event: EventEnvelope,
  connectionId: ConnectionId,
) => Promise<void> | void;

export interface IpcServerOptions {
  socketPath: string;
  maxFrameBytes?: number;
  maxBufferBytes?: number;
  maxWriteQueueBytes?: number;
  handshakeTimeoutMs?: number;
  closeTimeoutMs?: number;
  onRequest?: IpcRequestHandler;
  onEvent?: IpcEventHandler;
  onConnection?: (connectionId: ConnectionId, role: PeerRole) => void;
  onDisconnect?: (connectionId: ConnectionId) => void;
  onConnectionOpened?: (connectionId: ConnectionId) => void;
  onConnectionClosed?: (connectionId: ConnectionId) => void;
  onProtocolError?: (error: ProtocolError, connectionId: ConnectionId, requestId?: string) => void;
  onError?: (error: ProtocolError, connectionId?: ConnectionId) => void;
}

export class IpcServer {
  readonly socketPath: string;

  private readonly options: IpcServerOptions;
  private readonly connections = new Map<string, ServerConnection>();
  private readonly handshakeTimers = new Map<string, NodeJS.Timeout>();
  private server: NetServer | undefined;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private closing = false;
  private ownsSocket = false;

  constructor(options: IpcServerOptions) {
    if (options.socketPath.length === 0) {
      throw new RangeError("socketPath must not be empty");
    }

    const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

    assertPositiveInteger(maxFrameBytes, "maxFrameBytes");
    assertPositiveInteger(maxBufferBytes, "maxBufferBytes");
    assertPositiveInteger(
      options.maxWriteQueueBytes ?? DEFAULT_MAX_WRITE_QUEUE_BYTES,
      "maxWriteQueueBytes",
    );
    assertPositiveInteger(
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
      "handshakeTimeoutMs",
    );
    assertPositiveInteger(options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS, "closeTimeoutMs");

    if (maxBufferBytes < maxFrameBytes) {
      throw new RangeError("maxBufferBytes must be greater than or equal to maxFrameBytes");
    }

    this.options = options;
    this.socketPath = options.socketPath;
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  get isListening(): boolean {
    return this.server?.listening ?? false;
  }

  start(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }

    if (this.closePromise) {
      return Promise.reject(new ProtocolError("connection_closed", "IPC server is closed"));
    }

    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  disconnectConnection(connectionId: ConnectionId | string): boolean {
    const connection = this.connections.get(String(connectionId));

    if (!connection) {
      return false;
    }

    connection.destroy();
    return true;
  }

  sendEvent(connectionId: ConnectionId | string, event: EventEnvelope): boolean {
    const parsed = EventEnvelopeSchema.parse(event);
    const connection = this.connections.get(String(connectionId));

    if (!connection || !connection.ready || !connection.isOpen) {
      return false;
    }

    return connection.send(parsed);
  }

  broadcastEvent(event: EventEnvelope): number {
    const parsed = EventEnvelopeSchema.parse(event);
    let sent = 0;

    for (const connection of this.connections.values()) {
      if (connection.ready && connection.isOpen && connection.send(parsed)) {
        sent += 1;
      }
    }

    return sent;
  }

  private async startInternal(): Promise<void> {
    this.closing = false;

    const server = createServer({ allowHalfOpen: false }, (socket) => {
      this.accept(socket);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const onError = (error: Error): void => {
        if (settled) {
          return;
        }

        settled = true;
        server.off("listening", onListening);
        reject(
          new ProtocolError("internal_error", "Failed to listen on the IPC socket", {
            cause: error,
          }),
        );
      };

      const onListening = (): void => {
        if (settled) {
          return;
        }

        settled = true;
        server.off("error", onError);
        resolve();
      };

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    this.server = server;
    this.ownsSocket = true;

    if (this.closing) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      this.ownsSocket = false;
      await unlink(this.socketPath).catch(() => undefined);
      throw new ProtocolError("connection_closed", "IPC server was closed during startup");
    }

    server.on("error", (error) => {
      this.report(
        new ProtocolError("internal_error", "IPC server encountered a transport error", {
          cause: error,
        }),
      );
    });

    try {
      await chmod(this.socketPath, 0o600);
    } catch (error) {
      await this.close();
      throw new ProtocolError("internal_error", "Failed to secure the IPC socket", {
        cause: error,
      });
    }

    if (this.closing) {
      throw new ProtocolError("connection_closed", "IPC server was closed during startup");
    }
  }

  private accept(socket: Socket): void {
    if (this.closing) {
      socket.destroy();
      return;
    }

    const connectionId = ConnectionIdSchema.parse(randomUUID());
    const callbacks: ServerConnectionCallbacks = {
      onMessage: (connection, message) => {
        this.handleMessage(connection, message);
      },
      onFramingError: (connection, error) => {
        this.clearHandshakeTimer(connection.id);
        connection.sendProtocolErrorAndClose(error);
      },
      onTransportError: (connection, error) => {
        this.report(
          new ProtocolError("internal_error", "IPC connection encountered a transport error", {
            cause: error,
          }),
          connection.id,
        );
      },
      onBackpressureOverflow: (connection, error) => {
        this.report(error, connection.id);
      },
      onProtocolError: (connection, error, requestId) => {
        this.options.onProtocolError?.(error, connection.id, requestId);
      },
      onClose: (connection) => {
        this.handleConnectionClose(connection);
      },
    };

    let connection: ServerConnection;

    try {
      connection = new ServerConnection({
        id: connectionId,
        socket,
        maxFrameBytes: this.options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
        maxBufferBytes: this.options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
        maxWriteQueueBytes: this.options.maxWriteQueueBytes ?? DEFAULT_MAX_WRITE_QUEUE_BYTES,
        callbacks,
      });
    } catch (error) {
      socket.destroy();
      this.report(
        new ProtocolError("internal_error", "Failed to initialize IPC connection", {
          cause: error,
        }),
        connectionId,
      );
      return;
    }

    this.connections.set(String(connectionId), connection);

    try {
      this.options.onConnectionOpened?.(connectionId);
    } catch (error) {
      this.report(
        new ProtocolError("internal_error", "Connection-opened handler failed", { cause: error }),
        connectionId,
      );
    }

    const timer = setTimeout(() => {
      this.handshakeTimers.delete(String(connectionId));

      if (!connection.ready && connection.isOpen) {
        connection.sendProtocolErrorAndClose(
          new ProtocolError("invalid_handshake", "Handshake timed out"),
        );
      }
    }, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);

    timer.unref();
    this.handshakeTimers.set(String(connectionId), timer);
  }

  private handleMessage(connection: ServerConnection, message: unknown): void {
    const requestId = getRequestId(message);

    if (!connection.ready) {
      if (!isRecord(message) || message.type !== "handshake") {
        this.clearHandshakeTimer(connection.id);
        connection.sendProtocolErrorAndClose(
          new ProtocolError("invalid_handshake", "Handshake required before application messages"),
          requestId,
        );
        return;
      }

      const handshake = HandshakeRequestSchema.safeParse(message);

      if (!handshake.success) {
        this.clearHandshakeTimer(connection.id);
        connection.sendProtocolErrorAndClose(
          new ProtocolError("invalid_handshake", "Invalid handshake message"),
          requestId,
        );
        return;
      }

      this.handleHandshake(connection, handshake.data);
      return;
    }

    if (isRecord(message) && message.type === "handshake") {
      this.clearHandshakeTimer(connection.id);
      connection.sendProtocolErrorAndClose(
        new ProtocolError("invalid_handshake", "Connection is already handshaken"),
        requestId,
      );
      return;
    }

    const unknownCommand = getUnknownCommandType(message);

    if (unknownCommand) {
      connection.sendProtocolError(
        new ProtocolError("unknown_command", `Unknown command type: ${unknownCommand}`),
        requestId,
      );
      return;
    }

    const parsed = ClientMessageSchema.safeParse(message);

    if (!parsed.success) {
      connection.sendProtocolError(
        new ProtocolError("invalid_message", "Invalid client message"),
        requestId,
      );
      return;
    }

    if (parsed.data.type === "request") {
      void this.handleRequest(connection, parsed.data.command, parsed.data.requestId);
      return;
    }

    if (parsed.data.type === "event") {
      this.handleEvent(connection, parsed.data);
      return;
    }

    connection.sendProtocolError(
      new ProtocolError("invalid_message", "Unexpected client message"),
      requestId,
    );
  }

  private handleHandshake(connection: ServerConnection, handshake: HandshakeRequest): void {
    if (connection.ready) {
      connection.sendProtocolErrorAndClose(
        new ProtocolError("invalid_handshake", "Connection is already handshaken"),
        handshake.requestId,
      );
      return;
    }

    if (!isCompatibleProtocolVersion(handshake.version)) {
      this.clearHandshakeTimer(connection.id);
      connection.sendProtocolErrorAndClose(
        new ProtocolError(
          "unsupported_protocol_version",
          `Protocol ${formatProtocolVersion(handshake.version)} is unsupported; server supports ${formatProtocolVersion(PROTOCOL_VERSION)}`,
        ),
        handshake.requestId,
      );
      return;
    }

    if (handshake.role !== "extension") {
      this.clearHandshakeTimer(connection.id);
      connection.sendProtocolErrorAndClose(
        new ProtocolError(
          "invalid_handshake",
          `Role ${handshake.role} is not accepted on the extension IPC socket`,
        ),
        handshake.requestId,
      );
      return;
    }

    this.clearHandshakeTimer(connection.id);
    connection.ready = true;
    connection.role = handshake.role;

    connection.send({
      type: "handshake_response",
      requestId: handshake.requestId,
      timestamp: Date.now(),
      protocol: PROTOCOL_NAME,
      version: PROTOCOL_VERSION,
      role: handshake.role,
      connectionId: connection.id,
    });

    this.options.onConnection?.(connection.id, handshake.role);
  }

  private async handleRequest(
    connection: ServerConnection,
    command: Command,
    requestId: RequestId,
  ): Promise<void> {
    const handler = this.options.onRequest;

    if (!handler) {
      connection.sendProtocolError(
        new ProtocolError("unknown_command", `No handler registered for ${command.type}`),
        requestId,
      );
      return;
    }

    const context: IpcRequestContext = {
      connectionId: connection.id,
      role: connection.role ?? "extension",
      sendEvent: (event) => this.sendEvent(connection.id, event),
    };

    try {
      const result = await handler(command, context);
      const validated = parseCommandResult(command.type, result);

      connection.send({
        type: "response",
        requestId,
        timestamp: Date.now(),
        ok: true,
        result: validated,
      });
    } catch (error) {
      const protocolError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError("internal_error", "Command handler failed", { cause: error });

      if (!(error instanceof ProtocolError)) {
        this.report(protocolError, connection.id);
      }

      connection.send({
        type: "response",
        requestId,
        timestamp: Date.now(),
        ok: false,
        error: protocolError.toWireError(),
      });
    }
  }

  private handleEvent(connection: ServerConnection, event: EventEnvelope): void {
    const handler = this.options.onEvent;

    if (!handler) {
      connection.sendProtocolError(
        new ProtocolError("internal_error", "No event handler is registered"),
      );
      return;
    }

    try {
      const result = handler(event, connection.id);

      if (result instanceof Promise) {
        void result.catch((error: unknown) => {
          this.report(
            new ProtocolError("internal_error", "Event handler failed", { cause: error }),
            connection.id,
          );
        });
      }
    } catch (error) {
      this.report(
        new ProtocolError("internal_error", "Event handler failed", { cause: error }),
        connection.id,
      );
    }
  }

  private handleConnectionClose(connection: ServerConnection): void {
    this.clearHandshakeTimer(connection.id);
    this.connections.delete(String(connection.id));

    if (connection.ready) {
      this.options.onDisconnect?.(connection.id);
    }

    try {
      this.options.onConnectionClosed?.(connection.id);
    } catch (error) {
      this.report(
        new ProtocolError("internal_error", "Connection-closed handler failed", { cause: error }),
        connection.id,
      );
    }
  }

  private clearHandshakeTimer(connectionId: ConnectionId): void {
    const timer = this.handshakeTimers.get(String(connectionId));

    if (timer) {
      clearTimeout(timer);
      this.handshakeTimers.delete(String(connectionId));
    }
  }

  private async closeInternal(): Promise<void> {
    this.closing = true;

    for (const timer of this.handshakeTimers.values()) {
      clearTimeout(timer);
    }

    this.handshakeTimers.clear();

    for (const connection of this.connections.values()) {
      connection.close();
    }

    const server = this.server;
    this.server = undefined;

    if (server) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const timeout = setTimeout(() => {
          if (settled) {
            return;
          }

          settled = true;

          for (const connection of this.connections.values()) {
            connection.destroy();
          }

          resolve();
        }, this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);

        timeout.unref();

        server.close(() => {
          if (settled) {
            return;
          }

          settled = true;
          clearTimeout(timeout);
          resolve();
        });
      });
    }

    if (this.ownsSocket) {
      this.ownsSocket = false;

      try {
        await unlink(this.socketPath);
      } catch (error) {
        if (!isNodeError(error) || error.code !== "ENOENT") {
          this.report(
            new ProtocolError("internal_error", "Failed to remove the IPC socket", {
              cause: error,
            }),
          );
        }
      }
    }

    this.connections.clear();
  }

  private report(error: ProtocolError, connectionId?: ConnectionId): void {
    if (this.options.onError) {
      this.options.onError(error, connectionId);
      return;
    }

    console.error(`[steermate-daemon] ${error.code}: ${error.message}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getRequestId(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.requestId !== "string") {
    return undefined;
  }

  const parsed = RequestIdSchema.safeParse(value.requestId);
  return parsed.success ? parsed.data : undefined;
}

function getUnknownCommandType(value: unknown): string | undefined {
  if (!isRecord(value) || value.type !== "request" || !isRecord(value.command)) {
    return undefined;
  }

  const commandType = value.command.type;

  if (typeof commandType !== "string" || isCommandType(commandType)) {
    return undefined;
  }

  return commandType;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}
