import { randomUUID } from "node:crypto";

import {
  DaemonInfoSchema,
  DaemonInstanceIdSchema,
  PROTOCOL_VERSION,
  ProtocolError,
  type BrowserBinding,
  type Command,
  type CommandResultOfType,
  type ConnectionId,
  type DaemonInfo,
  type DaemonInstanceId,
  type EventEnvelope,
  type ProtocolVersion,
  type SessionIdentity,
} from "@steermate/protocol";

import { BrowserServer, type BrowserAddress, type BrowserSessionRecord } from "./browser/server.js";
import { resolveDaemonConfig, type DaemonConfig } from "./config.js";
import { IpcServer } from "./ipc/server.js";
import { Logger } from "./logger.js";
import { SessionRegistry, type RegisteredSession } from "./registry.js";
import { acquireDaemonLock, type DaemonLock } from "./runtime/lock.js";
import { readPackageVersion } from "./runtime/packageInfo.js";
import { ensureRuntimeDirectory, resolveRuntimePaths, type RuntimePaths } from "./runtime/paths.js";
import { probeDaemonSocket, removeStaleSocket } from "./runtime/socket.js";

export type DaemonState = "created" | "starting" | "running" | "stopping" | "stopped";

export interface DaemonStatus {
  state: DaemonState;
  instanceId: DaemonInstanceId;
  pid: number;
  startedAt: number;
  protocolVersion: typeof PROTOCOL_VERSION;
  packageVersion?: string;
  sessionCount: number;
  connectionCount: number;
  idleShutdownTimeoutMs?: number;
  browser?: BrowserAddress;
}

export interface SteermateDaemonOptions {
  config: DaemonConfig;
  logger?: Logger;
  now?: () => number;
  instanceId?: DaemonInstanceId;
  onExtensionEvent?: (event: EventEnvelope) => void;
}

export class SteermateDaemon {
  readonly instanceId: DaemonInstanceId;
  readonly startedAt: number;

  private readonly config: DaemonConfig;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly registry: SessionRegistry;
  private readonly onExtensionEvent: ((event: EventEnvelope) => void) | undefined;
  private readonly stoppedPromise: Promise<string>;
  private stopResolve: ((reason: string) => void) | undefined;
  private stopReason = "stopped";
  private state: DaemonState = "created";
  private startPromise: Promise<DaemonInfo> | undefined;
  private stopPromise: Promise<void> | undefined;
  private server: IpcServer | undefined;
  private browserServer: BrowserServer | undefined;
  private lock: DaemonLock | undefined;
  private pathsValue: RuntimePaths | undefined;
  private heartbeatSweepTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(options: SteermateDaemonOptions) {
    this.config = resolveDaemonConfig(options.config);
    this.now = options.now ?? Date.now;
    this.instanceId = options.instanceId ?? DaemonInstanceIdSchema.parse(randomUUID());
    this.startedAt = this.now();
    this.logger =
      options.logger ??
      new Logger({
        level: this.config.logLevel,
        filePath: this.config.logFile,
        maxFileBytes: this.config.logMaxBytes,
        now: () => new Date(this.now()),
      });
    this.registry = new SessionRegistry({ now: this.now });
    this.onExtensionEvent = options.onExtensionEvent;

    this.stoppedPromise = new Promise<string>((resolve) => {
      this.stopResolve = resolve;
    });
  }

  get paths(): RuntimePaths | undefined {
    return this.pathsValue;
  }

  get status(): DaemonStatus {
    return {
      state: this.state,
      instanceId: this.instanceId,
      pid: process.pid,
      startedAt: this.startedAt,
      protocolVersion: PROTOCOL_VERSION,
      packageVersion: readPackageVersion(import.meta.url),
      sessionCount: this.registry.size,
      connectionCount: this.server?.connectionCount ?? 0,
      idleShutdownTimeoutMs: this.config.idleShutdownTimeoutMs,
      browser: this.browserServer?.address,
    };
  }

  get browser(): BrowserServer | undefined {
    return this.browserServer;
  }

  get sessions(): RegisteredSession[] {
    return this.registry.listRecords();
  }

  waitForStop(): Promise<string> {
    if (this.state === "stopped") {
      return Promise.resolve(this.stopReason);
    }

    return this.stoppedPromise;
  }

  listSessions(): ReturnType<SessionRegistry["list"]> {
    return this.registry.list();
  }

  async routeCommand<TCommand extends Command>(
    command: TCommand,
    options: { timeoutMs?: number } = {},
  ): Promise<CommandResultOfType<TCommand["type"]>> {
    const routing = getCommandRouting(command);

    if (!routing) {
      throw new ProtocolError(
        "command_not_available",
        `Command ${command.type} cannot be routed to an extension instance`,
      );
    }

    const record = this.registry.find(routing.target.instanceId);

    if (!record) {
      throw new ProtocolError("registration_not_found", "No live instance matches the target");
    }

    if (record.session.sessionId !== routing.target.sessionId) {
      throw new ProtocolError(
        "invalid_session_identity",
        "Target session does not match the instance",
      );
    }

    if (record.session.generation !== routing.target.generation) {
      throw new ProtocolError("stale_session_generation", "Target session generation is stale");
    }

    if (!record.shared) {
      throw new ProtocolError("sharing_disabled", "The target session is not shared");
    }

    if (routing.requiresControl && !record.control) {
      throw new ProtocolError("control_disabled", "Remote control is not enabled for the target");
    }

    if (!this.server) {
      throw new ProtocolError("daemon_unavailable", "The daemon IPC server is not running");
    }

    this.logger.debug("command.routed", {
      commandType: command.type,
      instanceId: record.session.instanceId,
      sessionId: record.session.sessionId,
      generation: record.session.generation,
      connectionId: record.connectionId,
    });

    return this.server.request(record.connectionId, command, options);
  }

  start(): Promise<DaemonInfo> {
    if (this.startPromise && (this.state === "starting" || this.state === "running")) {
      return this.startPromise;
    }

    if (this.state !== "created") {
      return Promise.reject(
        new ProtocolError("daemon_already_running", "Daemon instance has already been started"),
      );
    }

    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  stop(reason = "requested"): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    if (this.state === "stopped") {
      return Promise.resolve();
    }

    this.stopPromise = this.stopInternal(reason);
    return this.stopPromise;
  }

  private async startInternal(): Promise<DaemonInfo> {
    this.state = "starting";

    try {
      return await this.startResources();
    } catch (error) {
      await this.cleanupFailedStart();
      this.state = "stopped";
      this.stopReason = "start_failed";
      this.stopResolve?.(this.stopReason);
      this.stopResolve = undefined;
      throw error;
    }
  }

  private async startResources(): Promise<DaemonInfo> {
    const paths = resolveRuntimePaths({
      runtimeDirectory: this.config.runtimeDirectory,
      socketPath: this.config.socketPath,
      lockPath: this.config.lockPath,
      logFile: this.config.logFile,
    });
    await ensureRuntimeDirectory(paths);
    this.pathsValue = paths;

    const lockResult = await acquireDaemonLock({
      lockPath: paths.lockPath,
      staleAfterMs: this.config.startupTimeoutMs,
    });

    if (lockResult.status === "held") {
      this.logger.info("daemon.already_running", {
        pid: lockResult.holder?.pid ?? null,
        connectionId: null,
      });
      throw new ProtocolError(
        "daemon_already_running",
        "Another Steermate daemon is already running",
      );
    }

    if (lockResult.status === "unavailable") {
      throw new ProtocolError("daemon_unavailable", lockResult.reason);
    }

    this.lock = lockResult.lock;
    this.logger.info("daemon.lock_acquired", { pid: process.pid });

    const socketState = await probeDaemonSocket(paths.socketPath, {
      timeoutMs: this.config.startupTimeoutMs,
    });

    if (socketState === "live") {
      await this.lock.release();
      this.lock = undefined;
      throw new ProtocolError(
        "daemon_already_running",
        "A live Steermate daemon is already listening",
      );
    }

    if (socketState === "stale") {
      this.logger.warn("daemon.stale_socket", { socketPath: paths.socketPath });
      await removeStaleSocket(paths.socketPath);
    }

    const server = new IpcServer({
      socketPath: paths.socketPath,
      handshakeTimeoutMs: this.config.startupTimeoutMs,
      closeTimeoutMs: this.config.shutdownTimeoutMs,
      onRequest: (command, context) =>
        this.handleCommand(context.connectionId, command, context.protocolVersion),
      onEvent: (event, connectionId) => {
        const record = this.registry.find(event.instanceId);

        if (
          !record ||
          record.connectionId !== connectionId ||
          record.session.sessionId !== event.sessionId ||
          record.session.generation !== event.generation ||
          !record.shared
        ) {
          this.logger.warn("extension.event_rejected", {
            connectionId,
            instanceId: event.instanceId,
            sessionId: event.sessionId,
            generation: event.generation,
            eventType: event.event.type,
          });
          return;
        }

        try {
          this.browserServer?.broker.observe(event);
        } catch (error) {
          this.logger.error("browser.event_broker_failed", {
            reason: String(error),
          });
        }

        try {
          this.onExtensionEvent?.(event);
        } catch (error) {
          this.logger.error("extension.event_handler_failed", {
            reason: String(error),
          });
        }

        this.logger.debug("extension.event", {
          connectionId,
          instanceId: event.instanceId,
          sessionId: event.sessionId,
          eventType: event.event.type,
          sequence: event.sequence,
        });
      },
      onConnection: (connectionId, role) => {
        this.logger.info("connection.handshake", { connectionId, role });
        this.cancelIdleShutdown();
      },
      onDisconnect: (connectionId) => {
        const removed = this.registry.removeConnection(connectionId);

        for (const record of removed) {
          this.browserServer?.onSessionRemoved(record);
          this.logger.info("registry.removed", {
            reason: "disconnect",
            connectionId,
            instanceId: record.session.instanceId,
            sessionId: record.session.sessionId,
            generation: record.session.generation,
          });
        }
      },
      onConnectionOpened: (connectionId) => {
        this.logger.debug("connection.opened", { connectionId });
        this.cancelIdleShutdown();
      },
      onConnectionClosed: (connectionId) => {
        this.logger.debug("connection.closed", { connectionId });
        this.scheduleIdleShutdown();
      },
      onProtocolError: (error, connectionId, requestId) => {
        this.logger.warn("connection.protocol_error", {
          code: error.code,
          connectionId,
          requestId: requestId ?? null,
        });
      },
      onError: (error, connectionId) => {
        this.logger.error("daemon.ipc_error", {
          code: error.code,
          connectionId: connectionId ?? null,
        });
      },
    });

    try {
      await server.start();
    } catch (error) {
      await this.lock.release();
      this.lock = undefined;
      this.server = undefined;

      if (isNodeError(error) && error.code === "EADDRINUSE") {
        throw new ProtocolError("daemon_already_running", "The daemon socket is already in use");
      }

      throw new ProtocolError("daemon_start_failed", "Failed to start the daemon IPC server", {
        cause: error,
      });
    }

    this.server = server;

    if (!(await this.lock.verifyOwnership())) {
      await server.close();
      this.server = undefined;
      throw new ProtocolError(
        "daemon_unavailable",
        "Daemon lock ownership was lost during startup",
      );
    }

    if (this.config.browser.enabled) {
      const browserServer = new BrowserServer({
        config: this.config.browser,
        logger: this.logger,
        daemonInstanceId: this.instanceId,
        webRoot: this.config.browser.webRoot,
        getSessions: () => this.browserSessions(),
        routeCommand: (command, options) => this.routeCommand(command, options),
        now: this.now,
      });
      this.browserServer = browserServer;

      try {
        await browserServer.start();
      } catch (error) {
        await browserServer.close();
        this.browserServer = undefined;
        throw error;
      }
    }

    this.heartbeatSweepTimer = setInterval(() => {
      this.sweepHeartbeats();
    }, this.config.heartbeatSweepIntervalMs);
    this.heartbeatSweepTimer.unref();

    this.state = "running";
    this.logger.info("daemon.started", {
      pid: process.pid,
      instanceId: this.instanceId,
      packageVersion: readPackageVersion(import.meta.url) ?? null,
      socketPath: paths.socketPath,
      runtimeSource: paths.source,
      heartbeatIntervalMs: this.config.heartbeatIntervalMs,
      heartbeatTimeoutMs: this.config.heartbeatTimeoutMs,
      idleShutdownTimeoutMs: this.config.idleShutdownTimeoutMs ?? null,
    });

    this.scheduleIdleShutdown();
    return this.daemonInfo();
  }

  private async cleanupFailedStart(): Promise<void> {
    this.clearHeartbeatSweep();
    this.cancelIdleShutdown();

    if (this.browserServer) {
      try {
        await this.browserServer.close();
      } catch {
        this.logger.debug("daemon.browser_start_cleanup_failed", { pid: process.pid });
      }

      this.browserServer = undefined;
    }

    if (this.server) {
      try {
        await this.server.close();
      } catch {
        this.logger.debug("daemon.start_cleanup_failed", { pid: process.pid });
      }

      this.server = undefined;
    }

    this.registry.clear();

    try {
      await this.lock?.release();
    } catch {
      this.lock = undefined;
    }

    this.lock = undefined;
  }

  private async stopInternal(reason: string): Promise<void> {
    if (this.state === "stopped") {
      return;
    }

    this.state = "stopping";
    this.clearHeartbeatSweep();
    this.cancelIdleShutdown();
    this.logger.info("daemon.stopping", { reason, pid: process.pid });

    if (this.browserServer) {
      try {
        await this.browserServer.close();
      } catch (error) {
        this.logger.error("daemon.browser_close_failed", { reason: String(error) });
      }

      this.browserServer = undefined;
    }

    try {
      if (this.server) {
        await this.server.close();
        this.server = undefined;
      }
    } catch (error) {
      this.logger.error("daemon.server_close_failed", { reason: String(error) });
    }

    this.registry.clear();

    try {
      await this.lock?.release();
    } catch (error) {
      this.logger.error("daemon.lock_release_failed", { reason: String(error) });
    } finally {
      this.lock = undefined;
    }

    this.state = "stopped";
    this.stopReason = reason;
    this.stopResolve?.(reason);
    this.stopResolve = undefined;
    this.logger.info("daemon.stopped", { reason, pid: process.pid });
  }

  private async handleCommand(
    connectionId: ConnectionId,
    command: Command,
    peerVersion?: ProtocolVersion,
  ): Promise<unknown> {
    switch (command.type) {
      case "daemon.info": {
        return { daemon: this.daemonInfo(peerVersion) };
      }

      case "extension.register": {
        const previous = this.registry.find(command.payload.session.instanceId);
        const result = this.registry.register(connectionId, command.payload.session, this.now());

        this.browserServer?.onSessionChanged(previous, result.record);
        this.logger.info(result.created ? "registry.registered" : "registry.updated", {
          connectionId,
          instanceId: command.payload.session.instanceId,
          sessionId: command.payload.session.sessionId,
          generation: command.payload.session.generation,
          state: command.payload.session.state,
          pid: command.payload.session.pid,
        });
        this.cancelIdleShutdown();

        return { accepted: true, connectionId };
      }

      case "extension.unregister": {
        const record = this.registry.unregister(connectionId, command.payload.target, this.now());
        this.browserServer?.onSessionRemoved(record);

        this.logger.info("registry.unregistered", {
          connectionId,
          instanceId: record.session.instanceId,
          sessionId: record.session.sessionId,
          generation: record.session.generation,
        });
        this.scheduleIdleShutdown();

        return { accepted: true };
      }

      case "extension.setSharing": {
        const previous = this.registry.find(command.payload.target.instanceId);
        const record = this.registry.setSharing(
          connectionId,
          command.payload.target,
          command.payload.shared,
          command.payload.control,
          this.now(),
        );

        this.browserServer?.onSessionChanged(previous, record);
        this.logger.info("registry.sharing_changed", {
          connectionId,
          instanceId: record.session.instanceId,
          sessionId: record.session.sessionId,
          generation: record.session.generation,
          shared: record.shared,
          control: record.control,
        });

        return {
          accepted: true,
          shared: record.shared,
          control: record.control,
        };
      }

      case "extension.heartbeat": {
        const result = this.registry.heartbeat(connectionId, command.payload.target, this.now());

        this.logger.debug("registry.heartbeat", {
          connectionId,
          instanceId: result.record.session.instanceId,
          generation: result.record.session.generation,
        });

        return { receivedAt: result.receivedAt };
      }

      case "daemon.pairing.create": {
        if (!this.browserServer) {
          throw new ProtocolError("daemon_unavailable", "The browser server is not enabled");
        }

        return this.browserServer.createPairing(command.payload.capabilities);
      }

      default:
        throw new ProtocolError(
          "command_not_available",
          `Command ${command.type} is not available on the extension IPC socket`,
        );
    }
  }

  private sweepHeartbeats(): void {
    if (this.state !== "running") {
      return;
    }

    const expired = this.registry.expireStale(this.now(), this.config.heartbeatTimeoutMs);
    const connections = new Set<string>();

    for (const record of expired) {
      this.browserServer?.onSessionRemoved(record);
      this.logger.warn("registry.heartbeat_timeout", {
        connectionId: record.connectionId,
        instanceId: record.session.instanceId,
        sessionId: record.session.sessionId,
        generation: record.session.generation,
      });
      connections.add(String(record.connectionId));
    }

    for (const connectionId of connections) {
      this.server?.disconnectConnection(connectionId);
    }

    if (expired.length > 0) {
      this.scheduleIdleShutdown();
    }
  }

  private scheduleIdleShutdown(): void {
    if (
      this.state !== "running" ||
      this.config.idleShutdownTimeoutMs === undefined ||
      this.idleTimer !== undefined
    ) {
      return;
    }

    if (this.registry.size > 0 || (this.server?.connectionCount ?? 0) > 0) {
      return;
    }

    const timeoutMs = this.config.idleShutdownTimeoutMs;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;

      if (
        this.state === "running" &&
        this.registry.size === 0 &&
        (this.server?.connectionCount ?? 0) === 0
      ) {
        this.logger.info("daemon.idle_shutdown", { timeoutMs });
        void this.stop("idle");
      } else {
        this.scheduleIdleShutdown();
      }
    }, timeoutMs);
    this.idleTimer.unref();
  }

  private cancelIdleShutdown(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private clearHeartbeatSweep(): void {
    if (this.heartbeatSweepTimer) {
      clearInterval(this.heartbeatSweepTimer);
      this.heartbeatSweepTimer = undefined;
    }
  }

  private browserSessions(): BrowserSessionRecord[] {
    return this.registry.listRecords().map((record) => ({
      session: { ...record.session },
      shared: record.shared,
      control: record.control,
    }));
  }

  private daemonInfo(peerVersion?: ProtocolVersion): DaemonInfo {
    const browser = this.browserBinding();
    const packageVersion = readPackageVersion(import.meta.url);
    const includePackageVersion = peerVersion === undefined || peerVersion.minor >= 6;

    return DaemonInfoSchema.parse({
      instanceId: this.instanceId,
      pid: process.pid,
      startedAt: this.startedAt,
      protocolVersion: PROTOCOL_VERSION,
      ...(includePackageVersion && packageVersion ? { packageVersion } : {}),
      idleShutdownTimeoutMs: this.config.idleShutdownTimeoutMs,
      ...(browser ? { browser } : {}),
    });
  }

  private browserBinding(): BrowserBinding | undefined {
    const address = this.browserServer?.address;

    if (!address) {
      return undefined;
    }

    const publicOrigin = this.config.browser.publicOrigin;

    return publicOrigin === undefined
      ? { host: address.host, port: address.port }
      : { host: address.host, port: address.port, publicOrigin };
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

interface CommandRouting {
  target: SessionIdentity;
  requiresControl: boolean;
}

function getCommandRouting(command: Command): CommandRouting | undefined {
  switch (command.type) {
    case "session.snapshot":
      return { target: command.payload.target, requiresControl: false };
    case "session.prompt":
    case "session.steer":
    case "session.followUp":
    case "session.abort":
      return { target: command.payload.target, requiresControl: true };
    default:
      return undefined;
  }
}
