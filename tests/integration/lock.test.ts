import { chmod, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { acquireDaemonLock } from "@steermate/daemon/runtime";

import { runCleanups, type Cleanup } from "./helpers.js";

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

async function makeLockPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "steermate-lock-"));
  await chmod(directory, 0o700);
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "daemon.lock");
}

describe("daemon singleton lock", () => {
  it("acquires an exclusive lock with private permissions", async () => {
    const lockPath = await makeLockPath();
    const result = await acquireDaemonLock({ lockPath });

    expect(result.status).toBe("acquired");

    if (result.status !== "acquired") {
      return;
    }

    expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
    expect(await result.lock.verifyOwnership()).toBe(true);
    await result.lock.release();
    await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a live lock holder without removing the lock", async () => {
    const lockPath = await makeLockPath();
    const first = await acquireDaemonLock({ lockPath });

    if (first.status !== "acquired") {
      throw new Error("Expected to acquire the lock");
    }

    const before = await readFile(lockPath, "utf8");
    const second = await acquireDaemonLock({ lockPath });

    expect(second).toMatchObject({
      status: "held",
      holder: { pid: process.pid },
    });
    expect(await readFile(lockPath, "utf8")).toBe(before);

    await first.lock.release();
  });

  it("recovers a lock whose owner is dead", async () => {
    const lockPath = await makeLockPath();
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 999_999, startedAt: 1, nonce: "dead" })}\n`,
      { mode: 0o600 },
    );

    const result = await acquireDaemonLock({
      lockPath,
      isProcessAlive: () => false,
      now: () => 1_000,
    });

    expect(result.status).toBe("acquired");

    if (result.status === "acquired") {
      expect(result.lock.info.nonce).not.toBe("dead");
      await result.lock.release();
    }
  });

  it("does not remove a live holder reported by the liveness check", async () => {
    const lockPath = await makeLockPath();
    await writeFile(lockPath, `${JSON.stringify({ pid: 123, startedAt: 1, nonce: "live" })}\n`, {
      mode: 0o600,
    });

    const result = await acquireDaemonLock({
      lockPath,
      isProcessAlive: () => true,
    });

    expect(result).toMatchObject({ status: "held", holder: { pid: 123, nonce: "live" } });
    expect(await readFile(lockPath, "utf8")).toContain('"live"');
  });

  it("recovers an old malformed lock", async () => {
    const lockPath = await makeLockPath();
    await writeFile(lockPath, "not-json", { mode: 0o600 });
    await utimes(lockPath, new Date(0), new Date(0));

    const result = await acquireDaemonLock({
      lockPath,
      staleAfterMs: 1_000,
      now: () => Date.now(),
    });

    expect(result.status).toBe("acquired");

    if (result.status === "acquired") {
      await result.lock.release();
    }
  });

  it("does not remove a fresh malformed lock", async () => {
    const lockPath = await makeLockPath();
    await writeFile(lockPath, "not-json", { mode: 0o600 });

    const result = await acquireDaemonLock({
      lockPath,
      staleAfterMs: 30_000,
      now: () => Date.now(),
    });

    expect(result.status).toBe("held");
  });

  it("does not release a lock that was replaced by another owner", async () => {
    const lockPath = await makeLockPath();
    const result = await acquireDaemonLock({ lockPath });

    if (result.status !== "acquired") {
      throw new Error("Expected to acquire the lock");
    }

    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, startedAt: 2, nonce: "replacement" })}\n`,
      { mode: 0o600 },
    );
    await result.lock.release();

    expect(await readFile(lockPath, "utf8")).toContain('"replacement"');
    await unlink(lockPath);
  });
});
