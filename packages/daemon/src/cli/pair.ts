#!/usr/bin/env node

import {
  BrowserCapabilitySchema,
  ProtocolError,
  type BrowserCapability,
} from "@steermate/protocol";

import { formatPairingCode } from "../browser/auth.js";
import { requestPairingCode } from "./controlClient.js";

interface CliOptions {
  capabilities: BrowserCapability[];
  json: boolean;
  runtimeDirectory?: string;
  socketPath?: string;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const result = await requestPairingCode(
    {
      runtimeDirectory: options.runtimeDirectory,
      socketPath: options.socketPath,
    },
    options.capabilities,
  );

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        code: formatPairingCode(result.code),
        expiresAt: result.expiresAt,
        capabilities: result.capabilities,
      })}\n`,
    );
    return;
  }

  process.stdout.write(`Pairing code: ${formatPairingCode(result.code)}\n`);
  process.stdout.write(`Expires at: ${new Date(result.expiresAt).toISOString()}\n`);
  process.stdout.write(`Capabilities: ${result.capabilities.join(", ")}\n`);
  process.stdout.write("Enter this code at the Steermate sign-in screen.\n");
}

function parseArgs(args: string[]): CliOptions {
  const capabilities: BrowserCapability[] = ["read", "control"];
  let json = false;
  let runtimeDirectory: string | undefined;
  let socketPath: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--read-only") {
      capabilities.splice(0, capabilities.length, "read");
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--runtime-dir") {
      runtimeDirectory = requireValue(args, ++index, "--runtime-dir");
    } else if (arg === "--socket") {
      socketPath = requireValue(args, ++index, "--socket");
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: steermate-pair [--read-only] [--json] [--runtime-dir PATH] [--socket PATH]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    capabilities: BrowserCapabilitySchema.array().min(1).parse(capabilities),
    json,
    runtimeDirectory,
    socketPath,
  };
}

function requireValue(args: string[], index: number, name: string): string {
  const value = args[index];

  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }

  return value;
}

void main().catch((error: unknown) => {
  if (error instanceof ProtocolError) {
    process.stderr.write(`steermate-pair: ${error.code}: ${error.message}\n`);
  } else {
    process.stderr.write(
      `steermate-pair: ${error instanceof Error ? error.message : "unexpected failure"}\n`,
    );
  }

  process.exitCode = 1;
});
