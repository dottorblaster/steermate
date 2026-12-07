import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  Logger,
  SteermateDaemon,
  resolveDaemonConfig,
  type DaemonConfigOverrides,
} from "@steermate/daemon";
import { DaemonSupervisor, isPidAlive, type DaemonSupervisorOptions } from "@steermate/extension";
import { NdjsonDecoder, PROTOCOL_NAME, encodeNdjson, type SessionInfo } from "@steermate/protocol";

import { createTempSocket, makeSession, runCleanups, waitFor, type Cleanup } from "./helpers.js";

const cleanups: Cleanup[] = [];
const silentLogger = new Logger({ level: "error", sink: () => undefined });
const failingDaemonEntry = fileURLToPath(new URL("./fixtures/failing-daemon.mjs", import.meta.url));
const fakeDaemonEntry = fileURLToPath(new URL("./fixtures/fake-daemon.mjs", import.meta.url));
const idleDaemonEntry = fileURLToPath(new URL("./fixtures/idle-daemon.mjs", import.meta.url));

function activityEntries(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) {
    return [];
  }

  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function killSupervisedDaemon(supervisor: DaemonSupervisor): () => void {
  return () => {
    const pid = supervisor.status.daemon?.pid;

    if (pid === undefined) {
      return;
    }

    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The daemon already exited.
    }
  };
}

afterEach(async () => {
  await runCleanups(cleanups);
});

function makeConfig(runtimeDirectory: string, overrides: DaemonConfigOverrides = {}) {
  return resolveDaemonConfig({
    runtimeDirectory,
    startupTimeoutMs: 1_000,
    shutdownTimeoutMs: 500,
    heartbeatIntervalMs: 40,
    heartbeatTimeoutMs: 200,
    heartbeatSweepIntervalMs: 20,
    browser: { enabled: false },
    ...overrides,
  });
}

async function startDaemon(
  runtimeDirectory: string,
  overrides: DaemonConfigOverrides = {},
): Promise<SteermateDaemon> {
  const daemon = new SteermateDaemon({
    config: makeConfig(runtimeDirectory, overrides),
    logger: silentLogger,
  });
  cleanups.push(() => daemon.stop("test-cleanup"));
  await daemon.start();
  return daemon;
}

function makeSupervisor(
  runtimeDirectory: string,
  overrides: Partial<DaemonSupervisorOptions> = {},
) {
  const supervisor = new DaemonSupervisor({
    runtimeDirectory,
    autoStart: false,
    requestTimeoutMs: 500,
    handshakeTimeoutMs: 500,
    startupTimeoutMs: 1_000,
    heartbeatIntervalMs: 40,
    heartbeatTimeoutMs: 200,
    reconnectInitialDelayMs: 20,
    reconnectMaxDelayMs: 100,
    reconnectJitterRatio: 0,
    random: () => 0.5,
    onError: () => undefined,
    ...overrides,
  });
  cleanups.push(() => supervisor.stop());
  return supervisor;
}

async function tempRuntimeDirectory(): Promise<string> {
  const temp = await createTempSocket();
  cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));
  return temp.dir;
}

describe("daemon supervisor", () => {
  it("connects, registers, and sends heartbeats", async () => {
    const directory = await tempRuntimeDirectory();
    const daemon = await startDaemon(directory);
    const session = makeSession();
    const supervisor = makeSupervisor(directory);

    await supervisor.start(session);

    expect(supervisor.status.state).toBe("connected");
    expect(supervisor.status.daemon?.instanceId).toBe(daemon.instanceId);
    expect(supervisor.status.connectionId).toBeDefined();
    expect(daemon.status.sessionCount).toBe(1);

    await waitFor(() => supervisor.status.heartbeatCount >= 2, 2_000, "supervisor heartbeats");
    expect(daemon.sessions[0]?.heartbeatCount).toBeGreaterThanOrEqual(2);
  });

  it("creates browser pairing codes for connected sessions", async () => {
    const directory = await tempRuntimeDirectory();
    await startDaemon(directory, { browser: { enabled: true, host: "127.0.0.1", port: 0 } });
    const supervisor = makeSupervisor(directory);

    await supervisor.start(makeSession());

    const grant = await supervisor.createPairing(["read"]);

    expect(grant.code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
    expect(grant.capabilities).toEqual(["read"]);
    expect(grant.expiresAt).toBeGreaterThan(Date.now());
  });

  it("refuses to create a pairing code while the daemon is disconnected", async () => {
    const directory = await tempRuntimeDirectory();
    const supervisor = makeSupervisor(directory);

    await expect(supervisor.createPairing(["read"])).rejects.toMatchObject({
      code: "daemon_unavailable",
    });
  });

  it("reconnects after daemon loss and restores the registration", async () => {
    const directory = await tempRuntimeDirectory();
    const daemon = await startDaemon(directory);
    const session = makeSession();
    const supervisor = makeSupervisor(directory);

    await supervisor.start(session);
    await daemon.stop("restart");

    await waitFor(
      () => supervisor.status.state === "reconnecting",
      2_000,
      "supervisor reconnect state",
    );

    const restarted = await startDaemon(directory);
    await waitFor(
      () => supervisor.status.state === "connected" && restarted.status.sessionCount === 1,
      2_000,
      "supervisor re-registration",
    );

    expect(supervisor.status.daemon?.instanceId).toBe(restarted.instanceId);
    expect(restarted.status.connectionCount).toBe(1);
    expect(restarted.sessions[0]?.session.instanceId).toBe(session.instanceId);
    expect(restarted.sessions[0]?.session.generation).toBe(session.generation);

    const heartbeatBaseline = supervisor.status.heartbeatCount;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const heartbeatDelta = supervisor.status.heartbeatCount - heartbeatBaseline;
    expect(heartbeatDelta).toBeGreaterThan(0);
    expect(heartbeatDelta).toBeLessThanOrEqual(5);
  });

  it("registers the newest session state after reconnecting", async () => {
    const directory = await tempRuntimeDirectory();
    const daemon = await startDaemon(directory);
    const session = makeSession({ generation: 0 });
    const supervisor = makeSupervisor(directory);

    await supervisor.start(session);
    await daemon.stop("restart");

    await waitFor(
      () => supervisor.status.state === "reconnecting",
      2_000,
      "supervisor reconnect state",
    );

    const updated: SessionInfo = {
      ...session,
      generation: 1,
      name: "updated while disconnected",
      state: "running",
    };
    await supervisor.updateSession(updated);

    const restarted = await startDaemon(directory);
    await waitFor(
      () => supervisor.status.state === "connected" && restarted.status.sessionCount === 1,
      2_000,
      "updated session re-registration",
    );

    const record = restarted.sessions[0];
    expect(record?.session.generation).toBe(1);
    expect(record?.session.name).toBe("updated while disconnected");
    expect(record?.session.state).toBe("running");
  });

  it("reports an initial connection failure without starting a daemon", async () => {
    const directory = await tempRuntimeDirectory();
    const supervisor = makeSupervisor(directory);

    await expect(supervisor.start()).rejects.toMatchObject({ code: "connection_closed" });
    expect(supervisor.status.state).toBe("error");
  });

  it("reports a missing daemon entry point without leaving a partial connection", async () => {
    const directory = await tempRuntimeDirectory();
    const supervisor = makeSupervisor(directory, {
      autoStart: true,
      daemonEntryPoint: join(directory, "missing-daemon.js"),
      nodeExecutable: process.execPath,
    });

    await expect(supervisor.start()).rejects.toMatchObject({ code: "daemon_start_failed" });
    expect(supervisor.status.state).toBe("error");
  });

  it("reports a daemon that crashes during startup", async () => {
    const directory = await tempRuntimeDirectory();
    const supervisor = makeSupervisor(directory, {
      autoStart: true,
      daemonEntryPoint: failingDaemonEntry,
      nodeExecutable: process.execPath,
      startupTimeoutMs: 400,
    });

    await expect(supervisor.start()).rejects.toMatchObject({ code: "daemon_start_failed" });
    expect(supervisor.status.state).toBe("error");
  });

  it("does not retry after an incompatible server is detected", async () => {
    const directory = await tempRuntimeDirectory();
    const socketPath = join(directory, "daemon.sock");
    const server = createServer((socket) => {
      const decoder = new NdjsonDecoder();

      socket.on("data", (chunk) => {
        for (const message of decoder.push(chunk)) {
          if (
            typeof message === "object" &&
            message !== null &&
            "type" in message &&
            message.type === "handshake" &&
            "requestId" in message &&
            typeof message.requestId === "string"
          ) {
            socket.write(
              encodeNdjson({
                type: "handshake_response",
                requestId: message.requestId,
                timestamp: Date.now(),
                protocol: PROTOCOL_NAME,
                version: { major: 2, minor: 0 },
                role: "extension",
                connectionId: "fake-connection",
              }),
            );
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        resolve();
      });
    });

    cleanups.push(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });

    const supervisor = makeSupervisor(directory, { autoStart: true });

    await expect(supervisor.start()).rejects.toMatchObject({
      code: "unsupported_protocol_version",
    });
    expect(supervisor.status.state).toBe("incompatible");
  });

  it("requires automatic daemon startup to restart", async () => {
    const directory = await tempRuntimeDirectory();
    const supervisor = makeSupervisor(directory);

    await expect(supervisor.restart()).rejects.toMatchObject({ code: "daemon_start_failed" });
  });

  it("replaces a daemon it cannot talk to before connecting", async () => {
    const directory = await tempRuntimeDirectory();
    const stale = spawn(process.execPath, [idleDaemonEntry], {
      env: {
        ...process.env,
        STEERMATE_SOCKET_PATH: join(directory, "daemon.sock"),
        STEERMATE_LOCK_PATH: join(directory, "daemon.lock"),
      },
      stdio: "ignore",
    });

    cleanups.push(() => {
      stale.kill("SIGKILL");
    });

    await waitFor(
      () => existsSync(join(directory, "daemon.lock")),
      2_000,
      "incompatible daemon lock",
    );

    const supervisor = makeSupervisor(directory, {
      autoStart: true,
      daemonEntryPoint: fakeDaemonEntry,
      nodeExecutable: process.execPath,
      startupTimeoutMs: 3_000,
    });
    cleanups.push(killSupervisedDaemon(supervisor));

    await supervisor.restart();

    expect(supervisor.status.state).toBe("connected");
    expect(supervisor.status.daemon?.pid).not.toBe(stale.pid);
    expect(isPidAlive(stale.pid ?? 0)).toBe(false);
  });

  it("refuses to restart when the daemon lock is missing", async () => {
    const directory = await tempRuntimeDirectory();
    const supervisor = makeSupervisor(directory, {
      autoStart: true,
      daemonEntryPoint: fakeDaemonEntry,
      nodeExecutable: process.execPath,
      startupTimeoutMs: 3_000,
    });
    cleanups.push(killSupervisedDaemon(supervisor));

    await supervisor.start(makeSession());

    const pid = supervisor.status.daemon?.pid;
    expect(pid).toBeGreaterThan(0);

    await rm(join(directory, "daemon.lock"), { force: true });

    await expect(supervisor.restart()).rejects.toMatchObject({ code: "daemon_stop_failed" });
    expect(isPidAlive(pid ?? 0)).toBe(true);
  });

  it("restarts the running daemon and restores registration and sharing", async () => {
    const directory = await tempRuntimeDirectory();
    const activityPath = join(directory, "activity.log");
    const session = makeSession();

    process.env.FAKE_DAEMON_ACTIVITY_PATH = activityPath;
    cleanups.push(() => {
      delete process.env.FAKE_DAEMON_ACTIVITY_PATH;
    });

    const supervisor = makeSupervisor(directory, {
      autoStart: true,
      daemonEntryPoint: fakeDaemonEntry,
      nodeExecutable: process.execPath,
      startupTimeoutMs: 3_000,
    });
    cleanups.push(killSupervisedDaemon(supervisor));

    await supervisor.start(session);
    await supervisor.setSharing(true, true);

    const firstPid = supervisor.status.daemon?.pid;
    const firstInstanceId = supervisor.status.daemon?.instanceId;

    expect(firstPid).toBeGreaterThan(0);

    await supervisor.restart();

    expect(supervisor.status.state).toBe("connected");
    expect(supervisor.status.sharing).toEqual({ shared: true, control: true });
    expect(supervisor.status.daemon?.pid).not.toBe(firstPid);
    expect(supervisor.status.daemon?.instanceId).not.toBe(firstInstanceId);
    expect(isPidAlive(firstPid ?? 0)).toBe(false);

    const secondPid = supervisor.status.daemon?.pid;

    await waitFor(
      () => {
        const entries = activityEntries(activityPath).filter((entry) => entry.pid === secondPid);

        return (
          entries.some((entry) => entry.command === "extension.register") &&
          entries.some(
            (entry) =>
              entry.command === "extension.setSharing" &&
              (entry.payload as { shared?: boolean } | undefined)?.shared === true,
          )
        );
      },
      3_000,
      "restarted daemon registration",
    );
  });

  it("stops reconnect attempts and releases the connection", async () => {
    const directory = await tempRuntimeDirectory();
    const daemon = await startDaemon(directory);
    const supervisor = makeSupervisor(directory);

    await supervisor.start(makeSession());
    await daemon.stop("restart");

    await waitFor(
      () => supervisor.status.state === "reconnecting",
      2_000,
      "supervisor reconnect state",
    );

    await supervisor.stop();
    expect(supervisor.status.state).toBe("stopped");
    expect(supervisor.status.session).toBeUndefined();

    const restarted = await startDaemon(directory);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(restarted.status.connectionCount).toBe(0);
  });
});
