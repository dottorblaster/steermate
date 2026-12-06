import { randomUUID } from "node:crypto";

import type { WebSocket } from "ws";

import {
  BrowserClientMessageSchema,
  BrowserRequestEnvelopeSchema,
  BrowserSessionEventMessageSchema,
  BrowserResyncRequiredMessageSchema,
  ConnectionIdSchema,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolError,
  ResponseEnvelopeSchema,
  formatProtocolVersion,
  isCompatibleProtocolVersion,
  type BrowserCapability,
  type BrowserCommand,
  type BrowserResyncReason,
  type BrowserSessionEventMessage,
  type ConnectionId,
  type HandshakeRequest,
  type RequestId,
} from "@steermate/protocol";

import type { Logger } from "../logger.js";
import type { BrowserConfig } from "./config.js";
import { TokenBucketLimiter } from "./rateLimit.js";
import type {
  BrowserCommandOutcome,
  BrowserConnectionHost,
  BrowserConnectionView,
} from "./types.js";

export interface BrowserConnectionOptions {
  ws: WebSocket;
  authToken: string;
  tokenHash: string;
  capabilities: BrowserCapability[];
  config: BrowserConfig;
  logger: Logger;
  host: BrowserConnectionHost;
}

interface CachedResponse {
  value: unknown;
  storedAt: number;
}

const MAX_CACHED_RESPONSES = 128;

export class BrowserConnection implements BrowserConnectionView {
  readonly id: ConnectionId = ConnectionIdSchema.parse(randomUUID());
  readonly authToken: string;
  readonly tokenHash: string;
  readonly capabilities: BrowserCapability[];

  private readonly ws: WebSocket;
  private readonly config: BrowserConfig;
  private readonly logger: Logger;
  private readonly host: BrowserConnectionHost;
  private readonly requestLimiter: TokenBucketLimiter;
  private readonly commandLimiter: TokenBucketLimiter;
  private readonly pending = new Set<string>();
  private readonly completed = new Map<string, CachedResponse>();
  private ready = false;
  private closed = false;
  private finished = false;
  private pendingBytes = 0;
  private alive = true;
  private handshakeTimer: NodeJS.Timeout | undefined;

  constructor(options: BrowserConnectionOptions) {
    this.ws = options.ws;
    this.authToken = options.authToken;
    this.tokenHash = options.tokenHash;
    this.capabilities = [...options.capabilities];
    this.config = options.config;
    this.logger = options.logger;
    this.host = options.host;
    this.requestLimiter = new TokenBucketLimiter({
      ratePerSecond: options.config.maxRequestsPerSecond,
      burst: options.config.maxRequestBurst,
    });
    this.commandLimiter = new TokenBucketLimiter({
      ratePerSecond: options.config.maxCommandsPerSecond,
      burst: options.config.maxCommandBurst,
    });

    this.ws.on("message", (data, isBinary) => {
      this.handleMessage(data, isBinary);
    });
    this.ws.on("pong", () => {
      this.alive = true;
    });
    this.ws.on("close", () => {
      this.finish();
    });
    this.ws.on("error", () => {
      this.finish();
    });

    this.handshakeTimer = setTimeout(() => {
      if (!this.ready && !this.closed) {
        this.sendProtocolError(
          new ProtocolError("invalid_handshake", "WebSocket handshake timed out"),
        );
        this.close(4408, "handshake_timeout");
      }
    }, options.config.wsHandshakeTimeoutMs);
    this.handshakeTimer.unref();
  }

  get isReady(): boolean {
    return this.ready;
  }

  get isEmpty(): boolean {
    return this.pending.size === 0 && this.completed.size === 0;
  }

  ping(): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) {
      return;
    }

    if (!this.alive) {
      this.logger.warn("browser.ping_timeout", { connectionId: this.id });
      this.close(4408, "ping_timeout");
      return;
    }

    this.alive = false;
    try {
      this.ws.ping();
    } catch {
      this.close(1011, "ping_failed");
    }
  }

  close(code = 1000, reason = "closed"): void {
    if (this.closed) {
      return;
    }

    this.closed = true;

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }

    try {
      this.ws.close(code, reason.slice(0, 120));
    } catch {
      this.ws.terminate();
    }

    this.finish();
  }

  sendSessionEvent(message: BrowserSessionEventMessage): boolean {
    return this.sendMessage(BrowserSessionEventMessageSchema.parse(message));
  }

  sendResync(reason: BrowserResyncReason, subscriptionId?: string, message?: string): void {
    this.sendMessage(
      BrowserResyncRequiredMessageSchema.parse({
        type: "session.resync_required",
        ...(subscriptionId ? { subscriptionId } : {}),
        reason,
        ...(message ? { message } : {}),
      }),
    );
  }

  sendNotice(level: "info" | "warning" | "error", code: string, message: string): boolean {
    return this.sendMessage({
      type: "browser.notice",
      level,
      code,
      message,
    });
  }

  sendMessage(value: unknown): boolean {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) {
      return false;
    }

    let text: string;

    try {
      text = JSON.stringify(value);
    } catch (error) {
      this.logger.warn("browser.serialize_failed", { connectionId: this.id });
      throw new ProtocolError("internal_error", "Failed to serialize a browser message", {
        cause: error,
      });
    }

    const bytes = Buffer.byteLength(text, "utf8");

    if (bytes > this.config.maxOutboundQueueBytes) {
      this.close(1009, "message_too_large");
      return false;
    }

    if (
      this.pendingBytes + bytes > this.config.maxOutboundQueueBytes ||
      this.ws.bufferedAmount + bytes > this.config.maxOutboundQueueBytes
    ) {
      this.logger.warn("browser.slow_consumer", {
        connectionId: this.id,
        pendingBytes: this.pendingBytes,
        bufferedAmount: this.ws.bufferedAmount,
      });
      this.sendNotice(
        "warning",
        "slow_consumer",
        "This browser is not consuming events quickly enough",
      );
      this.close(1013, "slow_consumer");
      return false;
    }

    this.pendingBytes += bytes;
    this.ws.send(text, (error) => {
      this.pendingBytes = Math.max(0, this.pendingBytes - bytes);

      if (error) {
        this.finish();
      }
    });

    return true;
  }

  private handleMessage(data: unknown, isBinary: boolean): void {
    if (this.closed || isBinary) {
      if (isBinary) {
        this.sendProtocolError(
          new ProtocolError("invalid_encoding", "Binary WebSocket messages are not supported"),
        );
      }

      return;
    }

    const text = dataToText(data);

    if (text === undefined) {
      this.sendProtocolError(new ProtocolError("invalid_encoding", "Invalid WebSocket message"));
      return;
    }

    if (Buffer.byteLength(text, "utf8") > this.config.maxMessageBytes) {
      this.close(1009, "message_too_large");
      return;
    }

    let parsedJson: unknown;

    try {
      parsedJson = JSON.parse(text);
    } catch {
      this.sendProtocolError(
        new ProtocolError("invalid_json", "Browser message is not valid JSON"),
      );
      return;
    }

    if (!this.ready) {
      this.handleHandshake(parsedJson);
      return;
    }

    const parsed = BrowserRequestEnvelopeSchema.safeParse(parsedJson);

    if (!parsed.success) {
      const clientMessage = BrowserClientMessageSchema.safeParse(parsedJson);

      if (clientMessage.success && clientMessage.data.type === "handshake") {
        this.sendProtocolError(
          new ProtocolError("invalid_handshake", "The WebSocket connection is already ready"),
        );
        return;
      }

      this.sendProtocolError(
        new ProtocolError("invalid_message", "Invalid browser request"),
        requestIdOf(parsedJson),
      );
      return;
    }

    this.handleRequest(parsed.data.requestId, parsed.data.command);
  }

  private handleHandshake(value: unknown): void {
    const parsed = BrowserClientMessageSchema.safeParse(value);

    if (!parsed.success || parsed.data.type !== "handshake") {
      this.sendProtocolError(new ProtocolError("invalid_handshake", "Handshake required"));
      return;
    }

    const handshake: HandshakeRequest = parsed.data;

    if (handshake.role !== "browser") {
      this.sendProtocolError(
        new ProtocolError("invalid_handshake", "Only browser clients are accepted here"),
        handshake.requestId,
      );
      this.close(4408, "invalid_role");
      return;
    }

    if (!isCompatibleProtocolVersion(handshake.version)) {
      this.sendProtocolError(
        new ProtocolError(
          "unsupported_protocol_version",
          `Protocol ${formatProtocolVersion(handshake.version)} is unsupported; server supports ${formatProtocolVersion(PROTOCOL_VERSION)}`,
        ),
        handshake.requestId,
      );
      this.close(4406, "unsupported_version");
      return;
    }

    this.ready = true;

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }

    this.sendMessage({
      type: "handshake_response",
      requestId: handshake.requestId,
      timestamp: Date.now(),
      protocol: PROTOCOL_NAME,
      version: PROTOCOL_VERSION,
      role: "browser",
      connectionId: this.id,
    });
  }

  private handleRequest(requestId: RequestId, command: BrowserCommand): void {
    const key = String(requestId);

    if (this.pending.has(key)) {
      return;
    }

    const cached = this.completed.get(key);

    if (cached) {
      this.sendMessage(cached.value);
      return;
    }

    if (!this.requestLimiter.consume(this.id)) {
      this.sendFailure(requestId, new ProtocolError("rate_limited", "Too many browser requests"));
      return;
    }

    const commandKey = `${command.type}:${"payload" in command && "target" in command.payload ? `${command.payload.target.instanceId}:${command.payload.target.sessionId}` : "global"}`;

    if (!this.commandLimiter.consume(commandKey)) {
      this.sendFailure(
        requestId,
        new ProtocolError("rate_limited", "Too many commands for this session"),
      );
      return;
    }

    this.pending.add(key);
    void this.runRequest(requestId, command);
  }

  private async runRequest(requestId: RequestId, command: BrowserCommand): Promise<void> {
    const key = String(requestId);

    try {
      const outcome: BrowserCommandOutcome = await this.host.executeCommand(this, command);
      const response = ResponseEnvelopeSchema.parse({
        type: "response",
        requestId,
        timestamp: Date.now(),
        ok: true,
        result: outcome.result,
      });
      this.completed.set(key, { value: response, storedAt: Date.now() });
      this.trimCompleted();
      const sent = this.sendMessage(response);

      if (sent) {
        try {
          outcome.activate?.();
        } catch (error) {
          this.logger.error("browser.subscription_activation_failed", {
            connectionId: this.id,
            reason: String(error),
          });
          this.close(1011, "subscription_activation_failed");
        }
      }
    } catch (error) {
      const protocolError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError("internal_error", "Browser command failed", { cause: error });
      this.logger.debug("browser.command_failed", {
        connectionId: this.id,
        commandType: command.type,
        code: protocolError.code,
      });
      this.sendFailure(requestId, protocolError);
    } finally {
      this.pending.delete(key);
    }
  }

  private sendFailure(requestId: RequestId, error: ProtocolError): void {
    const response = ResponseEnvelopeSchema.parse({
      type: "response",
      requestId,
      timestamp: Date.now(),
      ok: false,
      error: error.toWireError(),
    });
    this.completed.set(String(requestId), { value: response, storedAt: Date.now() });
    this.trimCompleted();
    this.sendMessage(response);
  }

  private sendProtocolError(error: ProtocolError, requestId?: string): void {
    this.sendMessage({
      type: "protocol_error",
      timestamp: Date.now(),
      ...(requestId ? { requestId } : {}),
      error: error.toWireError(),
    });
  }

  private trimCompleted(): void {
    while (this.completed.size > MAX_CACHED_RESPONSES) {
      const oldest = [...this.completed.entries()].sort(
        (left, right) => left[1].storedAt - right[1].storedAt,
      )[0];

      if (!oldest) {
        return;
      }

      this.completed.delete(oldest[0]);
    }
  }

  private finish(): void {
    if (this.finished) {
      return;
    }

    this.finished = true;
    this.closed = true;

    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }

    this.host.onConnectionClosed(this);
  }
}

function dataToText(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }

  if (data instanceof Buffer) {
    return data.toString("utf8");
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }

  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }

  return undefined;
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
