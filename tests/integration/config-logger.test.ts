import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  Logger,
  loadBrowserConfig,
  loadDaemonConfig,
  resolveBrowserConfig,
  resolveDaemonConfig,
} from "@steermate/daemon";

import { runCleanups, type Cleanup } from "./helpers.js";

const cleanups: Cleanup[] = [];

afterEach(async () => {
  await runCleanups(cleanups);
});

describe("daemon configuration", () => {
  it("provides conservative defaults with idle shutdown disabled", () => {
    const config = resolveDaemonConfig();

    expect(config.logLevel).toBe("info");
    expect(config.heartbeatIntervalMs).toBe(DEFAULT_HEARTBEAT_INTERVAL_MS);
    expect(config.heartbeatTimeoutMs).toBe(DEFAULT_HEARTBEAT_TIMEOUT_MS);
    expect(config.idleShutdownTimeoutMs).toBeUndefined();
  });

  it("loads validated values from the environment", () => {
    const config = loadDaemonConfig({
      STEERMATE_RUNTIME_DIR: "/tmp/steermate-runtime",
      STEERMATE_LOG_LEVEL: "debug",
      STEERMATE_HEARTBEAT_INTERVAL_MS: "1000",
      STEERMATE_HEARTBEAT_TIMEOUT_MS: "5000",
      STEERMATE_HEARTBEAT_SWEEP_INTERVAL_MS: "100",
      STEERMATE_IDLE_SHUTDOWN_MS: "250",
      STEERMATE_STARTUP_TIMEOUT_MS: "2000",
      STEERMATE_SHUTDOWN_TIMEOUT_MS: "1000",
    });

    expect(config.runtimeDirectory).toBe("/tmp/steermate-runtime");
    expect(config.logLevel).toBe("debug");
    expect(config.heartbeatIntervalMs).toBe(1_000);
    expect(config.heartbeatTimeoutMs).toBe(5_000);
    expect(config.heartbeatSweepIntervalMs).toBe(100);
    expect(config.idleShutdownTimeoutMs).toBe(250);
    expect(config.startupTimeoutMs).toBe(2_000);
    expect(config.shutdownTimeoutMs).toBe(1_000);
  });

  it("treats zero idle timeout as disabled", () => {
    expect(resolveDaemonConfig({ idleShutdownTimeoutMs: 0 }).idleShutdownTimeoutMs).toBeUndefined();
  });

  it("provides secure browser defaults and validates remote binding", () => {
    const defaults = resolveBrowserConfig();
    expect(defaults.enabled).toBe(true);
    expect(defaults.host).toBe("127.0.0.1");
    expect(defaults.port).toBe(7420);
    expect(defaults.allowRemote).toBe(false);
    expect(defaults.secureCookies).toBe(false);

    expect(() => resolveBrowserConfig({ host: "0.0.0.0" })).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    expect(() => resolveBrowserConfig({ host: "0.0.0.0", allowRemote: true })).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    const remote = resolveBrowserConfig({
      host: "0.0.0.0",
      allowRemote: true,
      publicOrigin: "https://steermate.example",
    });
    expect(remote.secureCookies).toBe(true);
    expect(remote.publicOrigin).toBe("https://steermate.example");

    expect(loadBrowserConfig({ STEERMATE_HTTP_PORT: "0" }).port).toBe(0);
    expect(
      loadBrowserConfig({
        STEERMATE_HTTP_HOST: "0.0.0.0",
        STEERMATE_HTTP_ALLOW_REMOTE: "true",
        STEERMATE_PUBLIC_ORIGIN: "https://steermate.example",
      }).allowRemote,
    ).toBe(true);
  });

  it("rejects contradictory or unsafe configuration", () => {
    expect(() =>
      resolveDaemonConfig({
        heartbeatIntervalMs: 1_000,
        heartbeatTimeoutMs: 1_500,
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));

    expect(() => resolveDaemonConfig({ idleShutdownTimeoutMs: -1 })).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    expect(() => resolveDaemonConfig({ idleShutdownTimeoutMs: 1.5 })).toThrowError(
      expect.objectContaining({ code: "invalid_configuration" }),
    );

    expect(() =>
      loadDaemonConfig({ STEERMATE_HEARTBEAT_INTERVAL_MS: "not-a-number" }),
    ).toThrowError(expect.objectContaining({ code: "invalid_configuration" }));
  });
});

describe("structured logger", () => {
  it("filters by level and emits structured JSON", () => {
    const lines: string[] = [];
    const logger = new Logger({
      level: "info",
      sink: (line) => lines.push(line),
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });

    logger.debug("ignored");
    logger.info("started", { pid: 123 });
    logger.warn("warning");
    logger.error("failed", { code: "internal_error" });

    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      ts: "2026-01-01T00:00:00.000Z",
      level: "info",
      event: "started",
      pid: 123,
    });
    expect(JSON.parse(lines[2] ?? "{}")).toMatchObject({
      level: "error",
      event: "failed",
      code: "internal_error",
    });
  });

  it("writes bounded structured diagnostics to a private file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "steermate-log-"));
    await chmod(directory, 0o700);
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const logPath = join(directory, "daemon.log");
    const logger = new Logger({
      level: "debug",
      filePath: logPath,
      maxFileBytes: 1_024,
      sink: () => undefined,
    });

    for (let index = 0; index < 20; index += 1) {
      logger.info("test.event", { index, value: "x".repeat(40) });
    }

    const content = await readFile(logPath, "utf8");
    expect(content.trim().split("\n").length).toBeGreaterThan(0);
    expect((await stat(logPath)).size).toBeLessThanOrEqual(1_024 + 200);
    expect((await stat(logPath)).mode & 0o777).toBe(0o600);
  });
});
