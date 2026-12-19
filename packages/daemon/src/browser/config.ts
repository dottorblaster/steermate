import { isIP } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { ProtocolError } from "@steermate/protocol";

import { resolveExposeMode } from "./configFile.js";
import { discoverLanExposure } from "./expose.js";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 7420;
export const DEFAULT_BROWSER_MAX_CONNECTIONS = 32;
export const DEFAULT_BROWSER_MAX_MESSAGE_BYTES = 256 * 1024;
export const DEFAULT_BROWSER_MAX_SUBSCRIPTIONS = 16;
export const DEFAULT_EVENT_BUFFER_MAX_EVENTS = 1_000;
export const DEFAULT_EVENT_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_BROWSER_MAX_OUTBOUND_QUEUE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_BROWSER_MAX_HTTP_BODY_BYTES = 16 * 1024;
export const DEFAULT_AUTH_SESSION_TTL_MS = 12 * 60 * 60 * 1_000;
export const DEFAULT_PAIRING_CODE_TTL_MS = 5 * 60 * 1_000;
export const DEFAULT_MAX_PAIRING_ATTEMPTS = 5;
export const DEFAULT_AUTH_ATTEMPT_WINDOW_MS = 60 * 1_000;
export const DEFAULT_MAX_AUTH_ATTEMPTS = 10;
export const DEFAULT_BROWSER_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_WS_PING_INTERVAL_MS = 30_000;
export const DEFAULT_AUTH_CHECK_INTERVAL_MS = 5_000;
export const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_REQUESTS_PER_SECOND = 20;
export const DEFAULT_MAX_REQUEST_BURST = 40;
export const DEFAULT_MAX_COMMANDS_PER_SECOND = 5;
export const DEFAULT_MAX_COMMAND_BURST = 10;
export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 4_000;

export interface BrowserConfigDiscovery {
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  hostname?: string;
  tailscaleDnsName?: string | null;
}

export interface BrowserConfig {
  enabled: boolean;
  host: string;
  bindHosts: string[];
  port: number;
  publicOrigin?: string;
  allowedOrigins: string[];
  allowedHosts: string[];
  exposeLan: boolean;
  allowMissingOrigin: boolean;
  allowRemote: boolean;
  webRoot?: string;
  secureCookies: boolean;
  maxConnections: number;
  maxMessageBytes: number;
  maxSubscriptionsPerClient: number;
  eventBufferMaxEvents: number;
  eventBufferMaxBytes: number;
  maxOutboundQueueBytes: number;
  maxHttpBodyBytes: number;
  authSessionTtlMs: number;
  pairingCodeTtlMs: number;
  maxPairingAttempts: number;
  authAttemptWindowMs: number;
  maxAuthAttempts: number;
  requestTimeoutMs: number;
  snapshotTimeoutMs: number;
  wsPingIntervalMs: number;
  authCheckIntervalMs: number;
  wsHandshakeTimeoutMs: number;
  maxRequestsPerSecond: number;
  maxRequestBurst: number;
  maxCommandsPerSecond: number;
  maxCommandBurst: number;
}

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  enabled: true,
  host: DEFAULT_HTTP_HOST,
  bindHosts: [],
  port: DEFAULT_HTTP_PORT,
  allowedOrigins: [],
  allowedHosts: [],
  exposeLan: false,
  allowMissingOrigin: false,
  allowRemote: false,
  secureCookies: false,
  maxConnections: DEFAULT_BROWSER_MAX_CONNECTIONS,
  maxMessageBytes: DEFAULT_BROWSER_MAX_MESSAGE_BYTES,
  maxSubscriptionsPerClient: DEFAULT_BROWSER_MAX_SUBSCRIPTIONS,
  eventBufferMaxEvents: DEFAULT_EVENT_BUFFER_MAX_EVENTS,
  eventBufferMaxBytes: DEFAULT_EVENT_BUFFER_MAX_BYTES,
  maxOutboundQueueBytes: DEFAULT_BROWSER_MAX_OUTBOUND_QUEUE_BYTES,
  maxHttpBodyBytes: DEFAULT_BROWSER_MAX_HTTP_BODY_BYTES,
  authSessionTtlMs: DEFAULT_AUTH_SESSION_TTL_MS,
  pairingCodeTtlMs: DEFAULT_PAIRING_CODE_TTL_MS,
  maxPairingAttempts: DEFAULT_MAX_PAIRING_ATTEMPTS,
  authAttemptWindowMs: DEFAULT_AUTH_ATTEMPT_WINDOW_MS,
  maxAuthAttempts: DEFAULT_MAX_AUTH_ATTEMPTS,
  requestTimeoutMs: DEFAULT_BROWSER_REQUEST_TIMEOUT_MS,
  snapshotTimeoutMs: DEFAULT_SNAPSHOT_TIMEOUT_MS,
  wsPingIntervalMs: DEFAULT_WS_PING_INTERVAL_MS,
  authCheckIntervalMs: DEFAULT_AUTH_CHECK_INTERVAL_MS,
  wsHandshakeTimeoutMs: DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
  maxRequestsPerSecond: DEFAULT_MAX_REQUESTS_PER_SECOND,
  maxRequestBurst: DEFAULT_MAX_REQUEST_BURST,
  maxCommandsPerSecond: DEFAULT_MAX_COMMANDS_PER_SECOND,
  maxCommandBurst: DEFAULT_MAX_COMMAND_BURST,
};

export function resolveBrowserConfig(overrides: Partial<BrowserConfig> = {}): BrowserConfig {
  const publicOrigin = normalizeOrigin(overrides.publicOrigin, "publicOrigin");
  const allowedOrigins = (overrides.allowedOrigins ?? DEFAULT_BROWSER_CONFIG.allowedOrigins).map(
    (origin) => normalizeOrigin(origin, "allowedOrigins"),
  );

  if (allowedOrigins.some((origin) => origin === undefined)) {
    throw new ProtocolError("invalid_configuration", "allowedOrigins must contain valid origins");
  }

  const host = overrides.host ?? DEFAULT_BROWSER_CONFIG.host;
  assertBindHost(host, "Browser host");
  const bindHosts = uniqueStrings([host, ...(overrides.bindHosts ?? [])]);

  for (const bindHost of bindHosts) {
    assertBindHost(bindHost, "Browser bind host");
  }

  const allowedHosts = normalizeAllowedHosts(overrides.allowedHosts ?? []);
  const exposeLan = overrides.exposeLan ?? DEFAULT_BROWSER_CONFIG.exposeLan;
  const port = overrides.port ?? DEFAULT_BROWSER_CONFIG.port;
  assertIntegerInRange(port, 0, 65_535, "port");

  const allowRemote = overrides.allowRemote ?? DEFAULT_BROWSER_CONFIG.allowRemote;
  const hasRemoteBind = bindHosts.some((bindHost) => !isLoopbackHost(bindHost));

  if (hasRemoteBind && !allowRemote) {
    throw new ProtocolError(
      "invalid_configuration",
      "Non-loopback browser binding requires allowRemote",
    );
  }

  if (hasRemoteBind && !publicOrigin && allowedOrigins.length === 0 && !exposeLan) {
    throw new ProtocolError(
      "invalid_configuration",
      "Non-loopback browser binding requires publicOrigin or allowedOrigins",
    );
  }

  const webRoot = overrides.webRoot;

  if (webRoot !== undefined && (!isAbsolute(webRoot) || webRoot.includes("\0"))) {
    throw new ProtocolError("invalid_configuration", "webRoot must be an absolute path");
  }

  const secureCookies =
    overrides.secureCookies ??
    (publicOrigin?.startsWith("https://") ? true : DEFAULT_BROWSER_CONFIG.secureCookies);

  if (publicOrigin?.startsWith("https://") && secureCookies === false) {
    throw new ProtocolError("invalid_configuration", "HTTPS public origins require secure cookies");
  }

  const config: BrowserConfig = {
    ...DEFAULT_BROWSER_CONFIG,
    ...overrides,
    host,
    bindHosts,
    port,
    publicOrigin,
    allowedOrigins: allowedOrigins.filter((origin): origin is string => origin !== undefined),
    allowedHosts,
    exposeLan,
    allowRemote,
    webRoot: webRoot === undefined ? undefined : resolve(webRoot),
    secureCookies,
  };

  assertPositive(config.maxConnections, "maxConnections");
  assertPositive(config.maxMessageBytes, "maxMessageBytes");
  assertPositive(config.maxSubscriptionsPerClient, "maxSubscriptionsPerClient");
  assertPositive(config.eventBufferMaxEvents, "eventBufferMaxEvents");
  assertPositive(config.eventBufferMaxBytes, "eventBufferMaxBytes");
  assertPositive(config.maxOutboundQueueBytes, "maxOutboundQueueBytes");
  assertPositive(config.maxHttpBodyBytes, "maxHttpBodyBytes");
  assertPositive(config.authSessionTtlMs, "authSessionTtlMs");
  assertPositive(config.pairingCodeTtlMs, "pairingCodeTtlMs");
  assertPositive(config.maxPairingAttempts, "maxPairingAttempts");
  assertPositive(config.authAttemptWindowMs, "authAttemptWindowMs");
  assertPositive(config.maxAuthAttempts, "maxAuthAttempts");
  assertPositive(config.requestTimeoutMs, "requestTimeoutMs");
  assertPositive(config.snapshotTimeoutMs, "snapshotTimeoutMs");
  assertPositive(config.wsPingIntervalMs, "wsPingIntervalMs");
  assertPositive(config.authCheckIntervalMs, "authCheckIntervalMs");
  assertPositive(config.wsHandshakeTimeoutMs, "wsHandshakeTimeoutMs");
  assertPositive(config.maxRequestsPerSecond, "maxRequestsPerSecond");
  assertPositive(config.maxRequestBurst, "maxRequestBurst");
  assertPositive(config.maxCommandsPerSecond, "maxCommandsPerSecond");
  assertPositive(config.maxCommandBurst, "maxCommandBurst");

  if (config.maxHttpBodyBytes > config.maxMessageBytes) {
    throw new ProtocolError(
      "invalid_configuration",
      "maxHttpBodyBytes must not exceed maxMessageBytes",
    );
  }

  return config;
}

export function loadBrowserConfig(
  env: NodeJS.ProcessEnv = process.env,
  discovery: BrowserConfigDiscovery = {},
): BrowserConfig {
  const host = nonEmpty(env.STEERMATE_HTTP_HOST);
  const port = parseInteger(env.STEERMATE_HTTP_PORT, DEFAULT_HTTP_PORT, "STEERMATE_HTTP_PORT", 0);
  const exposeLan = resolveExposeMode(env) === "lan";
  const allowRemoteEnv = parseBoolean(
    env.STEERMATE_HTTP_ALLOW_REMOTE,
    false,
    "STEERMATE_HTTP_ALLOW_REMOTE",
  );
  const useExposureHosts =
    exposeLan || (allowRemoteEnv && isWildcardHost(host ?? DEFAULT_HTTP_HOST));
  const exposure = useExposureHosts
    ? discoverLanExposure({
        interfaces: discovery.interfaces,
        hostname: discovery.hostname,
        tailscaleDnsName: discovery.tailscaleDnsName,
        port,
      })
    : undefined;

  return resolveBrowserConfig({
    enabled: parseBoolean(env.STEERMATE_HTTP_ENABLED, true, "STEERMATE_HTTP_ENABLED"),
    host,
    bindHosts: exposeLan ? exposure?.addresses : undefined,
    port,
    publicOrigin: nonEmpty(env.STEERMATE_PUBLIC_ORIGIN),
    allowedOrigins: [
      ...splitList(env.STEERMATE_ALLOWED_ORIGINS),
      ...(exposure?.allowedOrigins ?? []),
    ],
    allowedHosts: [...splitList(env.STEERMATE_ALLOWED_HOSTS), ...(exposure?.allowedHosts ?? [])],
    exposeLan,
    allowMissingOrigin: parseBoolean(
      env.STEERMATE_ALLOW_MISSING_ORIGIN,
      false,
      "STEERMATE_ALLOW_MISSING_ORIGIN",
    ),
    allowRemote: exposeLan ? true : allowRemoteEnv,
    webRoot: nonEmpty(env.STEERMATE_WEB_ROOT),
    secureCookies:
      env.STEERMATE_SECURE_COOKIES === undefined
        ? undefined
        : parseBoolean(env.STEERMATE_SECURE_COOKIES, false, "STEERMATE_SECURE_COOKIES"),
    maxConnections: parseInteger(
      env.STEERMATE_MAX_BROWSER_CONNECTIONS,
      DEFAULT_BROWSER_MAX_CONNECTIONS,
      "STEERMATE_MAX_BROWSER_CONNECTIONS",
    ),
    maxMessageBytes: parseInteger(
      env.STEERMATE_MAX_BROWSER_MESSAGE_BYTES,
      DEFAULT_BROWSER_MAX_MESSAGE_BYTES,
      "STEERMATE_MAX_BROWSER_MESSAGE_BYTES",
    ),
    maxSubscriptionsPerClient: parseInteger(
      env.STEERMATE_MAX_SUBSCRIPTIONS,
      DEFAULT_BROWSER_MAX_SUBSCRIPTIONS,
      "STEERMATE_MAX_SUBSCRIPTIONS",
    ),
    eventBufferMaxEvents: parseInteger(
      env.STEERMATE_EVENT_BUFFER_MAX_EVENTS,
      DEFAULT_EVENT_BUFFER_MAX_EVENTS,
      "STEERMATE_EVENT_BUFFER_MAX_EVENTS",
    ),
    eventBufferMaxBytes: parseInteger(
      env.STEERMATE_EVENT_BUFFER_MAX_BYTES,
      DEFAULT_EVENT_BUFFER_MAX_BYTES,
      "STEERMATE_EVENT_BUFFER_MAX_BYTES",
    ),
    maxOutboundQueueBytes: parseInteger(
      env.STEERMATE_MAX_OUTBOUND_QUEUE_BYTES,
      DEFAULT_BROWSER_MAX_OUTBOUND_QUEUE_BYTES,
      "STEERMATE_MAX_OUTBOUND_QUEUE_BYTES",
    ),
    maxHttpBodyBytes: parseInteger(
      env.STEERMATE_MAX_HTTP_BODY_BYTES,
      DEFAULT_BROWSER_MAX_HTTP_BODY_BYTES,
      "STEERMATE_MAX_HTTP_BODY_BYTES",
    ),
    authSessionTtlMs: parseInteger(
      env.STEERMATE_AUTH_SESSION_TTL_MS,
      DEFAULT_AUTH_SESSION_TTL_MS,
      "STEERMATE_AUTH_SESSION_TTL_MS",
    ),
    pairingCodeTtlMs: parseInteger(
      env.STEERMATE_PAIRING_CODE_TTL_MS,
      DEFAULT_PAIRING_CODE_TTL_MS,
      "STEERMATE_PAIRING_CODE_TTL_MS",
    ),
  });
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "127.0.0.1" ||
    normalized.startsWith("127.")
  );
}

export function originOf(url: URL): string {
  return url.origin;
}

export function normalizeOrigin(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch (error) {
    throw new ProtocolError("invalid_configuration", `${name} must be an absolute URL`, {
      cause: error,
    });
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProtocolError("invalid_configuration", `${name} must use http or https`);
  }

  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ProtocolError("invalid_configuration", `${name} must be an origin only`);
  }

  return url.origin;
}

function parseInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  minimum = 1,
): number {
  if (value === undefined || value.length === 0) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < minimum || parsed > Number.MAX_SAFE_INTEGER) {
    throw new ProtocolError("invalid_configuration", `${name} must be a valid integer`);
  }

  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value.length === 0) {
    return fallback;
  }

  if (value === "1" || value === "true") {
    return true;
  }

  if (value === "0" || value === "false") {
    return false;
  }

  throw new ProtocolError("invalid_configuration", `${name} must be 0, 1, true, or false`);
}

function splitList(value: string | undefined): string[] {
  return value === undefined
    ? []
    : value
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

function assertPositive(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ProtocolError("invalid_configuration", `${name} must be a positive integer`);
  }
}

function assertIntegerInRange(value: number, minimum: number, maximum: number, name: string): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new ProtocolError(
      "invalid_configuration",
      `${name} must be an integer between ${minimum} and ${maximum}`,
    );
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

function assertBindHost(host: string, name: string): void {
  if (host.length === 0 || /[\s/\\]/.test(host) || host.includes("://")) {
    throw new ProtocolError("invalid_configuration", `${name} must be a host name or address`);
  }
}

function isWildcardHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "0.0.0.0" || normalized === "::" || normalized === "0:0:0:0:0:0:0:0";
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function normalizeAllowedHosts(values: string[]): string[] {
  const hosts = new Set<string>();

  for (const value of values) {
    const normalized = value
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");

    if (normalized.length === 0) {
      continue;
    }

    if (
      isIP(normalized) === 0 &&
      !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
        normalized,
      )
    ) {
      throw new ProtocolError(
        "invalid_configuration",
        "allowedHosts must contain valid host names or addresses",
      );
    }

    hosts.add(normalized);
  }

  return [...hosts];
}
