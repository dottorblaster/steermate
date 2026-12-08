import type { Socket } from "node:net";

import {
  BoundedWriteQueue,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_WRITE_QUEUE_BYTES,
  NdjsonDecoder,
  ProtocolError,
  encodeNdjson,
  type ConnectionId,
  type PeerRole,
  type ProtocolVersion,
} from "@steermate/protocol";

export interface ServerConnectionCallbacks {
  onMessage: (connection: ServerConnection, message: unknown) => void;
  onFramingError: (connection: ServerConnection, error: ProtocolError) => void;
  onTransportError: (connection: ServerConnection, error: Error) => void;
  onBackpressureOverflow: (connection: ServerConnection, error: ProtocolError) => void;
  onProtocolError?: (
    connection: ServerConnection,
    error: ProtocolError,
    requestId?: string,
  ) => void;
  onClose: (connection: ServerConnection) => void;
}

export interface ServerConnectionOptions {
  id: ConnectionId;
  socket: Socket;
  maxFrameBytes?: number;
  maxBufferBytes?: number;
  maxWriteQueueBytes?: number;
  callbacks: ServerConnectionCallbacks;
}

export class ServerConnection {
  readonly id: ConnectionId;
  readonly socket: Socket;
  ready = false;
  role: PeerRole | undefined;
  protocolVersion: ProtocolVersion | undefined;

  private readonly maxFrameBytes: number;
  private readonly callbacks: ServerConnectionCallbacks;
  private readonly decoder: NdjsonDecoder;
  private readonly writer: BoundedWriteQueue;
  private closing = false;
  private endWhenDrained = false;
  private closeEmitted = false;

  constructor(options: ServerConnectionOptions) {
    this.id = options.id;
    this.socket = options.socket;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.callbacks = options.callbacks;
    this.decoder = new NdjsonDecoder({
      maxFrameBytes: this.maxFrameBytes,
      maxBufferBytes: options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
    });
    this.writer = new BoundedWriteQueue({
      maxQueuedBytes: options.maxWriteQueueBytes ?? DEFAULT_MAX_WRITE_QUEUE_BYTES,
      write: (chunk) => this.socket.write(chunk),
      onOverflow: () => {
        const error = new ProtocolError(
          "outbound_queue_overflow",
          "Outbound IPC queue exceeded its configured limit",
        );
        this.callbacks.onBackpressureOverflow(this, error);
        this.destroy();
      },
    });

    this.socket.on("data", this.handleData);
    this.socket.on("drain", this.handleDrain);
    this.socket.on("end", this.handleEnd);
    this.socket.on("error", this.handleError);
    this.socket.on("close", this.handleClose);
  }

  get isOpen(): boolean {
    return !this.closing && !this.socket.destroyed;
  }

  get pendingBytes(): number {
    return this.writer.pendingBytes;
  }

  send(message: unknown): boolean {
    if (!this.isOpen) {
      return false;
    }

    const encoded = encodeNdjson(message, this.maxFrameBytes);
    this.writer.enqueue(encoded);
    return true;
  }

  sendProtocolError(error: ProtocolError, requestId?: string): void {
    if (!this.isOpen) {
      return;
    }

    this.notifyProtocolError(error, requestId);

    try {
      this.writer.enqueue(this.encodeProtocolError(error, requestId));
    } catch {
      this.destroy();
    }
  }

  sendProtocolErrorAndClose(error: ProtocolError, requestId?: string): void {
    if (this.closing || this.socket.destroyed) {
      return;
    }

    this.notifyProtocolError(error, requestId);
    this.closing = true;
    this.decoder.reset();
    this.writer.clear();

    try {
      this.socket.end(this.encodeProtocolError(error, requestId));
    } catch {
      this.socket.destroy();
    }
  }

  close(): void {
    if (this.closing || this.socket.destroyed) {
      return;
    }

    this.closing = true;
    this.decoder.reset();

    if (this.writer.pendingBytes > 0) {
      this.endWhenDrained = true;
      return;
    }

    this.socket.end();
  }

  destroy(): void {
    if (this.socket.destroyed) {
      return;
    }

    this.closing = true;
    this.decoder.reset();
    this.writer.clear();
    this.socket.destroy();
  }

  private encodeProtocolError(error: ProtocolError, requestId?: string): Uint8Array {
    return encodeNdjson({
      type: "protocol_error",
      timestamp: Date.now(),
      requestId,
      error: error.toWireError(),
    });
  }

  private notifyProtocolError(error: ProtocolError, requestId?: string): void {
    try {
      this.callbacks.onProtocolError?.(this, error, requestId);
    } catch {
      this.callbacks.onTransportError(
        this,
        new ProtocolError("internal_error", "Protocol-error handler failed", { cause: error }),
      );
    }
  }

  private handleData = (chunk: Buffer): void => {
    if (this.closing) {
      return;
    }

    let messages: unknown[];

    try {
      messages = this.decoder.push(chunk);
    } catch (error) {
      const protocolError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError("internal_error", "Failed to decode incoming data", { cause: error });
      this.callbacks.onFramingError(this, protocolError);
      return;
    }

    for (const message of messages) {
      if (this.closing) {
        return;
      }

      try {
        this.callbacks.onMessage(this, message);
      } catch (error) {
        const protocolError =
          error instanceof ProtocolError
            ? error
            : new ProtocolError("internal_error", "Failed to process incoming message", {
                cause: error,
              });
        this.callbacks.onTransportError(this, protocolError);
      }
    }
  };

  private handleDrain = (): void => {
    this.writer.drain();

    if (this.endWhenDrained && this.writer.pendingBytes === 0) {
      this.endWhenDrained = false;
      this.socket.end();
    }
  };

  private handleEnd = (): void => {
    this.close();
  };

  private handleError = (error: Error): void => {
    this.callbacks.onTransportError(this, error);
  };

  private handleClose = (): void => {
    if (this.closeEmitted) {
      return;
    }

    this.closeEmitted = true;
    this.closing = true;
    this.decoder.reset();
    this.writer.clear();
    this.callbacks.onClose(this);
  };
}
