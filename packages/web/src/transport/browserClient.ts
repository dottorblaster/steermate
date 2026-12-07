import {
  BrowserServerMessageSchema,
  HandshakeResponseSchema,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  RequestIdSchema,
  type ResponseEnvelopeSchema,
  parseCommandResult,
  type BrowserCommand,
  type BrowserNoticeMessage,
  type BrowserResyncRequiredMessage,
  type BrowserSessionEventMessage,
  type CommandResultOfType,
  type RequestId,
} from "@steermate/protocol";

import { SteermateError } from "../lib/errors.js";

export interface SocketLike {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => SocketLike;

export interface BrowserClientClose {
  code: number;
  reason: string;
  wasClean: boolean;
}

export interface BrowserClientOptions {
  url?: string;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  webSocketFactory?: WebSocketFactory;
  createRequestId?: () => string;
  now?: () => number;
  onEvent?: (event: BrowserSessionEventMessage) => void;
  onResync?: (message: BrowserResyncRequiredMessage) => void;
  onNotice?: (message: BrowserNoticeMessage) => void;
  onProtocolError?: (code: string, message: string) => void;
  onClose?: (close: BrowserClientClose) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: SteermateError) => void;
  timer: ReturnType<typeof setTimeout>;
  commandType: BrowserCommand["type"];
}

const OPEN = 1;

export class BrowserClient {
  private readonly url: string;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly createRequestId: () => string;
  private readonly now: () => number;
  private readonly onEvent: BrowserClientOptions["onEvent"];
  private readonly onResync: BrowserClientOptions["onResync"];
  private readonly onNotice: BrowserClientOptions["onNotice"];
  private readonly onProtocolError: BrowserClientOptions["onProtocolError"];
  private readonly onClose: BrowserClientOptions["onClose"];
  private socket: SocketLike | undefined;
  private connectPromise: Promise<void> | undefined;
  private connectResolve: (() => void) | undefined;
  private connectReject: ((error: SteermateError) => void) | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private handshakeRequestId: RequestId | undefined;
  private pending = new Map<string, PendingRequest>();
  private ready = false;
  private closed = true;
  private closeReported = false;

  constructor(options: BrowserClientOptions = {}) {
    const location = typeof window === "undefined" ? undefined : window.location;
    this.url =
      options.url ??
      (location
        ? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`
        : "ws://127.0.0.1:7420/ws");
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.createRequestId =
      options.createRequestId ??
      (() => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);
    this.now = options.now ?? Date.now;
    this.onEvent = options.onEvent;
    this.onResync = options.onResync;
    this.onNotice = options.onNotice;
    this.onProtocolError = options.onProtocolError;
    this.onClose = options.onClose;
  }

  get isReady(): boolean {
    return this.ready;
  }

  get isOpen(): boolean {
    return this.socket?.readyState === OPEN && !this.closed;
  }

  connect(): Promise<void> {
    if (this.ready) {
      return Promise.resolve();
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.closed = false;
    this.closeReported = false;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });

    let socket: SocketLike;

    try {
      socket = this.webSocketFactory(this.url);
    } catch (error) {
      this.failConnect(
        new SteermateError("connection_failed", "Could not create a browser connection", {
          cause: error,
        }),
      );
      return this.connectPromise;
    }

    this.socket = socket;
    socket.onopen = () => this.sendHandshake();
    socket.onmessage = (event) => this.handleMessage(event.data);
    socket.onerror = () => {
      if (!this.ready) {
        this.failConnect(new SteermateError("connection_failed", "The browser connection failed"));
      }
    };
    socket.onclose = (event) => this.handleClose(event);

    this.handshakeTimer = setTimeout(() => {
      this.failConnect(
        new SteermateError("request_timeout", "The browser protocol handshake timed out", {
          uncertain: false,
        }),
      );
      this.close();
    }, this.handshakeTimeoutMs);

    return this.connectPromise;
  }

  request<TCommand extends BrowserCommand>(
    command: TCommand,
    options: { timeoutMs?: number } = {},
  ): Promise<CommandResultOfType<TCommand["type"]>> {
    if (!this.ready || !this.socket || this.socket.readyState !== OPEN) {
      return Promise.reject(
        new SteermateError("connection_closed", "The browser is not connected to Steermate"),
      );
    }

    const requestId = RequestIdSchema.parse(this.createRequestId());
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;

    return new Promise<CommandResultOfType<TCommand["type"]>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(String(requestId));

        if (!pending) {
          return;
        }

        this.pending.delete(String(requestId));
        reject(
          new SteermateError(
            "request_timeout",
            "The command timed out. Its outcome is unknown; do not resend it automatically.",
            { uncertain: true },
          ),
        );
      }, timeoutMs);

      this.pending.set(String(requestId), {
        resolve: (value) => resolve(value as CommandResultOfType<TCommand["type"]>),
        reject,
        timer,
        commandType: command.type,
      });

      try {
        this.socket?.send(
          JSON.stringify({
            type: "request",
            requestId,
            timestamp: this.now(),
            command,
          }),
        );
      } catch (error) {
        this.pending.delete(String(requestId));
        clearTimeout(timer);
        reject(
          new SteermateError("connection_closed", "The browser connection closed", {
            cause: error,
          }),
        );
      }
    });
  }

  close(): void {
    this.closed = true;

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }

    this.rejectPending(
      new SteermateError("connection_closed", "The browser connection was closed"),
    );

    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;

    if (socket && socket.readyState <= OPEN) {
      try {
        socket.close(1000, "client_closed");
      } catch {
        // The socket is already gone.
      }
    }
  }

  private sendHandshake(): void {
    const socket = this.socket;

    if (!socket || socket.readyState !== OPEN) {
      this.failConnect(
        new SteermateError("connection_failed", "The browser connection did not open"),
      );
      return;
    }

    try {
      const requestId = RequestIdSchema.parse(this.createRequestId());
      this.handshakeRequestId = requestId;
      socket.send(
        JSON.stringify({
          type: "handshake",
          requestId,
          timestamp: this.now(),
          protocol: PROTOCOL_NAME,
          version: PROTOCOL_VERSION,
          role: "browser",
          client: { name: "steermate-web", version: "0.1.0" },
        }),
      );
    } catch (error) {
      this.failConnect(
        new SteermateError("invalid_handshake", "Could not start the browser handshake", {
          cause: error,
        }),
      );
      this.close();
    }
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== "string") {
      this.onProtocolError?.("invalid_encoding", "The daemon sent an unsupported browser frame");
      return;
    }

    let value: unknown;

    try {
      value = JSON.parse(data);
    } catch {
      this.onProtocolError?.("invalid_json", "The daemon sent invalid JSON");
      return;
    }

    const parsed = BrowserServerMessageSchema.safeParse(value);

    if (!parsed.success) {
      this.onProtocolError?.("invalid_message", "The daemon sent an invalid browser message");
      return;
    }

    const message = parsed.data;

    if (!this.ready) {
      this.handleHandshakeMessage(message);
      return;
    }

    switch (message.type) {
      case "response":
        this.handleResponse(message);
        return;
      case "session_event":
        this.onEvent?.(message);
        return;
      case "session.resync_required":
        this.onResync?.(message);
        return;
      case "browser.notice":
        this.onNotice?.(message);
        return;
      case "protocol_error":
        this.handleProtocolError(message.requestId, message.error.code, message.error.message);
        return;
      case "handshake_response":
        this.onProtocolError?.("invalid_handshake", "The browser handshake was repeated");
        return;
    }
  }

  private handleHandshakeMessage(
    message: ReturnType<typeof BrowserServerMessageSchema.parse>,
  ): void {
    if (message.type === "protocol_error") {
      this.failConnect(
        new SteermateError(message.error.code, message.error.message, {
          uncertain: false,
        }),
      );
      this.close();
      return;
    }

    const parsed = HandshakeResponseSchema.safeParse(message);

    if (!parsed.success || parsed.data.requestId !== this.handshakeRequestId) {
      this.failConnect(
        new SteermateError("invalid_handshake", "The daemon sent an invalid handshake"),
      );
      this.close();
      return;
    }

    const handshake = parsed.data;

    if (
      handshake.role !== "browser" ||
      handshake.protocol !== PROTOCOL_NAME ||
      handshake.version.major !== PROTOCOL_VERSION.major ||
      handshake.version.minor < PROTOCOL_VERSION.minor
    ) {
      this.failConnect(
        new SteermateError(
          "unsupported_protocol_version",
          "The Steermate daemon speaks an incompatible browser protocol",
        ),
      );
      this.close();
      return;
    }

    this.ready = true;

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }

    this.connectResolve?.();
    this.connectResolve = undefined;
    this.connectReject = undefined;
  }

  private handleResponse(message: ReturnType<typeof ResponseEnvelopeSchema.parse>): void {
    const pending = this.pending.get(String(message.requestId));

    if (!pending) {
      return;
    }

    this.pending.delete(String(message.requestId));
    clearTimeout(pending.timer);

    if (!message.ok) {
      pending.reject(
        new SteermateError(message.error.code, message.error.message, {
          uncertain: message.error.code === "request_timeout",
        }),
      );
      return;
    }

    try {
      pending.resolve(parseCommandResult(pending.commandType, message.result));
    } catch (error) {
      pending.reject(
        new SteermateError("invalid_response", "The daemon returned an invalid command result", {
          cause: error,
        }),
      );
    }
  }

  private handleProtocolError(requestId: string | undefined, code: string, message: string): void {
    if (requestId) {
      const pending = this.pending.get(String(requestId));

      if (pending) {
        this.pending.delete(String(requestId));
        clearTimeout(pending.timer);
        pending.reject(new SteermateError(code, message));
        return;
      }
    }

    this.onProtocolError?.(code, message);
  }

  private handleClose(event: CloseEvent): void {
    const wasReady = this.ready;
    this.ready = false;
    this.closed = true;

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }

    this.rejectPending(new SteermateError("connection_closed", "The browser connection closed"));

    if (!wasReady) {
      this.failConnect(
        new SteermateError("connection_failed", "The browser connection closed during setup"),
      );
    }

    this.socket = undefined;

    if (!this.closeReported) {
      this.closeReported = true;
      this.onClose?.({
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      });
    }
  }

  private failConnect(error: SteermateError): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }

    const reject = this.connectReject;
    this.connectReject = undefined;
    this.connectResolve = undefined;
    reject?.(error);
  }

  private rejectPending(error: SteermateError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }

    this.pending.clear();
  }
}
