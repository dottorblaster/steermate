#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocket } from "ws";

const ROOT = new URL("..", import.meta.url);
const RELEASE_ROOT = new URL("release/", ROOT);
const releaseManifest = JSON.parse(
  await readFile(new URL("release-manifest.json", RELEASE_ROOT), "utf8"),
);
const TARBALL = new URL(`steermate-${releaseManifest.version}.tgz`, RELEASE_ROOT);
const PI_BIN = process.env.PI_BIN ?? "pi";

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

class RpcProcess {
  records = [];
  waiters = [];
  buffer = "";
  stderr = "";

  constructor(child) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      this.flush();
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
  }

  next(timeoutMs = 10_000) {
    const record = this.records.shift();

    if (record !== undefined) {
      return Promise.resolve(record);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter.timer !== timer);
        reject(new Error(`Timed out waiting for Pi RPC output. stderr: ${this.stderr}`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async response(id, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const record = await this.next(Math.max(1, deadline - Date.now()));

      if (record.id === id && record.type === "response") {
        return record;
      }
    }

    throw new Error(`Timed out waiting for response ${id}`);
  }

  async command(type, payload = {}, timeoutMs) {
    const id = `request-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    this.child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`);
    return this.response(id, timeoutMs);
  }

  async prompt(message) {
    const response = await this.command("prompt", { message });

    if (response.success !== true || response.data?.disposition !== "handled") {
      throw new Error(`Pi rejected ${message}: ${JSON.stringify(response)}`);
    }

    return response;
  }

  flush() {
    while (true) {
      const newline = this.buffer.indexOf("\n");

      if (newline < 0) {
        return;
      }

      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);

      if (line.length === 0) {
        continue;
      }

      let record;

      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }

      const waiter = this.waiters.shift();

      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(record);
      } else {
        this.records.push(record);
      }
    }
  }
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
      version: parseProtocolVersion(releaseManifest.protocolVersion),
      role: "browser",
      client: { name: "package-pi-smoke", version: releaseManifest.version },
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
  const npmCache = join(base, "npm-cache");
  await mkdir(installRoot, { recursive: true, mode: 0o700 });
  await mkdir(npmCache, { recursive: true, mode: 0o700 });
  await writeFile(
    join(installRoot, "package.json"),
    `${JSON.stringify({ name: "steermate-pi-install", private: true, type: "module" }, null, 2)}\n`,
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

async function main() {
  if (!(await stat(TARBALL).catch(() => undefined))) {
    throw new Error(
      `Missing release tarball: ${fileURLToPath(TARBALL)}. Run pnpm pack:release first.`,
    );
  }

  const piVersion = execFileSync(PI_BIN, ["--version"], { encoding: "utf8" }).trim();
  const base = await mkdtemp(join(tmpdir(), "steermate-package-pi-smoke-"));
  await chmod(base, 0o700);
  const agentDir = join(base, "agent");
  const home = join(base, "home");
  const work = join(base, "work");
  const runtimeRoot = join(base, "runtime");
  const runtimeDirectory = join(runtimeRoot, "steermate");
  const lockPath = join(runtimeDirectory, "daemon.lock");
  const logPath = join(runtimeDirectory, "daemon.log");
  for (const path of [agentDir, home, work, runtimeRoot]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }

  const packageDir = await installTarball(base);

  const env = {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: join(base, "xdg-config"),
    XDG_DATA_HOME: join(base, "xdg-data"),
    XDG_CACHE_HOME: join(base, "xdg-cache"),
    XDG_RUNTIME_DIR: runtimeRoot,
    STEERMATE_RUNTIME_DIR: runtimeDirectory,
    STEERMATE_LOG_FILE: logPath,
    STEERMATE_LOG_LEVEL: "debug",
    STEERMATE_HTTP_HOST: "127.0.0.1",
    STEERMATE_HTTP_PORT: "0",
  };
  delete env.STEERMATE_WEB_ROOT;

  execFileSync(PI_BIN, ["--agent-dir", agentDir, "install", packageDir], {
    cwd: work,
    env,
    stdio: "inherit",
  });

  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert(
    Array.isArray(settings.packages) &&
      settings.packages.some((entry) => resolve(agentDir, entry) === resolve(packageDir)),
    "Pi did not record the packaged extension in the isolated agent settings",
  );

  const spawnPi = () =>
    new RpcProcess(
      spawn(
        PI_BIN,
        [
          "--mode",
          "rpc",
          "--no-session",
          "--no-context-files",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-mcp",
          "--offline",
          "--agent-dir",
          agentDir,
        ],
        { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] },
      ),
    );

  const first = spawnPi();
  const second = spawnPi();
  let daemonPid;
  let daemonPidAfter;
  let browser;
  let markerPath;

  try {
    for (const process of [first, second]) {
      const commands = await process.command("get_commands");
      const names = Array.isArray(commands.data?.commands)
        ? commands.data.commands.map((command) => command.name)
        : [];

      if (!names.includes("steermate")) {
        throw new Error("The packaged extension did not register /steermate");
      }

      await process.prompt("/steermate status");
      await process.prompt("/steermate enable");
      await process.prompt("/steermate share");
    }

    await waitFor(
      async () => {
        const log = await readFile(logPath, "utf8");
        const registrations = log.match(/"event":"registry.registered"/g) ?? [];
        return registrations.length >= 2;
      },
      15_000,
      "two packaged Pi registrations",
    ).catch(async (error) => {
      const log = await readFile(logPath, "utf8").catch(() => "");
      throw new Error(
        `${error.message}\nFirst Pi stderr: ${first.stderr}\nSecond Pi stderr: ${second.stderr}\nDaemon log:\n${log.slice(-4_000)}`,
      );
    });

    daemonPid = JSON.parse(await readFile(lockPath, "utf8")).pid;
    const daemonCommand =
      process.platform === "linux"
        ? (await readFile(`/proc/${daemonPid}/cmdline`, "utf8")).split("\0").join(" ")
        : execFileSync("ps", ["-p", String(daemonPid), "-o", "command="], { encoding: "utf8" });
    assert(
      daemonCommand.includes(packageDir),
      "the running daemon was not launched from the installed package",
    );

    const started = (await readFile(logPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.event === "daemon.started");
    assert(
      started?.packageVersion === releaseManifest.version,
      "daemon did not report its package version",
    );
    const browserStarted = (await readFile(logPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.event === "browser.started");
    assert(browserStarted?.port > 0, "packaged daemon did not start the browser listener");
    const origin = `http://127.0.0.1:${browserStarted.port}`;

    const index = await fetch(`${origin}/`);
    assert(index.status === 200, "packaged web UI index was not served");
    const indexHtml = await index.text();
    const scriptPath = /src="(\/assets\/[^"]+\.js)"/.exec(indexHtml)?.[1];
    assert(scriptPath, "packaged web UI did not reference compiled assets");
    const script = await fetch(`${origin}${scriptPath}`);
    assert(script.status === 200, "packaged web UI assets were not served");

    const pairOutput = execFileSync(
      process.execPath,
      [join(packageDir, "dist", "pair.js"), "--json"],
      { env, encoding: "utf8" },
    );
    const grant = JSON.parse(pairOutput);
    const pairResponse = await fetch(`${origin}/api/auth/pair`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ code: grant.code }),
    });
    assert(pairResponse.status === 200, "packaged pairing failed");
    const cookie = pairResponse.headers.get("set-cookie")?.split(";", 1)[0];
    assert(cookie, "packaged pairing did not set a cookie");

    browser = new BrowserClient(origin, cookie);
    await browser.connect();
    const listed = await waitFor(
      async () => {
        const response = await browser.request({ type: "sessions.list", payload: {} });
        return response.ok && response.result.sessions.length >= 2 ? response : undefined;
      },
      10_000,
      "two shared sessions in the browser",
    );
    const sessions = listed.result.sessions;
    assert(
      sessions.every((session) => session.shared === true),
      "browser discovered a session that was not shared",
    );

    const target = sessions[0];
    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: {
        target: {
          instanceId: target.instanceId,
          sessionId: target.sessionId,
          generation: target.generation,
        },
      },
    });
    assert(subscribed.ok === true, "browser could not subscribe to a packaged Pi session");
    assert(
      subscribed.result.mode === "snapshot",
      "packaged subscription did not start from a snapshot",
    );
    assert(
      subscribed.result.snapshot.session.sessionId === target.sessionId,
      "packaged snapshot had the wrong session identity",
    );

    await first.prompt("/steermate pair");
    await first.prompt("/steermate unshare");
    await waitFor(
      async () => {
        const response = await browser.request({ type: "sessions.list", payload: {} });
        return response.ok && response.result.sessions.length === 1;
      },
      10_000,
      "browser discovery after unshare",
    );

    for (const process of [first, second]) {
      await process.prompt("/steermate disable");
      process.child.stdin.end();
    }

    const exits = await Promise.all([waitForExit(first.child), waitForExit(second.child)]);
    assert(
      exits.every((exit) => exit.code === 0),
      `a packaged Pi process did not exit cleanly: ${JSON.stringify(exits)}`,
    );

    daemonPidAfter = JSON.parse(await readFile(lockPath, "utf8")).pid;
    process.kill(daemonPidAfter, "SIGTERM");
    await waitFor(
      async () => {
        try {
          await stat(lockPath);
          return false;
        } catch {
          return true;
        }
      },
      5_000,
      "packaged daemon shutdown",
    );

    markerPath = join(agentDir, "unrelated-marker.txt");
    await writeFile(markerPath, "keep me\n");
    execFileSync(PI_BIN, ["--agent-dir", agentDir, "remove", packageDir], {
      cwd: work,
      env,
      stdio: "inherit",
    });
    const afterRemoval = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
    assert(
      Array.isArray(afterRemoval.packages) && afterRemoval.packages.length === 0,
      "Pi package removal left the packaged extension configured",
    );
    assert((await stat(markerPath)).isFile(), "Pi package removal deleted unrelated agent files");
    assert(
      (await stat(packageDir)).isDirectory(),
      "Pi package removal deleted the local package source",
    );

    const report = {
      ok: true,
      piVersion,
      tarball: fileURLToPath(TARBALL),
      packageVersion: releaseManifest.version,
      protocolVersion: releaseManifest.protocolVersion,
      daemonLaunchedFromInstalledPackage: true,
      daemonVersionReported: started.packageVersion,
      webUiServed: true,
      packagedPairingCli: true,
      nativePairCommand: true,
      piProcesses: 2,
      sharedDaemon: daemonPid === daemonPidAfter,
      sharedSessionsDiscovered: sessions.length,
      snapshot: true,
      unshareObserved: true,
      cleanExits: true,
      daemonStopped: true,
      uninstallPreservedUnrelatedFiles: true,
    };

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    browser?.close();

    for (const process of [first, second]) {
      if (process.child.exitCode === null && process.child.signalCode === null) {
        process.child.kill("SIGKILL");
      }
    }

    for (const pid of [daemonPid, daemonPidAfter]) {
      if (pid) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Already exited.
        }
      }
    }

    await rm(base, { recursive: true, force: true });
  }
}

function waitForExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for Pi to exit")),
      timeoutMs,
    );
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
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
    `package-pi-smoke: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
