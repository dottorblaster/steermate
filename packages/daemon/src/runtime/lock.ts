import { randomUUID } from "node:crypto";
import { open, readFile, stat, unlink } from "node:fs/promises";

import { ProtocolError } from "@steermate/protocol";

export interface LockInfo {
  pid: number;
  startedAt: number;
  nonce: string;
}

export type AcquireLockResult =
  | { status: "acquired"; lock: DaemonLock }
  | { status: "held"; holder?: LockInfo }
  | { status: "unavailable"; reason: string };

export interface AcquireLockOptions {
  lockPath: string;
  pid?: number;
  now?: () => number;
  isProcessAlive?: (pid: number) => boolean;
  staleAfterMs?: number;
}

const MAX_LOCK_FILE_BYTES = 4_096;
const DEFAULT_STALE_AFTER_MS = 30_000;

export class DaemonLock {
  readonly info: LockInfo;

  private readonly lockPath: string;

  constructor(lockPath: string, info: LockInfo) {
    this.lockPath = lockPath;
    this.info = info;
  }

  async verifyOwnership(): Promise<boolean> {
    const content = await readLockFile(this.lockPath);

    if (content === undefined) {
      return false;
    }

    const info = parseLockInfo(content);
    return info?.nonce === this.info.nonce && info.pid === this.info.pid;
  }

  async release(): Promise<void> {
    if (!(await this.verifyOwnership())) {
      return;
    }

    try {
      await unlink(this.lockPath);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw new ProtocolError("internal_error", "Failed to release the daemon lock", {
          cause: error,
        });
      }
    }
  }
}

export async function acquireDaemonLock(options: AcquireLockOptions): Promise<AcquireLockResult> {
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const info: LockInfo = { pid, startedAt: now(), nonce: randomUUID() };
  const content = `${JSON.stringify(info)}\n`;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    let handle;

    try {
      handle = await open(options.lockPath, "wx", 0o600);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") {
        return {
          status: "unavailable",
          reason: "Unable to create the daemon lock",
        };
      }

      const existingContent = await readLockFile(options.lockPath);

      if (existingContent === undefined) {
        continue;
      }

      const holder = parseLockInfo(existingContent);

      if (holder && isProcessAlive(holder.pid)) {
        return { status: "held", holder };
      }

      if (holder || (await isMalformedLockStale(options.lockPath, staleAfterMs, now))) {
        if (await removeLockIfUnchanged(options.lockPath, existingContent)) {
          continue;
        }

        return { status: "unavailable", reason: "Daemon lock changed during stale recovery" };
      }

      return { status: "held", holder: undefined };
    }

    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    return { status: "acquired", lock: new DaemonLock(options.lockPath, info) };
  }

  return { status: "unavailable", reason: "Unable to acquire the daemon lock" };
}

async function readLockFile(lockPath: string): Promise<string | undefined> {
  try {
    const content = await readFile(lockPath, "utf8");

    if (Buffer.byteLength(content, "utf8") > MAX_LOCK_FILE_BYTES) {
      return "";
    }

    return content;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }

    throw new ProtocolError("internal_error", "Failed to read the daemon lock", { cause: error });
  }
}

function parseLockInfo(content: string): LockInfo | undefined {
  try {
    const value: unknown = JSON.parse(content);

    if (
      typeof value === "object" &&
      value !== null &&
      "pid" in value &&
      "startedAt" in value &&
      "nonce" in value &&
      typeof value.pid === "number" &&
      Number.isInteger(value.pid) &&
      value.pid > 0 &&
      typeof value.startedAt === "number" &&
      Number.isFinite(value.startedAt) &&
      typeof value.nonce === "string" &&
      value.nonce.length > 0
    ) {
      return { pid: value.pid, startedAt: value.startedAt, nonce: value.nonce };
    }
  } catch {
    return undefined;
  }

  return undefined;
}

async function isMalformedLockStale(
  lockPath: string,
  staleAfterMs: number,
  now: () => number,
): Promise<boolean> {
  try {
    const stats = await stat(lockPath);
    return now() - stats.mtimeMs > staleAfterMs;
  } catch {
    return false;
  }
}

async function removeLockIfUnchanged(lockPath: string, expectedContent: string): Promise<boolean> {
  const currentContent = await readLockFile(lockPath);

  if (currentContent === undefined) {
    return true;
  }

  if (currentContent !== expectedContent) {
    return false;
  }

  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "ENOENT";
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "EPERM";
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
