import { execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { hostname as osHostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";

import { resolveExposeMode } from "./configFile.js";

export interface LanExposureDiscovery {
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  hostname?: string;
  tailscaleDnsName?: string | null;
  port: number;
}

export interface LanExposure {
  addresses: string[];
  hostnames: string[];
  allowedHosts: string[];
  allowedOrigins: string[];
}

export interface BrowserUrlOptions {
  env: NodeJS.ProcessEnv;
  host: string;
  port: number;
  publicOrigin?: string;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  hostname?: string;
  tailscaleDnsName?: string | null;
}

const HOST_LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IGNORED_INTERFACE_PREFIXES = [
  "docker",
  "podman",
  "br-",
  "veth",
  "cni",
  "flannel",
  "virbr",
  "vmnet",
  "vboxnet",
] as const;

export function classifyExposureAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): string[] {
  const addresses = new Set<string>();

  for (const [name, entries] of Object.entries(interfaces)) {
    if (isIgnoredInterface(name)) {
      continue;
    }

    for (const entry of entries ?? []) {
      const address = normalizeAddress(entry.address);

      if (!address || !isLanOrTailscaleAddress(address)) {
        continue;
      }

      addresses.add(address);
    }
  }

  return [...addresses].sort();
}

export function isLanOrTailscaleAddress(address: string): boolean {
  const family = isIP(address);

  if (family === 4) {
    return isPrivateIpv4(address) || isTailscaleIpv4(address);
  }

  if (family === 6) {
    return isPrivateIpv6(address) || isTailscaleIpv6(address);
  }

  return false;
}

export function discoverLanExposure(options: LanExposureDiscovery): LanExposure {
  const interfaces = options.interfaces ?? networkInterfaces();
  const addresses = classifyExposureAddresses(interfaces);
  const hostname = normalizeHostnameValue(options.hostname ?? osHostname());
  const tailscaleDnsName = resolveTailscaleDnsName(options.tailscaleDnsName);
  const hostnames = new Set<string>();

  if (hostname) {
    hostnames.add(hostname);
    const short = hostname.split(".")[0];

    if (short) {
      hostnames.add(short);
      hostnames.add(`${short}.local`);
    }
  }

  if (tailscaleDnsName) {
    hostnames.add(tailscaleDnsName);
  }

  const sortedHostnames = [...hostnames].sort();
  const allowedHosts = [...new Set([...sortedHostnames, ...addresses])].sort();
  const allowedOrigins = new Set<string>();

  if (options.port !== 0) {
    for (const address of addresses) {
      allowedOrigins.add(originFor("http", address, options.port));
    }

    for (const name of sortedHostnames) {
      allowedOrigins.add(originFor("http", name, options.port));
    }
  }

  if (tailscaleDnsName) {
    allowedOrigins.add(`https://${tailscaleDnsName}`);
  }

  return {
    addresses,
    hostnames: sortedHostnames,
    allowedHosts,
    allowedOrigins: [...allowedOrigins].sort(),
  };
}

export function probeTailscaleDnsName(): string | undefined {
  try {
    const output = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const parsed: unknown = JSON.parse(output);

    return normalizeHostnameValue(readSelfDnsName(parsed));
  } catch {
    return undefined;
  }
}

export function describeBrowserUrls(options: BrowserUrlOptions): string[] {
  const primary = options.publicOrigin ?? originFor("http", options.host, options.port);
  const urls = [primary];

  if (resolveExposeMode(options.env) !== "lan") {
    return urls;
  }

  const exposure = discoverLanExposure({
    interfaces: options.interfaces,
    hostname: options.hostname,
    tailscaleDnsName: options.tailscaleDnsName,
    port: options.port,
  });

  for (const origin of exposure.allowedOrigins) {
    if (!urls.includes(origin)) {
      urls.push(origin);
    }
  }

  return urls;
}

export function formatHostForUrl(host: string): string {
  return isIP(host) === 6 || host.includes(":") ? `[${host}]` : host;
}

function originFor(scheme: string, host: string, port: number): string {
  return `${scheme}://${formatHostForUrl(host)}:${port}`;
}

function resolveTailscaleDnsName(value: string | null | undefined): string | undefined {
  if (value === null) {
    return undefined;
  }

  if (value === undefined) {
    return probeTailscaleDnsName();
  }

  return normalizeHostnameValue(value);
}

function readSelfDnsName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("Self" in value)) {
    return undefined;
  }

  const self = value.Self;

  if (typeof self !== "object" || self === null || !("DNSName" in self)) {
    return undefined;
  }

  return typeof self.DNSName === "string" ? self.DNSName : undefined;
}

function normalizeAddress(address: string): string | undefined {
  const normalized = address.trim().toLowerCase().replace(/%.*$/, "");
  return isIP(normalized) === 0 ? undefined : normalized;
}

function normalizeHostnameValue(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase().replace(/\.$/, "");

  if (normalized.length === 0 || normalized.length > 253) {
    return undefined;
  }

  const labels = normalized.split(".");

  if (!labels.every((label) => HOST_LABEL_PATTERN.test(label))) {
    return undefined;
  }

  return normalized;
}

function isIgnoredInterface(name: string): boolean {
  if (name === "lo") {
    return true;
  }

  return IGNORED_INTERFACE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function isPrivateIpv4(address: string): boolean {
  const parts = parseIpv4(address);

  if (!parts) {
    return false;
  }

  const [first, second] = parts;

  if (first === undefined || second === undefined) {
    return false;
  }

  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isTailscaleIpv4(address: string): boolean {
  const parts = parseIpv4(address);

  if (!parts) {
    return false;
  }

  const [first, second] = parts;

  if (first === undefined || second === undefined) {
    return false;
  }

  return first === 100 && second >= 64 && second <= 127;
}

function parseIpv4(address: string): [number, number, number, number] | undefined {
  const parts = address.split(".").map((part) => Number(part));

  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return undefined;
  }

  const [first, second, third, fourth] = parts;

  if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
    return undefined;
  }

  return [first, second, third, fourth];
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  const firstHextet = normalized.split(":")[0] ?? "";

  if (firstHextet === "" || firstHextet === "fe80") {
    return false;
  }

  return /^f[cd][0-9a-f]{0,2}$/.test(firstHextet);
}

function isTailscaleIpv6(address: string): boolean {
  return address.toLowerCase().startsWith("fd7a:115c:a1e0:");
}
