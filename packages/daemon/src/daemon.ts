#!/usr/bin/env node

import { ProtocolError } from "@steermate/protocol";

import { loadDaemonConfig } from "./config.js";
import { SteermateDaemon } from "./daemonRuntime.js";
import { Logger } from "./logger.js";

async function main(): Promise<void> {
  const bootstrapLogFile = process.env.STEERMATE_LOG_FILE;
  const bootstrapLogger = bootstrapLogFile
    ? new Logger({ level: "debug", filePath: bootstrapLogFile })
    : undefined;
  let logger: Logger | undefined = bootstrapLogger;
  let daemon: SteermateDaemon | undefined;
  let shutdownRequested = false;

  try {
    const config = loadDaemonConfig();
    logger = new Logger({
      level: config.logLevel,
      filePath: config.logFile,
      maxFileBytes: config.logMaxBytes,
    });
    daemon = new SteermateDaemon({ config, logger });
    await daemon.start();

    const requestShutdown = (signal: string): void => {
      if (shutdownRequested) {
        return;
      }

      shutdownRequested = true;
      logger?.info("daemon.signal", { signal });
      void daemon?.stop(`signal:${signal}`);
    };

    process.once("SIGTERM", () => {
      requestShutdown("SIGTERM");
    });
    process.once("SIGINT", () => {
      requestShutdown("SIGINT");
    });

    const reason = await daemon.waitForStop();
    logger.info("daemon.exit", { reason, pid: process.pid });
    process.exitCode = 0;
  } catch (error) {
    if (error instanceof ProtocolError && error.code === "daemon_already_running") {
      logger?.info("daemon.already_running", { pid: process.pid });
      process.exitCode = 0;
      return;
    }

    (logger ?? bootstrapLogger)?.error("daemon.start_failed", {
      code: error instanceof ProtocolError ? error.code : "internal_error",
      message: error instanceof ProtocolError ? error.message : "Unexpected daemon startup failure",
      pid: process.pid,
    });
    process.exitCode = 1;
  }
}

void main();
