import { lstat, unlink } from "node:fs/promises";
import { createConnection } from "node:net";

import { ProtocolError } from "@steermate/protocol";

export type DaemonSocketState = "live" | "stale" | "absent";

export interface ProbeSocketOptions {
  timeoutMs?: number;
}

export async function probeDaemonSocket(
  socketPath: string,
  options: ProbeSocketOptions = {},
): Promise<DaemonSocketState> {
  try {
    const stats = await lstat(socketPath);

    if (stats.isSymbolicLink()) {
      throw new ProtocolError(
        "runtime_directory_invalid",
        "Daemon socket path must not be a symbolic link",
      );
    }

    if (!stats.isSocket()) {
      throw new ProtocolError(
        "runtime_directory_invalid",
        "Daemon socket path exists but is not a Unix socket",
      );
    }
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "absent";
    }

    throw error;
  }

  return new Promise<DaemonSocketState>((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;

    const finish = (state: DaemonSocketState): void => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    };

    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    const timer = setTimeout(() => {
      fail(
        new ProtocolError(
          "daemon_unavailable",
          "Timed out while probing the existing daemon socket",
        ),
      );
    }, options.timeoutMs ?? 500);

    timer.unref();

    socket.once("connect", () => {
      finish("live");
    });

    socket.once("error", (error) => {
      if (isNodeError(error) && error.code === "ECONNREFUSED") {
        finish("stale");
        return;
      }

      if (isNodeError(error) && error.code === "ENOENT") {
        finish("absent");
        return;
      }

      fail(
        new ProtocolError("daemon_unavailable", "Failed to inspect the daemon socket", {
          cause: error,
        }),
      );
    });
  });
}

export async function removeStaleSocket(socketPath: string): Promise<boolean> {
  let first;

  try {
    first = await lstat(socketPath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }

    throw new ProtocolError("runtime_directory_invalid", "Failed to inspect the daemon socket", {
      cause: error,
    });
  }

  if (first.isSymbolicLink() || !first.isSocket()) {
    throw new ProtocolError(
      "runtime_directory_invalid",
      "Refusing to remove a path that is not a Steermate Unix socket",
    );
  }

  const second = await lstat(socketPath);

  if (second.ino !== first.ino || second.dev !== first.dev) {
    throw new ProtocolError(
      "daemon_unavailable",
      "Daemon socket changed while recovering a stale path",
    );
  }

  try {
    await unlink(socketPath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }

    throw new ProtocolError(
      "runtime_directory_invalid",
      "Failed to remove the stale daemon socket",
      {
        cause: error,
      },
    );
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
