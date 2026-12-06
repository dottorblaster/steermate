import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";

import {
  BoundedWriteQueue,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_WRITE_QUEUE_BYTES,
  EventEnvelopeSchema,
  HandshakeRequestSchema,
  NdjsonDecoder,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolError,
  RequestIdSchema,
  ServerMessageSchema,
  encodeNdjson,
  getCommandDefinition,
  isCompatibleProtocolVersion,
  parseCommandResult,
  type Command,
  type CommandResultOfType,
  type CommandType,
  type RequestEnvelope,
  type ConnectionId,
  type EventEnvelope,
  type HandshakeResponse,
  type PeerInfo,
  type RequestId,
  type ResponseEnvelope,
} from "@steermate/protocol";

export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

export type IpcEventListener = (event: EventEnvelope) => Promise<void> | void;

export interface IpcInboundRequestContext {
  requestId: RequestId;
  connectionId: ConnectionId | undefined;
}

export type IpcRequestHandler = (
  command: Command,
  context: IpcInboundRequestContext,
) => Promise<unknown> | unknown;

export interface IpcClientOptions {
  socketPath: string;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  maxFrameBytes?: number;
  maxBufferBytes?: number;
  maxWriteQueueBytes?: number;
  clientInfo?: PeerInfo;
  onRequest?: IpcRequestHandler;
  onProtocolError?: (error: ProtocolError) => void;
  onListenerError?: (error: unknown, event: EventEnvelope) => void;
  onDisconnect?: (error: ProtocolError | undefined) => void;
}

export interface IpcRequestOptions {
  timeoutMs?: number;
}

interface PendingRequest {
  requestId: RequestId;
  commandType: CommandType;
  resolve: (value: unknown) => void;
  reject: (error: ProtocolError) => void;
  timer: NodeJS.Timeout;
}

interface PendingHandshake {
  requestId: RequestId | undefined;
  resolve: (response: HandshakeResponse) => void;
  reject: (error: ProtocolError) => void;
  timer: NodeJS.Timeout | undefined;
}

export class IpcClient {
  readonly socketPath: string;

  private readonly options: IpcClientOptions;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly decoder: NdjsonDecoder;
  private readonly writer: BoundedWriteQueue;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<IpcEventListener>();
  private socket: Socket | undefined;
  private connectPromise: Promise<HandshakeResponse> | undefined;
  private closePromise: Promise<void> | undefined;
  private closeResolve: (() => void) | undefined;
  private pendingHandshake: PendingHandshake | undefined;
  private handshakeResponseValue: HandshakeResponse | undefined;
  private connectionIdValue: ConnectionId | undefined;
  private ready = false;
  private closed = false;
  private intentionalClose = false;
  private disconnectError: ProtocolError | undefined;

  constructor(options: IpcClientOptions) {
    if (options.socketPath.length === 0) {
      throw new RangeError("socketPath must not be empty");
    }

    this.options = options;
    this.socketPath = options.socketPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;

    assertPositiveInteger(this.requestTimeoutMs, "requestTimeoutMs");
    assertPositiveInteger(this.handshakeTimeoutMs, "handshakeTimeoutMs");

    this.decoder = new NdjsonDecoder({
      maxFrameBytes: this.maxFrameBytes,
      maxBufferBytes: options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
    });
    this.writer = new BoundedWriteQueue({
      maxQueuedBytes: options.maxWriteQueueBytes ?? DEFAULT_MAX_WRITE_QUEUE_BYTES,
      write: (chunk) => this.socket?.write(chunk) ?? false,
      onOverflow: () => {
        this.terminate(
          new ProtocolError(
            "outbound_queue_overflow",
            "Outbound IPC queue exceeded its configured limit",
          ),
        );
      },
    });
  }

  get isConnected(): boolean {
    return (
      this.ready &&
      !this.closed &&
      this.disconnectError === undefined &&
      !!this.socket &&
      !this.socket.destroyed
    );
  }

  get connectionId(): ConnectionId | undefined {
    return this.connectionIdValue;
  }

  get handshake(): HandshakeResponse | undefined {
    return this.handshakeResponseValue;
  }

  connect(): Promise<HandshakeResponse> {
    if (this.ready && this.handshakeResponseValue) {
      return Promise.resolve(this.handshakeResponseValue);
    }

    if (this.closed) {
      return Promise.reject(new ProtocolError("connection_closed", "IPC client is closed"));
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise<HandshakeResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new ProtocolError("invalid_handshake", "IPC handshake timed out");
        this.terminate(error);
      }, this.handshakeTimeoutMs);

      timer.unref();

      this.pendingHandshake = {
        requestId: undefined,
        resolve,
        reject,
        timer,
      };

      const socket = createConnection({ path: this.socketPath });
      this.socket = socket;
      this.attachSocket(socket);
    });

    return this.connectPromise;
  }

  async request<TCommand extends Command>(
    command: TCommand,
    options: IpcRequestOptions = {},
  ): Promise<CommandResultOfType<TCommand["type"]>> {
    if (!this.isConnected) {
      throw new ProtocolError("connection_closed", "IPC client is not connected");
    }

    const definition = getCommandDefinition(command.type);

    try {
      definition.request.parse(command);
    } catch (error) {
      throw new ProtocolError("invalid_message", "Invalid command payload", { cause: error });
    }

    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    assertPositiveInteger(timeoutMs, "timeoutMs");

    const requestId = RequestIdSchema.parse(randomUUID());
    const envelope = {
      type: "request" as const,
      requestId,
      timestamp: Date.now(),
      command,
    };

    return new Promise<CommandResultOfType<TCommand["type"]>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingRequests.get(String(requestId));

        if (!pending) {
          return;
        }

        this.pendingRequests.delete(String(requestId));
        pending.reject(
          new ProtocolError("request_timeout", `Request timed out after ${timeoutMs} ms`, {
            requestId,
          }),
        );
      }, timeoutMs);

      timer.unref();

      this.pendingRequests.set(String(requestId), {
        requestId,
        commandType: command.type,
        resolve: (value) => {
          resolve(value as CommandResultOfType<TCommand["type"]>);
        },
        reject,
        timer,
      });

      try {
        this.sendEnvelope(envelope);
      } catch (error) {
        this.pendingRequests.delete(String(requestId));
        clearTimeout(timer);
        reject(
          error instanceof ProtocolError
            ? error
            : new ProtocolError("internal_error", "Failed to send request", { cause: error }),
        );
      }
    });
  }

  sendEvent(event: EventEnvelope): void {
    if (!this.isConnected) {
      throw new ProtocolError("connection_closed", "IPC client is not connected");
    }

    let parsed: EventEnvelope;

    try {
      parsed = EventEnvelopeSchema.parse(event);
    } catch (error) {
      throw new ProtocolError("invalid_message", "Invalid event envelope", { cause: error });
    }

    this.sendEnvelope(parsed);
  }

  onEvent(listener: IpcEventListener): () => void {
    if (this.closed) {
      return () => undefined;
    }

    this.eventListeners.add(listener);

    return () => {
      this.eventListeners.delete(listener);
    };
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.intentionalClose = true;
    this.closed = true;

    const error = new ProtocolError("connection_closed", "IPC client closed");

    this.rejectHandshake(error);
    this.rejectPending(error);
    this.eventListeners.clear();
    this.writer.clear();
    this.decoder.reset();

    const socket = this.socket;

    if (!socket || socket.destroyed) {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }

    this.closePromise = new Promise<void>((resolve) => {
      this.closeResolve = resolve;
      socket.destroy();
    });

    return this.closePromise;
  }

  private attachSocket(socket: Socket): void {
    socket.once("connect", () => {
      this.sendHandshake();
    });
    socket.on("data", (chunk) => {
      this.handleData(chunk);
    });
    socket.on("drain", () => {
      this.writer.drain();
    });
    socket.on("error", (error) => {
      if (!this.disconnectError) {
        this.disconnectError = new ProtocolError("connection_closed", "IPC connection failed", {
          cause: error,
        });
      }
    });
    socket.on("close", () => {
      this.handleSocketClose();
    });
  }

  private sendHandshake(): void {
    const pending = this.pendingHandshake;

    if (!pending || this.closed) {
      return;
    }

    const requestId = RequestIdSchema.parse(randomUUID());
    pending.requestId = requestId;

    try {
      this.sendEnvelope(
        HandshakeRequestSchema.parse({
          type: "handshake",
          requestId,
          timestamp: Date.now(),
          protocol: PROTOCOL_NAME,
          version: PROTOCOL_VERSION,
          role: "extension",
          client: this.options.clientInfo ?? { name: "steermate-extension" },
        }),
      );
    } catch (error) {
      this.terminate(
        error instanceof ProtocolError
          ? error
          : new ProtocolError("invalid_handshake", "Failed to send handshake", { cause: error }),
      );
    }
  }

  private handleData(chunk: Buffer): void {
    let messages: unknown[];

    try {
      messages = this.decoder.push(chunk);
    } catch (error) {
      const protocolError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError("internal_error", "Failed to decode incoming data", { cause: error });
      this.terminate(protocolError);
      return;
    }

    for (const message of messages) {
      if (this.disconnectError) {
        return;
      }

      this.handleServerMessage(message);
    }
  }

  private handleServerMessage(message: unknown): void {
    if (this.disconnectError) {
      return;
    }

    const parsed = ServerMessageSchema.safeParse(message);

    if (!parsed.success) {
      this.terminate(new ProtocolError("invalid_message", "Invalid server message"));
      return;
    }

    if (!this.ready) {
      if (parsed.data.type === "handshake_response") {
        this.handleHandshakeResponse(parsed.data);
        return;
      }

      if (parsed.data.type === "protocol_error") {
        const error = ProtocolError.fromWire(parsed.data.error, parsed.data.requestId);
        this.rejectHandshake(error);
        this.terminate(error, false);
        return;
      }

      this.terminate(
        new ProtocolError(
          "invalid_handshake",
          "Server sent an application message before handshake",
        ),
      );
      return;
    }

    if (parsed.data.type === "request") {
      void this.handleServerRequest(parsed.data);
      return;
    }

    if (parsed.data.type === "response") {
      this.handleResponse(parsed.data);
      return;
    }

    if (parsed.data.type === "event") {
      this.dispatchEvent(parsed.data);
      return;
    }

    if (parsed.data.type === "protocol_error") {
      const error = ProtocolError.fromWire(parsed.data.error, parsed.data.requestId);

      if (parsed.data.requestId) {
        const pending = this.pendingRequests.get(String(parsed.data.requestId));

        if (pending) {
          this.pendingRequests.delete(String(parsed.data.requestId));
          clearTimeout(pending.timer);
          pending.reject(error);
          return;
        }
      }

      this.reportProtocolError(error);
      return;
    }

    this.terminate(
      new ProtocolError("invalid_handshake", "Server sent a duplicate handshake response"),
    );
  }

  private handleHandshakeResponse(response: HandshakeResponse): void {
    const pending = this.pendingHandshake;

    if (!pending || pending.requestId !== response.requestId) {
      this.terminate(new ProtocolError("invalid_handshake", "Unexpected handshake response"));
      return;
    }

    if (response.role !== "extension") {
      const error = new ProtocolError(
        "invalid_handshake",
        `Server accepted an unexpected role: ${response.role}`,
      );
      this.rejectHandshake(error);
      this.terminate(error);
      return;
    }

    if (!isCompatibleProtocolVersion(response.version)) {
      const error = new ProtocolError(
        "unsupported_protocol_version",
        "Server selected an incompatible protocol version",
      );
      this.rejectHandshake(error);
      this.terminate(error);
      return;
    }

    if (pending.timer) {
      clearTimeout(pending.timer);
    }

    this.pendingHandshake = undefined;
    this.handshakeResponseValue = response;
    this.connectionIdValue = response.connectionId;
    this.ready = true;
    pending.resolve(response);
  }

  private async handleServerRequest(request: RequestEnvelope): Promise<void> {
    const handler = this.options.onRequest;

    if (!handler) {
      this.sendResponseFailure(
        request.requestId,
        new ProtocolError("command_not_available", "No inbound request handler is registered"),
      );
      return;
    }

    try {
      const result = await handler(request.command, {
        requestId: request.requestId,
        connectionId: this.connectionIdValue,
      });
      let validated: unknown;

      try {
        validated = parseCommandResult(request.command.type, result);
      } catch (error) {
        throw new ProtocolError(
          "internal_error",
          "Inbound request handler returned an invalid result",
          {
            cause: error,
            requestId: request.requestId,
          },
        );
      }

      this.sendEnvelope({
        type: "response",
        requestId: request.requestId,
        timestamp: Date.now(),
        ok: true,
        result: validated,
      });
    } catch (error) {
      const protocolError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError("internal_error", "Inbound request handler failed", { cause: error });

      if (!(error instanceof ProtocolError)) {
        this.reportProtocolError(protocolError);
      }

      this.sendResponseFailure(request.requestId, protocolError);
    }
  }

  private sendResponseFailure(requestId: RequestId, error: ProtocolError): void {
    try {
      this.sendEnvelope({
        type: "response",
        requestId,
        timestamp: Date.now(),
        ok: false,
        error: error.toWireError(),
      });
    } catch (sendError) {
      if (!(sendError instanceof ProtocolError) || sendError.code !== "connection_closed") {
        this.reportProtocolError(
          sendError instanceof ProtocolError
            ? sendError
            : new ProtocolError("internal_error", "Failed to send request response", {
                cause: sendError,
                requestId,
              }),
        );
      }
    }
  }

  private handleResponse(response: ResponseEnvelope): void {
    const pending = this.pendingRequests.get(String(response.requestId));

    if (!pending) {
      this.reportProtocolError(
        new ProtocolError("invalid_message", "Received a response for an unknown request", {
          requestId: response.requestId,
        }),
      );
      return;
    }

    this.pendingRequests.delete(String(response.requestId));
    clearTimeout(pending.timer);

    if (!response.ok) {
      pending.reject(ProtocolError.fromWire(response.error, response.requestId));
      return;
    }

    try {
      const result = parseCommandResult(pending.commandType, response.result);
      pending.resolve(result);
    } catch (error) {
      pending.reject(
        new ProtocolError("internal_error", "Server returned an invalid command result", {
          cause: error,
          requestId: response.requestId,
        }),
      );
    }
  }

  private dispatchEvent(event: EventEnvelope): void {
    for (const listener of [...this.eventListeners]) {
      try {
        const result = listener(event);

        if (result instanceof Promise) {
          void result.catch((error: unknown) => {
            this.reportListenerError(error, event);
          });
        }
      } catch (error) {
        this.reportListenerError(error, event);
      }
    }
  }

  private sendEnvelope(message: unknown): void {
    if (!this.socket || this.socket.destroyed || this.closed) {
      throw new ProtocolError("connection_closed", "IPC client is not connected");
    }

    const encoded = encodeNdjson(message, this.maxFrameBytes);
    this.writer.enqueue(encoded);
  }

  private terminate(error: ProtocolError, report = true): void {
    if (this.disconnectError) {
      return;
    }

    this.disconnectError = error;

    if (report) {
      this.reportProtocolError(error);
    }

    this.rejectPending(error);
    this.rejectHandshake(error);
    this.writer.clear();
    this.decoder.reset();
    this.socket?.destroy();
  }

  private handleSocketClose(): void {
    const wasReady = this.ready;
    const error =
      this.disconnectError ??
      new ProtocolError("connection_closed", "IPC connection closed unexpectedly");

    this.ready = false;
    this.rejectHandshake(error);
    this.rejectPending(error);
    this.eventListeners.clear();
    this.writer.clear();
    this.decoder.reset();

    if (!this.closed) {
      this.closed = true;

      if (wasReady && !this.intentionalClose) {
        this.options.onDisconnect?.(this.disconnectError);
      }
    }

    if (this.closeResolve) {
      this.closeResolve();
      this.closeResolve = undefined;
    }
  }

  private rejectPending(error: ProtocolError): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new ProtocolError(error.code, error.message, {
          cause: error,
          requestId: pending.requestId,
        }),
      );
    }

    this.pendingRequests.clear();
  }

  private rejectHandshake(error: ProtocolError): void {
    const pending = this.pendingHandshake;

    if (!pending) {
      return;
    }

    this.pendingHandshake = undefined;

    if (pending.timer) {
      clearTimeout(pending.timer);
    }

    pending.reject(error);
  }

  private reportProtocolError(error: ProtocolError): void {
    if (this.options.onProtocolError) {
      this.options.onProtocolError(error);
      return;
    }

    console.error(`[steermate-extension] ${error.code}: ${error.message}`);
  }

  private reportListenerError(error: unknown, event: EventEnvelope): void {
    if (this.options.onListenerError) {
      this.options.onListenerError(error, event);
      return;
    }

    console.error(`[steermate-extension] event listener failed for ${event.event.type}`);
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}
