import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { SessionInfoSchema } from "../packages/protocol/dist/index.js";
import { DaemonSupervisor } from "../packages/extension/dist/index.js";

const scriptPath = fileURLToPath(import.meta.url);
process.env.STEERMATE_HTTP_ENABLED ??= "0";
let currentPhase = "initialization";
const daemonEntryPoint = fileURLToPath(
  new URL("../packages/daemon/dist/daemon.js", import.meta.url),
);

class LineCollector {
  lines = [];
  history = [];
  stderr = "";
  waiters = [];

  constructor(child) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const output = createInterface({ input: child.stdout });

    output.on("line", (line) => {
      this.history.push(line);
      this.history = this.history.slice(-20);
      const waiter = this.waiters.shift();

      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(line);
        return;
      }

      this.lines.push(line);
    });

    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
  }

  nextLine(timeoutMs = 5_000) {
    const line = this.lines.shift();

    if (line !== undefined) {
      return Promise.resolve(line);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);

        if (index >= 0) {
          this.waiters.splice(index, 1);
        }

        reject(
          new Error(
            `Timed out waiting for demo process output. stderr: ${this.stderr} history: ${this.history.join(" | ")}`,
          ),
        );
      }, timeoutMs);

      this.waiters.push({ resolve, reject, timer });
    });
  }
}

function waitForExit(child, timeoutMs = 5_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for demo process exit"));
    }, timeoutMs);

    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function stopChild(child) {
  if (child && child.exitCode === null && child.signalCode === null && !child.killed) {
    child.kill("SIGKILL");
  }
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForEvent(collector, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const line = await collector.nextLine(Math.max(1, deadline - Date.now()));
    let value;

    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }

    if (predicate(value)) {
      return value;
    }
  }

  throw new Error(
    `Timed out waiting for ${label}. stderr: ${collector.stderr} history: ${collector.history.join(" | ")}`,
  );
}

async function readJsonLines(path) {
  let content;

  try {
    content = await readFile(path, "utf8");
  } catch {
    return [];
  }

  const entries = [];

  for (const line of content.split("\n")) {
    if (line.length === 0) {
      continue;
    }

    try {
      entries.push(JSON.parse(line));
    } catch {
      continue;
    }
  }

  return entries;
}

async function waitForLog(logPath, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const entries = await readJsonLines(logPath);

    if (entries.some(predicate)) {
      return entries;
    }

    await sleep(20);
  }

  throw new Error(`Timed out waiting for ${label}`);
}

async function readLockPid(lockPath) {
  const content = await readFile(lockPath, "utf8");
  const value = JSON.parse(content);

  if (typeof value.pid !== "number") {
    throw new Error("Daemon lock does not contain a pid");
  }

  return value.pid;
}

async function waitForPathRemoval(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      await stat(path);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return;
      }

      throw error;
    }

    await sleep(20);
  }

  throw new Error(`Timed out waiting for ${path} to be removed`);
}

async function startClient(runtimeDirectory, label) {
  const child = spawn(process.execPath, [scriptPath, "client", runtimeDirectory, label], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { child, output: new LineCollector(child) };
}

async function runClient() {
  const runtimeDirectory = process.argv[3];
  const label = process.argv[4] ?? "client";

  if (!runtimeDirectory) {
    throw new Error("Client mode requires a runtime directory");
  }

  const session = SessionInfoSchema.parse({
    instanceId: `instance-${randomUUID()}`,
    sessionId: `session-${randomUUID()}`,
    generation: 0,
    pid: process.pid,
    cwd: process.cwd(),
    name: `${label} session`,
    state: "idle",
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
  });

  const supervisor = new DaemonSupervisor({
    runtimeDirectory,
    autoStart: true,
    startupTimeoutMs: 5_000,
    requestTimeoutMs: 1_000,
    handshakeTimeoutMs: 1_000,
    heartbeatIntervalMs: 100,
    heartbeatTimeoutMs: 500,
    reconnectInitialDelayMs: 50,
    reconnectMaxDelayMs: 200,
    reconnectJitterRatio: 0,
    daemonLogLevel: "debug",
    onError: (error) => {
      print({ event: "client.error", label, code: error.code, message: error.message });
    },
    onStateChange: (status) => {
      print({
        event: "client.state",
        label,
        state: status.state,
        daemonInstanceId: status.daemon?.instanceId,
        connectionId: status.connectionId,
        sessionId: status.session?.sessionId,
        generation: status.session?.generation,
        heartbeatCount: status.heartbeatCount,
        reconnectAttempts: status.reconnectAttempts,
        errorCode: status.lastError?.code,
      });
    },
  });

  let stopping = false;

  const shutdown = async () => {
    if (stopping) {
      return;
    }

    stopping = true;
    await supervisor.stop();
    print({ event: "client.stopped", label });
  };

  process.once("SIGTERM", () => {
    void shutdown();
  });
  process.once("SIGINT", () => {
    void shutdown();
  });

  try {
    await supervisor.start(session);
    print({
      event: "client.ready",
      label,
      daemonInstanceId: supervisor.status.daemon?.instanceId,
      connectionId: supervisor.status.connectionId,
      instanceId: session.instanceId,
      sessionId: session.sessionId,
      generation: session.generation,
    });
  } catch (error) {
    print({
      event: "client.failed",
      label,
      code: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  }
}

async function runDemo() {
  currentPhase = "creating runtime directory";
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "steermate-phase2-"));
  await chmod(runtimeDirectory, 0o700);
  process.stderr.write(`runtime directory: ${runtimeDirectory}\n`);

  const socketPath = join(runtimeDirectory, "daemon.sock");
  const lockPath = join(runtimeDirectory, "daemon.lock");
  const logPath = join(runtimeDirectory, "daemon.log");
  const daemonPids = new Set();
  let clientA;
  let clientB;

  try {
    currentPhase = "starting clients";
    clientA = await startClient(runtimeDirectory, "a");
    clientB = await startClient(runtimeDirectory, "b");

    currentPhase = "waiting for client readiness";
    const readyA = await waitForEvent(
      clientA.output,
      (value) => value.event === "client.ready" || value.event === "client.failed",
      8_000,
      "client A readiness",
    );
    const readyB = await waitForEvent(
      clientB.output,
      (value) => value.event === "client.ready" || value.event === "client.failed",
      8_000,
      "client B readiness",
    );

    if (readyA.event !== "client.ready" || readyB.event !== "client.ready") {
      throw new Error(`Client startup failed: ${clientA.output.stderr} ${clientB.output.stderr}`);
    }

    if (readyA.daemonInstanceId !== readyB.daemonInstanceId) {
      throw new Error("Concurrent clients connected to different daemons");
    }

    currentPhase = "verifying singleton daemon";
    const firstDaemonId = readyA.daemonInstanceId;
    const firstLockPid = await readLockPid(lockPath);
    daemonPids.add(firstLockPid);

    const competingDaemon = spawn(process.execPath, [daemonEntryPoint], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        STEERMATE_RUNTIME_DIR: runtimeDirectory,
        STEERMATE_SOCKET_PATH: socketPath,
        STEERMATE_LOCK_PATH: lockPath,
        STEERMATE_LOG_FILE: logPath,
        STEERMATE_LOG_LEVEL: "debug",
      },
    });
    const competingExit = await waitForExit(competingDaemon, 3_000);

    if (competingExit.code !== 0) {
      throw new Error("A competing daemon process did not exit cleanly");
    }

    currentPhase = "verifying registrations and heartbeats";
    await waitForLog(
      logPath,
      (entry) =>
        entry.event === "registry.registered" &&
        entry.instanceId === readyA.instanceId &&
        entry.connectionId === readyA.connectionId,
      3_000,
      "client A registration",
    );
    await waitForLog(
      logPath,
      (entry) =>
        entry.event === "registry.registered" &&
        entry.instanceId === readyB.instanceId &&
        entry.connectionId === readyB.connectionId,
      3_000,
      "client B registration",
    );
    await waitForLog(
      logPath,
      (entry) => entry.event === "registry.heartbeat" && entry.instanceId === readyA.instanceId,
      3_000,
      "client A heartbeat",
    );
    await waitForLog(
      logPath,
      (entry) => entry.event === "registry.heartbeat" && entry.instanceId === readyB.instanceId,
      3_000,
      "client B heartbeat",
    );

    currentPhase = "verifying disconnect cleanup";
    clientA.child.kill("SIGKILL");
    await waitForLog(
      logPath,
      (entry) => entry.event === "registry.removed" && entry.instanceId === readyA.instanceId,
      3_000,
      "client A disconnect cleanup",
    );

    currentPhase = "verifying daemon crash recovery";
    process.kill(firstLockPid, "SIGKILL");

    const reconnected = await waitForEvent(
      clientB.output,
      (value) =>
        value.event === "client.state" &&
        value.state === "connected" &&
        value.daemonInstanceId !== undefined &&
        value.daemonInstanceId !== firstDaemonId,
      8_000,
      "client B reconnection to a new daemon",
    );
    const secondDaemonId = reconnected.daemonInstanceId;
    const secondLockPid = await readLockPid(lockPath);

    if (secondLockPid === firstLockPid) {
      throw new Error("The daemon did not restart with a new process");
    }

    daemonPids.add(secondLockPid);

    await waitForLog(
      logPath,
      (entry) =>
        entry.event === "registry.registered" &&
        entry.instanceId === readyB.instanceId &&
        entry.connectionId === reconnected.connectionId,
      3_000,
      "client B restored registration",
    );

    currentPhase = "shutting down surviving client";
    clientB.child.kill("SIGTERM");
    const clientBExit = await waitForExit(clientB.child, 3_000);

    if (clientBExit.code !== 0) {
      throw new Error(`Client B did not stop cleanly: ${clientB.output.stderr}`);
    }

    currentPhase = "shutting down recovered daemon";
    process.kill(secondLockPid, "SIGTERM");
    await waitForPathRemoval(lockPath, 5_000);
    await waitForPathRemoval(socketPath, 5_000);

    const clientAExit = await waitForExit(clientA.child, 3_000);

    print({
      ok: true,
      clientProcesses: 2,
      daemonInstances: 2,
      competingDaemonExited: true,
      initialDaemonInstanceId: firstDaemonId,
      recoveredDaemonInstanceId: secondDaemonId,
      clientASignal: clientAExit.signal,
      socketRemoved: true,
      lockRemoved: true,
    });
  } finally {
    stopChild(clientA?.child);
    stopChild(clientB?.child);

    try {
      daemonPids.add(await readLockPid(lockPath));
    } catch (error) {
      void error;
    }

    for (const pid of daemonPids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        continue;
      }
    }

    await sleep(100);

    if (process.env.STEERMATE_DEMO_KEEP !== "1") {
      await rm(runtimeDirectory, { recursive: true, force: true });
    }
  }
}

try {
  const mode = process.argv[2];

  if (mode === "client") {
    await runClient();
  } else {
    await runDemo();
  }
} catch (error) {
  process.stderr.write(
    `[${currentPhase}] ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
