import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AuthManager, Logger, SteermateDaemon, resolveDaemonConfig } from "@steermate/daemon";
import { BrowserAuthStateSchema, type BrowserCapability } from "@steermate/protocol";

import {
  BrowserTestClient,
  cleanupBrowserHarnesses,
  startBrowserHarness,
} from "./browser-helpers.js";
import { createTempSocket, runCleanups, type Cleanup } from "./helpers.js";

afterEach(async () => {
  await cleanupBrowserHarnesses();
});

describe("browser HTTP and authentication", () => {
  it("serves health, static assets, and restrictive security headers", async () => {
    const harness = await startBrowserHarness();

    const health = await fetch(`${harness.baseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect(health.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");

    const index = await fetch(`${harness.baseUrl}/`, {
      headers: { Accept: "text/html" },
    });
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("Steermate");
    expect(index.headers.get("cache-control")).toBe("no-cache");

    const asset = await fetch(`${harness.baseUrl}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");

    const traversal = await fetch(`${harness.baseUrl}/..%2F..%2Fetc%2Fpasswd`);
    expect(traversal.status).toBe(404);

    const missingAsset = await fetch(`${harness.baseUrl}/assets/missing.js`);
    expect(missingAsset.status).toBe(404);

    const sourceMap = await fetch(`${harness.baseUrl}/assets/app.js.map`);
    expect(sourceMap.status).toBe(404);

    const outside = join(harness.webRoot, "..", `outside-${Date.now()}.js`);
    await writeFile(outside, "secret");
    await symlink(outside, join(harness.webRoot, "assets", "leak.js"));
    const symlinkResponse = await fetch(`${harness.baseUrl}/assets/leak.js`);
    expect(symlinkResponse.status).toBe(404);
    await rm(outside, { force: true });
  });

  it("fails startup cleanly when the browser port is already bound", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => resolve());
    });
    const address = blocker.address();
    if (!address || typeof address === "string") {
      throw new Error("Missing blocker address");
    }

    const temp = await createTempSocket();
    const cleanups: Cleanup[] = [
      async () => {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
        await rm(temp.dir, { recursive: true, force: true });
      },
    ];
    const daemon = new SteermateDaemon({
      config: resolveDaemonConfig({
        runtimeDirectory: temp.dir,
        startupTimeoutMs: 1_000,
        shutdownTimeoutMs: 500,
        heartbeatIntervalMs: 50,
        heartbeatTimeoutMs: 200,
        heartbeatSweepIntervalMs: 20,
        browser: { enabled: true, host: "127.0.0.1", port: address.port },
      }),
      logger: new Logger({ level: "error", sink: () => undefined }),
    });
    cleanups.push(() => daemon.stop("test-cleanup"));

    try {
      await expect(daemon.start()).rejects.toMatchObject({ code: "daemon_start_failed" });
      await expect(stat(`${temp.dir}/daemon.sock`)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(`${temp.dir}/daemon.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await runCleanups(cleanups);
    }
  });
  it("rejects invalid Host and Origin headers", async () => {
    const harness = await startBrowserHarness();
    const invalidHost = await rawStatus(`${harness.baseUrl}/healthz`, "evil.example");
    expect(invalidHost).toBe(421);

    const pair = await fetch(`${harness.baseUrl}/api/auth/pair`, {
      method: "POST",
      headers: {
        Origin: "http://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code: "AAAAA-AAAAA" }),
    });
    expect(pair.status).toBe(403);
  });

  it("pairs with a single-use code and creates an HttpOnly SameSite session", async () => {
    const harness = await startBrowserHarness();
    const grant = await harness.browserServer.createPairing(["read", "control"]);
    const client = new BrowserTestClient(harness.origin);

    const auth = await client.pair(grant.code);
    expect(auth).toMatchObject({
      authenticated: true,
      capabilities: ["read", "control"],
    });
    expect(auth.csrfToken).toBeTruthy();
    expect(client.cookie).toContain("steermate_session=");

    const response = await fetch(`${harness.baseUrl}/api/auth/pair`, {
      method: "POST",
      headers: {
        Origin: harness.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code: grant.code }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "pairing_failed" });

    const state = await client.authState();
    expect(state.authenticated).toBe(true);
    expect(state.capabilities).toEqual(["read", "control"]);
  });

  it("rejects invalid and expired pairing codes without leaking validity", async () => {
    const harness = await startBrowserHarness();

    for (const code of ["AAAAA-AAAAA", "BBBBB-BBBBB"]) {
      const response = await fetch(`${harness.baseUrl}/api/auth/pair`, {
        method: "POST",
        headers: {
          Origin: harness.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ code }),
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "pairing_failed" });
    }

    let now = 1_000;
    const auth = new AuthManager({
      now: () => now,
      sessionTtlMs: 10_000,
      pairingTtlMs: 100,
      maxPairingAttempts: 2,
    });
    const grant = auth.createPairing();
    now = 1_101;
    expect(() => auth.redeem(grant.code)).toThrowError(
      expect.objectContaining({ code: "pairing_invalid" }),
    );
  });

  it("requires CSRF for logout and revokes the session", async () => {
    const harness = await startBrowserHarness();
    const client = await BrowserTestClient.paired(harness);

    const withoutCsrf = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Origin: harness.origin,
        Cookie: client.cookie ?? "",
      },
    });
    expect(withoutCsrf.status).toBe(403);

    const response = await client.logout();
    expect(response.status).toBe(200);
    expect((await client.authState()).authenticated).toBe(false);
  });

  it("creates pairing codes through the local IPC trust boundary", async () => {
    const harness = await startBrowserHarness();
    const { IpcClient } = await import("@steermate/extension");
    const client = new IpcClient({
      socketPath: harness.daemon.paths?.socketPath ?? "",
      onProtocolError: () => undefined,
    });
    await client.connect();

    try {
      const result = await client.request({
        type: "daemon.pairing.create",
        payload: { capabilities: ["read"] },
      });
      expect(result.code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
      expect(result.capabilities).toEqual(["read"]);
      expect(result.expiresAt).toBeGreaterThan(Date.now());

      const browser = new BrowserTestClient(harness.origin);
      const auth = await browser.pair(result.code);
      expect(auth.capabilities).toEqual(["read"]);
    } finally {
      await client.close();
    }
  });

  it("rejects oversized pairing bodies and unsupported content types", async () => {
    const harness = await startBrowserHarness(undefined, { maxHttpBodyBytes: 128 });

    const wrongType = await fetch(`${harness.baseUrl}/api/auth/pair`, {
      method: "POST",
      headers: { Origin: harness.origin, "Content-Type": "text/plain" },
      body: "code",
    });
    expect(wrongType.status).toBe(415);

    const oversized = await fetch(`${harness.baseUrl}/api/auth/pair`, {
      method: "POST",
      headers: {
        Origin: harness.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code: `AAAAA-AAAAA${"x".repeat(300)}` }),
    });
    expect(oversized.status).toBe(413);
  });

  it("rejects WebSocket upgrades without authentication", async () => {
    const harness = await startBrowserHarness();
    const response = await fetch(`${harness.baseUrl}/ws`, {
      headers: { Origin: harness.origin },
    });
    expect(response.status).toBe(426);
  });

  it("limits repeated pairing attempts and expires browser sessions", async () => {
    const harness = await startBrowserHarness(undefined, {
      maxAuthAttempts: 3,
      authAttemptWindowMs: 10_000,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetch(`${harness.baseUrl}/api/auth/pair`, {
        method: "POST",
        headers: { Origin: harness.origin, "Content-Type": "application/json" },
        body: JSON.stringify({ code: "AAAAA-AAAAA" }),
      });
      expect(response.status).toBe(401);
    }

    const limited = await fetch(`${harness.baseUrl}/api/auth/pair`, {
      method: "POST",
      headers: { Origin: harness.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ code: "AAAAA-AAAAA" }),
    });
    expect(limited.status).toBe(429);

    const expiring = await startBrowserHarness(undefined, { authSessionTtlMs: 40 });
    const client = await BrowserTestClient.paired(expiring);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await client.authState()).authenticated).toBe(false);
  });

  it("sets Secure when configured for HTTPS termination", async () => {
    const harness = await startBrowserHarness(undefined, {
      secureCookies: true,
      publicOrigin: "https://steermate.example",
      allowedOrigins: ["https://steermate.example"],
    });
    const grant = await harness.browserServer.createPairing();
    const response = await fetch(`${harness.baseUrl}/api/auth/pair`, {
      method: "POST",
      headers: {
        Origin: harness.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code: grant.code }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("Secure");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("SameSite=Strict");
  });
  it("supports read-only pairing capabilities", async () => {
    const harness = await startBrowserHarness();
    const grant = await harness.browserServer.createPairing(["read"] satisfies BrowserCapability[]);
    const client = await BrowserTestClient.paired(harness, grant.code);
    const state = await client.authState();
    expect(BrowserAuthStateSchema.parse(state).capabilities).toEqual(["read"]);
    await client.connect();

    const response = await client.request({
      type: "sessions.list",
      payload: {},
    });
    expect(response.ok).toBe(true);

    client.close();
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
