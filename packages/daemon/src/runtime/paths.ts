import { existsSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { ProtocolError } from "@steermate/protocol";

export const DAEMON_SOCKET_NAME = "daemon.sock";
export const DAEMON_LOCK_NAME = "daemon.lock";
export const DAEMON_LOG_NAME = "daemon.log";

export type RuntimeSource = "explicit" | "xdg" | "fallback";

export interface RuntimePathOptions {
  runtimeDirectory?: string;
  socketPath?: string;
  lockPath?: string;
  logFile?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  uid?: number;
  tmpDir?: string;
}

export interface RuntimePaths {
  runtimeDirectory: string;
  socketPath: string;
  lockPath: string;
  logPath: string;
  baseDirectory: string;
  source: RuntimeSource;
  platform: NodeJS.Platform;
  uid: number;
}

export interface EnsureRuntimeOptions {
  uid?: number;
}

export function resolveRuntimePaths(options: RuntimePathOptions = {}): RuntimePaths {
  const platform = options.platform ?? process.platform;

  if (platform === "win32") {
    throw new ProtocolError(
      "runtime_directory_invalid",
      "Steermate daemon Unix sockets are not supported on Windows",
    );
  }

  const uid = options.uid ?? process.getuid?.();

  if (uid === undefined) {
    throw new ProtocolError(
      "runtime_directory_invalid",
      "Unable to determine the current operating-system user",
    );
  }

  const env = options.env ?? process.env;
  let runtimeDirectory: string;
  let baseDirectory: string;
  let source: RuntimeSource;

  if (options.runtimeDirectory !== undefined) {
    runtimeDirectory = requireAbsolute(options.runtimeDirectory, "runtimeDirectory");
    baseDirectory = dirname(runtimeDirectory);
    source = "explicit";
  } else if (options.socketPath !== undefined) {
    const socketPath = requireAbsolute(options.socketPath, "socketPath");
    runtimeDirectory = dirname(socketPath);
    baseDirectory = runtimeDirectory;
    source = "explicit";
  } else if (
    env.XDG_RUNTIME_DIR &&
    isAbsolute(env.XDG_RUNTIME_DIR) &&
    existsSync(env.XDG_RUNTIME_DIR)
  ) {
    baseDirectory = resolve(env.XDG_RUNTIME_DIR);
    runtimeDirectory = join(baseDirectory, "steermate");
    source = "xdg";
  } else {
    baseDirectory = resolve(options.tmpDir ?? tmpdir());
    runtimeDirectory = join(baseDirectory, `steermate-${uid}`);
    source = "fallback";
  }

  const socketPath =
    options.socketPath === undefined
      ? join(runtimeDirectory, DAEMON_SOCKET_NAME)
      : requireAbsolute(options.socketPath, "socketPath");
  const lockPath =
    options.lockPath === undefined
      ? join(runtimeDirectory, DAEMON_LOCK_NAME)
      : requireAbsolute(options.lockPath, "lockPath");
  const logPath =
    options.logFile === undefined
      ? join(runtimeDirectory, DAEMON_LOG_NAME)
      : requireAbsolute(options.logFile, "logFile");

  assertInside(runtimeDirectory, socketPath, "socketPath");
  assertInside(runtimeDirectory, lockPath, "lockPath");
  assertInside(runtimeDirectory, logPath, "logFile");

  return {
    runtimeDirectory,
    socketPath,
    lockPath,
    logPath,
    baseDirectory,
    source,
    platform,
    uid,
  };
}

export async function ensureRuntimeDirectory(
  paths: RuntimePaths,
  options: EnsureRuntimeOptions = {},
): Promise<RuntimePaths> {
  const expectedUid = options.uid ?? paths.uid;

  if (paths.source === "xdg") {
    await validateDirectory(paths.baseDirectory, expectedUid, "XDG_RUNTIME_DIR");
  }

  try {
    await mkdir(paths.runtimeDirectory, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ProtocolError(
      "runtime_directory_invalid",
      "Failed to create the Steermate runtime directory",
      {
        cause: error,
      },
    );
  }

  await validateDirectory(paths.runtimeDirectory, expectedUid, "Steermate runtime directory");

  return paths;
}

export async function validateDirectory(
  directory: string,
  expectedUid: number,
  label: string,
): Promise<void> {
  let stats;

  try {
    stats = await lstat(directory);
  } catch (error) {
    throw new ProtocolError(
      "runtime_directory_invalid",
      `${label} does not exist or cannot be inspected`,
      {
        cause: error,
      },
    );
  }

  if (stats.isSymbolicLink()) {
    throw new ProtocolError("runtime_directory_invalid", `${label} must not be a symbolic link`);
  }

  if (!stats.isDirectory()) {
    throw new ProtocolError("runtime_directory_invalid", `${label} is not a directory`);
  }

  if (stats.uid !== expectedUid) {
    throw new ProtocolError(
      "runtime_directory_invalid",
      `${label} is not owned by the current operating-system user`,
    );
  }

  if ((stats.mode & 0o077) !== 0) {
    throw new ProtocolError(
      "runtime_directory_invalid",
      `${label} permissions must not allow group or other access`,
    );
  }
}

function requireAbsolute(value: string, name: string): string {
  if (!isAbsolute(value)) {
    throw new ProtocolError("invalid_configuration", `${name} must be an absolute path`);
  }

  return resolve(value);
}

function assertInside(parent: string, child: string, name: string): void {
  const path = relative(parent, child);

  if (path === "" || path.startsWith("..") || isAbsolute(path)) {
    throw new ProtocolError(
      "invalid_configuration",
      `${name} must be inside the runtime directory`,
    );
  }
}
