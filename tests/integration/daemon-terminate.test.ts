import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { isPidAlive, readDaemonPid, stopDaemon } from "@steermate/extension";

import { createTempSocket, runCleanups, waitFor, type Cleanup } from "./helpers.js";

const idleDaemonEntry = fileURLToPath(new URL("./fixtures/idle-daemon.mjs", import.meta.url));

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

interface IdleDaemon {
  child: ChildProcess;
  pid: number;
  lockPath: string;
  socketPath: string;
  directory: string;
}

async function spawnIdleDaemon(env: Record<string, string> = {}): Promise<IdleDaemon> {
  const temp = await createTempSocket();
  const lockPath = join(temp.dir, "daemon.lock");
  const child = spawn(process.execPath, [idleDaemonEntry], {
    env: {
      ...process.env,
      STEERMATE_SOCKET_PATH: temp.socketPath,
      STEERMATE_LOCK_PATH: lockPath,
      ...env,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });

  cleanups.push(async () => {
    child.kill("SIGKILL");
    await rm(temp.dir, { recursive: true, force: true });
  });

  if (child.pid === undefined) {
    throw new Error("Idle daemon did not start");
  }

  await waitFor(() => existsSync(lockPath), 3_000, "idle daemon lock");

  return { child, pid: child.pid, lockPath, socketPath: temp.socketPath, directory: temp.dir };
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });

  if (child.pid === undefined) {
    throw new Error("Failed to spawn a short-lived process");
  }

  const pid = child.pid;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  return pid;
}

describe("daemon termination", () => {
  it("reads the pid recorded by the daemon lock", async () => {
    const daemon = await spawnIdleDaemon();

    await expect(readDaemonPid({ lockPath: daemon.lockPath })).resolves.toBe(daemon.pid);
  });

  it("stops a live daemon with SIGTERM", async () => {
    const daemon = await spawnIdleDaemon();

    await expect(stopDaemon({ pid: daemon.pid, lockPath: daemon.lockPath })).resolves.toBe(
      "stopped",
    );
    expect(isPidAlive(daemon.pid)).toBe(false);
  });

  it("returns absent when the lock file is missing", async () => {
    const temp = await createTempSocket();
    cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));

    await expect(
      stopDaemon({ pid: 9_999_999, lockPath: join(temp.dir, "daemon.lock") }),
    ).resolves.toBe("absent");
  });

  it("returns absent when the locked process is no longer alive", async () => {
    const temp = await createTempSocket();
    cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));

    const lockPath = join(temp.dir, "daemon.lock");
    const pid = await deadPid();
    await writeFile(lockPath, `${JSON.stringify({ pid, startedAt: 1, nonce: "dead" })}\n`);

    await expect(readDaemonPid({ lockPath })).resolves.toBeUndefined();
    await expect(stopDaemon({ pid, lockPath })).resolves.toBe("absent");
  });

  it("refuses to signal a pid that does not match the lock file", async () => {
    const first = await spawnIdleDaemon();
    const second = await spawnIdleDaemon();

    await expect(stopDaemon({ pid: second.pid, lockPath: first.lockPath })).rejects.toMatchObject({
      code: "daemon_unavailable",
    });

    expect(isPidAlive(first.pid)).toBe(true);
    expect(isPidAlive(second.pid)).toBe(true);
  });

  it("refuses to signal the current process", async () => {
    const temp = await createTempSocket();
    cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));

    const lockPath = join(temp.dir, "daemon.lock");
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, startedAt: 1, nonce: "x" })}\n`,
    );

    await expect(stopDaemon({ pid: process.pid, lockPath })).rejects.toMatchObject({
      code: "daemon_unavailable",
    });
  });

  it("ignores malformed or oversized lock files", async () => {
    const temp = await createTempSocket();
    cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));

    const lockPath = join(temp.dir, "daemon.lock");

    await writeFile(lockPath, "{not json");
    await expect(readDaemonPid({ lockPath })).resolves.toBeUndefined();

    await writeFile(lockPath, "x".repeat(5_000));
    await expect(readDaemonPid({ lockPath })).resolves.toBeUndefined();

    await writeFile(lockPath, `${JSON.stringify({ pid: "1", startedAt: 1 })}\n`);
    await expect(readDaemonPid({ lockPath })).resolves.toBeUndefined();

    await expect(stopDaemon({ pid: 9_999_999, lockPath })).resolves.toBe("absent");
  });

  it("reports daemon_stop_failed when the daemon ignores SIGTERM", async () => {
    const daemon = await spawnIdleDaemon({ IDLE_DAEMON_IGNORE_SIGTERM: "1" });

    await expect(
      stopDaemon({
        pid: daemon.pid,
        lockPath: daemon.lockPath,
        timeoutMs: 300,
        pollIntervalMs: 20,
      }),
    ).rejects.toMatchObject({ code: "daemon_stop_failed" });

    expect(isPidAlive(daemon.pid)).toBe(true);
  });
});
