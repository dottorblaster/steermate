import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EventEnvelopeSchema,
  SessionInfoSchema,
  SessionSnapshotSchema,
} from "../../packages/protocol/dist/index.js";
import { Logger, SteermateDaemon, resolveDaemonConfig } from "../../packages/daemon/dist/index.js";
import { IpcClient } from "../../packages/extension/dist/index.js";

for (const entry of await readdir(tmpdir())) {
  if (entry.startsWith("steermate-e2e-")) {
    rmSync(join(tmpdir(), entry), { recursive: true, force: true });
  }
}

const runtimeRoot = await mkdtemp(join(tmpdir(), "steermate-e2e-"));
await chmod(runtimeRoot, 0o700);
const webRoot = fileURLToPath(new URL("../../packages/web/dist", import.meta.url));
const runtimeDirectory = join(runtimeRoot, "runtime");
process.once("exit", () => {
  rmSync(runtimeRoot, { recursive: true, force: true });
});
const browserPort = 7431;
const adminPort = 7432;

const logger = new Logger({ level: "error", sink: () => undefined });
const daemon = new SteermateDaemon({
  config: resolveDaemonConfig({
    runtimeDirectory,
    startupTimeoutMs: 5_000,
    shutdownTimeoutMs: 2_000,
    heartbeatIntervalMs: 200,
    heartbeatTimeoutMs: 2_000,
    heartbeatSweepIntervalMs: 100,
    idleShutdownTimeoutMs: 0,
    browser: {
      enabled: true,
      host: "127.0.0.1",
      port: browserPort,
      webRoot,
      eventBufferMaxEvents: 4,
      eventBufferMaxBytes: 512 * 1024,
      authSessionTtlMs: 10 * 60 * 1_000,
      pairingCodeTtlMs: 60_000,
      wsPingIntervalMs: 1_000,
      authCheckIntervalMs: 200,
    },
  }),
  logger,
});

const commands = [];

class E2eExtension {
  constructor(instanceId, sessionId, name, messages) {
    this.instanceId = instanceId;
    this.sessionId = sessionId;
    this.sequence = 0;
    this.session = SessionInfoSchema.parse({
      instanceId,
      sessionId,
      generation: 1,
      pid: process.pid,
      cwd: `/home/dev/${name}`,
      name,
      model: "claude-sonnet-test",
      modelProvider: "anthropic",
      modelId: "claude-sonnet-test",
      state: "idle",
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      contextUsage: { tokens: 25_000, contextWindow: 100_000, percent: 25 },
    });
    this.messages = messages;
    this.client = new IpcClient({
      socketPath: join(runtimeDirectory, "daemon.sock"),
      requestTimeoutMs: 2_000,
      onProtocolError: () => undefined,
      onRequest: async (command) => {
        if (command.type === "session.snapshot") {
          return { snapshot: this.snapshot() };
        }

        if (
          command.type === "session.prompt" ||
          command.type === "session.steer" ||
          command.type === "session.followUp" ||
          command.type === "session.abort"
        ) {
          commands.push({
            instanceId: this.instanceId,
            type: command.type,
            message: "message" in command.payload ? command.payload.message : undefined,
          });

          if (command.type === "session.abort") {
            this.emit({ type: "agent.settled", aborted: true });
          }

          return { status: "accepted", message: "e2e extension accepted" };
        }

        throw new Error(`Unsupported E2E command ${command.type}`);
      },
    });
  }

  async start() {
    await this.client.connect();
    await this.client.request({ type: "extension.register", payload: { session: this.session } });
    await this.setSharing(true, true);
    this.heartbeat = setInterval(() => {
      void this.client
        .request({
          type: "extension.heartbeat",
          payload: {
            target: {
              instanceId: this.session.instanceId,
              sessionId: this.session.sessionId,
              generation: this.session.generation,
            },
            observedAt: Date.now(),
          },
        })
        .catch(() => undefined);
    }, 500);
    this.heartbeat.unref();
  }

  async setSharing(shared, control) {
    await this.client.request({
      type: "extension.setSharing",
      payload: {
        target: {
          instanceId: this.session.instanceId,
          sessionId: this.session.sessionId,
          generation: this.session.generation,
        },
        shared,
        control,
      },
    });
  }

  snapshot() {
    return SessionSnapshotSchema.parse({
      session: this.session,
      branch: { leafId: "e2e-leaf", entryCount: this.messages.length },
      messages: this.messages,
      sequenceWatermark: this.sequence,
      capturedAt: Date.now(),
      model: {
        provider: this.session.modelProvider ?? "test",
        id: this.session.modelId ?? "test",
        name: this.session.model,
      },
      thinkingLevel: "off",
      truncated: false,
    });
  }

  emit(event) {
    this.sequence += 1;
    const envelope = EventEnvelopeSchema.parse({
      type: "event",
      instanceId: this.session.instanceId,
      sessionId: this.session.sessionId,
      generation: this.session.generation,
      sequence: this.sequence,
      timestamp: Date.now(),
      event,
    });
    this.client.sendEvent(envelope);
  }

  close() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
    }

    return this.client.close();
  }
}

function initialMessages() {
  return {
    a: [
      {
        kind: "user",
        id: "a-user-1",
        timestamp: 1_700_000_000_000,
        content: [{ type: "text", text: "Review the parser and run the tests." }],
      },
      {
        kind: "assistant",
        id: "a-assistant-1",
        timestamp: 1_700_000_000_100,
        content: [
          {
            type: "text",
            text: "The parser is small. I’ll inspect it.\n\n```ts\nconst value = 1;\n```",
          },
        ],
        provider: "anthropic",
        model: "claude-sonnet-test",
        stopReason: "stop",
      },
      {
        kind: "toolResult",
        id: "a-tool-result-1",
        timestamp: 1_700_000_000_200,
        toolCallId: "tool-existing",
        toolName: "read",
        content: [{ type: "text", text: "export const value = 1;" }],
        isError: false,
      },
    ],
    b: [
      {
        kind: "user",
        id: "b-user-1",
        timestamp: 1_700_000_001_000,
        content: [{ type: "text", text: "Check the API gateway logs." }],
      },
    ],
  };
}

const messages = initialMessages();
const extensionA = new E2eExtension(
  "e2e-instance-a",
  "e2e-session-a",
  "Parser service",
  messages.a,
);
const extensionB = new E2eExtension("e2e-instance-b", "e2e-session-b", "API gateway", messages.b);
const extensionC = new E2eExtension("e2e-instance-c", "e2e-session-c", "Hidden session", []);

async function start() {
  await daemon.start();
  await extensionA.start();
  await extensionB.start();
  await extensionC.start();
  await extensionC.setSharing(false, false);

  const admin = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://127.0.0.1:${adminPort}`);

      if (request.method === "GET" && url.pathname === "/health") {
        send(response, 200, { ok: true });
        return;
      }

      if (request.method === "POST" && url.pathname === "/pairing") {
        const body = await readJson(request);
        const capabilities = Array.isArray(body?.capabilities)
          ? body.capabilities
          : ["read", "control"];
        const grant = daemon.browser?.createPairing(capabilities);

        if (!grant) {
          send(response, 503, { error: "browser_unavailable" });
          return;
        }

        send(response, 200, grant);
        return;
      }

      if (request.method === "POST" && url.pathname === "/disconnect") {
        daemon.browser?.disconnectAll("e2e_disconnect");
        send(response, 200, { ok: true });
        return;
      }

      if (request.method === "GET" && url.pathname === "/commands") {
        send(response, 200, { commands });
        return;
      }

      if (request.method === "POST" && url.pathname === "/reset") {
        commands.splice(0);
        await extensionA.setSharing(true, true);
        await extensionB.setSharing(true, true);
        await extensionC.setSharing(false, false);
        send(response, 200, { ok: true });
        return;
      }

      if (request.method === "POST" && url.pathname === "/share") {
        const body = await readJson(request);
        const target = extensionFor(body?.session);

        if (!target) {
          send(response, 404, { error: "unknown_session" });
          return;
        }

        await target.setSharing(Boolean(body?.shared), Boolean(body?.control ?? body?.shared));
        send(response, 200, { ok: true });
        return;
      }

      if (request.method === "POST" && url.pathname === "/emit") {
        const body = await readJson(request);
        const target = extensionFor(body?.session);

        if (!target || typeof body?.event !== "object" || body.event === null) {
          send(response, 400, { error: "invalid_emit" });
          return;
        }

        const count = Number.isInteger(body.count) ? Math.min(20, Math.max(1, body.count)) : 1;

        for (let index = 0; index < count; index += 1) {
          target.emit(
            count === 1
              ? body.event
              : { type: "session.notice", level: "info", message: `offline-${index}` },
          );
        }

        send(response, 200, { ok: true, sequence: target.sequence });
        return;
      }

      if (request.method === "POST" && url.pathname === "/append-message") {
        const body = await readJson(request);
        const target = extensionFor(body?.session);

        if (!target || typeof body?.message !== "object" || body.message === null) {
          send(response, 400, { error: "invalid_message" });
          return;
        }

        target.messages.push(body.message);
        send(response, 200, { ok: true });
        return;
      }

      send(response, 404, { error: "not_found" });
    } catch (error) {
      send(response, 500, { error: error instanceof Error ? error.message : "error" });
    }
  });

  await new Promise((resolve, reject) => {
    admin.once("error", reject);
    admin.listen(adminPort, "127.0.0.1", () => resolve());
  });

  const shutdown = async () => {
    admin.close();
    await Promise.all([extensionA.close(), extensionB.close(), extensionC.close()]);
    await daemon.stop("e2e");
    await rm(runtimeRoot, { recursive: true, force: true });
    process.exit(0);
  };

  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  process.stdout.write(`e2e server ready at http://127.0.0.1:${browserPort}\n`);
}

function extensionFor(name) {
  if (name === "a") {
    return extensionA;
  }

  if (name === "b") {
    return extensionB;
  }

  if (name === "c") {
    return extensionC;
  }

  return undefined;
}

async function readJson(request) {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
    if (chunks.reduce((total, value) => total + value.length, 0) > 128 * 1024) {
      throw new Error("admin body too large");
    }
  }

  if (chunks.length === 0) {
    return undefined;
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(response, status, value) {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.end(body);
}

void start().catch(async (error) => {
  process.stderr.write(`E2E server failed: ${error instanceof Error ? error.stack : error}\n`);
  await daemon.stop("e2e-failed").catch(() => undefined);
  await rm(runtimeRoot, { recursive: true, force: true }).catch(() => undefined);
  process.exit(1);
});
