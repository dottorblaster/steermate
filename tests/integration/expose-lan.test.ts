import { request as httpRequest } from "node:http";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  RequestSecurity,
  describeBrowserUrls,
  discoverLanExposure,
  loadBrowserConfig,
  loadDaemonConfig,
  readSteermateConfigFile,
  resolveBrowserConfig,
  resolveExposeMode,
  resolveSteermateConfigPath,
  setSteermateExposeMode,
  writeSteermateConfigFile,
} from "@steermate/daemon";

import { cleanupBrowserHarnesses, startBrowserHarness } from "./browser-helpers.js";
import { runCleanups, type Cleanup } from "./helpers.js";

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await cleanupBrowserHarnesses();
  await runCleanups(cleanups);
});

interface IfaceOptions {
  address?: string;
  family?: "IPv4" | "IPv6";
  internal?: boolean;
  cidr?: string;
}

function iface(options: IfaceOptions = {}): NetworkInterfaceInfo {
  const address = options.address ?? "192.168.1.50";
  const family = options.family ?? "IPv4";
  const base = {
    address,
    netmask: family === "IPv4" ? "255.255.255.0" : "ffff:ffff:ffff:ffff::",
    mac: "00:00:00:00:00:00",
    internal: options.internal ?? false,
    cidr: options.cidr ?? (family === "IPv4" ? `${address}/24` : `${address}/64`),
  };

  return family === "IPv4" ? { ...base, family: "IPv4" } : { ...base, family: "IPv6", scopeid: 0 };
}

function fixtureInterfaces(): NodeJS.Dict<NetworkInterfaceInfo[]> {
  return {
    lo: [iface({ address: "127.0.0.1", internal: true })],
    eth0: [iface({ address: "192.168.1.50" }), iface({ address: "fe80::1", family: "IPv6" })],
    wlan0: [iface({ address: "10.0.0.7" })],
    tailscale0: [
      iface({ address: "100.101.102.103", cidr: "100.101.102.103/32" }),
      iface({ address: "fd7a:115c:a1e0::1", family: "IPv6" }),
    ],
    docker0: [iface({ address: "172.17.0.1" })],
    "br-abc": [iface({ address: "172.18.0.1" })],
    veth12: [iface({ address: "169.254.1.2" })],
    public0: [iface({ address: "8.8.8.8" })],
  };
}

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "steermate-expose-"));
  await chmod(directory, 0o700);
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

describe("LAN exposure discovery", () => {
  it("classifies private LAN and tailnet addresses and ignores unrelated interfaces", () => {
    const exposure = discoverLanExposure({
      interfaces: fixtureInterfaces(),
      hostname: "Suse.Box.",
      tailscaleDnsName: "suse.tail1234.ts.net.",
      port: 7420,
    });

    expect(exposure.addresses).toEqual([
      "10.0.0.7",
      "100.101.102.103",
      "192.168.1.50",
      "fd7a:115c:a1e0::1",
    ]);
    expect(exposure.hostnames).toEqual(["suse", "suse.box", "suse.local", "suse.tail1234.ts.net"]);
    expect(exposure.allowedHosts).toContain("192.168.1.50");
    expect(exposure.allowedHosts).toContain("suse.local");
    expect(exposure.allowedHosts).toContain("suse.tail1234.ts.net");
    expect(exposure.allowedOrigins).toContain("http://192.168.1.50:7420");
    expect(exposure.allowedOrigins).toContain("http://[fd7a:115c:a1e0::1]:7420");
    expect(exposure.allowedOrigins).toContain("http://suse.local:7420");
    expect(exposure.allowedOrigins).toContain("https://suse.tail1234.ts.net");
    expect(exposure.allowedOrigins).not.toContain("http://8.8.8.8:7420");
    expect(exposure.allowedOrigins).not.toContain("http://172.17.0.1:7420");
  });

  it("omits http origins for ephemeral ports while keeping declared https origins", () => {
    const exposure = discoverLanExposure({
      interfaces: { tailscale0: [iface({ address: "100.64.0.5" })] },
      hostname: "box",
      tailscaleDnsName: "box.tail.ts.net",
      port: 0,
    });

    expect(exposure.addresses).toEqual(["100.64.0.5"]);
    expect(exposure.allowedOrigins).toEqual(["https://box.tail.ts.net"]);
  });

  it("describes browser urls from exposure and configuration state", async () => {
    const directory = await tempDirectory();
    const configPath = join(directory, "config.json");
    writeSteermateConfigFile(configPath, { expose: "lan" });
    const env = { STEERMATE_CONFIG_PATH: configPath };

    const urls = describeBrowserUrls({
      env,
      host: "127.0.0.1",
      port: 7420,
      interfaces: fixtureInterfaces(),
      hostname: "suse",
      tailscaleDnsName: null,
    });

    expect(urls[0]).toBe("http://127.0.0.1:7420");
    expect(urls).toContain("http://192.168.1.50:7420");
    expect(urls).toContain("http://suse.local:7420");

    expect(
      describeBrowserUrls({
        env: { ...env, STEERMATE_EXPOSE: "loopback" },
        host: "127.0.0.1",
        port: 7420,
        interfaces: fixtureInterfaces(),
        hostname: "suse",
        tailscaleDnsName: null,
      }),
    ).toEqual(["http://127.0.0.1:7420"]);

    expect(
      describeBrowserUrls({
        env,
        host: "127.0.0.1",
        port: 7420,
        publicOrigin: "https://steermate.example",
        interfaces: fixtureInterfaces(),
        hostname: "suse",
        tailscaleDnsName: null,
      })[0],
    ).toBe("https://steermate.example");
  });
});

describe("Steermate configuration file", () => {
  it("resolves configuration paths from the environment", () => {
    expect(resolveSteermateConfigPath({ STEERMATE_CONFIG_PATH: "/tmp/steermate.json" })).toBe(
      "/tmp/steermate.json",
    );
    expect(() =>
      resolveSteermateConfigPath({ STEERMATE_CONFIG_PATH: "relative.json" }),
    ).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));
    expect(resolveSteermateConfigPath({ XDG_CONFIG_HOME: "/xdg" })).toBe(
      "/xdg/steermate/config.json",
    );
    expect(resolveSteermateConfigPath({ HOME: "/home/tester" })).toBe(
      "/home/tester/.config/steermate/config.json",
    );
    expect(resolveSteermateConfigPath({})).toBeUndefined();
    expect(readSteermateConfigFile(undefined)).toEqual({});
  });

  it("writes private configuration files and rejects unsafe files", async () => {
    const directory = await tempDirectory();
    const configPath = join(directory, "nested", "config.json");

    writeSteermateConfigFile(configPath, { expose: "lan" });
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ expose: "lan" });
    expect(readSteermateConfigFile(configPath)).toEqual({ expose: "lan" });

    await chmod(configPath, 0o644);
    expect(() => readSteermateConfigFile(configPath)).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );
    await chmod(configPath, 0o600);

    const linkPath = join(directory, "link.json");
    await symlink(configPath, linkPath);
    expect(() => readSteermateConfigFile(linkPath)).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    const invalidPath = join(directory, "invalid.json");
    await writeFile(invalidPath, JSON.stringify({ expose: "everywhere" }), { mode: 0o600 });
    expect(() => readSteermateConfigFile(invalidPath)).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    await writeFile(invalidPath, JSON.stringify({ expose: "lan", extra: true }), {
      mode: 0o600,
    });
    expect(() => readSteermateConfigFile(invalidPath)).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    await writeFile(invalidPath, "{not json", { mode: 0o600 });
    expect(() => readSteermateConfigFile(invalidPath)).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );
  });

  it("toggles expose mode with environment overrides", async () => {
    const directory = await tempDirectory();
    const configPath = join(directory, "config.json");

    setSteermateExposeMode({ STEERMATE_CONFIG_PATH: configPath }, "lan");
    expect(resolveExposeMode({ STEERMATE_CONFIG_PATH: configPath })).toBe("lan");
    expect(
      resolveExposeMode({ STEERMATE_CONFIG_PATH: configPath, STEERMATE_EXPOSE: "loopback" }),
    ).toBe("loopback");
    expect(() =>
      resolveExposeMode({ STEERMATE_CONFIG_PATH: configPath, STEERMATE_EXPOSE: "all" }),
    ).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));

    setSteermateExposeMode({ STEERMATE_CONFIG_PATH: configPath }, "loopback");
    expect(resolveExposeMode({ STEERMATE_CONFIG_PATH: configPath })).toBe("loopback");
  });
});

describe("exposed browser configuration", () => {
  it("derives bind hosts, allowed hosts, and origins from expose lan", async () => {
    const directory = await tempDirectory();
    const configPath = join(directory, "config.json");
    writeSteermateConfigFile(configPath, { expose: "lan" });

    const config = loadDaemonConfig(
      {
        STEERMATE_CONFIG_PATH: configPath,
        STEERMATE_HTTP_PORT: "7420",
        STEERMATE_ALLOWED_HOSTS: "custom.internal",
      },
      {
        interfaces: fixtureInterfaces(),
        hostname: "suse",
        tailscaleDnsName: "suse.tail1234.ts.net",
      },
    );

    expect(config.browser.exposeLan).toBe(true);
    expect(config.browser.allowRemote).toBe(true);
    expect(config.browser.host).toBe("127.0.0.1");
    expect(config.browser.bindHosts).toEqual([
      "127.0.0.1",
      "10.0.0.7",
      "100.101.102.103",
      "192.168.1.50",
      "fd7a:115c:a1e0::1",
    ]);
    expect(config.browser.allowedHosts).toContain("custom.internal");
    expect(config.browser.allowedHosts).toContain("suse.local");
    expect(config.browser.allowedOrigins).toContain("https://suse.tail1234.ts.net");

    const loopbackOverride = loadDaemonConfig(
      { STEERMATE_CONFIG_PATH: configPath, STEERMATE_EXPOSE: "loopback" },
      {
        interfaces: fixtureInterfaces(),
        hostname: "suse",
        tailscaleDnsName: null,
      },
    );
    expect(loopbackOverride.browser.exposeLan).toBe(false);
    expect(loopbackOverride.browser.bindHosts).toEqual(["127.0.0.1"]);
    expect(loopbackOverride.browser.allowRemote).toBe(false);
  });

  it("populates allowlists for wildcard remote bindings without relaxing Host checks", () => {
    const config = loadBrowserConfig(
      {
        STEERMATE_HTTP_HOST: "0.0.0.0",
        STEERMATE_HTTP_ALLOW_REMOTE: "true",
        STEERMATE_PUBLIC_ORIGIN: "https://steermate.example",
      },
      {
        interfaces: fixtureInterfaces(),
        hostname: "suse",
        tailscaleDnsName: null,
      },
    );

    expect(config.bindHosts).toEqual(["0.0.0.0"]);
    expect(config.allowedHosts).toContain("suse.local");
    expect(config.allowedHosts).toContain("192.168.1.50");

    const security = new RequestSecurity(config, 7420);
    expect(security.assertHost("steermate.example")).toBe("steermate.example:80");
    expect(security.assertHost("suse.local:7420")).toBe("suse.local:7420");
    expect(() => security.assertHost("evil.example:7420")).toThrowError(
      expect.objectContaining({ code: "invalid_host" }),
    );
  });

  it("validates bind hosts and allowed hosts", () => {
    expect(() =>
      resolveBrowserConfig({ bindHosts: ["192.168.1.50"], allowRemote: false }),
    ).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));

    expect(() =>
      resolveBrowserConfig({ bindHosts: ["192.168.1.50"], allowRemote: true }),
    ).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));

    expect(() => resolveBrowserConfig({ allowedHosts: ["bad host"] })).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    expect(
      resolveBrowserConfig({
        bindHosts: ["192.168.1.50"],
        allowRemote: true,
        publicOrigin: "https://steermate.example",
      }).bindHosts,
    ).toEqual(["127.0.0.1", "192.168.1.50"]);
  });

  it("validates Host and Origin headers with names, addresses, and trailing dots", () => {
    const config = resolveBrowserConfig({
      allowedHosts: ["suse.local", "192.168.1.50"],
      allowRemote: true,
      exposeLan: true,
      publicOrigin: "https://suse.tail.ts.net",
    });
    const security = new RequestSecurity(config, 7420);

    expect(security.assertHost("suse.local:7420")).toBe("suse.local:7420");
    expect(security.assertHost("suse.local.:7420")).toBe("suse.local:7420");
    expect(security.assertHost("192.168.1.50:7420")).toBe("192.168.1.50:7420");
    expect(() => security.assertHost("192.168.1.50.evil.example:7420")).toThrowError(
      expect.objectContaining({ code: "invalid_host" }),
    );

    expect(() =>
      security.assertOrigin("http://suse.local:7420", "suse.local:7420", { required: true }),
    ).not.toThrow();
    expect(() =>
      security.assertOrigin("https://suse.local:7420", "suse.local:7420", { required: true }),
    ).toThrowError(expect.objectContaining({ code: "invalid_origin" }));
    expect(() =>
      security.assertOrigin("https://suse.tail.ts.net", "suse.tail.ts.net", { required: true }),
    ).not.toThrow();
  });
});

describe("multi-host browser server", () => {
  it("serves every configured bind host with strict Host validation", async () => {
    const harness = await startBrowserHarness(
      {},
      { bindHosts: ["127.0.0.2"], allowedHosts: ["steermate.local"] },
    );
    const addresses = harness.daemon.browser?.addresses ?? [];

    expect(addresses.map((entry) => entry.host).sort()).toEqual(["127.0.0.1", "127.0.0.2"]);

    const port = harness.daemon.status.browser?.port ?? 0;
    expect(port).toBeGreaterThan(0);
    expect(new Set(addresses.map((entry) => entry.port))).toEqual(new Set([port]));

    expect(await rawStatus(`http://127.0.0.2:${port}/healthz`, `127.0.0.2:${port}`)).toBe(200);
    expect(await rawStatus(`http://127.0.0.1:${port}/healthz`, `steermate.local:${port}`)).toBe(
      200,
    );
    expect(await rawStatus(`http://127.0.0.1:${port}/healthz`, `steermate.local.:${port}`)).toBe(
      200,
    );
    expect(await rawStatus(`http://127.0.0.1:${port}/healthz`, `evil.example:${port}`)).toBe(421);
  });
});

function rawStatus(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "GET",
        headers: { Host: host },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.once("error", reject);
    request.end();
  });
}
