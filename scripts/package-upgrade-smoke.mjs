#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { WebSocket } from "ws";

const ROOT = new URL("..", import.meta.url);
const RELEASE_ROOT = new URL("release/", ROOT);
const releaseManifest = JSON.parse(
  await readFile(new URL("release-manifest.json", RELEASE_ROOT), "utf8"),
);
const TARBALL = new URL(`steermate-${releaseManifest.version}.tgz`, RELEASE_ROOT);
const NEW_VERSION = nextVersion(releaseManifest.version);
const protocolVersion = parseProtocolVersion(releaseManifest.protocolVersion);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await predicate().catch(() => undefined);

    if (value) {
      return value;
    }

    await sleep(50);
  }

  throw new Error(`Timed out waiting for ${label}`);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function installTarball(base, name) {
  const installRoot = join(base, name);
  const npmCache = join(base, "npm-cache");
  await mkdir(installRoot, { recursive: true, mode: 0o700 });
  await mkdir(npmCache, { recursive: true, mode: 0o700 });
  await writeFile(
    join(installRoot, "package.json"),
    `${JSON.stringify({ name: `steermate-${name}`, private: true, type: "module" }, null, 2)}\n`,
  );
  execFileSync(
    "npm",
    [
      "install",
      "--legacy-peer-deps",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      fileURLToPath(TARBALL),
    ],
    {
      cwd: installRoot,
      env: {
        ...process.env,
        HOME: join(base, "home"),
        npm_config_cache: npmCache,
        npm_config_ignore_scripts: "true",
        npm_config_audit: "false",
        npm_config_fund: "false",
      },
      stdio: "inherit",
    },
  );
  return join(installRoot, "node_modules", "steermate");
}

async function freePort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : undefined;
  await new Promise((resolve) => server.close(resolve));

  if (!port) {
    throw new Error("Could not allocate an isolated HTTP port");
  }

  return port;
}

class BrowserClient {
  messages = [];
  waiters = [];

  constructor(origin, cookie) {
    this.origin = origin;
    this.cookie = cookie;
  }

  async connect() {
    this.ws = new WebSocket(`${this.origin.replace(/^http/, "ws")}/ws`, {
      headers: { Origin: this.origin, Cookie: this.cookie },
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening browser socket")), 5_000);
      this.ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    this.ws.on("message", (data) => this.deliver(JSON.parse(String(data))));
    this.ws.on("error", () => undefined);
    const requestId = `handshake-${Date.now()}`;
    this.send({
      type: "handshake",
      requestId,
      timestamp: Date.now(),
      protocol: "steermate",
      version: protocolVersion,
      role: "browser",
      client: { name: "package-upgrade-smoke", version: NEW_VERSION },
    });
    await this.next(
      (message) => message.type === "handshake_response" && message.requestId === requestId,
    );
  }

  async request(command, timeoutMs = 8_000) {
    const requestId = `request-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    this.send({ type: "request", requestId, timestamp: Date.now(), command });
    return this.next(
      (message) => message.type === "response" && message.requestId === requestId,
      timeoutMs,
    );
  }

  next(predicate, timeoutMs = 8_000) {
    const existing = this.messages.findIndex(predicate);

    if (existing >= 0) {
      return Promise.resolve(this.messages.splice(existing, 1)[0]);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter.timer !== timer);
        reject(new Error("Timed out waiting for a browser message"));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  send(message) {
    this.ws.send(JSON.stringify(message));
  }

  deliver(message) {
    const waiter = this.waiters.find((candidate) => candidate.predicate(message));

    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
      waiter.resolve(message);
      return;
    }

    this.messages.push(message);
  }

  close() {
    this.ws?.close();
  }
}

function sessionFor(instanceId, generation = 1) {
  const now = Date.now();
  return {
    instanceId,
    sessionId: `session-${instanceId}`,
    generation,
    pid: process.pid,
    cwd: "/tmp/upgrade-smoke",
    name: `Upgrade ${instanceId}`,
    model: "upgrade-model",
    modelProvider: "upgrade",
    modelId: "upgrade-model",
    state: "idle",
    startedAt: now,
    lastActivityAt: now,
  };
}

function snapshotFor(session) {
  return {
    session,
    branch: { leafId: "leaf", entryCount: 1 },
    messages: [
      {
        kind: "user",
        id: `${session.sessionId}-user`,
        timestamp: Date.now(),
        content: [{ type: "text", text: "Upgrade smoke" }],
      },
    ],
    sequenceWatermark: 0,
    capturedAt: Date.now(),
    model: { provider: "upgrade", id: "upgrade-model", name: "upgrade-model" },
    thinkingLevel: "off",
    truncated: false,
  };
}

async function startDaemon(packageDir, env, port) {
  const child = spawn(process.execPath, [join(packageDir, "dist", "daemon.js")], {
    cwd: env.HOME,
    env: { ...env, STEERMATE_HTTP_PORT: String(port) },
    stdio: "ignore",
  });
  return child;
}

async function waitForDaemon(logPath, port, label, expectedVersion) {
  return waitFor(
    async () => {
      const log = await readFile(logPath, "utf8").catch(() => "");
      const entries = log
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const entry = entries.filter((item) => item.event === "daemon.started").at(-1);
      const browser = entries.filter((item) => item.event === "browser.started").at(-1);
      return entry &&
        browser &&
        browser.port === port &&
        (expectedVersion === undefined || entry.packageVersion === expectedVersion)
        ? { entry, browser }
        : undefined;
    },
    15_000,
    label,
  );
}

async function pair(origin, runtimeDirectory) {
  const output = execFileSync(
    process.execPath,
    [join(runtimeDirectory.packageDir, "dist", "pair.js"), "--json"],
    {
      env: { ...runtimeDirectory.env, STEERMATE_RUNTIME_DIR: runtimeDirectory.runtime },
      encoding: "utf8",
    },
  );
  const grant = JSON.parse(output);
  const response = await fetch(`${origin}/api/auth/pair`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ code: grant.code }),
  });
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  return { status: response.status, cookie };
}

async function main() {
  const base = await mkdtemp(join(tmpdir(), "steermate-package-upgrade-"));
  await chmod(base, 0o700);
  const home = join(base, "home");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const oldPackage = await installTarball(base, "old");
  const newPackage = await installTarball(base, "new");
  const newManifestPath = join(newPackage, "package.json");
  const newManifest = await readJson(newManifestPath);
  newManifest.version = NEW_VERSION;
  await writeFile(newManifestPath, `${JSON.stringify(newManifest, null, 2)}\n`);

  const runtimeRoot = join(base, "runtime");
  const runtimeDirectory = join(runtimeRoot, "steermate");
  const socketPath = join(runtimeDirectory, "daemon.sock");
  const lockPath = join(runtimeDirectory, "daemon.lock");
  const logPath = join(runtimeDirectory, "daemon.log");
  await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(base, "xdg-config"),
    XDG_DATA_HOME: join(base, "xdg-data"),
    XDG_CACHE_HOME: join(base, "xdg-cache"),
    XDG_RUNTIME_DIR: runtimeRoot,
    STEERMATE_RUNTIME_DIR: runtimeDirectory,
    STEERMATE_LOG_FILE: logPath,
    STEERMATE_LOG_LEVEL: "debug",
    STEERMATE_HTTP_HOST: "127.0.0.1",
    STEERMATE_HTTP_PORT: String(port),
    NODE_PATH: "",
  };
  delete env.STEERMATE_WEB_ROOT;

  let daemon;
  let supervisor;
  let oldClient;
  let newClient;
  let browser;

  try {
    daemon = await startDaemon(oldPackage, env, port);
    const oldStart = await waitForDaemon(
      logPath,
      port,
      "old packaged daemon",
      releaseManifest.version,
    );
    assert(
      oldStart.entry.packageVersion === releaseManifest.version,
      "old daemon version mismatch",
    );

    const oldExtension = await import(pathToFileURL(join(oldPackage, "dist", "extension.js")).href);
    const newExtension = await import(pathToFileURL(join(newPackage, "dist", "extension.js")).href);

    oldClient = new oldExtension.IpcClient({
      socketPath,
      requestTimeoutMs: 5_000,
      onRequest: async (command) =>
        command.type === "session.snapshot"
          ? { snapshot: snapshotFor(sessionFor("old-client")) }
          : { status: "accepted" },
    });
    await oldClient.connect();
    const oldInfo = await oldClient.request({ type: "daemon.info", payload: {} });
    assert(
      oldInfo.daemon.packageVersion === releaseManifest.version,
      "old daemon did not report its package version",
    );

    supervisor = new newExtension.DaemonSupervisor({
      socketPath,
      autoStart: false,
      requestTimeoutMs: 5_000,
      handshakeTimeoutMs: 3_000,
      heartbeatIntervalMs: 300,
      heartbeatTimeoutMs: 2_000,
      reconnectInitialDelayMs: 100,
      reconnectMaxDelayMs: 1_000,
      onRequest: async (command) =>
        command.type === "session.snapshot"
          ? { snapshot: snapshotFor(sessionFor("supervisor")) }
          : { status: "accepted" },
    });
    await supervisor.start(sessionFor("supervisor"));
    await supervisor.setSharing(true, true);
    assert(supervisor.stateValue === "connected", "new extension did not connect to old daemon");
    assert(
      supervisor.status.extensionVersion === NEW_VERSION,
      "new extension did not report its own version",
    );
    assert(
      supervisor.status.daemon?.packageVersion === releaseManifest.version,
      "new extension connected to an unexpected daemon version",
    );

    const preRestartPair = await pair(origin, {
      packageDir: oldPackage,
      env,
      runtime: runtimeDirectory,
    });
    assert(preRestartPair.status === 200 && preRestartPair.cookie, "pre-upgrade pairing failed");
    const preRestartBrowser = new BrowserClient(origin, preRestartPair.cookie);
    await preRestartBrowser.connect();
    const preSessions = await preRestartBrowser.request({ type: "sessions.list", payload: {} });
    assert(
      preSessions.ok === true && preSessions.result.sessions.length === 1,
      "old daemon did not expose the session",
    );
    preRestartBrowser.close();

    await supervisor.stop();
    supervisor = undefined;
    await oldClient.close();
    oldClient = undefined;
    process.kill(JSON.parse(await readFile(lockPath, "utf8")).pid, "SIGTERM");
    await waitFor(
      async () => {
        try {
          await readFile(lockPath, "utf8");
          return false;
        } catch {
          return true;
        }
      },
      5_000,
      "old daemon shutdown",
    );

    daemon = await startDaemon(newPackage, env, port);
    const newStart = await waitForDaemon(logPath, port, "new packaged daemon", NEW_VERSION);
    assert(newStart.entry.packageVersion === NEW_VERSION, "new daemon version mismatch");

    const staleAuth = await fetch(`${origin}/api/auth/session`, {
      headers: { Cookie: preRestartPair.cookie },
    });
    const staleAuthState = await staleAuth.json();
    assert(
      staleAuth.status === 200 && staleAuthState.authenticated === false,
      "old browser authentication survived a daemon restart",
    );

    const newPair = await pair(origin, {
      packageDir: newPackage,
      env,
      runtime: runtimeDirectory,
    });
    assert(newPair.status === 200 && newPair.cookie, "post-upgrade pairing failed");

    supervisor = new newExtension.DaemonSupervisor({
      socketPath,
      autoStart: false,
      requestTimeoutMs: 5_000,
      handshakeTimeoutMs: 3_000,
      heartbeatIntervalMs: 300,
      heartbeatTimeoutMs: 2_000,
      reconnectInitialDelayMs: 100,
      reconnectMaxDelayMs: 1_000,
      onRequest: async (command) =>
        command.type === "session.snapshot"
          ? { snapshot: snapshotFor(sessionFor("supervisor-after-restart")) }
          : { status: "accepted" },
    });
    await supervisor.start(sessionFor("supervisor-after-restart"));
    await supervisor.setSharing(true, true);

    oldClient = new oldExtension.IpcClient({
      socketPath,
      requestTimeoutMs: 5_000,
      onRequest: async () => ({ status: "accepted" }),
    });
    newClient = new newExtension.IpcClient({
      socketPath,
      requestTimeoutMs: 5_000,
      onRequest: async () => ({ status: "accepted" }),
    });
    await oldClient.connect();
    await newClient.connect();
    await oldClient.request({
      type: "extension.register",
      payload: { session: sessionFor("old-client") },
    });
    await newClient.request({
      type: "extension.register",
      payload: { session: sessionFor("new-client") },
    });
    for (const [client, identity] of [
      [oldClient, sessionFor("old-client")],
      [newClient, sessionFor("new-client")],
    ]) {
      const session = identity;
      await client.request({
        type: "extension.setSharing",
        payload: {
          target: {
            instanceId: session.instanceId,
            sessionId: session.sessionId,
            generation: session.generation,
          },
          shared: true,
          control: true,
        },
      });
    }

    browser = new BrowserClient(origin, newPair.cookie);
    await browser.connect();
    const sessions = await browser.request({ type: "sessions.list", payload: {} });
    assert(sessions.ok === true, "browser discovery after upgrade failed");
    assert(
      sessions.result.sessions.length >= 2,
      "browser did not discover sessions from different extension versions",
    );

    const incompatibleSocket = join(runtimeRoot, "incompatible.sock");
    const incompatibleServer = await startIncompatibleServer(incompatibleSocket);
    const incompatibleSupervisor = new newExtension.DaemonSupervisor({
      socketPath: incompatibleSocket,
      autoStart: false,
      requestTimeoutMs: 2_000,
      handshakeTimeoutMs: 2_000,
      reconnectInitialDelayMs: 100,
      reconnectMaxDelayMs: 500,
    });
    let incompatibleError;
    let incompatibleState;
    try {
      await incompatibleSupervisor.start();
    } catch (error) {
      incompatibleError = error;
      incompatibleState = incompatibleSupervisor.stateValue;
    }
    await incompatibleSupervisor.stop();
    await new Promise((resolve) => incompatibleServer.close(resolve));
    assert(
      incompatibleError?.code === "unsupported_protocol_version",
      "incompatible protocol was not rejected with a structured error",
    );
    assert(
      incompatibleState === "incompatible",
      "incompatible supervisor did not report an incompatible state",
    );
    assert(
      incompatibleSupervisor.stateValue === "stopped",
      "incompatible supervisor did not stop cleanly",
    );

    const report = {
      ok: true,
      oldPackageVersion: releaseManifest.version,
      newPackageVersion: NEW_VERSION,
      protocolVersion: releaseManifest.protocolVersion,
      newExtensionWithOldDaemon: true,
      daemonRestartAfterUpgrade: true,
      browserAuthInvalidatedOnRestart: true,
      browserRepairedAfterRestart: true,
      mixedExtensionVersions: true,
      incompatibleProtocolRejected: true,
      oldDaemonPid: oldStart.entry.pid,
      newDaemonPid: newStart.entry.pid,
      discoveredSessions: sessions.result.sessions.length,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    browser?.close();

    for (const client of [oldClient, newClient]) {
      if (client) {
        await client.close().catch(() => undefined);
      }
    }

    if (supervisor) {
      await supervisor.stop().catch(() => undefined);
    }

    if (daemon) {
      daemon.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        daemon.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    await rm(base, { recursive: true, force: true });
  }
}

async function startIncompatibleServer(socketPath) {
  const server = createNetServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");

      if (newline < 0) {
        return;
      }

      const record = JSON.parse(buffer.slice(0, newline));
      socket.write(
        `${JSON.stringify({
          type: "protocol_error",
          requestId: record.requestId,
          timestamp: Date.now(),
          error: {
            code: "unsupported_protocol_version",
            message: "The running daemon uses an incompatible protocol",
          },
        })}\n`,
      );
      socket.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return server;
}

function nextVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));

  if (!match) {
    throw new Error(`Invalid package version in release manifest: ${version}`);
  }

  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3]) + 1}`;
}

function parseProtocolVersion(value) {
  const match = /^(\d+)\.(\d+)$/.exec(value);

  if (!match) {
    throw new Error(`Invalid protocol version in release manifest: ${value}`);
  }

  return { major: Number(match[1]), minor: Number(match[2]) };
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `package-upgrade-smoke: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
