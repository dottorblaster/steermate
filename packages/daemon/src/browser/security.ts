import { isIP } from "node:net";

import { ProtocolError } from "@steermate/protocol";

import { isLoopbackHost, type BrowserConfig } from "./config.js";

export class RequestSecurity {
  private readonly config: BrowserConfig;
  private readonly configuredOrigins: Set<string>;
  private readonly allowedHosts = new Set<string>();
  private actualPort: number;

  constructor(config: BrowserConfig, actualPort: number) {
    this.config = config;
    this.actualPort = actualPort;
    this.configuredOrigins = new Set(config.allowedOrigins);

    if (config.publicOrigin) {
      this.configuredOrigins.add(config.publicOrigin);
    }

    this.rebuildAllowedHosts();
  }

  setActualPort(port: number): void {
    this.actualPort = port;
    this.rebuildAllowedHosts();
  }

  assertHost(hostHeader: string | undefined): string {
    if (!hostHeader || hostHeader.trim().length === 0) {
      throw new ProtocolError("invalid_host", "Missing Host header");
    }

    const normalized = normalizeHostHeader(hostHeader);

    if (!normalized) {
      throw new ProtocolError("invalid_host", "Invalid Host header");
    }

    if (!this.allowedHosts.has(normalized)) {
      throw new ProtocolError("invalid_host", "Host is not allowed");
    }

    return normalized;
  }

  assertOrigin(
    origin: string | undefined,
    hostHeader: string | undefined,
    options: { required: boolean },
  ): void {
    if (!origin) {
      if (options.required && !this.config.allowMissingOrigin) {
        throw new ProtocolError("invalid_origin", "Missing Origin header");
      }

      return;
    }

    if (origin === "null") {
      throw new ProtocolError("invalid_origin", "Origin is not allowed");
    }

    let url: URL;

    try {
      url = new URL(origin);
    } catch {
      throw new ProtocolError("invalid_origin", "Invalid Origin header");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ProtocolError("invalid_origin", "Origin is not allowed");
    }

    if (this.configuredOrigins.has(url.origin)) {
      return;
    }

    const normalizedHost = hostHeader ? normalizeHostHeader(hostHeader) : undefined;

    if (normalizedHost) {
      const originHost = normalizeHostHeader(
        `${url.hostname}:${url.port || defaultPort(url.protocol)}`,
      );

      if (originHost === normalizedHost && url.protocol === "http:") {
        return;
      }
    }

    throw new ProtocolError("invalid_origin", "Origin is not allowed");
  }

  isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) {
      return this.config.allowMissingOrigin;
    }

    try {
      this.assertOrigin(origin, undefined, { required: true });
      return true;
    } catch {
      return false;
    }
  }

  private rebuildAllowedHosts(): void {
    this.allowedHosts.clear();
    const port = this.actualPort;

    for (const host of [
      this.config.host,
      ...this.config.bindHosts,
      ...this.config.allowedHosts,
      "127.0.0.1",
      "localhost",
      "::1",
    ]) {
      addHost(this.allowedHosts, host, port);
    }

    if (this.config.publicOrigin) {
      const url = new URL(this.config.publicOrigin);
      addOriginHosts(this.allowedHosts, url);
    }

    for (const origin of this.config.allowedOrigins) {
      const url = new URL(origin);
      addOriginHosts(this.allowedHosts, url);
    }
  }
}

export function clientAddressKey(remoteAddress: string | undefined): string {
  if (!remoteAddress) {
    return "unknown";
  }

  if (remoteAddress.startsWith("::ffff:")) {
    return remoteAddress.slice(7);
  }

  return remoteAddress;
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  const address = clientAddressKey(remoteAddress);
  return address === "::1" || address === "127.0.0.1" || isLoopbackHost(address);
}

function addOriginHosts(set: Set<string>, url: URL): void {
  addHost(set, url.hostname, Number(url.port || defaultPort(url.protocol)));
  addHost(set, url.hostname, 80);
  addHost(set, url.hostname, 443);
}

function addHost(set: Set<string>, host: string, port: number): void {
  const normalized = normalizeHostname(host);

  if (normalized.length === 0) {
    return;
  }

  set.add(formatHost(normalized, port));
}

function formatHost(hostname: string, port: number): string {
  return hostname.includes(":") ? `[${hostname}]:${port}` : `${hostname}:${port}`;
}

function normalizeHostHeader(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase();

  if (
    trimmed.length === 0 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(",") ||
    trimmed.includes(" ") ||
    trimmed.includes("\t")
  ) {
    return undefined;
  }

  let url: URL;

  try {
    url = new URL(`http://${trimmed}`);
  } catch {
    return undefined;
  }

  if (!url.hostname || url.pathname !== "/" || url.search || url.hash || url.username) {
    return undefined;
  }

  const hostname = normalizeHostname(url.hostname);
  const port = Number(url.port || "80");
  return formatHost(hostname, port);
}

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

export function validateBindHost(host: string): void {
  if (host === "localhost") {
    return;
  }

  if (isIP(host) !== 0) {
    return;
  }

  if (!/^[A-Za-z0-9.-]+$/.test(host)) {
    throw new ProtocolError("invalid_configuration", "Invalid browser bind host");
  }
}
