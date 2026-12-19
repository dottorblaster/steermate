import { ProtocolError } from "@steermate/protocol";

import {
  DEFAULT_BROWSER_CONFIG,
  loadBrowserConfig,
  resolveBrowserConfig,
  type BrowserConfig,
  type BrowserConfigDiscovery,
} from "./browser/config.js";
import { DEFAULT_LOG_MAX_BYTES, LOG_LEVELS, parseLogLevel, type LogLevel } from "./logger.js";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000;
export const DEFAULT_HEARTBEAT_SWEEP_INTERVAL_MS = 1_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000;

export interface DaemonConfigOverrides extends Partial<Omit<DaemonConfig, "browser">> {
  browser?: Partial<BrowserConfig>;
}

export interface DaemonConfig {
  runtimeDirectory?: string;
  socketPath?: string;
  lockPath?: string;
  logFile?: string;
  logLevel: LogLevel;
  logMaxBytes: number;
  startupTimeoutMs: number;
  shutdownTimeoutMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  heartbeatSweepIntervalMs: number;
  idleShutdownTimeoutMs?: number;
  browser: BrowserConfig;
}

const DEFAULT_CONFIG: DaemonConfig = {
  logLevel: "info",
  logMaxBytes: DEFAULT_LOG_MAX_BYTES,
  startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
  shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs: DEFAULT_HEARTBEAT_TIMEOUT_MS,
  heartbeatSweepIntervalMs: DEFAULT_HEARTBEAT_SWEEP_INTERVAL_MS,
  browser: DEFAULT_BROWSER_CONFIG,
};

export function resolveDaemonConfig(overrides: DaemonConfigOverrides = {}): DaemonConfig {
  if (
    overrides.idleShutdownTimeoutMs !== undefined &&
    (!Number.isInteger(overrides.idleShutdownTimeoutMs) || overrides.idleShutdownTimeoutMs < 0)
  ) {
    throw new ProtocolError(
      "invalid_configuration",
      "idleShutdownTimeoutMs must be a non-negative integer",
    );
  }

  const browser = resolveBrowserConfig({
    ...DEFAULT_BROWSER_CONFIG,
    ...DEFAULT_CONFIG.browser,
    ...overrides.browser,
  });
  const config: DaemonConfig = {
    ...DEFAULT_CONFIG,
    ...overrides,
    browser,
    idleShutdownTimeoutMs:
      overrides.idleShutdownTimeoutMs && overrides.idleShutdownTimeoutMs > 0
        ? overrides.idleShutdownTimeoutMs
        : undefined,
  };

  validatePositive(
    overrides.startupTimeoutMs ?? DEFAULT_CONFIG.startupTimeoutMs,
    "startupTimeoutMs",
  );
  validatePositive(
    overrides.shutdownTimeoutMs ?? DEFAULT_CONFIG.shutdownTimeoutMs,
    "shutdownTimeoutMs",
  );
  validatePositive(
    overrides.heartbeatIntervalMs ?? DEFAULT_CONFIG.heartbeatIntervalMs,
    "heartbeatIntervalMs",
  );
  validatePositive(
    overrides.heartbeatTimeoutMs ?? DEFAULT_CONFIG.heartbeatTimeoutMs,
    "heartbeatTimeoutMs",
  );
  validatePositive(
    overrides.heartbeatSweepIntervalMs ?? DEFAULT_CONFIG.heartbeatSweepIntervalMs,
    "heartbeatSweepIntervalMs",
  );
  validatePositive(overrides.logMaxBytes ?? DEFAULT_CONFIG.logMaxBytes, "logMaxBytes");

  if (!(LOG_LEVELS as readonly string[]).includes(config.logLevel)) {
    throw new ProtocolError("invalid_configuration", "Unsupported daemon log level");
  }

  if (config.heartbeatTimeoutMs < config.heartbeatIntervalMs * 2) {
    throw new ProtocolError(
      "invalid_configuration",
      "heartbeatTimeoutMs must be at least twice heartbeatIntervalMs",
    );
  }

  if (config.heartbeatSweepIntervalMs > config.heartbeatTimeoutMs) {
    throw new ProtocolError(
      "invalid_configuration",
      "heartbeatSweepIntervalMs must not exceed heartbeatTimeoutMs",
    );
  }

  if (
    config.idleShutdownTimeoutMs !== undefined &&
    (!Number.isInteger(config.idleShutdownTimeoutMs) || config.idleShutdownTimeoutMs <= 0)
  ) {
    throw new ProtocolError("invalid_configuration", "idleShutdownTimeoutMs must be positive");
  }

  return config;
}

export function loadDaemonConfig(
  env: NodeJS.ProcessEnv = process.env,
  discovery: BrowserConfigDiscovery = {},
): DaemonConfig {
  let logLevel: LogLevel;

  try {
    logLevel = parseLogLevel(env.STEERMATE_LOG_LEVEL);
  } catch (error) {
    throw new ProtocolError("invalid_configuration", "Invalid daemon log level", { cause: error });
  }

  return resolveDaemonConfig({
    runtimeDirectory: nonEmpty(env.STEERMATE_RUNTIME_DIR),
    socketPath: nonEmpty(env.STEERMATE_SOCKET_PATH),
    lockPath: nonEmpty(env.STEERMATE_LOCK_PATH),
    logFile: nonEmpty(env.STEERMATE_LOG_FILE),
    logLevel,
    logMaxBytes: parseInteger(
      env.STEERMATE_LOG_MAX_BYTES,
      DEFAULT_CONFIG.logMaxBytes,
      "STEERMATE_LOG_MAX_BYTES",
    ),
    startupTimeoutMs: parseInteger(
      env.STEERMATE_STARTUP_TIMEOUT_MS,
      DEFAULT_CONFIG.startupTimeoutMs,
      "STEERMATE_STARTUP_TIMEOUT_MS",
    ),
    shutdownTimeoutMs: parseInteger(
      env.STEERMATE_SHUTDOWN_TIMEOUT_MS,
      DEFAULT_CONFIG.shutdownTimeoutMs,
      "STEERMATE_SHUTDOWN_TIMEOUT_MS",
    ),
    heartbeatIntervalMs: parseInteger(
      env.STEERMATE_HEARTBEAT_INTERVAL_MS,
      DEFAULT_CONFIG.heartbeatIntervalMs,
      "STEERMATE_HEARTBEAT_INTERVAL_MS",
    ),
    heartbeatTimeoutMs: parseInteger(
      env.STEERMATE_HEARTBEAT_TIMEOUT_MS,
      DEFAULT_CONFIG.heartbeatTimeoutMs,
      "STEERMATE_HEARTBEAT_TIMEOUT_MS",
    ),
    heartbeatSweepIntervalMs: parseInteger(
      env.STEERMATE_HEARTBEAT_SWEEP_INTERVAL_MS,
      DEFAULT_CONFIG.heartbeatSweepIntervalMs,
      "STEERMATE_HEARTBEAT_SWEEP_INTERVAL_MS",
    ),
    idleShutdownTimeoutMs: parseOptionalInteger(
      env.STEERMATE_IDLE_SHUTDOWN_MS,
      "STEERMATE_IDLE_SHUTDOWN_MS",
    ),
    browser: loadBrowserConfig(env, discovery),
  });
}

function parseInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.length === 0) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ProtocolError("invalid_configuration", `${name} must be a positive integer`);
  }

  return parsed;
}

function parseOptionalInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.length === 0 || value === "0") {
    return undefined;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ProtocolError("invalid_configuration", `${name} must be a positive integer or 0`);
  }

  return parsed;
}

function validatePositive(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ProtocolError("invalid_configuration", `${name} must be a positive integer`);
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}
