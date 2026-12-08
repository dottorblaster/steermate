import type { BrowserAuthState, BrowserCommand, CommandResultOfType } from "@steermate/protocol";

import {
  BrowserClient,
  type BrowserClientClose,
  type BrowserClientOptions,
} from "./browserClient.js";
import { SteermateError } from "../lib/errors.js";

export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "auth_required"
  | "protocol_incompatible"
  | "stopped";

export interface ConnectionManagerOptions {
  url?: string;
  checkAuth: () => Promise<BrowserAuthState | undefined>;
  createClient?: (options: BrowserClientOptions) => BrowserClient;
  onState: (state: ConnectionState, error?: SteermateError) => void;
  onConnected: () => void;
  onEvent: NonNullable<BrowserClientOptions["onEvent"]>;
  onResync: NonNullable<BrowserClientOptions["onResync"]>;
  onNotice: NonNullable<BrowserClientOptions["onNotice"]>;
  onAuthRequired: () => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

const DEFAULT_INITIAL_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 10_000;

export class SteermateConnection {
  private readonly options: ConnectionManagerOptions;
  private readonly createClient: (options: BrowserClientOptions) => BrowserClient;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private client: BrowserClient | undefined;
  private stateValue: ConnectionState = "stopped";
  private stopped = true;
  private attempting = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private readonly handleOnline = (): void => {
    this.attemptNow();
  };
  private readonly handleVisibility = (): void => {
    if (document.visibilityState === "visible") {
      this.attemptNow();
    }
  };

  constructor(options: ConnectionManagerOptions) {
    this.options = options;
    this.createClient =
      options.createClient ??
      ((clientOptions) =>
        new BrowserClient({
          url: options.url,
          ...clientOptions,
        }));
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.jitterRatio = options.jitterRatio ?? 0.2;
    this.random = options.random ?? Math.random;
  }

  get state(): ConnectionState {
    return this.stateValue;
  }

  get current(): BrowserClient | undefined {
    return this.client;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }

    this.stopped = false;
    this.attempts = 0;
    window.addEventListener("online", this.handleOnline);
    document.addEventListener("visibilitychange", this.handleVisibility);

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.setState("offline");
      return;
    }

    void this.attempt();
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnectTimer();
    window.removeEventListener("online", this.handleOnline);
    document.removeEventListener("visibilitychange", this.handleVisibility);
    const client = this.client;
    this.client = undefined;
    client?.close();
    this.setState("stopped");
  }

  reconnect(): void {
    if (this.stopped) {
      return;
    }

    const client = this.client;
    this.client = undefined;
    this.clearReconnectTimer();
    this.attempts = 0;

    if (client) {
      // The close handler schedules a fresh connection attempt.
      client.close();
      return;
    }

    void this.attempt();
  }

  async request<TCommand extends BrowserCommand>(
    command: TCommand,
    options?: { timeoutMs?: number },
  ): Promise<CommandResultOfType<TCommand["type"]>> {
    const client = this.client;

    if (!client || this.stateValue !== "connected") {
      throw new SteermateError("connection_closed", "Steermate is not connected");
    }

    return client.request(command, options);
  }

  private attemptNow(): void {
    if (this.stopped || this.attempting) {
      return;
    }

    this.clearReconnectTimer();
    void this.attempt();
  }

  private async attempt(): Promise<void> {
    if (this.stopped || this.attempting) {
      return;
    }

    this.attempting = true;
    this.setState(this.attempts === 0 ? "connecting" : "reconnecting");

    try {
      const auth = await this.options.checkAuth().catch(() => undefined);

      if (this.stopped) {
        return;
      }

      if (auth && !auth.authenticated) {
        this.setState("auth_required");
        this.options.onAuthRequired();
        return;
      }

      const client = this.createClient({
        onEvent: this.options.onEvent,
        onResync: this.options.onResync,
        onNotice: this.options.onNotice,
        onClose: (close) => this.handleClientClose(close),
        onProtocolError: (code, message) => {
          this.options.onState(this.stateValue, new SteermateError(code, message));
        },
      });
      this.client = client;
      await client.connect();

      if (this.stopped) {
        client.close();
        this.client = undefined;
        return;
      }

      this.attempts = 0;
      this.setState("connected");
      this.options.onConnected();
    } catch (error) {
      const client = this.client;
      this.client = undefined;
      client?.close();

      if (this.stopped) {
        return;
      }

      const steermateError =
        error instanceof SteermateError
          ? error
          : new SteermateError("connection_failed", "Could not connect to Steermate", {
              cause: error,
            });

      if (steermateError.code === "unsupported_protocol_version") {
        this.clearReconnectTimer();
        this.setState("protocol_incompatible", steermateError);
        return;
      }

      const auth = await this.options.checkAuth().catch(() => undefined);

      if (auth && !auth.authenticated) {
        this.clearReconnectTimer();
        this.setState("auth_required", steermateError);
        this.options.onAuthRequired();
        return;
      }

      this.scheduleReconnect(steermateError);
    } finally {
      this.attempting = false;
    }
  }

  private handleClientClose(close: BrowserClientClose): void {
    if (this.stopped) {
      return;
    }

    this.client = undefined;

    if (close.code === 4401) {
      this.clearReconnectTimer();
      this.setState("auth_required");
      this.options.onAuthRequired();
      return;
    }

    if (close.code === 4406) {
      this.clearReconnectTimer();
      this.setState(
        "protocol_incompatible",
        new SteermateError(
          "unsupported_protocol_version",
          "The Steermate daemon speaks an incompatible browser protocol",
        ),
      );
      return;
    }

    this.scheduleReconnect(
      new SteermateError("connection_closed", close.reason || "The Steermate connection closed"),
    );
  }

  private scheduleReconnect(error: SteermateError): void {
    if (
      this.stopped ||
      this.reconnectTimer ||
      this.stateValue === "auth_required" ||
      this.stateValue === "protocol_incompatible"
    ) {
      return;
    }

    this.attempts += 1;
    const baseDelay = Math.min(this.maxDelayMs, this.initialDelayMs * 2 ** (this.attempts - 1));
    const jitter = baseDelay * this.jitterRatio * (this.random() * 2 - 1);
    const delay = Math.max(1, Math.round(baseDelay + jitter));
    this.setState("reconnecting", error);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attempt();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private setState(state: ConnectionState, error?: SteermateError): void {
    if (this.stateValue === state && !error) {
      return;
    }

    this.stateValue = state;
    this.options.onState(state, error);
  }
}
