import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { ProtocolError } from "@steermate/protocol";

export type ExposeMode = "loopback" | "lan";

export interface SteermateConfigFile {
  expose?: ExposeMode;
}

const CONFIG_KEYS = new Set(["expose"]);

export function resolveSteermateConfigPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = env.STEERMATE_CONFIG_PATH?.trim();

  if (explicit) {
    if (!isAbsolute(explicit)) {
      throw new ProtocolError(
        "invalid_configuration",
        "STEERMATE_CONFIG_PATH must be an absolute path",
      );
    }

    return explicit;
  }

  const base =
    env.XDG_CONFIG_HOME?.trim() ||
    (env.HOME?.trim() ? join(env.HOME.trim(), ".config") : undefined);

  return base ? join(base, "steermate", "config.json") : undefined;
}

export function parseExposeMode(value: string | undefined): ExposeMode | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();

  if (normalized === "lan") {
    return "lan";
  }

  if (normalized === "loopback" || normalized === "off") {
    return "loopback";
  }

  throw new ProtocolError("invalid_configuration", "STEERMATE_EXPOSE must be lan or loopback");
}

export function readSteermateConfigFile(path: string | undefined): SteermateConfigFile {
  if (!path) {
    return {};
  }

  let info;

  try {
    info = lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {};
    }

    throw new ProtocolError(
      "invalid_configuration",
      "Unable to read the Steermate configuration file",
    );
  }

  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ProtocolError(
      "invalid_configuration",
      "Steermate configuration file must be a regular file",
    );
  }

  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new ProtocolError(
      "invalid_configuration",
      "Steermate configuration file must be owned by the current user",
    );
  }

  if ((info.mode & 0o077) !== 0) {
    throw new ProtocolError(
      "invalid_configuration",
      "Steermate configuration file must not be accessible by other users",
    );
  }

  let raw: string;

  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new ProtocolError(
      "invalid_configuration",
      "Unable to read the Steermate configuration file",
    );
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new ProtocolError(
      "invalid_configuration",
      "Steermate configuration file must contain valid JSON",
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProtocolError("invalid_configuration", "Steermate configuration must be an object");
  }

  const record = parsed as Record<string, unknown>;

  for (const key of Object.keys(record)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new ProtocolError("invalid_configuration", `Unsupported configuration key: ${key}`);
    }
  }

  const config: SteermateConfigFile = {};

  if ("expose" in record) {
    if (record.expose !== "loopback" && record.expose !== "lan") {
      throw new ProtocolError(
        "invalid_configuration",
        "Steermate configuration expose must be loopback or lan",
      );
    }

    config.expose = record.expose;
  }

  return config;
}

export function writeSteermateConfigFile(path: string, config: SteermateConfigFile): void {
  if (!isAbsolute(path)) {
    throw new ProtocolError("invalid_configuration", "Configuration path must be absolute");
  }

  const directory = dirname(path);

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    throw new ProtocolError(
      "invalid_configuration",
      "Unable to create the Steermate configuration directory",
    );
  }

  let directoryInfo;

  try {
    directoryInfo = lstatSync(directory);
  } catch {
    throw new ProtocolError(
      "invalid_configuration",
      "Unable to inspect the Steermate configuration directory",
    );
  }

  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new ProtocolError(
      "invalid_configuration",
      "Steermate configuration directory must be a regular directory",
    );
  }

  if (typeof process.getuid === "function" && directoryInfo.uid !== process.getuid()) {
    throw new ProtocolError(
      "invalid_configuration",
      "Steermate configuration directory must be owned by the current user",
    );
  }

  const payload = `${JSON.stringify(config, null, 2)}\n`;
  const temp = join(directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);

  try {
    writeFileSync(temp, payload, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch {
    rmSync(temp, { force: true });
    throw new ProtocolError(
      "invalid_configuration",
      "Unable to write the Steermate configuration file",
    );
  }
}

export function resolveExposeMode(env: NodeJS.ProcessEnv = process.env): ExposeMode {
  const override = parseExposeMode(env.STEERMATE_EXPOSE);

  if (override) {
    return override;
  }

  const file = readSteermateConfigFile(resolveSteermateConfigPath(env));
  return file.expose ?? "loopback";
}

export function setSteermateExposeMode(
  env: NodeJS.ProcessEnv = process.env,
  mode: ExposeMode,
): string {
  const path = resolveSteermateConfigPath(env);

  if (!path) {
    throw new ProtocolError(
      "invalid_configuration",
      "Unable to resolve the Steermate configuration path",
    );
  }

  const existing = readSteermateConfigFile(path);
  writeSteermateConfigFile(path, { ...existing, expose: mode });
  return path;
}
