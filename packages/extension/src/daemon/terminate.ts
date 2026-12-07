import { readFile } from "node:fs/promises";

import { ProtocolError } from "@steermate/protocol";

export const DEFAULT_DAEMON_STOP_TIMEOUT_MS = 5_000;
export const DEFAULT_DAEMON_STOP_POLL_INTERVAL_MS = 25;

const MAX_LOCK_FILE_BYTES = 4_096;

export type StopDaemonResult = "stopped" | "absent";

export interface ReadDaemonPidOptions {
  lockPath: string;
  isProcessAlive?: (pid: number) => boolean;
}

export interface StopDaemonOptions {
  pid: number;
  lockPath: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isProcessAlive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

/**
 * Reads the pid recorded by the daemon lock file. Returns `undefined` when the lock is
 * missing, unreadable, malformed, or refers to a process that is no longer alive.
 */
export async function readDaemonPid(options: ReadDaemonPidOptions): Promise<number | undefined> {
  const isProcessAlive = options.isProcessAlive ?? isPidAlive;
  const pid = await readLockPid(options.lockPath);

  if (pid === undefined || !isProcessAlive(pid)) {
    return undefined;
  }

  return pid;
}

/**
 * Stops the daemon process identified by its lock file. The pid must match the lock file
 * entry and the process must still be alive, so a reused pid is never signalled.
 */
export async function stopDaemon(options: StopDaemonOptions): Promise<StopDaemonResult> {
  if (!Number.isInteger(options.pid) || options.pid <= 0) {
    throw new ProtocolError("daemon_unavailable", "Invalid Steermate daemon pid");
  }

  if (options.pid === process.pid) {
    throw new ProtocolError("daemon_unavailable", "Refusing to stop the current process");
  }

  const isProcessAlive = options.isProcessAlive ?? isPidAlive;
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = options.timeoutMs ?? DEFAULT_DAEMON_STOP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_DAEMON_STOP_POLL_INTERVAL_MS;

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive integer");
  }

  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError("pollIntervalMs must be a positive integer");
  }

  const lockPid = await readLockPid(options.lockPath);

  if (lockPid === undefined) {
    return "absent";
  }

  if (lockPid !== options.pid) {
    throw new ProtocolError(
      "daemon_unavailable",
      "The Steermate daemon lock does not match the process to stop",
    );
  }

  if (!isProcessAlive(options.pid)) {
    return "absent";
  }

  try {
    kill(options.pid, "SIGTERM");
  } catch (error) {
    throw new ProtocolError("daemon_stop_failed", "Failed to signal the Steermate daemon", {
      cause: error,
    });
  }

  const deadline = now() + timeoutMs;

  while (now() < deadline) {
    if (!isProcessAlive(options.pid)) {
      return "stopped";
    }

    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
  }

  throw new ProtocolError(
    "daemon_stop_failed",
    `The Steermate daemon did not stop within ${timeoutMs}ms`,
  );
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // The pid exists but belongs to another user.
    return isNodeError(error) && error.code === "EPERM";
  }
}

async function readLockPid(lockPath: string): Promise<number | undefined> {
  let content: string;

  try {
    content = await readFile(lockPath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }

    throw new ProtocolError("daemon_unavailable", "Failed to read the Steermate daemon lock", {
      cause: error,
    });
  }

  if (Buffer.byteLength(content, "utf8") > MAX_LOCK_FILE_BYTES) {
    return undefined;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }

  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }

  const pid: unknown = (parsed as { pid?: unknown }).pid;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
