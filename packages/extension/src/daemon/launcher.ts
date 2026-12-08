import { accessSync, constants, existsSync, statSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { basename, delimiter, join, resolve } from "node:path";

import { ProtocolError } from "@steermate/protocol";
import { resolveDaemonEntryPath, type RuntimePaths } from "@steermate/daemon/runtime";

export interface NodeExecutableOptions {
  nodeExecutable?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface LaunchDaemonOptions {
  paths: RuntimePaths;
  nodeExecutable?: string;
  daemonEntryPoint?: string;
  env?: NodeJS.ProcessEnv;
  logLevel?: string;
  startupTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  idleShutdownTimeoutMs?: number;
}

export interface LaunchedDaemon {
  child: ChildProcess;
  pid: number | undefined;
  nodeExecutable: string;
  entryPoint: string;
  logPath: string;
}

export function resolveNodeExecutable(options: NodeExecutableOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (platform === "win32") {
    throw new ProtocolError(
      "daemon_start_failed",
      "Automatic daemon startup is not supported on Windows",
    );
  }

  if (options.nodeExecutable) {
    const executable = resolve(options.nodeExecutable);

    if (!isExecutableFile(executable)) {
      throw new ProtocolError(
        "daemon_start_failed",
        "The configured Node.js executable is missing or not executable",
      );
    }

    return executable;
  }

  if (env.STEERMATE_NODE_EXECUTABLE) {
    const executable = resolve(env.STEERMATE_NODE_EXECUTABLE);

    if (!isExecutableFile(executable)) {
      throw new ProtocolError(
        "daemon_start_failed",
        "STEERMATE_NODE_EXECUTABLE is missing or not executable",
      );
    }

    return executable;
  }

  if (isNodeExecutablePath(process.execPath)) {
    return process.execPath;
  }

  const pathEntries = (env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0);

  for (const name of ["node", "nodejs"]) {
    for (const directory of pathEntries) {
      const candidate = resolve(join(directory, name));

      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  throw new ProtocolError(
    "daemon_start_failed",
    "Unable to locate a Node.js 22.19+ executable for the Steermate daemon. Install Node.js or set STEERMATE_NODE_EXECUTABLE to its absolute path.",
  );
}

export function launchDaemon(options: LaunchDaemonOptions): LaunchedDaemon {
  const nodeExecutable = resolveNodeExecutable({
    nodeExecutable: options.nodeExecutable,
    env: options.env,
  });
  const entryPoint = resolve(options.daemonEntryPoint ?? resolveDaemonEntryPath());

  if (!existsSync(entryPoint) || !statSync(entryPoint).isFile()) {
    throw new ProtocolError(
      "daemon_start_failed",
      "The Steermate daemon entry point is missing from the installed package",
    );
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    STEERMATE_RUNTIME_DIR: options.paths.runtimeDirectory,
    STEERMATE_SOCKET_PATH: options.paths.socketPath,
    STEERMATE_LOCK_PATH: options.paths.lockPath,
    STEERMATE_LOG_FILE: options.paths.logPath,
    STEERMATE_LOG_LEVEL: options.logLevel ?? "info",
  };

  setNumber(env, "STEERMATE_STARTUP_TIMEOUT_MS", options.startupTimeoutMs);
  setNumber(env, "STEERMATE_HEARTBEAT_INTERVAL_MS", options.heartbeatIntervalMs);
  setNumber(env, "STEERMATE_HEARTBEAT_TIMEOUT_MS", options.heartbeatTimeoutMs);
  setNumber(
    env,
    "STEERMATE_HEARTBEAT_SWEEP_INTERVAL_MS",
    options.heartbeatTimeoutMs === undefined
      ? undefined
      : Math.max(1, Math.min(1_000, options.heartbeatTimeoutMs)),
  );
  setNumber(env, "STEERMATE_IDLE_SHUTDOWN_MS", options.idleShutdownTimeoutMs);

  try {
    const child = spawn(nodeExecutable, [entryPoint], {
      detached: true,
      shell: false,
      stdio: "ignore",
      cwd: options.paths.runtimeDirectory,
      env,
    });

    child.unref();

    return {
      child,
      pid: child.pid,
      nodeExecutable,
      entryPoint,
      logPath: options.paths.logPath,
    };
  } catch (error) {
    throw new ProtocolError("daemon_start_failed", "Failed to spawn the Steermate daemon", {
      cause: error,
    });
  }
}

function setNumber(env: NodeJS.ProcessEnv, name: string, value: number | undefined): void {
  if (value !== undefined) {
    env[name] = String(value);
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isNodeExecutablePath(path: string): boolean {
  const name = basename(path).toLowerCase();
  return /^(node|nodejs|node-\d+)(\.exe)?$/.test(name);
}
