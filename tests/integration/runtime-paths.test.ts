import { chmod, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ensureRuntimeDirectory,
  resolveRuntimePaths,
  type RuntimePaths,
} from "@steermate/daemon/runtime";

import { runCleanups, type Cleanup } from "./helpers.js";

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

async function makeDirectory(mode = 0o700): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "steermate-runtime-"));
  await chmod(directory, mode);
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function directoryUid(directory: string): Promise<number> {
  return (await stat(directory)).uid;
}

function pathsFor(directory: string, source: RuntimePaths["source"], uid: number): RuntimePaths {
  return {
    runtimeDirectory: directory,
    socketPath: join(directory, "daemon.sock"),
    lockPath: join(directory, "daemon.lock"),
    logPath: join(directory, "daemon.log"),
    baseDirectory: directory,
    source,
    platform: "linux",
    uid,
  };
}

describe("runtime path resolution", () => {
  it("uses XDG_RUNTIME_DIR and creates a private Steermate directory", async () => {
    const base = await makeDirectory();
    const uid = await directoryUid(base);
    const paths = resolveRuntimePaths({
      env: { XDG_RUNTIME_DIR: base },
      platform: "linux",
      uid,
    });

    expect(paths.source).toBe("xdg");
    expect(paths.baseDirectory).toBe(base);
    expect(paths.runtimeDirectory).toBe(join(base, "steermate"));
    expect(paths.socketPath).toBe(join(base, "steermate", "daemon.sock"));

    await ensureRuntimeDirectory(paths);
    expect((await stat(paths.runtimeDirectory)).mode & 0o777).toBe(0o700);
  });

  it("falls back to a user-specific temporary directory when XDG_RUNTIME_DIR is missing", async () => {
    const base = await makeDirectory();
    const uid = await directoryUid(base);
    const paths = resolveRuntimePaths({
      env: {},
      platform: "linux",
      uid,
      tmpDir: base,
    });

    expect(paths.source).toBe("fallback");
    expect(paths.runtimeDirectory).toBe(join(base, `steermate-${uid}`));

    await ensureRuntimeDirectory(paths);
    expect((await stat(paths.runtimeDirectory)).mode & 0o777).toBe(0o700);
  });

  it("falls back when XDG_RUNTIME_DIR does not exist", async () => {
    const base = await makeDirectory();
    const uid = await directoryUid(base);
    const paths = resolveRuntimePaths({
      env: { XDG_RUNTIME_DIR: join(base, "missing-xdg") },
      platform: "linux",
      uid,
      tmpDir: base,
    });

    expect(paths.source).toBe("fallback");
  });

  it("ignores a relative XDG_RUNTIME_DIR", async () => {
    const base = await makeDirectory();
    const uid = await directoryUid(base);
    const paths = resolveRuntimePaths({
      env: { XDG_RUNTIME_DIR: "relative/runtime" },
      platform: "linux",
      uid,
      tmpDir: base,
    });

    expect(paths.source).toBe("fallback");
  });

  it("accepts an explicit runtime directory", async () => {
    const base = await makeDirectory();
    const runtimeDirectory = join(base, "custom");
    const paths = resolveRuntimePaths({
      runtimeDirectory,
      platform: "linux",
      uid: await directoryUid(base),
    });

    expect(paths.source).toBe("explicit");
    expect(paths.socketPath).toBe(join(runtimeDirectory, "daemon.sock"));

    await ensureRuntimeDirectory(paths);
    expect((await stat(runtimeDirectory)).mode & 0o777).toBe(0o700);
  });

  it("rejects unsafe directory permissions", async () => {
    const base = await makeDirectory(0o755);
    const paths = pathsFor(base, "explicit", await directoryUid(base));

    await expect(ensureRuntimeDirectory(paths)).rejects.toMatchObject({
      code: "runtime_directory_invalid",
    });
  });

  it("rejects an unexpected directory owner", async () => {
    const base = await makeDirectory();
    const uid = await directoryUid(base);
    const paths = pathsFor(base, "explicit", uid);

    await expect(ensureRuntimeDirectory(paths, { uid: uid + 1 })).rejects.toMatchObject({
      code: "runtime_directory_invalid",
    });
  });

  it("rejects symbolic-link runtime directories", async () => {
    const base = await makeDirectory();
    const target = await makeDirectory();
    const link = join(base, "linked-runtime");
    await symlink(target, link);

    await expect(
      ensureRuntimeDirectory(pathsFor(link, "explicit", await directoryUid(base))),
    ).rejects.toMatchObject({ code: "runtime_directory_invalid" });
  });

  it("rejects an unsafe XDG_RUNTIME_DIR", async () => {
    const base = await makeDirectory(0o755);
    const uid = await directoryUid(base);
    const paths = resolveRuntimePaths({
      env: { XDG_RUNTIME_DIR: base },
      platform: "linux",
      uid,
    });

    await expect(ensureRuntimeDirectory(paths)).rejects.toMatchObject({
      code: "runtime_directory_invalid",
    });
  });

  it("requires socket, lock, and log paths inside the runtime directory", () => {
    const base = "/tmp/steermate-runtime-parent";

    expect(() =>
      resolveRuntimePaths({
        runtimeDirectory: base,
        socketPath: "/tmp/other/daemon.sock",
        platform: "linux",
        uid: 1000,
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));
  });

  it("rejects Windows because daemon IPC uses Unix sockets", () => {
    expect(() => resolveRuntimePaths({ platform: "win32", uid: 1000 })).toThrowError(
      expect.objectContaining({ code: "runtime_directory_invalid" }),
    );
  });

  it("creates nested explicit runtime directories with private permissions", async () => {
    const base = await makeDirectory();
    const runtimeDirectory = join(base, "nested", "runtime");
    const paths = resolveRuntimePaths({
      runtimeDirectory,
      platform: "linux",
      uid: await directoryUid(base),
    });

    await ensureRuntimeDirectory(paths);
    expect((await stat(runtimeDirectory)).mode & 0o777).toBe(0o700);
  });

  it("does not modify an existing directory that it does not own", async () => {
    const base = await makeDirectory();
    const before = await stat(base);

    await expect(
      ensureRuntimeDirectory(pathsFor(base, "explicit", before.uid), { uid: before.uid + 1 }),
    ).rejects.toMatchObject({ code: "runtime_directory_invalid" });

    expect((await stat(base)).mode).toBe(before.mode);
  });
});
