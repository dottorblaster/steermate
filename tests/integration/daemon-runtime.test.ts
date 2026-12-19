import { rm, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  Logger,
  SteermateDaemon,
  resolveDaemonConfig,
  type DaemonConfigOverrides,
} from "@steermate/daemon";
import { IpcClient } from "@steermate/extension";
import { DaemonInfoSchema, SessionIdSchema, type SessionInfo } from "@steermate/protocol";

import {
  RawClient,
  createTempSocket,
  identityOf,
  makeHandshake,
  makeSession,
  runCleanups,
  waitFor,
  withTimeout,
  type Cleanup,
} from "./helpers.js";

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

const silentLogger = new Logger({ level: "error", sink: () => undefined });

function daemonConfig(runtimeDirectory: string, overrides: DaemonConfigOverrides = {}) {
  return resolveDaemonConfig({
    runtimeDirectory,
    startupTimeoutMs: 1_000,
    shutdownTimeoutMs: 500,
    heartbeatIntervalMs: 50,
    heartbeatTimeoutMs: 150,
    heartbeatSweepIntervalMs: 30,
    browser: { enabled: false },
    ...overrides,
  });
}

async function startDaemon(
  configOverrides: DaemonConfigOverrides = {},
): Promise<{ daemon: SteermateDaemon; directory: string }> {
  const temp = await createTempSocket();
  const daemon = new SteermateDaemon({
    config: daemonConfig(temp.dir, configOverrides),
    logger: silentLogger,
  });

  cleanups.push(async () => {
    await daemon.stop("test-cleanup");
    await rm(temp.dir, { recursive: true, force: true });
  });

  await daemon.start();
  return { daemon, directory: temp.dir };
}

async function connectClient(daemon: SteermateDaemon): Promise<IpcClient> {
  const paths = daemon.paths;

  if (!paths) {
    throw new Error("Expected daemon paths");
  }

  const client = new IpcClient({
    socketPath: paths.socketPath,
    onProtocolError: () => undefined,
  });

  cleanups.push(() => client.close());
  await client.connect();
  return client;
}

async function register(client: IpcClient, session: SessionInfo): Promise<void> {
  await client.request({
    type: "extension.register",
    payload: { session },
  });
}

describe("daemon runtime", () => {
  it("starts one daemon, writes secure artifacts, and rejects a second instance", async () => {
    const { daemon, directory } = await startDaemon();
    const paths = daemon.paths;

    if (!paths) {
      throw new Error("Expected daemon paths");
    }

    expect(daemon.status.state).toBe("running");
    expect((await stat(paths.socketPath)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.lockPath)).mode & 0o777).toBe(0o600);

    const second = new SteermateDaemon({
      config: daemonConfig(directory),
      logger: silentLogger,
    });

    await expect(second.start()).rejects.toMatchObject({ code: "daemon_already_running" });
    await second.stop("second");

    await daemon.stop("test");
    await expect(stat(paths.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(daemon.start()).rejects.toMatchObject({ code: "daemon_already_running" });
  });

  it("recovers a stale socket and releases locks on failed startup", async () => {
    const temp = await createTempSocket();
    cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));

    const staleServer = createServer();
    await new Promise<void>((resolve, reject) => {
      staleServer.once("error", reject);
      staleServer.listen(temp.socketPath, () => resolve());
    });
    await new Promise<void>((resolve) => {
      staleServer.close(() => resolve());
    });

    const daemon = new SteermateDaemon({
      config: daemonConfig(temp.dir),
      logger: silentLogger,
    });
    cleanups.push(() => daemon.stop("test-cleanup"));
    await daemon.start();
    expect(daemon.status.state).toBe("running");
    await daemon.stop("stale-socket-test");

    const liveServer = createServer();
    await new Promise<void>((resolve, reject) => {
      liveServer.once("error", reject);
      liveServer.listen(temp.socketPath, () => resolve());
    });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => {
        liveServer.close(() => resolve());
      });
    });

    const blocked = new SteermateDaemon({
      config: daemonConfig(temp.dir),
      logger: silentLogger,
    });
    await expect(blocked.start()).rejects.toMatchObject({ code: "daemon_already_running" });
    await expect(stat(`${temp.dir}/daemon.lock`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a daemon start while another daemon is shutting down", async () => {
    const { daemon, directory } = await startDaemon();
    const paths = daemon.paths;

    if (!paths) {
      throw new Error("Expected daemon paths");
    }

    const holder = createConnection({ path: paths.socketPath, allowHalfOpen: true });
    holder.on("error", () => undefined);
    cleanups.push(() => {
      holder.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      holder.once("connect", () => resolve());
      holder.once("error", reject);
    });

    const stopping = daemon.stop("restart");
    expect(daemon.status.state).toBe("stopping");

    const contender = new SteermateDaemon({
      config: daemonConfig(directory),
      logger: silentLogger,
    });
    await expect(contender.start()).rejects.toMatchObject({ code: "daemon_already_running" });

    holder.destroy();
    await stopping;

    const replacement = new SteermateDaemon({
      config: daemonConfig(directory),
      logger: silentLogger,
    });
    cleanups.push(() => replacement.stop("test-cleanup"));
    await replacement.start();
    expect(replacement.status.state).toBe("running");
  });

  it("registers sessions, reports daemon identity, and handles unregister and heartbeat", async () => {
    const { daemon } = await startDaemon();
    const client = await connectClient(daemon);
    const session = makeSession();

    const daemonInfo = await client.request({ type: "daemon.info", payload: {} });
    expect(daemonInfo.daemon.instanceId).toBe(daemon.instanceId);
    expect(daemonInfo.daemon.pid).toBe(process.pid);
    expect(daemonInfo.daemon.browser).toBeUndefined();

    await register(client, session);
    expect(daemon.status.sessionCount).toBe(1);

    const heartbeat = await client.request({
      type: "extension.heartbeat",
      payload: { target: identityOf(session), observedAt: Date.now() },
    });
    expect(heartbeat.receivedAt).toBeGreaterThan(0);
    expect(daemon.sessions[0]?.heartbeatCount).toBe(1);

    await client.request({
      type: "extension.unregister",
      payload: { target: identityOf(session) },
    });
    expect(daemon.status.sessionCount).toBe(0);
  });

  it("reports the browser binding in daemon info", async () => {
    const { daemon } = await startDaemon({
      browser: {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
        publicOrigin: "http://steermate.example:7420",
      },
    });
    const client = await connectClient(daemon);
    const port = daemon.status.browser?.port;

    expect(port).toBeGreaterThan(0);

    const daemonInfo = await client.request({ type: "daemon.info", payload: {} });
    expect(daemonInfo.daemon.browser).toEqual({
      host: "127.0.0.1",
      port,
      publicOrigin: "http://steermate.example:7420",
    });
  });

  it("rejects heartbeat and unregister commands for missing registrations", async () => {
    const { daemon } = await startDaemon();
    const client = await connectClient(daemon);
    const session = makeSession();

    await expect(
      client.request({
        type: "extension.heartbeat",
        payload: { target: identityOf(session), observedAt: Date.now() },
      }),
    ).rejects.toMatchObject({ code: "registration_not_found" });

    await expect(
      client.request({
        type: "extension.unregister",
        payload: { target: identityOf(session) },
      }),
    ).rejects.toMatchObject({ code: "registration_not_found" });
  });

  it("cleans registrations on disconnect and allows re-registration", async () => {
    const { daemon } = await startDaemon();
    const session = makeSession();
    const firstClient = await connectClient(daemon);
    await register(firstClient, session);

    await firstClient.close();
    await waitFor(() => daemon.status.sessionCount === 0, 2_000, "disconnect cleanup");

    const secondClient = await connectClient(daemon);
    await register(secondClient, session);
    expect(daemon.status.sessionCount).toBe(1);
  });

  it("rejects registration of another connection's instance", async () => {
    const { daemon } = await startDaemon();
    const session = makeSession();
    const firstClient = await connectClient(daemon);
    const secondClient = await connectClient(daemon);
    await register(firstClient, session);

    await expect(register(secondClient, session)).rejects.toMatchObject({
      code: "registration_owner_mismatch",
    });
  });

  it("allows multiple instances to share one persistent session id", async () => {
    const { daemon } = await startDaemon();
    const sessionId = SessionIdSchema.parse("shared-session");
    const sessionA = makeSession({ sessionId });
    const sessionB = makeSession({ sessionId });
    const clientA = await connectClient(daemon);
    const clientB = await connectClient(daemon);

    await register(clientA, sessionA);
    await register(clientB, sessionB);

    expect(daemon.status.sessionCount).toBe(2);
  });

  it("enforces generation and session binding through the command handler", async () => {
    const { daemon } = await startDaemon();
    const client = await connectClient(daemon);
    const session = makeSession({ generation: 1 });
    await register(client, session);

    await register(client, { ...session, generation: 2, state: "running" } as SessionInfo);

    await expect(register(client, session)).rejects.toMatchObject({
      code: "stale_session_generation",
    });

    await expect(
      register(client, {
        ...session,
        sessionId: SessionIdSchema.parse("different-session"),
        generation: 2,
      } as SessionInfo),
    ).rejects.toMatchObject({ code: "registration_conflict" });
  });

  it("expires registrations that stop sending heartbeats and disconnects the client", async () => {
    const { daemon } = await startDaemon();
    const client = await connectClient(daemon);
    await register(client, makeSession());

    expect(daemon.status.sessionCount).toBe(1);

    await waitFor(() => daemon.status.sessionCount === 0, 2_000, "heartbeat expiry");
    await waitFor(() => daemon.status.connectionCount === 0, 2_000, "stale connection closure");
    expect(client.isConnected).toBe(false);
  });

  it("shuts down after the configured idle timeout", async () => {
    const { daemon } = await startDaemon({ idleShutdownTimeoutMs: 100 });

    const reason = await withTimeout(daemon.waitForStop(), 2_000, "idle shutdown");

    expect(reason).toBe("idle");
    expect(daemon.status.state).toBe("stopped");
    expect(daemon.status.sessionCount).toBe(0);
  });

  it("cancels idle shutdown while a client is connected", async () => {
    const { daemon } = await startDaemon({ idleShutdownTimeoutMs: 100 });
    const client = await connectClient(daemon);

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(daemon.status.state).toBe("running");

    await client.close();
    const reason = await withTimeout(daemon.waitForStop(), 2_000, "idle shutdown after disconnect");
    expect(reason).toBe("idle");
  });

  it("rejects routed commands for unshared sessions", async () => {
    const { daemon } = await startDaemon();
    const client = await connectClient(daemon);
    const session = makeSession();
    await register(client, session);

    await expect(
      daemon.routeCommand({
        type: "session.snapshot",
        payload: { target: identityOf(session) },
      }),
    ).rejects.toMatchObject({ code: "sharing_disabled" });
  });

  it("only sends packageVersion to clients that negotiated a new enough protocol", async () => {
    const { daemon } = await startDaemon();
    const paths = daemon.paths;

    if (!paths) {
      throw new Error("Expected daemon paths");
    }

    async function daemonInfoFor(version: { major: number; minor: number }) {
      const client = await RawClient.connect(paths!.socketPath);
      cleanups.push(() => client.close());
      client.send(makeHandshake({ version }));
      expect(await client.nextMessage()).toMatchObject({ type: "handshake_response" });
      client.send({
        type: "request",
        requestId: `daemon-info-${version.minor}`,
        timestamp: Date.now(),
        command: { type: "daemon.info", payload: {} },
      });
      const response = (await client.nextMessage()) as {
        ok: boolean;
        result: { daemon: Record<string, unknown> };
      };
      expect(response.ok).toBe(true);
      return response.result.daemon;
    }

    const oldSchema = DaemonInfoSchema.omit({ packageVersion: true });
    const oldInfo = await daemonInfoFor({ major: 1, minor: 5 });
    expect(oldInfo).not.toHaveProperty("packageVersion");
    expect(oldInfo.protocolVersion).toEqual({ major: 1, minor: 6 });
    expect(() => oldSchema.parse(oldInfo)).not.toThrow();

    const newInfo = await daemonInfoFor({ major: 1, minor: 6 });
    expect(newInfo.packageVersion).toBe("0.0.0");
    expect(() => oldSchema.parse(newInfo)).toThrow();
  });

  it("rejects commands that are not available over extension IPC", async () => {
    const { daemon } = await startDaemon();
    const client = await connectClient(daemon);

    await expect(
      client.request({
        type: "extension.snapshot",
        payload: { target: identityOf(makeSession()) },
      }),
    ).rejects.toMatchObject({ code: "command_not_available" });

    await expect(client.request({ type: "sessions.list", payload: {} })).rejects.toMatchObject({
      code: "command_not_available",
    });
  });
});
