import {
  BrowserCapabilitiesSchema,
  EventEnvelopeSchema,
  ProtocolError,
  SessionInfoSchema,
  type BrowserCapability,
  type Command,
  type CommandResultOfType,
  type ConnectionId,
  type DaemonInfo,
  type PeerInfo,
  type SessionEvent,
  type SessionIdentity,
  type SessionInfo,
} from "@steermate/protocol";
import {
  ensureRuntimeDirectory,
  probeDaemonSocket,
  readPackageVersion,
  resolveRuntimePaths,
  type RuntimePaths,
} from "@steermate/daemon/runtime";

import { IpcClient } from "../ipc/client.js";
import { launchDaemon, type LaunchedDaemon } from "./launcher.js";
import { readDaemonPid, stopDaemon, isPidAlive } from "./terminate.js";

export type PairingCodeGrant = CommandResultOfType<"daemon.pairing.create">;

export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
export const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 250;
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 10_000;

export type SupervisorState =
  "stopped" | "starting" | "connecting" | "connected" | "reconnecting" | "incompatible" | "error";

export interface SupervisorLastError {
  code: string;
  message: string;
}

export interface DaemonSupervisorStatus {
  state: SupervisorState;
  extensionVersion?: string;
  session?: SessionInfo;
  daemon?: DaemonInfo;
  connectionId?: ConnectionId;
  reconnectAttempts: number;
  heartbeatCount: number;
  lastHeartbeatAt?: number;
  sharing: { shared: boolean; control: boolean };
  lastError?: SupervisorLastError;
}

export interface DaemonSupervisorOptions {
  runtimeDirectory?: string;
  socketPath?: string;
  autoStart?: boolean;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  reconnectInitialDelayMs?: number;
  reconnectMaxDelayMs?: number;
  reconnectJitterRatio?: number;
  daemonEntryPoint?: string;
  nodeExecutable?: string;
  daemonLogLevel?: string;
  idleShutdownTimeoutMs?: number;
  clientInfo?: PeerInfo;
  random?: () => number;
  onRequest?: (command: Command) => Promise<unknown> | unknown;
  onStateChange?: (status: DaemonSupervisorStatus) => void;
  onError?: (error: ProtocolError) => void;
}

interface ConnectedDaemon {
  client: IpcClient;
  daemon: DaemonInfo;
}

export class DaemonSupervisor {
  readonly paths: RuntimePaths;

  private readonly options: DaemonSupervisorOptions;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly reconnectInitialDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly reconnectJitterRatio: number;
  private readonly random: () => number;

  private state: SupervisorState = "stopped";
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private client: IpcClient | undefined;
  private connectingClient: IpcClient | undefined;
  private daemonInfoValue: DaemonInfo | undefined;
  private connectionIdValue: ConnectionId | undefined;
  private sessionValue: SessionInfo | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private heartbeatInFlight = false;
  private heartbeatCountValue = 0;
  private lastHeartbeatAtValue: number | undefined;
  private sharingValue = { shared: false, control: false };
  private sequenceValue = 0;
  private sequenceIdentityValue: string | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectAttemptsValue = 0;
  private reconnectInFlight = false;
  private restarting = false;
  private restartPromise: Promise<void> | undefined;
  private stopping = false;
  private stoppedExplicitly = false;
  private lastErrorValue: SupervisorLastError | undefined;

  constructor(options: DaemonSupervisorOptions = {}) {
    this.options = options;
    this.paths = resolveRuntimePaths({
      runtimeDirectory: options.runtimeDirectory,
      socketPath: options.socketPath,
    });
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 15_000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.reconnectInitialDelayMs =
      options.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    this.reconnectJitterRatio = options.reconnectJitterRatio ?? 0.2;
    this.random = options.random ?? Math.random;

    if (this.heartbeatTimeoutMs < this.heartbeatIntervalMs * 2) {
      throw new RangeError("heartbeatTimeoutMs must be at least twice heartbeatIntervalMs");
    }

    if (this.reconnectMaxDelayMs < this.reconnectInitialDelayMs) {
      throw new RangeError("reconnectMaxDelayMs must not be smaller than reconnectInitialDelayMs");
    }
  }

  get stateValue(): SupervisorState {
    return this.state;
  }

  get status(): DaemonSupervisorStatus {
    return {
      state: this.state,
      extensionVersion: readPackageVersion(import.meta.url),
      session: this.sessionValue ? { ...this.sessionValue } : undefined,
      daemon: this.daemonInfoValue,
      connectionId: this.connectionIdValue,
      reconnectAttempts: this.reconnectAttemptsValue,
      heartbeatCount: this.heartbeatCountValue,
      lastHeartbeatAt: this.lastHeartbeatAtValue,
      sharing: { ...this.sharingValue },
      lastError: this.lastErrorValue,
    };
  }

  start(session?: SessionInfo): Promise<void> {
    if (session) {
      this.sessionValue = SessionInfoSchema.parse(session);
    }

    if (this.state === "connected") {
      return session ? this.updateSession(session) : Promise.resolve();
    }

    if (this.stopping || this.stoppedExplicitly) {
      return Promise.reject(new ProtocolError("connection_closed", "Daemon supervisor is stopped"));
    }

    if (this.startPromise) {
      return this.startPromise;
    }

    this.stopping = false;
    const startPromise = this.startInternal();
    this.startPromise = startPromise;
    void startPromise.catch(() => {
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
    });
    return startPromise;
  }

  async restart(session?: SessionInfo): Promise<void> {
    if (this.restartPromise) {
      return this.restartPromise;
    }

    if (this.stopping || this.stoppedExplicitly) {
      throw new ProtocolError("connection_closed", "Daemon supervisor is stopped");
    }

    const restartPromise = this.restartInternal(session);

    this.restartPromise = restartPromise;

    try {
      await restartPromise;
    } finally {
      if (this.restartPromise === restartPromise) {
        this.restartPromise = undefined;
      }
    }
  }

  private async restartInternal(session?: SessionInfo): Promise<void> {
    if (session) {
      this.sessionValue = SessionInfoSchema.parse(session);
    }

    if (!this.options.autoStart) {
      throw new ProtocolError(
        "daemon_start_failed",
        "Restarting requires automatic daemon startup",
      );
    }

    this.restarting = true;
    this.clearReconnectTimer();

    try {
      const pid = await this.resolveRestartPid();

      await this.closeActiveClient();
      this.daemonInfoValue = undefined;
      this.connectionIdValue = undefined;
      this.lastErrorValue = undefined;
      this.reconnectAttemptsValue = 0;
      this.stopHeartbeat();
      this.setState("starting");

      if (pid !== undefined) {
        const result = await stopDaemon({ pid, lockPath: this.paths.lockPath });

        if (result === "absent" && isPidAlive(pid)) {
          throw new ProtocolError(
            "daemon_stop_failed",
            "The daemon lock file does not describe the running daemon",
          );
        }
      }

      await this.connectAndRegister();
    } catch (error) {
      const protocolError = toProtocolError(error);
      this.lastErrorValue = toLastError(protocolError);
      this.report(protocolError);
      this.setState(isIncompatibleError(protocolError) ? "incompatible" : "error");
      throw protocolError;
    } finally {
      this.restarting = false;
    }
  }

  private async resolveRestartPid(): Promise<number | undefined> {
    const lockPid = await readDaemonPid({ lockPath: this.paths.lockPath });

    if (this.daemonInfoValue && this.client) {
      if (lockPid !== undefined && lockPid !== this.daemonInfoValue.pid) {
        throw new ProtocolError(
          "daemon_unavailable",
          "The Steermate daemon lock does not match the connected daemon",
        );
      }

      return this.daemonInfoValue.pid;
    }

    if (lockPid === undefined) {
      return undefined;
    }

    const socketState = await probeDaemonSocket(this.paths.socketPath, {
      timeoutMs: Math.min(this.requestTimeoutMs, 1_000),
    });

    return socketState === "live" ? lockPid : undefined;
  }

  async updateSession(session: SessionInfo): Promise<void> {
    const nextSession = SessionInfoSchema.parse(session);

    if (this.sessionValue && identityKey(this.sessionValue) !== identityKey(nextSession)) {
      this.resetSequence();
    }

    this.sessionValue = nextSession;

    if (this.state !== "connected" || !this.client) {
      return;
    }

    try {
      await this.registerSession();
      this.startHeartbeat();
    } catch (error) {
      this.handleConnectionFailure(error);
      throw error;
    }
  }

  async setSharing(shared: boolean, control: boolean): Promise<void> {
    if (!shared && control) {
      throw new ProtocolError(
        "registration_conflict",
        "Remote control cannot be enabled without sharing",
      );
    }

    this.sharingValue = { shared, control };

    if (!this.client || !this.sessionValue || !this.isConnectedValue()) {
      return;
    }

    try {
      await this.sendSharingRequest();
    } catch (error) {
      this.handleConnectionFailure(error);
      throw error;
    }
  }

  async createPairing(
    capabilities: BrowserCapability[] = ["read", "control"],
  ): Promise<PairingCodeGrant> {
    const validated = BrowserCapabilitiesSchema.parse(capabilities);
    const client = this.client;

    if (!client || !this.isConnectedValue()) {
      throw new ProtocolError("daemon_unavailable", "The Steermate daemon is not connected");
    }

    try {
      return await client.request({
        type: "daemon.pairing.create",
        payload: { capabilities: [...validated] },
      });
    } catch (error) {
      throw toProtocolError(error);
    }
  }

  async clearSession(): Promise<void> {
    const client = this.client;
    const session = this.sessionValue;

    this.stopHeartbeat();
    this.sessionValue = undefined;
    this.sharingValue = { shared: false, control: false };
    this.resetSequence();

    if (!client || !session) {
      return;
    }

    try {
      await client.request({
        type: "extension.unregister",
        payload: { target: identityOf(session) },
      });
    } catch (error) {
      const protocolError = toProtocolError(error);

      if (protocolError.code !== "connection_closed") {
        this.report(protocolError);
      }
    }
  }

  sendEvent(event: SessionEvent): boolean {
    if (!this.sessionValue || !this.sharingValue.shared) {
      return false;
    }

    const session = this.sessionValue;
    const identity = identityKey(session);

    if (this.sequenceIdentityValue !== identity) {
      this.sequenceIdentityValue = identity;
      this.sequenceValue = 0;
    }

    this.sequenceValue += 1;

    if (!this.client) {
      return false;
    }

    try {
      const envelope = EventEnvelopeSchema.parse({
        type: "event",
        instanceId: session.instanceId,
        sessionId: session.sessionId,
        generation: session.generation,
        sequence: this.sequenceValue,
        timestamp: Date.now(),
        event,
      });

      this.client.sendEvent(envelope);
      return true;
    } catch (error) {
      this.handleConnectionFailure(error);
      return false;
    }
  }

  get currentSequence(): number {
    return this.sequenceValue;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = this.stopInternal();
    return this.stopPromise;
  }

  private async startInternal(): Promise<void> {
    this.setState("starting");

    try {
      await this.connectAndRegister();
    } catch (error) {
      if (this.stopping) {
        throw new ProtocolError("connection_closed", "Daemon supervisor was stopped");
      }

      const protocolError = toProtocolError(error);
      this.lastErrorValue = toLastError(protocolError);
      this.setState(isIncompatibleError(protocolError) ? "incompatible" : "error");
      this.report(protocolError);
      throw protocolError;
    }
  }

  private async connectAndRegister(): Promise<void> {
    const connected = await this.connectOrStart();

    if (this.stopping) {
      await connected.client.close();
      throw new ProtocolError("connection_closed", "Daemon supervisor was stopped");
    }

    this.client = connected.client;
    this.daemonInfoValue = connected.daemon;
    this.connectionIdValue = connected.client.connectionId;
    this.connectingClient = undefined;
    this.reconnectAttemptsValue = 0;
    this.setState("connected");

    try {
      if (this.sessionValue) {
        await this.registerSession();
        this.startHeartbeat();
      }
    } catch (error) {
      const protocolError = toProtocolError(error);
      this.lastErrorValue = toLastError(protocolError);
      await this.closeActiveClient();
      throw protocolError;
    }
  }

  private async connectOrStart(): Promise<ConnectedDaemon> {
    this.setState("connecting");

    try {
      return await this.connectOnce();
    } catch (error) {
      const protocolError = toProtocolError(error);

      if (!isUnavailableError(protocolError) || !this.options.autoStart) {
        throw protocolError;
      }
    }

    if (this.stopping) {
      throw new ProtocolError("connection_closed", "Daemon supervisor was stopped");
    }

    this.setState("starting");
    await ensureRuntimeDirectory(this.paths);

    return this.launchAndWait();
  }

  private async connectOnce(): Promise<ConnectedDaemon> {
    const packageVersion = readPackageVersion(import.meta.url);
    const client = new IpcClient({
      socketPath: this.paths.socketPath,
      requestTimeoutMs: this.requestTimeoutMs,
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      clientInfo: this.options.clientInfo ?? {
        name: "steermate-extension",
        ...(packageVersion ? { version: packageVersion } : {}),
      },
      onRequest: this.options.onRequest,
      onProtocolError: (error) => {
        this.report(error);
      },
      onDisconnect: (error) => {
        this.handleClientDisconnect(client, error);
      },
    });

    this.connectingClient = client;

    try {
      await client.connect();
      const result = await client.request({ type: "daemon.info", payload: {} });

      if (this.stopping) {
        await client.close();
        throw new ProtocolError("connection_closed", "Daemon supervisor was stopped");
      }

      this.connectingClient = undefined;
      return { client, daemon: result.daemon };
    } catch (error) {
      this.connectingClient = undefined;
      await client.close();
      throw toProtocolError(error);
    }
  }

  private async launchAndWait(): Promise<ConnectedDaemon> {
    const deadline = Date.now() + this.startupTimeoutMs;
    let lastError: ProtocolError | undefined;

    for (let launchAttempt = 0; launchAttempt < 3 && Date.now() < deadline; launchAttempt += 1) {
      if (this.stopping) {
        throw new ProtocolError("connection_closed", "Daemon supervisor was stopped");
      }

      let launched: LaunchedDaemon;

      try {
        launched = launchDaemon({
          paths: this.paths,
          nodeExecutable: this.options.nodeExecutable,
          daemonEntryPoint: this.options.daemonEntryPoint,
          logLevel: this.options.daemonLogLevel,
          startupTimeoutMs: this.startupTimeoutMs,
          heartbeatIntervalMs: this.heartbeatIntervalMs,
          heartbeatTimeoutMs: this.heartbeatTimeoutMs,
          idleShutdownTimeoutMs: this.options.idleShutdownTimeoutMs,
        });
      } catch (error) {
        throw toProtocolError(error);
      }

      let childExited = launched.child.exitCode !== null;
      launched.child.once("exit", () => {
        childExited = true;
      });
      launched.child.once("error", () => {
        childExited = true;
      });

      let delayMs = 50;

      while (!this.stopping && Date.now() < deadline) {
        try {
          return await this.connectOnce();
        } catch (error) {
          const protocolError = toProtocolError(error);

          if (!isUnavailableError(protocolError)) {
            throw protocolError;
          }

          lastError = protocolError;

          if (childExited) {
            break;
          }

          await sleep(Math.min(delayMs, Math.max(1, deadline - Date.now())));
          delayMs = Math.min(Math.ceil(delayMs * 1.5), 500);
        }
      }

      if (childExited && !this.stopping && Date.now() < deadline) {
        await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    }

    throw new ProtocolError(
      "daemon_start_failed",
      "Timed out waiting for the Steermate daemon to become available",
      { cause: lastError },
    );
  }

  private async registerSession(): Promise<void> {
    if (!this.client || !this.sessionValue) {
      return;
    }

    await this.client.request({
      type: "extension.register",
      payload: { session: this.sessionValue },
    });

    if (this.sharingValue.shared) {
      await this.sendSharingRequest();
    }
  }

  private async sendSharingRequest(): Promise<void> {
    if (!this.client || !this.sessionValue) {
      return;
    }

    await this.client.request({
      type: "extension.setSharing",
      payload: {
        target: identityOf(this.sessionValue),
        shared: this.sharingValue.shared,
        control: this.sharingValue.control,
      },
    });
  }

  private isConnectedValue(): boolean {
    return this.state === "connected" && this.client !== undefined;
  }

  private resetSequence(): void {
    this.sequenceValue = 0;
    this.sequenceIdentityValue = undefined;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();

    if (!this.client || !this.sessionValue) {
      return;
    }

    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private async sendHeartbeat(): Promise<void> {
    if (this.heartbeatInFlight || !this.client || !this.sessionValue || this.stopping) {
      return;
    }

    const client = this.client;
    const session = this.sessionValue;
    this.heartbeatInFlight = true;

    try {
      const result = await client.request({
        type: "extension.heartbeat",
        payload: {
          target: {
            instanceId: session.instanceId,
            sessionId: session.sessionId,
            generation: session.generation,
          },
          observedAt: Date.now(),
        },
      });

      this.heartbeatCountValue += 1;
      this.lastHeartbeatAtValue = result.receivedAt;

      if (client !== this.client) {
        this.handleConnectionFailure(new ProtocolError("connection_closed", "IPC client changed"));
      }
    } catch (error) {
      if (!this.stopping && client === this.client) {
        this.handleConnectionFailure(error);
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private handleClientDisconnect(client: IpcClient, error: ProtocolError | undefined): void {
    if (this.stopping || this.stoppedExplicitly || this.restarting || client !== this.client) {
      return;
    }

    this.client = undefined;
    this.daemonInfoValue = undefined;
    this.connectionIdValue = undefined;
    this.stopHeartbeat();
    this.scheduleReconnect(
      error ?? new ProtocolError("connection_closed", "Daemon connection closed"),
    );
  }

  private handleConnectionFailure(error: unknown): void {
    if (this.stopping || this.stoppedExplicitly || this.restarting) {
      return;
    }

    const protocolError = toProtocolError(error);
    this.lastErrorValue = toLastError(protocolError);
    this.report(protocolError);

    if (isIncompatibleError(protocolError)) {
      void this.closeActiveClient();
      this.setState("incompatible");
      return;
    }

    if (isRegistrationConflict(protocolError) || isTerminalError(protocolError)) {
      void this.closeActiveClient();
      this.setState("error");
      return;
    }

    void this.closeActiveClient();
    this.scheduleReconnect(protocolError);
  }

  private scheduleReconnect(error: ProtocolError): void {
    if (
      this.stopping ||
      this.stoppedExplicitly ||
      this.restarting ||
      this.state === "incompatible" ||
      this.state === "error" ||
      this.reconnectTimer
    ) {
      return;
    }

    this.lastErrorValue = toLastError(error);
    this.setState("reconnecting");
    this.reconnectAttemptsValue += 1;

    const baseDelay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectInitialDelayMs * 2 ** (this.reconnectAttemptsValue - 1),
    );
    const jitter = baseDelay * this.reconnectJitterRatio * (this.random() * 2 - 1);
    const delayMs = Math.max(1, Math.round(baseDelay + jitter));

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptReconnect();
    }, delayMs);
  }

  private async attemptReconnect(): Promise<void> {
    if (this.stopping || this.reconnectInFlight) {
      return;
    }

    this.reconnectInFlight = true;

    try {
      await this.connectAndRegister();
      this.reconnectAttemptsValue = 0;
      this.lastErrorValue = undefined;
      this.setState("connected");
    } catch (error) {
      if (this.stopping) {
        return;
      }

      const protocolError = toProtocolError(error);
      this.lastErrorValue = toLastError(protocolError);
      this.report(protocolError);

      if (isIncompatibleError(protocolError)) {
        this.setState("incompatible");
        return;
      }

      if (isRegistrationConflict(protocolError) || isTerminalError(protocolError)) {
        this.setState("error");
        return;
      }

      this.scheduleReconnect(protocolError);
    } finally {
      this.reconnectInFlight = false;
    }
  }

  private async closeActiveClient(): Promise<void> {
    const client = this.client;
    const connectingClient = this.connectingClient;
    this.client = undefined;
    this.connectingClient = undefined;
    this.connectionIdValue = undefined;
    this.stopHeartbeat();

    if (client) {
      await client.close();
    }

    if (connectingClient && connectingClient !== client) {
      await connectingClient.close();
    }
  }

  private async stopInternal(): Promise<void> {
    this.stopping = true;
    this.stoppedExplicitly = true;
    this.setState("stopped");
    this.stopHeartbeat();
    this.clearReconnectTimer();
    await this.closeActiveClient();
    this.client = undefined;
    this.daemonInfoValue = undefined;
    this.connectionIdValue = undefined;
    this.sessionValue = undefined;
    this.sharingValue = { shared: false, control: false };
    this.resetSequence();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private setState(state: SupervisorState): void {
    this.state = state;

    try {
      this.options.onStateChange?.(this.status);
    } catch (error) {
      this.report(
        new ProtocolError("internal_error", "Supervisor state callback failed", { cause: error }),
      );
    }
  }

  private report(error: ProtocolError): void {
    if (this.options.onError) {
      this.options.onError(error);
      return;
    }

    console.error(`[steermate-extension] supervisor: ${error.code}: ${error.message}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toProtocolError(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) {
    return error;
  }

  return new ProtocolError("internal_error", "Unexpected daemon supervisor failure", {
    cause: error,
  });
}

function toLastError(error: ProtocolError): SupervisorLastError {
  return { code: error.code, message: error.message };
}

function isIncompatibleError(error: ProtocolError): boolean {
  return (
    error.code === "unsupported_protocol_version" ||
    error.code === "daemon_incompatible" ||
    error.code === "invalid_handshake"
  );
}

function isTerminalError(error: ProtocolError): boolean {
  return error.code === "invalid_configuration" || error.code === "runtime_directory_invalid";
}

function isRegistrationConflict(error: ProtocolError): boolean {
  return (
    error.code === "registration_conflict" ||
    error.code === "registration_owner_mismatch" ||
    error.code === "stale_session_generation" ||
    error.code === "invalid_session_identity"
  );
}

function isUnavailableError(error: ProtocolError): boolean {
  if (error.code === "daemon_unavailable" || error.code === "connection_failed") {
    return true;
  }

  if (error.code !== "connection_closed") {
    return false;
  }

  if (!(error.cause instanceof Error)) {
    return true;
  }

  const code = (error.cause as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE";
}

function identityOf(session: SessionInfo): SessionIdentity {
  return {
    instanceId: session.instanceId,
    sessionId: session.sessionId,
    generation: session.generation,
  };
}

function identityKey(session: SessionInfo): string {
  return `${session.instanceId}:${session.sessionId}:${session.generation}`;
}
