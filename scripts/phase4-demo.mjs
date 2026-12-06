import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { WebSocket } from "ws";

import {
  EventEnvelopeSchema,
  SessionInfoSchema,
  SessionSnapshotSchema,
} from "../packages/protocol/dist/index.js";
import { IpcClient } from "../packages/extension/dist/index.js";
import { requestPairingCode } from "../packages/daemon/dist/cli/controlClient.js";

const scriptPath = fileURLToPath(import.meta.url);
const daemonEntryPoint = fileURLToPath(
  new URL("../packages/daemon/dist/daemon.js", import.meta.url),
);
const webRoot = fileURLToPath(new URL("../packages/web/dist", import.meta.url));

let currentStep = "initialization";

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class LineCollector {
  lines = [];
  history = [];
  stderr = "";
  waiters = [];

  constructor(child) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const output = createInterface({ input: child.stdout });

    output.on("line", (line) => {
      this.history.push(line);
      this.history = this.history.slice(-30);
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

        reject(
          new Error(
            `Timed out waiting for child output at ${currentStep}. stderr: ${this.stderr} history: ${this.history.join(" | ")}`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async nextJson(timeoutMs = 5_000) {
    const line = await this.nextLine(timeoutMs);

    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Child emitted invalid JSON: ${line}`);
    }
  }
}

async function runExtension() {
  const runtimeDirectory = process.argv[3];
  const instanceId = process.argv[4];
  const sessionId = process.argv[5];
  const name = process.argv[6] ?? "extension";

  const session = SessionInfoSchema.parse({
    instanceId,
    sessionId,
    generation: 1,
    pid: process.pid,
    cwd: process.cwd(),
    name,
    state: "idle",
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
  });
  let sequence = 0;
  const client = new IpcClient({
    socketPath: join(runtimeDirectory, "daemon.sock"),
    requestTimeoutMs: 2_000,
    onProtocolError: () => undefined,
    onRequest: async (command) => {
      if (command.type === "session.snapshot") {
        return {
          snapshot: SessionSnapshotSchema.parse({
            session,
            branch: { leafId: null, entryCount: 0 },
            messages: [],
            sequenceWatermark: sequence,
            capturedAt: Date.now(),
            truncated: false,
          }),
        };
      }

      if (
        command.type === "session.prompt" ||
        command.type === "session.steer" ||
        command.type === "session.followUp" ||
        command.type === "session.abort"
      ) {
        print({
          event: "command",
          instanceId,
          commandType: command.type,
          message: "message" in command.payload ? command.payload.message : undefined,
        });
        return { status: "accepted", message: "simulated extension accepted" };
      }

      throw new Error(`Unsupported command ${command.type}`);
    },
  });

  await client.connect();
  await client.request({ type: "extension.register", payload: { session } });
  await client.request({
    type: "extension.setSharing",
    payload: {
      target: { instanceId, sessionId, generation: session.generation },
      shared: true,
      control: true,
    },
  });

  const heartbeat = setInterval(() => {
    void client
      .request({
        type: "extension.heartbeat",
        payload: {
          target: { instanceId, sessionId, generation: session.generation },
          observedAt: Date.now(),
        },
      })
      .catch(() => undefined);
  }, 100);
  heartbeat.unref();

  print({ event: "ready", instanceId, sessionId });
  const input = createInterface({ input: process.stdin });

  input.on("line", (line) => {
    if (line === "event") {
      sequence += 1;
      const envelope = EventEnvelopeSchema.parse({
        type: "event",
        instanceId,
        sessionId,
        generation: session.generation,
        sequence,
        timestamp: Date.now(),
        event: {
          type: "session.notice",
          level: "info",
          message: `${name}-event-${sequence}`,
        },
      });
      client.sendEvent(envelope);
      print({ event: "emitted", sequence });
      return;
    }

    if (line === "unshare") {
      void client
        .request({
          type: "extension.setSharing",
          payload: {
            target: { instanceId, sessionId, generation: session.generation },
            shared: false,
            control: false,
          },
        })
        .then(() => print({ event: "unshared" }))
        .catch((error) => print({ event: "error", message: String(error) }));
      return;
    }

    if (line === "shutdown") {
      clearInterval(heartbeat);
      void client.close().finally(() => process.exit(0));
    }
  });
}

class BrowserClient {
  messages = [];
  waiters = [];
  ws;

  constructor(origin, cookie) {
    this.origin = origin;
    this.cookie = cookie;
  }

  async connect() {
    const ws = new WebSocket(`${this.origin.replace(/^http/, "ws")}/ws`, {
      headers: { Origin: this.origin, Cookie: this.cookie },
    });
    this.ws = ws;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening WebSocket")), 3_000);
      timer.unref();
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    ws.on("message", (data) => this.deliver(JSON.parse(String(data))));
    const requestId = `request-${randomUUID()}`;
    this.send({
      type: "handshake",
      requestId,
      timestamp: Date.now(),
      protocol: "steermate",
      version: { major: 1, minor: 3 },
      role: "browser",
      client: { name: "phase4-demo" },
    });
    await this.next(
      (message) => message.type === "handshake_response" && message.requestId === requestId,
    );
  }

  async request(command, timeoutMs = 5_000) {
    const requestId = `request-${randomUUID()}`;
    this.send({ type: "request", requestId, timestamp: Date.now(), command });
    return this.next(
      (message) => message.type === "response" && message.requestId === requestId,
      timeoutMs,
    );
  }

  next(predicate, timeoutMs = 5_000) {
    for (let index = 0; index < this.messages.length; index += 1) {
      if (predicate(this.messages[index])) {
        return Promise.resolve(this.messages.splice(index, 1)[0]);
      }
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);

        if (index >= 0) {
          this.waiters.splice(index, 1);
        }

        reject(new Error(`Timed out waiting for browser message at ${currentStep}`));
      }, timeoutMs);
      timer.unref();
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async close() {
    if (!this.ws) {
      return;
    }

    const ws = this.ws;
    this.ws = undefined;
    await new Promise((resolve) => {
      ws.once("close", resolve);
      ws.close();
      const timer = setTimeout(() => {
        ws.terminate();
        resolve();
      }, 1_000);
      timer.unref();
    });
  }

  send(message) {
    this.ws.send(JSON.stringify(message));
  }

  deliver(message) {
    const waiter = this.waiters.find((candidate) => candidate.predicate(message));

    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(message);
      return;
    }

    this.messages.push(message);
  }
}

async function readLog(logPath) {
  try {
    return (await readFile(logPath, "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return undefined;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function waitForLog(logPath, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const entries = await readLog(logPath);

    if (entries.some(predicate)) {
      return entries;
    }

    await sleep(20);
  }

  throw new Error(`Timed out waiting for ${label}`);
}

function spawnDaemon(runtimeDirectory, logPath) {
  return spawn(process.execPath, [daemonEntryPoint], {
    detached: false,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      STEERMATE_RUNTIME_DIR: runtimeDirectory,
      STEERMATE_LOG_FILE: logPath,
      STEERMATE_LOG_LEVEL: "debug",
      STEERMATE_HTTP_HOST: "127.0.0.1",
      STEERMATE_HTTP_PORT: "0",
      STEERMATE_WEB_ROOT: webRoot,
      STEERMATE_EVENT_BUFFER_MAX_EVENTS: "2",
      STEERMATE_HEARTBEAT_INTERVAL_MS: "100",
      STEERMATE_HEARTBEAT_TIMEOUT_MS: "1000",
      STEERMATE_HEARTBEAT_SWEEP_INTERVAL_MS: "100",
    },
  });
}

function spawnExtension(runtimeDirectory, instanceId, sessionId, name) {
  const child = spawn(
    process.execPath,
    [scriptPath, "extension", runtimeDirectory, instanceId, sessionId, name],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  return { child, output: new LineCollector(child) };
}

async function waitForExit(child, timeoutMs = 5_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for child exit")),
      timeoutMs,
    );
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitForPathRemoval(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      await stat(path);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    await sleep(20);
  }

  throw new Error(`Timed out waiting for ${path} to be removed`);
}

async function pairBrowser(origin, code) {
  const response = await fetch(`${origin}/api/auth/pair`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });

  if (response.status !== 200) {
    throw new Error(`Pairing failed with ${response.status}: ${await response.text()}`);
  }

  const cookie = response.headers.get("set-cookie");

  if (!cookie) {
    throw new Error("Pairing response did not set a cookie");
  }

  return cookie.split(";", 1)[0];
}

async function runDemo() {
  const directory = await mkdtemp(join(tmpdir(), "steermate-phase4-"));
  await chmod(directory, 0o700);
  const logPath = join(directory, "daemon.log");
  const daemon = spawnDaemon(directory, logPath);
  const extensions = [];
  let browser;
  let daemonExited = false;

  try {
    currentStep = "daemon startup";
    const entries = await waitForLog(
      logPath,
      (entry) => entry.event === "browser.started",
      10_000,
      "browser server startup",
    );
    const browserStarted = entries.find((entry) => entry.event === "browser.started");
    const port = browserStarted?.port;

    if (typeof port !== "number") {
      throw new Error("Daemon log did not contain a browser port");
    }

    const origin = `http://127.0.0.1:${port}`;
    currentStep = "extension startup";
    const first = spawnExtension(directory, "demo-instance-1", "demo-session-1", "first");
    const second = spawnExtension(directory, "demo-instance-2", "demo-session-2", "second");
    extensions.push(first, second);
    const firstReady = await first.output.nextJson();
    const secondReady = await second.output.nextJson();
    if (firstReady.event !== "ready" || secondReady.event !== "ready") {
      throw new Error("Simulated extensions did not become ready");
    }

    await waitForLog(
      logPath,
      (entry) => entry.event === "registry.registered",
      5_000,
      "two extension registrations",
    );

    currentStep = "pairing";
    let grant;
    const pairingDeadline = Date.now() + 5_000;

    while (Date.now() < pairingDeadline) {
      try {
        grant = await requestPairingCode({ runtimeDirectory: directory }, ["read", "control"]);
        break;
      } catch {
        await sleep(20);
      }
    }

    if (!grant) {
      throw new Error("Could not create a local pairing code");
    }

    const cookie = await pairBrowser(origin, grant.code);
    browser = new BrowserClient(origin, cookie);
    await browser.connect();

    currentStep = "session discovery";
    const list = await browser.request({ type: "sessions.list", payload: {} });
    if (!list.ok || list.result.sessions.length !== 2) {
      throw new Error("Browser did not discover two shared sessions");
    }

    const firstSession = list.result.sessions.find(
      (session) => session.instanceId === "demo-instance-1",
    );
    if (!firstSession) {
      throw new Error("First shared session is missing");
    }

    currentStep = "snapshot subscription";
    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: {
        target: {
          instanceId: firstSession.instanceId,
          sessionId: firstSession.sessionId,
          generation: firstSession.generation,
        },
      },
    });
    if (!subscribed.ok || subscribed.result.mode !== "snapshot") {
      throw new Error("Browser subscription did not return a snapshot");
    }
    const stream = subscribed.result.stream;

    currentStep = "session isolation";
    second.child.stdin.write("event\n");
    await second.output.nextJson();
    first.child.stdin.write("event\n");
    await first.output.nextJson();
    const isolated = await browser.next(
      (message) => message.type === "session_event" && message.sequence === 1,
    );
    if (isolated.stream.instanceId !== "demo-instance-1") {
      throw new Error("Browser received an event from the wrong session");
    }

    currentStep = "steering";
    const steer = await browser.request({
      type: "session.steer",
      payload: {
        target: {
          instanceId: firstSession.instanceId,
          sessionId: firstSession.sessionId,
          generation: firstSession.generation,
        },
        message: "focus",
      },
    });
    if (!steer.ok || steer.result.status !== "accepted") {
      throw new Error("Steering command was not accepted");
    }
    const routed = await first.output.nextJson();
    if (routed.event !== "command" || routed.commandType !== "session.steer") {
      throw new Error("Steering command was not routed to the owning extension");
    }

    currentStep = "reconnect replay";
    await browser.close();
    first.child.stdin.write("event\n");
    await first.output.nextJson();
    first.child.stdin.write("event\n");
    await first.output.nextJson();
    browser = new BrowserClient(origin, cookie);
    await browser.connect();
    const resumed = await browser.request({
      type: "session.subscribe",
      payload: {
        target: {
          instanceId: firstSession.instanceId,
          sessionId: firstSession.sessionId,
          generation: firstSession.generation,
        },
        afterSequence: 1,
        stream,
      },
    });
    if (!resumed.ok || resumed.result.mode !== "replay") {
      throw new Error("Browser reconnect did not replay events");
    }
    if (resumed.result.replay.events.map((event) => event.sequence).join(",") !== "2,3") {
      throw new Error("Replay sequence was incorrect");
    }
    await browser.close();

    currentStep = "replay gap";
    for (let index = 0; index < 3; index += 1) {
      first.child.stdin.write("event\n");
      await first.output.nextJson();
    }
    browser = new BrowserClient(origin, cookie);
    await browser.connect();
    const gap = await browser.request({
      type: "session.subscribe",
      payload: {
        target: {
          instanceId: firstSession.instanceId,
          sessionId: firstSession.sessionId,
          generation: firstSession.generation,
        },
        afterSequence: 3,
        stream,
      },
    });
    if (gap.ok || gap.error.code !== "replay_gap") {
      throw new Error("Browser did not receive an explicit replay gap");
    }

    currentStep = "fresh snapshot";
    const fresh = await browser.request({
      type: "session.subscribe",
      payload: {
        target: {
          instanceId: firstSession.instanceId,
          sessionId: firstSession.sessionId,
          generation: firstSession.generation,
        },
      },
    });
    if (!fresh.ok || fresh.result.snapshot.sequenceWatermark !== 6) {
      throw new Error("Browser did not resynchronize from a fresh snapshot");
    }

    currentStep = "sharing revocation";
    first.child.stdin.write("unshare\n");
    const unshared = await first.output.nextJson();
    if (unshared.event !== "unshared") {
      throw new Error("Extension did not unshare");
    }
    const revoked = await browser.next((message) => message.type === "session.resync_required");
    if (revoked.reason !== "sharing_revoked") {
      throw new Error("Subscription was not revoked after unsharing");
    }

    const afterUnshare = await browser.request({ type: "sessions.list", payload: {} });
    if (!afterUnshare.ok || afterUnshare.result.sessions.length !== 1) {
      throw new Error("Unshared session remained visible");
    }

    const denied = await browser.request({
      type: "session.steer",
      payload: {
        target: {
          instanceId: firstSession.instanceId,
          sessionId: firstSession.sessionId,
          generation: firstSession.generation,
        },
        message: "denied",
      },
    });
    if (denied.ok || denied.error.code !== "sharing_disabled") {
      throw new Error("Unshared session still accepted commands");
    }

    await browser.close();
    browser = undefined;
    first.child.stdin.write("shutdown\n");
    second.child.stdin.write("shutdown\n");
    await Promise.all([waitForExit(first.child), waitForExit(second.child)]);

    currentStep = "daemon shutdown";
    daemon.kill("SIGTERM");
    await waitForExit(daemon);
    daemonExited = true;
    await waitForPathRemoval(join(directory, "daemon.sock"), 5_000);
    await waitForPathRemoval(join(directory, "daemon.lock"), 5_000);

    print({
      ok: true,
      daemonPort: port,
      sessionsDiscovered: 2,
      isolatedSessions: true,
      steeredOwningInstance: true,
      replayedSequences: [2, 3],
      replayGapDetected: true,
      resynchronized: true,
      sharingRevoked: true,
      resourcesRemoved: true,
    });
  } catch (error) {
    throw new Error(`Phase 4 demo failed at ${currentStep}: ${error.message}`, { cause: error });
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }

    for (const extension of extensions) {
      extension.child.kill("SIGKILL");
    }

    if (!daemonExited && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill("SIGKILL");
    }

    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[2] === "extension") {
  runExtension().catch((error) => {
    print({ event: "error", message: String(error) });
    process.exit(1);
  });
} else {
  runDemo().catch((error) => {
    print({ ok: false, error: String(error) });
    process.exit(1);
  });
}
