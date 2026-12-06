import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { IpcServer } from "../packages/daemon/dist/index.js";
import { IpcClient } from "../packages/extension/dist/index.js";
import { SessionInfoSchema } from "../packages/protocol/dist/index.js";

const scriptPath = fileURLToPath(import.meta.url);

class LineCollector {
  lines = [];
  stderr = "";
  waiters = [];

  constructor(child) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const output = createInterface({ input: child.stdout });

    output.on("line", (line) => {
      const waiter = this.waiters.shift();

      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(line);
        return;
      }

      this.lines.push(line);
    });

    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
  }

  nextLine(timeoutMs = 5_000) {
    const line = this.lines.shift();

    if (line !== undefined) {
      return Promise.resolve(line);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);

        if (index >= 0) {
          this.waiters.splice(index, 1);
        }

        reject(new Error("Timed out waiting for demo process output"));
      }, timeoutMs);

      this.waiters.push({ resolve, reject, timer });
    });
  }
}

function waitForExit(child, timeoutMs = 5_000) {
  if (child.exitCode !== null) {
    return Promise.resolve(child.exitCode);
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for demo process exit"));
    }, timeoutMs);

    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
}

function stopChild(child) {
  if (child.exitCode === null && !child.killed) {
    child.kill("SIGKILL");
  }
}

async function runServer() {
  const socketPath = process.argv[3];

  if (!socketPath) {
    throw new Error("Server mode requires a socket path");
  }

  const server = new IpcServer({
    socketPath,
    onRequest: (command, context) => {
      if (command.type === "extension.register") {
        const session = command.payload.session;
        const sent = context.sendEvent({
          type: "event",
          instanceId: session.instanceId,
          sessionId: session.sessionId,
          generation: session.generation,
          sequence: 1,
          timestamp: Date.now(),
          event: {
            type: "session.notice",
            level: "info",
            message: "registration accepted",
          },
        });

        if (!sent) {
          throw new Error("Failed to send the registration event");
        }

        return { accepted: true, connectionId: context.connectionId };
      }

      if (command.type === "extension.heartbeat") {
        return { receivedAt: Date.now() };
      }

      if (command.type === "extension.unregister") {
        return { accepted: true };
      }

      throw new Error(`Unexpected command: ${command.type}`);
    },
    onError: (error) => {
      process.stderr.write(`server error: ${error.code}: ${error.message}\n`);
    },
    onDisconnect: () => {
      void server.close();
    },
  });

  await server.start();
  process.stdout.write(`${JSON.stringify({ ready: true, socketPath })}\n`);

  const shutdown = async () => {
    await server.close();
  };

  process.once("SIGTERM", () => {
    void shutdown();
  });
  process.once("SIGINT", () => {
    void shutdown();
  });
}

async function runClient() {
  const socketPath = process.argv[3];

  if (!socketPath) {
    throw new Error("Client mode requires a socket path");
  }

  const client = new IpcClient({
    socketPath,
    requestTimeoutMs: 3_000,
    handshakeTimeoutMs: 3_000,
    onProtocolError: (error) => {
      process.stderr.write(`client protocol error: ${error.code}: ${error.message}\n`);
    },
  });

  await client.connect();

  const session = SessionInfoSchema.parse({
    instanceId: `instance-${randomUUID()}`,
    sessionId: `session-${randomUUID()}`,
    generation: 0,
    pid: process.pid,
    cwd: process.cwd(),
    state: "idle",
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
  });

  const eventPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Timed out waiting for a server event"));
    }, 3_000);

    const unsubscribe = client.onEvent((event) => {
      if (event.event.type === "session.notice") {
        clearTimeout(timer);
        unsubscribe();
        resolve(event);
      }
    });
  });

  const registration = await client.request({
    type: "extension.register",
    payload: { session },
  });
  const event = await eventPromise;

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      connectionId: registration.connectionId,
      responseStatus: registration.accepted,
      eventType: event.event.type,
      sessionId: session.sessionId,
    })}\n`,
  );

  await client.close();
}

async function runDemo() {
  const dir = await mkdtemp(join(tmpdir(), "steermate-ipc-demo-"));
  await chmod(dir, 0o700);

  const socketPath = join(dir, "daemon.sock");
  const server = spawn(process.execPath, [scriptPath, "server", socketPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const serverOutput = new LineCollector(server);
  let client;

  try {
    const readyLine = await serverOutput.nextLine();
    const ready = JSON.parse(readyLine);

    if (ready.ready !== true || ready.socketPath !== socketPath) {
      throw new Error("Server did not report readiness");
    }

    client = spawn(process.execPath, [scriptPath, "client", socketPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const clientOutput = new LineCollector(client);

    const resultLine = await clientOutput.nextLine();
    const result = JSON.parse(resultLine);
    const clientExit = await waitForExit(client);
    const serverExit = await waitForExit(server);

    if (clientExit !== 0) {
      throw new Error(`Client exited with ${clientExit}: ${clientOutput.stderr}`);
    }

    if (serverExit !== 0) {
      throw new Error(`Server exited with ${serverExit}: ${serverOutput.stderr}`);
    }

    if (result.ok !== true || result.responseStatus !== true) {
      throw new Error("Client did not receive a successful registration response");
    }

    if (result.eventType !== "session.notice") {
      throw new Error("Client did not receive the server-originated event");
    }

    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        protocol: "steermate",
        processes: 2,
        connectionId: result.connectionId,
        eventType: result.eventType,
      })}\n`,
    );
  } finally {
    if (client) {
      stopChild(client);
    }

    stopChild(server);
    await rm(dir, { recursive: true, force: true });
  }
}

try {
  const mode = process.argv[2];

  if (mode === "server") {
    await runServer();
  } else if (mode === "client") {
    await runClient();
  } else {
    await runDemo();
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
