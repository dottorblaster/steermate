import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import {
  BrowserSessionSummarySchema,
  BrowserAuthStateSchema,
  BrowserCapabilitiesSchema,
  ProtocolError,
  SessionIdentitySchema,
  parseCommandResult,
  type BrowserAuthState,
  type BrowserCapability,
  type BrowserCommand,
  type BrowserResyncReason,
  type BrowserSessionSummary,
  type BrowserStreamEvent,
  type BrowserStreamIdentity,
  type SessionIdentity,
  type SessionInfo,
  type SessionSnapshot,
} from "@steermate/protocol";
import { WebSocketServer, type WebSocket } from "ws";

import type { Logger } from "../logger.js";
import { AuthManager } from "./auth.js";
import type { BrowserConfig } from "./config.js";
import { BrowserConnection } from "./connection.js";
import { ReplayUnavailableError, SessionEventBroker } from "./eventBroker.js";
import { FixedWindowLimiter } from "./rateLimit.js";
import { RequestSecurity, clientAddressKey } from "./security.js";
import { defaultWebRoot, resolveStaticFile, sendFile } from "./static.js";
import type { BrowserCommandOutcome, BrowserConnectionView } from "./types.js";

export const SESSION_COOKIE_NAME = "steermate_session";
export const CSRF_HEADER_NAME = "x-steermate-csrf";

export interface BrowserSessionRecord {
  session: SessionInfo;
  shared: boolean;
  control: boolean;
}

export interface BrowserServerOptions {
  config: BrowserConfig;
  logger: Logger;
  daemonInstanceId: string;
  getSessions: () => BrowserSessionRecord[];
  routeCommand: (command: BrowserCommand, options?: { timeoutMs?: number }) => Promise<unknown>;
  now?: () => number;
  webRoot?: string;
}

export interface BrowserAddress {
  host: string;
  port: number;
  url: string;
}

interface PairRequestBody {
  code: string;
}

export class BrowserServer {
  readonly auth: AuthManager;
  readonly broker: SessionEventBroker;

  private readonly options: BrowserServerOptions;
  private readonly config: BrowserConfig;
  private readonly logger: Logger;
  private readonly webRoot: string;
  private readonly security: RequestSecurity;
  private readonly bindHosts: string[];
  private readonly httpServers: Server[];
  private readonly wsServer: WebSocketServer;
  private readonly connections = new Map<string, BrowserConnection>();
  private readonly connectionsByToken = new Map<string, Set<BrowserConnection>>();
  private readonly subscriptions = new Map<string, Set<string>>();
  private readonly pairingLimiter: FixedWindowLimiter;
  private authSweepTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private started = false;
  private closing = false;
  private addressValue: BrowserAddress | undefined;
  private addressesValue: BrowserAddress[] = [];

  constructor(options: BrowserServerOptions) {
    this.options = options;
    this.config = options.config;
    this.logger = options.logger;
    this.webRoot = options.webRoot ?? options.config.webRoot ?? defaultWebRoot();
    this.auth = new AuthManager({
      now: options.now,
      sessionTtlMs: options.config.authSessionTtlMs,
      pairingTtlMs: options.config.pairingCodeTtlMs,
      maxPairingAttempts: options.config.maxPairingAttempts,
    });
    this.broker = new SessionEventBroker({
      daemonInstanceId: options.daemonInstanceId,
      maxEvents: options.config.eventBufferMaxEvents,
      maxBytes: options.config.eventBufferMaxBytes,
      now: options.now,
    });
    this.security = new RequestSecurity(options.config, options.config.port);
    this.pairingLimiter = new FixedWindowLimiter({
      max: options.config.maxAuthAttempts,
      windowMs: options.config.authAttemptWindowMs,
      now: options.now,
    });
    this.bindHosts =
      options.config.bindHosts.length > 0 ? options.config.bindHosts : [options.config.host];
    this.httpServers = this.bindHosts.map(() => this.createHttpServer(options.config));
    this.wsServer = new WebSocketServer({
      noServer: true,
      maxPayload: options.config.maxMessageBytes,
      perMessageDeflate: false,
      clientTracking: true,
    });
    this.wsServer.on("error", (error) => {
      this.logger.error("browser.websocket_server_error", { reason: String(error) });
    });
    this.auth.onRevoked((tokenHash, reason) => {
      for (const connection of [...(this.connectionsByToken.get(tokenHash) ?? [])]) {
        connection.sendNotice("warning", "authentication_revoked", "Browser authentication ended");
        connection.close(4401, reason);
      }
    });
  }

  get address(): BrowserAddress | undefined {
    return this.addressValue;
  }

  get addresses(): BrowserAddress[] {
    return [...this.addressesValue];
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  get sessionCount(): number {
    return this.options.getSessions().filter((record) => record.shared).length;
  }

  disconnectAll(reason = "transport_reset"): void {
    for (const connection of [...this.connections.values()]) {
      connection.sendNotice("warning", "connection_reset", "The browser connection was reset");
      connection.close(1012, reason);
    }
  }

  createPairing(capabilities?: BrowserCapability[]): {
    code: string;
    expiresAt: number;
    capabilities: BrowserCapability[];
  } {
    if (!this.started) {
      throw new ProtocolError("daemon_unavailable", "The browser server is not running");
    }

    const grant = this.auth.createPairing(
      capabilities ? BrowserCapabilitiesSchema.parse(capabilities) : undefined,
    );
    this.logger.info("browser.pairing_created", {
      expiresAt: grant.expiresAt,
      capabilities: grant.capabilities.join(","),
    });
    return grant;
  }

  onSessionChanged(previous: BrowserSessionRecord | undefined, next: BrowserSessionRecord): void {
    if (previous) {
      const changed =
        previous.session.instanceId !== next.session.instanceId ||
        previous.session.sessionId !== next.session.sessionId ||
        previous.session.generation !== next.session.generation;

      if (changed) {
        this.broker.onSessionRemoved(
          previous.session,
          previous.session.generation !== next.session.generation
            ? "generation_changed"
            : "session_changed",
        );
      } else if (previous.shared && !next.shared) {
        this.broker.onSharingRevoked(next.session);
      }
    }

    if (next.shared) {
      this.broker.ensureStream(next.session);
    }
  }

  onSessionRemoved(record: BrowserSessionRecord): void {
    this.broker.onSessionRemoved(
      record.session,
      record.shared ? "sharing_revoked" : "session_changed",
    );
  }

  async start(): Promise<BrowserAddress> {
    if (this.started) {
      if (!this.addressValue) {
        throw new ProtocolError("daemon_unavailable", "Browser server address is unavailable");
      }

      return this.addressValue;
    }

    if (this.closing) {
      throw new ProtocolError("connection_closed", "Browser server is closed");
    }

    const boundAddresses: BrowserAddress[] = [];
    let actualPort = this.config.port;

    for (let index = 0; index < this.httpServers.length; index += 1) {
      const server = this.httpServers[index];
      const host = this.bindHosts[index];

      if (!server || host === undefined) {
        continue;
      }

      try {
        await listenHttpServer(server, actualPort, host);
      } catch (error) {
        await this.closeListeningHttpServers();
        throw new ProtocolError("daemon_start_failed", "Failed to bind the browser HTTP server", {
          cause: error,
        });
      }

      server.on("error", (error) => {
        this.logger.error("browser.http_server_error", { reason: String(error) });
      });

      const address = server.address();

      if (!address || typeof address === "string") {
        await this.closeListeningHttpServers();
        throw new ProtocolError("daemon_start_failed", "Browser HTTP server has no TCP address");
      }

      actualPort = address.port;
      boundAddresses.push({
        host: address.address,
        port: address.port,
        url: this.originForAddress(address.address, address.port),
      });
    }

    const primary = boundAddresses[0];

    if (!primary) {
      await this.closeListeningHttpServers();
      throw new ProtocolError("daemon_start_failed", "Browser HTTP server has no bind address");
    }

    this.security.setActualPort(primary.port);
    this.addressesValue = boundAddresses;
    this.addressValue = primary;
    this.started = true;
    this.authSweepTimer = setInterval(
      () => {
        this.auth.sweep();
      },
      Math.min(this.config.authCheckIntervalMs, 5_000),
    );
    this.authSweepTimer.unref();
    this.pingTimer = setInterval(() => {
      for (const connection of this.connections.values()) {
        connection.ping();
      }
    }, this.config.wsPingIntervalMs);
    this.pingTimer.unref();
    this.logger.info("browser.started", {
      host: this.config.host,
      hosts: this.bindHosts.join(","),
      port: primary.port,
      publicOrigin: this.config.publicOrigin ?? null,
      webRoot: this.webRoot,
    });

    return this.addressValue;
  }

  async close(): Promise<void> {
    if (this.closing) {
      return;
    }

    this.closing = true;

    if (this.authSweepTimer) {
      clearInterval(this.authSweepTimer);
      this.authSweepTimer = undefined;
    }

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }

    for (const connection of [...this.connections.values()]) {
      connection.sendNotice("warning", "daemon_shutdown", "The Steermate daemon is shutting down");
      connection.close(1001, "daemon_shutdown");
    }

    this.broker.clear();
    this.auth.revokeAll("revoked");
    await closeWebSocketServer(this.wsServer);
    await Promise.all(
      this.httpServers.map((server) =>
        closeHttpServer(server, Math.max(500, this.config.requestTimeoutMs)),
      ),
    );
    this.connections.clear();
    this.connectionsByToken.clear();
    this.subscriptions.clear();
    this.started = false;
    this.addressValue = undefined;
    this.addressesValue = [];
    this.logger.info("browser.stopped", {});
  }

  private createHttpServer(config: BrowserConfig): Server {
    const server = createServer((request, response) => {
      void this.handleHttpRequest(request, response);
    });
    server.requestTimeout = config.requestTimeoutMs;
    server.headersTimeout = Math.min(5_000, config.requestTimeoutMs);
    server.keepAliveTimeout = 5_000;
    server.on("clientError", (_error, socket) => {
      safeHttpError(socket, 400, "Bad Request");
    });
    server.on("upgrade", (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    });
    return server;
  }

  private async closeListeningHttpServers(): Promise<void> {
    await Promise.all(
      this.httpServers.map(async (server) => {
        if (!server.listening) {
          return;
        }

        await closeHttpServer(server, Math.max(500, this.config.requestTimeoutMs));
      }),
    );
  }

  private async handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    this.setSecurityHeaders(response);

    try {
      const host = this.security.assertHost(request.headers.host);
      const url = new URL(request.url ?? "/", `http://${host}`);
      const method = request.method ?? "GET";

      if (url.pathname === "/healthz") {
        if (method !== "GET" && method !== "HEAD") {
          this.sendJson(response, 405, { error: "method_not_allowed" });
          return;
        }

        this.sendJson(response, 200, { ok: true });
        return;
      }

      if (url.pathname === "/ws") {
        this.sendJson(response, 426, { error: "upgrade_required" });
        return;
      }

      if (url.pathname === "/api/auth/session" || url.pathname === "/api/session") {
        if (method !== "GET" && method !== "HEAD") {
          this.sendJson(response, 405, { error: "method_not_allowed" });
          return;
        }

        this.sendJson(response, 200, this.authStateForRequest(request));
        return;
      }

      if (url.pathname === "/api/auth/pair") {
        if (method !== "POST") {
          this.sendJson(response, 405, { error: "method_not_allowed" });
          return;
        }

        await this.handlePair(request, response);
        return;
      }

      if (url.pathname === "/api/auth/logout") {
        if (method !== "POST") {
          this.sendJson(response, 405, { error: "method_not_allowed" });
          return;
        }

        this.handleLogout(request, response);
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        this.sendJson(response, 404, { error: "not_found" });
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        this.sendJson(response, 405, { error: "method_not_allowed" });
        return;
      }

      const acceptsHtml = String(request.headers.accept ?? "").includes("text/html");
      const staticFile = await resolveStaticFile(this.webRoot, url.pathname, {
        spaFallback: acceptsHtml && !url.pathname.startsWith("/assets/"),
      });

      if (!staticFile) {
        this.sendJson(response, 404, { error: "not_found" });
        return;
      }

      sendFile(response, staticFile, method === "HEAD");
    } catch (error) {
      this.handleHttpError(error, response);
    }
  }

  private async handlePair(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const address = clientAddressKey(request.socket.remoteAddress);

    if (!this.pairingLimiter.consume(address)) {
      this.sendJson(response, 429, { error: "rate_limited" }, { retryAfter: 60 });
      return;
    }

    try {
      this.security.assertOrigin(request.headers.origin, request.headers.host, {
        required: true,
      });
    } catch (error) {
      this.handleHttpError(error, response);
      return;
    }

    if (!isJsonContentType(request.headers["content-type"])) {
      this.sendJson(response, 415, { error: "unsupported_media_type" });
      return;
    }

    let body: unknown;

    try {
      body = await readJsonBody(request, this.config.maxHttpBodyBytes);
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.handleHttpError(error, response);
        return;
      }

      this.sendJson(response, 400, { error: "invalid_request" });
      return;
    }

    if (!isPairRequestBody(body)) {
      this.sendJson(response, 400, { error: "invalid_request" });
      return;
    }

    let redeemed;

    try {
      redeemed = this.auth.redeem(body.code);
    } catch (error) {
      if (error instanceof ProtocolError && error.code === "pairing_rate_limited") {
        this.sendJson(response, 429, { error: "pairing_failed" }, { retryAfter: 60 });
        return;
      }

      this.sendJson(response, 401, { error: "pairing_failed" });
      return;
    }

    this.pairingLimiter.reset(address);
    this.setSessionCookie(response, redeemed.token, this.config.authSessionTtlMs);
    this.logger.info("browser.paired", {
      capabilities: redeemed.session.capabilities.join(","),
    });
    this.sendJson(response, 200, this.authStateOf(redeemed.session));
  }

  private handleLogout(request: IncomingMessage, response: ServerResponse): void {
    const token = tokenFromRequest(request);
    const session = this.auth.authenticate(token);

    if (!session || !token) {
      this.clearSessionCookie(response);
      this.sendJson(response, 401, { error: "not_authenticated" });
      return;
    }

    try {
      this.security.assertOrigin(request.headers.origin, request.headers.host, {
        required: true,
      });
    } catch (error) {
      this.handleHttpError(error, response);
      return;
    }

    if (!this.auth.validateCsrf(session, headerValue(request, CSRF_HEADER_NAME))) {
      this.sendJson(response, 403, { error: "csrf_failed" });
      return;
    }

    this.auth.revokeToken(token, "logout");
    this.clearSessionCookie(response);
    this.sendJson(response, 200, { authenticated: false });
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closing) {
      safeHttpError(socket, 503, "Service Unavailable");
      return;
    }

    let host: string;

    try {
      host = this.security.assertHost(request.headers.host);
    } catch {
      safeHttpError(socket, 421, "Misdirected Request");
      return;
    }

    let url: URL;

    try {
      url = new URL(request.url ?? "/", `http://${host}`);
    } catch {
      safeHttpError(socket, 400, "Bad Request");
      return;
    }

    if (url.pathname !== "/ws") {
      safeHttpError(socket, 404, "Not Found");
      return;
    }

    try {
      this.security.assertOrigin(request.headers.origin, request.headers.host, {
        required: true,
      });
    } catch {
      safeHttpError(socket, 403, "Forbidden");
      return;
    }

    if (this.connections.size >= this.config.maxConnections) {
      safeHttpError(socket, 429, "Too Many Requests");
      return;
    }

    const token = tokenFromRequest(request);
    const session = this.auth.authenticate(token);

    if (!token || !session || !session.capabilities.includes("read")) {
      safeHttpError(socket, 401, "Unauthorized");
      return;
    }

    this.wsServer.handleUpgrade(request, socket, head, (ws) => {
      this.acceptWebSocket(ws, token, session.tokenHash, session.capabilities);
    });
  }

  private acceptWebSocket(
    ws: WebSocket,
    token: string,
    tokenHash: string,
    capabilities: BrowserCapability[],
  ): void {
    const connection = new BrowserConnection({
      ws,
      authToken: token,
      tokenHash,
      capabilities,
      config: this.config,
      logger: this.logger,
      host: {
        executeCommand: (view, command) => this.executeBrowserCommand(view, command),
        onConnectionClosed: (view) => this.connectionClosed(view),
      },
    });

    this.connections.set(connection.id, connection);
    let connections = this.connectionsByToken.get(tokenHash);

    if (!connections) {
      connections = new Set();
      this.connectionsByToken.set(tokenHash, connections);
    }

    connections.add(connection);
    this.subscriptions.set(connection.id, new Set());
    this.logger.info("browser.connected", {
      connectionId: connection.id,
      capabilities: capabilities.join(","),
    });
  }

  private connectionClosed(connection: BrowserConnectionView): void {
    this.connections.delete(connection.id);
    const byToken = this.connectionsByToken.get(connection.tokenHash);

    if (byToken) {
      for (const candidate of byToken) {
        if (candidate.id === connection.id) {
          byToken.delete(candidate);
        }
      }

      if (byToken.size === 0) {
        this.connectionsByToken.delete(connection.tokenHash);
      }
    }

    this.subscriptions.delete(connection.id);
    this.broker.removeClient(connection.id);
    this.logger.info("browser.disconnected", { connectionId: connection.id });
  }

  private async executeBrowserCommand(
    connection: BrowserConnectionView,
    command: BrowserCommand,
  ): Promise<BrowserCommandOutcome> {
    this.requireCapability(connection, "read");

    const browserConnection = this.connections.get(connection.id);

    if (!browserConnection || !this.auth.authenticate(browserConnection.authToken)) {
      throw new ProtocolError("not_authenticated", "Browser authentication has ended");
    }

    switch (command.type) {
      case "sessions.list": {
        const sessions = this.options
          .getSessions()
          .filter((record) => record.shared)
          .map((record) => this.summaryOf(record));
        return { result: parseCommandResult("sessions.list", { sessions }) };
      }

      case "session.snapshot": {
        this.requireSharedSession(command.payload.target);
        const result = await this.route(command, this.config.snapshotTimeoutMs);
        const parsed = parseCommandResult("session.snapshot", result);
        const currentRecord = this.requireSharedSession(command.payload.target);
        this.validateSnapshotIdentity(parsed.snapshot, currentRecord.session);
        return { result: parsed };
      }

      case "session.subscribe":
        return this.subscribe(connection, command);

      case "session.unsubscribe": {
        const connectionSubscriptions = this.subscriptions.get(connection.id);

        if (!connectionSubscriptions?.has(command.payload.subscriptionId)) {
          throw new ProtocolError("subscription_not_found", "Subscription does not exist");
        }

        this.broker.unsubscribe(command.payload.subscriptionId);
        connectionSubscriptions.delete(command.payload.subscriptionId);
        return { result: parseCommandResult("session.unsubscribe", { unsubscribed: true }) };
      }

      case "session.prompt":
      case "session.steer":
      case "session.followUp":
      case "session.abort": {
        this.requireCapability(connection, "control");
        const record = this.requireSharedSession(command.payload.target);

        if (!record.control) {
          throw new ProtocolError("control_disabled", "Remote control is not enabled");
        }

        const result = await this.route(command, this.config.requestTimeoutMs);
        return { result: parseCommandResult(command.type, result) };
      }

      default:
        throw new ProtocolError("command_not_available", "Command is not available to browsers");
    }
  }

  private async subscribe(
    connection: BrowserConnectionView,
    command: Extract<BrowserCommand, { type: "session.subscribe" }>,
  ): Promise<BrowserCommandOutcome> {
    this.requireCapability(connection, "read");
    const record = this.requireSharedSession(command.payload.target);
    const identity = this.broker.identityOf(record.session);
    const subscriptionId = randomUUID();
    const connectionSubscriptions = this.subscriptions.get(connection.id) ?? new Set<string>();

    if (connectionSubscriptions.size >= this.config.maxSubscriptionsPerClient) {
      throw new ProtocolError(
        "subscription_limit_exceeded",
        "This browser has too many active subscriptions",
      );
    }

    const hasCursor = command.payload.afterSequence !== undefined;

    if (hasCursor !== (command.payload.stream !== undefined)) {
      throw new ProtocolError(
        "invalid_message",
        "Reconnect subscriptions require both a cursor and a stream identity",
      );
    }

    if (command.payload.stream) {
      if (!sameStreamIdentity(command.payload.stream, identity)) {
        throw new ProtocolError(
          "resync_required",
          "The previous stream identity is no longer current",
        );
      }

      let result;

      try {
        result = this.broker.subscribeFromCursor(
          identity,
          command.payload.afterSequence ?? 0,
          subscriptionId,
          connection.id,
          this.subscriptionCallbacks(connection, subscriptionId),
        );
      } catch (error) {
        if (error instanceof ReplayUnavailableError) {
          throw new ProtocolError("replay_gap", error.message);
        }

        throw error;
      }

      connectionSubscriptions.add(subscriptionId);
      this.subscriptions.set(connection.id, connectionSubscriptions);
      const replay = normalizeReplay(result.replay, command.payload.afterSequence ?? 0);

      return {
        result: parseCommandResult("session.subscribe", {
          subscriptionId,
          stream: identity,
          mode: "replay",
          replay,
        }),
        activate: () => this.broker.activate(subscriptionId),
      };
    }

    const snapshotCommand: BrowserCommand = {
      type: "session.snapshot",
      payload: { target: command.payload.target },
    };
    const snapshotResult = await this.route(snapshotCommand, this.config.snapshotTimeoutMs);
    const parsedSnapshot = parseCommandResult("session.snapshot", snapshotResult);
    const currentRecord = this.requireSharedSession(command.payload.target);
    this.validateSnapshotIdentity(parsedSnapshot.snapshot, currentRecord.session);
    this.broker.ensureStream(currentRecord.session);
    const currentIdentity = this.broker.identityOf(currentRecord.session);

    try {
      this.broker.subscribeFromSnapshot(
        currentIdentity,
        parsedSnapshot.snapshot.sequenceWatermark,
        subscriptionId,
        connection.id,
        this.subscriptionCallbacks(connection, subscriptionId),
      );
    } catch (error) {
      if (error instanceof ReplayUnavailableError) {
        throw new ProtocolError("resync_required", error.message);
      }

      throw error;
    }

    connectionSubscriptions.add(subscriptionId);
    this.subscriptions.set(connection.id, connectionSubscriptions);

    return {
      result: parseCommandResult("session.subscribe", {
        subscriptionId,
        stream: currentIdentity,
        mode: "snapshot",
        snapshot: parsedSnapshot.snapshot,
      }),
      activate: () => this.broker.activate(subscriptionId),
    };
  }

  private subscriptionCallbacks(
    connection: BrowserConnectionView,
    subscriptionId: string,
  ): {
    deliver: (event: BrowserStreamEvent) => void;
    resync: (reason: BrowserResyncReason, message?: string) => void;
  } {
    return {
      deliver: (event) => {
        const browserConnection = this.connections.get(connection.id);

        if (!browserConnection) {
          return;
        }

        browserConnection.sendSessionEvent({
          type: "session_event",
          subscriptionId,
          stream: event.stream,
          sequence: event.sequence,
          timestamp: event.timestamp,
          event: event.event,
        });
      },
      resync: (reason, message) => {
        this.subscriptions.get(connection.id)?.delete(subscriptionId);
        const browserConnection = this.connections.get(connection.id);
        browserConnection?.sendResync(reason, subscriptionId, message);
      },
    };
  }

  private async route(command: BrowserCommand, timeoutMs: number): Promise<unknown> {
    try {
      return await withTimeout(
        this.options.routeCommand(command, { timeoutMs }),
        timeoutMs,
        "browser command",
      );
    } catch (error) {
      if (error instanceof ProtocolError) {
        throw error;
      }

      if (error instanceof Error && error.name === "TimeoutError") {
        throw new ProtocolError("request_timeout", "The command timed out; its outcome is unknown");
      }

      throw new ProtocolError("internal_error", "Browser command routing failed", {
        cause: error,
      });
    }
  }

  private requireSharedSession(target: SessionIdentity): BrowserSessionRecord {
    const validated = SessionIdentitySchema.parse(target);
    const record = this.options
      .getSessions()
      .find((candidate) => candidate.session.instanceId === validated.instanceId);

    if (!record || !record.shared) {
      throw new ProtocolError("sharing_disabled", "The requested session is not available");
    }

    if (
      record.session.sessionId !== validated.sessionId ||
      record.session.generation !== validated.generation
    ) {
      throw new ProtocolError("stale_session_generation", "The session target is stale");
    }

    return record;
  }

  private requireCapability(
    connection: BrowserConnectionView,
    capability: BrowserCapability,
  ): void {
    if (!connection.capabilities.includes(capability)) {
      throw new ProtocolError(
        "not_authorized",
        `The browser session lacks the ${capability} capability`,
      );
    }
  }

  private validateSnapshotIdentity(snapshot: SessionSnapshot, session: SessionInfo): void {
    if (
      snapshot.session.instanceId !== session.instanceId ||
      snapshot.session.sessionId !== session.sessionId ||
      snapshot.session.generation !== session.generation
    ) {
      throw new ProtocolError(
        "resync_required",
        "The snapshot does not match the current session stream",
      );
    }
  }

  private summaryOf(record: BrowserSessionRecord): BrowserSessionSummary {
    return BrowserSessionSummarySchema.parse({
      ...record.session,
      shared: true,
      control: record.control,
      connectionState: "connected",
    });
  }

  private authStateForRequest(request: IncomingMessage): BrowserAuthState {
    const session = this.auth.authenticate(tokenFromRequest(request));
    return session ? this.authStateOf(session) : { authenticated: false };
  }

  private authStateOf(session: {
    capabilities: BrowserCapability[];
    csrfToken: string;
    expiresAt: number;
  }): BrowserAuthState {
    return BrowserAuthStateSchema.parse({
      authenticated: true,
      capabilities: session.capabilities,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
    });
  }

  private setSessionCookie(response: ServerResponse, token: string, ttlMs: number): void {
    const maxAge = Math.max(1, Math.floor(ttlMs / 1_000));
    response.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${this.config.secureCookies ? "; Secure" : ""}`,
    );
  }

  private clearSessionCookie(response: ServerResponse): void {
    response.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${this.config.secureCookies ? "; Secure" : ""}`,
    );
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    value: unknown,
    options: { retryAfter?: number } = {},
  ): void {
    const body = JSON.stringify(value);
    response.statusCode = status;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Content-Length", Buffer.byteLength(body));
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Pragma", "no-cache");

    if (options.retryAfter !== undefined) {
      response.setHeader("Retry-After", String(options.retryAfter));
    }

    response.end(body);
  }

  private handleHttpError(error: unknown, response: ServerResponse): void {
    if (error instanceof ProtocolError) {
      const status = httpStatusFor(error.code);
      this.sendJson(response, status, { error: publicErrorCode(error.code) });
      return;
    }

    this.logger.error("browser.http_error", { reason: String(error) });
    this.sendJson(response, 500, { error: "internal_error" });
  }

  private setSecurityHeaders(response: ServerResponse): void {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    );
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
  }

  private originForAddress(host: string, port: number): string {
    const normalized = host.includes(":") ? `[${host}]` : host;
    return `http://${normalized}:${port}`;
  }
}

export function tokenFromRequest(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie;

  if (!header) {
    return undefined;
  }

  for (const part of header.split(";")) {
    const separator = part.indexOf("=");

    if (separator < 0) {
      continue;
    }

    const name = part.slice(0, separator).trim();

    if (name !== SESSION_COOKIE_NAME) {
      continue;
    }

    const value = part.slice(separator + 1).trim();

    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];

  if (Array.isArray(value)) {
    return value[0];
  }

  return value;
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(request.headers["content-length"] ?? "0");

  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ProtocolError("request_body_too_large", "Request body is too large");
  }

  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;

    if (size > maxBytes) {
      throw new ProtocolError("request_body_too_large", "Request body is too large");
    }

    chunks.push(buffer);
  }

  if (size === 0) {
    throw new ProtocolError("invalid_message", "Request body is empty");
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ProtocolError("invalid_json", "Request body is not valid JSON");
  }
}

function isJsonContentType(value: string | string[] | undefined): boolean {
  const contentType = Array.isArray(value) ? value[0] : value;
  return (
    typeof contentType === "string" && contentType.toLowerCase().startsWith("application/json")
  );
}

function isPairRequestBody(value: unknown): value is PairRequestBody {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string" &&
    value.code.length > 0 &&
    value.code.length <= 64
  );
}

function sameStreamIdentity(left: BrowserStreamIdentity, right: BrowserStreamIdentity): boolean {
  return (
    left.daemonInstanceId === right.daemonInstanceId &&
    left.instanceId === right.instanceId &&
    left.sessionId === right.sessionId &&
    left.generation === right.generation
  );
}

function normalizeReplay(
  replay: {
    fromSequence: number;
    toSequence: number;
    events: unknown[];
  },
  afterSequence: number,
): { fromSequence: number; toSequence: number; events: unknown[] } {
  if (replay.events.length === 0) {
    return {
      fromSequence: afterSequence,
      toSequence: afterSequence,
      events: [],
    };
  }

  return replay;
}

function safeHttpError(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  } catch {
    socket.destroy();
  }
}

function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function listenHttpServer(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };

    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeHttpServer(server: Server, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, timeoutMs);
    timer.unref();

    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections?.();
  });
}

function httpStatusFor(code: string): number {
  switch (code) {
    case "invalid_host":
      return 421;
    case "invalid_origin":
      return 403;
    case "not_authenticated":
      return 401;
    case "pairing_invalid":
    case "pairing_expired":
      return 401;
    case "pairing_rate_limited":
    case "rate_limited":
      return 429;
    case "request_body_too_large":
      return 413;
    case "invalid_json":
    case "invalid_message":
    case "invalid_configuration":
      return 400;
    default:
      return 400;
  }
}

function publicErrorCode(code: string): string {
  switch (code) {
    case "pairing_invalid":
    case "pairing_expired":
      return "pairing_failed";
    case "invalid_host":
    case "invalid_origin":
      return "forbidden";
    default:
      return code;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Timed out waiting for ${label}`);
          error.name = "TimeoutError";
          reject(error);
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
