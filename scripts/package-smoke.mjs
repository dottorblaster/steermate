#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
const installedPackageName = "steermate";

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

class BrowserClient {
  messages = [];
  waiters = [];

  constructor(origin, cookie, protocolVersion) {
    this.origin = origin;
    this.cookie = cookie;
    this.protocolVersion = protocolVersion;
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
      version: this.protocolVersion,
      role: "browser",
      client: { name: "package-smoke", version: releaseManifest.version },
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

async function installTarball(base) {
  const installRoot = join(base, "install");
  const work = join(base, "work");
  const home = join(base, "home");
  const npmCache = join(base, "npm-cache");
  await mkdir(installRoot, { recursive: true, mode: 0o700 });
  await mkdir(work, { recursive: true, mode: 0o700 });
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(npmCache, { recursive: true, mode: 0o700 });
  await writeFile(
    join(installRoot, "package.json"),
    `${JSON.stringify({ name: "steermate-package-smoke", private: true, type: "module" }, null, 2)}\n`,
  );
  const env = {
    ...process.env,
    HOME: home,
    npm_config_cache: npmCache,
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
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
    { cwd: installRoot, env, stdio: "inherit" },
  );

  return {
    installRoot,
    work,
    home,
    npmCache,
    packageDir: join(installRoot, "node_modules", installedPackageName),
  };
}

async function main() {
  if (!(await stat(TARBALL).catch(() => undefined))) {
    throw new Error(
      `Missing release tarball: ${fileURLToPath(TARBALL)}. Run pnpm pack:release first.`,
    );
  }

  const base = await mkdtemp(join(tmpdir(), "steermate-package-smoke-"));
  await chmod(base, 0o700);
  const installed = await installTarball(base);
  const runtimeRoot = join(base, "runtime");
  const runtimeDirectory = join(runtimeRoot, "steermate");
  const logPath = join(runtimeDirectory, "daemon.log");
  const socketPath = join(runtimeDirectory, "daemon.sock");
  const lockPath = join(runtimeDirectory, "daemon.lock");
  await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  const manifest = await readJson(join(installed.packageDir, "package.json"));

  assert(manifest.name === installedPackageName, "installed package has the wrong name");
  assert(manifest.version === releaseManifest.version, "installed package has the wrong version");
  assert(
    manifest.pi?.extensions?.length === 1 && manifest.pi.extensions[0] === "./dist/extension.js",
    "installed package manifest does not expose exactly one extension",
  );
  assert(!JSON.stringify(manifest).includes("workspace:"), "installed manifest has workspace deps");
  assert(!manifest.scripts, "installed manifest has lifecycle scripts");

  const env = {
    ...process.env,
    HOME: installed.home,
    XDG_CONFIG_HOME: join(base, "xdg-config"),
    XDG_DATA_HOME: join(base, "xdg-data"),
    XDG_CACHE_HOME: join(base, "xdg-cache"),
    XDG_RUNTIME_DIR: runtimeRoot,
    STEERMATE_RUNTIME_DIR: runtimeDirectory,
    STEERMATE_LOG_FILE: logPath,
    STEERMATE_LOG_LEVEL: "debug",
    STEERMATE_HTTP_HOST: "127.0.0.1",
    STEERMATE_HTTP_PORT: "0",
    NODE_PATH: "",
  };
  delete env.STEERMATE_WEB_ROOT;

  const daemon = spawn(process.execPath, [join(installed.packageDir, "dist", "daemon.js")], {
    cwd: installed.work,
    env,
    stdio: "ignore",
  });
  let extensionClient;
  let browser;
  let daemonPid;

  try {
    const binding = await waitFor(
      async () => {
        const log = await readFile(logPath, "utf8").catch(() => "");
        const line = log
          .split("\n")
          .filter(Boolean)
          .map((entry) => JSON.parse(entry))
          .find((entry) => entry.event === "browser.started");
        return line ? { host: line.host, port: line.port } : undefined;
      },
      15_000,
      "installed daemon browser listener",
    );
    daemonPid = JSON.parse(await readFile(lockPath, "utf8")).pid;
    const origin = `http://127.0.0.1:${binding.port}`;

    const health = await fetch(`${origin}/healthz`);
    assert(health.status === 200, "installed daemon health check failed");

    const indexResponse = await fetch(`${origin}/`);
    const indexHtml = await indexResponse.text();
    assert(indexResponse.status === 200, "installed web UI index was not served");
    assert(indexHtml.includes('id="root"'), "installed web UI index has unexpected content");
    const scriptPath = /src="(\/assets\/[^"]+\.js)"/.exec(indexHtml)?.[1];
    assert(scriptPath, "installed web UI did not reference a compiled JavaScript asset");
    const scriptResponse = await fetch(`${origin}${scriptPath}`);
    const scriptBytes = (await scriptResponse.arrayBuffer()).byteLength;
    assert(scriptResponse.status === 200, "installed web UI JavaScript asset was not served");
    assert(scriptBytes > 100_000, "installed web UI JavaScript asset is unexpectedly small");
    assert(!/\.map$/i.test(scriptPath), "installed web UI referenced a source map");
    const forbiddenAsset = await fetch(`${origin}/assets/%2e%2e/package.json`, {
      redirect: "manual",
    });
    assert(forbiddenAsset.status === 404, "installed web server exposed a package file");

    const pairOutput = execFileSync(
      join(installed.installRoot, "node_modules", ".bin", "steermate-pair"),
      ["--json"],
      { env, encoding: "utf8" },
    );
    const pairGrant = JSON.parse(pairOutput);
    const pairResponse = await fetch(`${origin}/api/auth/pair`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ code: pairGrant.code }),
    });
    assert(pairResponse.status === 200, "packaged pairing CLI produced an unusable code");
    const cookie = pairResponse.headers.get("set-cookie")?.split(";", 1)[0];
    assert(cookie, "packaged pairing did not set a browser cookie");

    const extensionModule = await import(
      pathToFileURL(join(installed.packageDir, "dist", "extension.js")).href
    );
    const IpcClient = extensionModule.IpcClient;
    assert(typeof IpcClient === "function", "installed extension bundle does not export IpcClient");

    const commands = [];
    const now = Date.now();
    const session = {
      instanceId: "package-instance",
      sessionId: "package-session",
      generation: 1,
      pid: process.pid,
      cwd: "/tmp/package-smoke",
      name: "Package smoke",
      model: "smoke-model",
      modelProvider: "smoke",
      modelId: "smoke-model",
      state: "running",
      startedAt: now,
      lastActivityAt: now,
      contextUsage: { tokens: 100, contextWindow: 1_000, percent: 10 },
    };
    const snapshot = {
      session,
      branch: { leafId: "leaf-1", entryCount: 2 },
      messages: [
        {
          kind: "user",
          id: "user-1",
          timestamp: now,
          content: [{ type: "text", text: "Hello from the packaged extension" }],
        },
        {
          kind: "assistant",
          id: "assistant-1",
          timestamp: now + 1,
          content: [{ type: "text", text: "Hello from the packaged daemon" }],
          provider: "smoke",
          model: "smoke-model",
          stopReason: "stop",
        },
      ],
      sequenceWatermark: 0,
      capturedAt: now + 2,
      model: { provider: "smoke", id: "smoke-model", name: "smoke-model" },
      thinkingLevel: "off",
      truncated: false,
    };

    extensionClient = new IpcClient({
      socketPath,
      requestTimeoutMs: 5_000,
      onProtocolError: () => undefined,
      onRequest: async (command) => {
        if (command.type === "session.snapshot") {
          return { snapshot };
        }

        if (
          command.type === "session.prompt" ||
          command.type === "session.steer" ||
          command.type === "session.followUp" ||
          command.type === "session.abort"
        ) {
          commands.push({
            type: command.type,
            message: "message" in command.payload ? command.payload.message : undefined,
          });
          return { status: "accepted", message: "package smoke accepted" };
        }

        throw new Error(`Unsupported packaged smoke command ${command.type}`);
      },
    });
    await extensionClient.connect();
    await extensionClient.request({ type: "extension.register", payload: { session } });
    await extensionClient.request({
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
    const heartbeat = setInterval(() => {
      void extensionClient
        .request({
          type: "extension.heartbeat",
          payload: {
            target: {
              instanceId: session.instanceId,
              sessionId: session.sessionId,
              generation: session.generation,
            },
            observedAt: Date.now(),
          },
        })
        .catch(() => undefined);
    }, 300);
    heartbeat.unref();

    const protocolVersion = parseProtocolVersion(releaseManifest.protocolVersion);
    browser = new BrowserClient(origin, cookie, protocolVersion);
    await browser.connect();

    const list = await browser.request({ type: "sessions.list", payload: {} });
    assert(list.ok === true, "browser session discovery failed");
    assert(
      list.result.sessions.length === 1,
      "browser did not discover the shared package session",
    );
    const discovered = list.result.sessions[0];
    assert(discovered.sessionId === session.sessionId, "browser discovered the wrong session");

    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: {
        target: {
          instanceId: session.instanceId,
          sessionId: session.sessionId,
          generation: session.generation,
        },
      },
    });
    assert(subscribed.ok === true, "browser subscription failed");
    assert(subscribed.result.mode === "snapshot", "browser subscription did not use a snapshot");
    assert(
      subscribed.result.snapshot.messages.length === snapshot.messages.length,
      "packaged snapshot did not reach the browser",
    );

    const prompt = await browser.request({
      type: "session.prompt",
      payload: {
        target: {
          instanceId: session.instanceId,
          sessionId: session.sessionId,
          generation: session.generation,
        },
        message: "Run the packaged smoke command",
      },
    });
    assert(prompt.ok === true, "packaged command routing failed");
    assert(
      commands.some(
        (command) =>
          command.type === "session.prompt" && command.message === "Run the packaged smoke command",
      ),
      "packaged daemon did not route the prompt to the installed extension bundle",
    );

    await extensionClient.request({
      type: "extension.setSharing",
      payload: {
        target: {
          instanceId: session.instanceId,
          sessionId: session.sessionId,
          generation: session.generation,
        },
        shared: false,
        control: false,
      },
    });
    const afterRevoke = await browser.request({ type: "sessions.list", payload: {} });
    assert(afterRevoke.ok === true, "browser discovery failed after revocation");
    assert(afterRevoke.result.sessions.length === 0, "revoked session remained discoverable");
    clearInterval(heartbeat);

    const report = {
      ok: true,
      tarball: fileURLToPath(TARBALL),
      packageVersion: manifest.version,
      protocolVersion: releaseManifest.protocolVersion,
      isolatedHome: installed.home,
      workingDirectory: installed.work,
      webAssetBytes: scriptBytes,
      daemonPid,
      daemonVersionReported: (
        (await readFile(logPath, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((entry) => entry.event === "daemon.started") ?? {}
      ).packageVersion,
      pairing: true,
      sessionDiscovery: true,
      snapshot: true,
      commandRouting: true,
      sharingRevocation: true,
    };

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    browser?.close();

    if (extensionClient) {
      await extensionClient.close().catch(() => undefined);
    }

    if (daemonPid) {
      try {
        process.kill(daemonPid, "SIGTERM");
      } catch {
        // Already exited.
      }
    } else if (daemon.exitCode === null) {
      daemon.kill("SIGTERM");
    }

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      daemon.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await rm(base, { recursive: true, force: true });
  }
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
    `package-smoke: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
