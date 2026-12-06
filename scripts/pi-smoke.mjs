import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocket } from "ws";

import { requestPairingCode } from "../packages/daemon/dist/cli/controlClient.js";

const extensionEntry = fileURLToPath(
  new URL("../packages/extension/dist/index.js", import.meta.url),
);
const webRoot = fileURLToPath(new URL("../packages/web/dist", import.meta.url));

class JsonLineReader {
  buffer = "";
  records = [];
  waiters = [];
  stderr = "";

  constructor(child) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      this.flush();
    });

    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
  }

  next(timeoutMs = 10_000) {
    const record = this.records.shift();

    if (record !== undefined) {
      return Promise.resolve(record);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);

        if (index >= 0) {
          this.waiters.splice(index, 1);
        }

        reject(
          new Error(
            `Timed out waiting for Pi RPC output. stderr: ${this.stderr} buffered: ${this.buffer}`,
          ),
        );
      }, timeoutMs);

      this.waiters.push({ resolve, reject, timer });
    });
  }

  async response(id, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const record = await this.next(Math.max(1, deadline - Date.now()));

      if (record.id === id && record.type === "response") {
        return record;
      }
    }

    throw new Error(`Timed out waiting for response ${id}`);
  }

  flush() {
    while (true) {
      const newline = this.buffer.indexOf("\n");

      if (newline < 0) {
        return;
      }

      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);

      if (line.length === 0) {
        continue;
      }

      let record;

      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }

      const waiter = this.waiters.shift();

      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(record);
      } else {
        this.records.push(record);
      }
    }
  }
}

function waitForExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for Pi to exit"));
    }, timeoutMs);

    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await predicate();

    if (value) {
      return value;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error(`Timed out waiting for ${label}`);
}

async function readLog(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

function countOccurrences(content, value) {
  return (content.match(new RegExp(value, "g")) ?? []).length;
}

class BrowserSmokeClient {
  messages = [];
  waiters = [];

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
      const timer = setTimeout(
        () => reject(new Error("Timed out opening browser WebSocket")),
        3_000,
      );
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
    const requestId = `req-${randomUUID()}`;
    this.send({
      type: "handshake",
      requestId,
      timestamp: Date.now(),
      protocol: "steermate",
      version: { major: 1, minor: 3 },
      role: "browser",
      client: { name: "pi-browser-smoke" },
    });
    await this.next(
      (message) => message.type === "handshake_response" && message.requestId === requestId,
    );
  }

  async request(command, timeoutMs = 5_000) {
    const requestId = `req-${randomUUID()}`;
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
        reject(new Error("Timed out waiting for browser smoke message"));
      }, timeoutMs);
      timer.unref();
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close() {
    this.ws?.close();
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

async function pairBrowser(baseUrl, code) {
  const response = await fetch(`${baseUrl}/api/auth/pair`, {
    method: "POST",
    headers: { Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (response.status !== 200) {
    throw new Error(`Browser pairing failed with ${response.status}: ${await response.text()}`);
  }
  const cookie = response.headers.get("set-cookie");
  if (!cookie) {
    throw new Error("Browser pairing did not set a cookie");
  }
  return cookie.split(";", 1)[0];
}

async function main() {
  const base = await mkdtemp(join(tmpdir(), "steermate-pi-smoke-"));
  const runtimeRoot = join(base, "runtime");
  const agentDir = join(base, "agent");
  await chmod(base, 0o700);
  await mkdir(runtimeRoot, { mode: 0o700 });
  await mkdir(agentDir, { mode: 0o700 });

  const socketPath = join(runtimeRoot, "steermate", "daemon.sock");
  const lockPath = join(runtimeRoot, "steermate", "daemon.lock");
  const logPath = join(runtimeRoot, "steermate", "daemon.log");
  const piBinary = process.env.PI_BIN ?? "pi";
  const pi = spawn(
    piBinary,
    [
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--extension",
      extensionEntry,
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-mcp",
      "--offline",
      "--agent-dir",
      agentDir,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: runtimeRoot,
        STEERMATE_HTTP_PORT: "0",
        STEERMATE_WEB_ROOT: webRoot,
      },
    },
  );
  const reader = new JsonLineReader(pi);
  let daemonPid;

  try {
    const commandsId = `req-${randomUUID()}`;
    pi.stdin.write(`${JSON.stringify({ id: commandsId, type: "get_commands" })}\n`);
    const commandsResponse = await reader.response(commandsId);
    const commandNames = Array.isArray(commandsResponse.data?.commands)
      ? commandsResponse.data.commands.map((command) => command.name)
      : [];

    if (!commandNames.includes("steermate")) {
      throw new Error("The real Pi runtime did not register /steermate");
    }

    const stateId = `req-${randomUUID()}`;
    pi.stdin.write(`${JSON.stringify({ id: stateId, type: "get_state" })}\n`);
    const stateResponse = await reader.response(stateId);

    if (stateResponse.success !== true) {
      throw new Error("Pi get_state failed");
    }

    for (const [id, message] of [
      ["status", "/steermate status"],
      ["enable", "/steermate enable"],
      ["share", "/steermate share"],
    ]) {
      const requestId = `req-${randomUUID()}`;
      pi.stdin.write(`${JSON.stringify({ id: requestId, type: "prompt", message })}\n`);
      const response = await reader.response(requestId);

      if (response.success !== true || response.data?.disposition !== "handled") {
        throw new Error(`Pi rejected ${message}: ${JSON.stringify(response)}`);
      }

      if (id === "enable") {
        await waitFor(
          async () => {
            try {
              await stat(socketPath);
              return true;
            } catch {
              return false;
            }
          },
          10_000,
          "daemon socket",
        );
      }
    }

    await waitFor(
      async () => {
        const log = await readLog(logPath);
        return log.includes('"event":"registry.registered"') && log.includes('"shared":true');
      },
      5_000,
      "real Pi registration and sharing",
    );

    let browserPort;
    let browserSnapshot = false;
    let browserSubscription = false;
    let browserClient;

    try {
      const entries = await waitFor(
        async () => {
          const log = await readLog(logPath);
          const match = /"event":"browser\.started".*?"port":(\d+)/.exec(log);
          return match ? Number(match[1]) : undefined;
        },
        10_000,
        "real Pi browser server",
      );
      browserPort = entries;
      const origin = `http://127.0.0.1:${browserPort}`;
      const grant = await requestPairingCode({ socketPath });
      const cookie = await pairBrowser(origin, grant.code);
      browserClient = new BrowserSmokeClient(origin, cookie);
      await browserClient.connect();
      const list = await browserClient.request({ type: "sessions.list", payload: {} });
      if (!list.ok || list.result.sessions.length !== 1) {
        throw new Error("Browser did not discover the real Pi session");
      }
      const session = list.result.sessions[0];
      const subscribed = await browserClient.request({
        type: "session.subscribe",
        payload: {
          target: {
            instanceId: session.instanceId,
            sessionId: session.sessionId,
            generation: session.generation,
          },
        },
      });
      if (!subscribed.ok || subscribed.result.mode !== "snapshot") {
        throw new Error("Browser did not receive a real Pi snapshot");
      }
      if (
        subscribed.result.snapshot.session.sessionId !== session.sessionId ||
        subscribed.result.snapshot.session.instanceId !== session.instanceId
      ) {
        throw new Error("Browser snapshot identity did not match the real Pi session");
      }
      browserSnapshot = true;
      browserSubscription = true;
    } finally {
      browserClient?.close();
    }

    const firstDaemonPid = JSON.parse(await readFile(lockPath, "utf8")).pid;
    process.kill(firstDaemonPid, "SIGKILL");

    await waitFor(
      async () => {
        try {
          const pid = JSON.parse(await readFile(lockPath, "utf8")).pid;
          if (pid === firstDaemonPid) {
            return false;
          }
          const log = await readLog(logPath);
          return countOccurrences(log, '"event":"registry.registered"') >= 2;
        } catch {
          return false;
        }
      },
      15_000,
      "real Pi reconnection after daemon crash",
    );

    const postCrashStateId = `req-${randomUUID()}`;
    pi.stdin.write(`${JSON.stringify({ id: postCrashStateId, type: "get_state" })}\n`);
    const postCrashState = await reader.response(postCrashStateId);
    if (postCrashState.success !== true) {
      throw new Error("Pi did not remain operational after daemon failure");
    }

    const unshareId = `req-${randomUUID()}`;
    pi.stdin.write(
      `${JSON.stringify({ id: unshareId, type: "prompt", message: "/steermate unshare" })}\n`,
    );
    const unshareResponse = await reader.response(unshareId);

    if (unshareResponse.success !== true || unshareResponse.data?.disposition !== "handled") {
      throw new Error("Pi rejected /steermate unshare");
    }

    await waitFor(
      async () => (await readLog(logPath)).includes('"event":"registry.unregistered"'),
      5_000,
      "real Pi unregister",
    );

    const reshareId = `req-${randomUUID()}`;
    pi.stdin.write(
      `${JSON.stringify({ id: reshareId, type: "prompt", message: "/steermate share" })}\n`,
    );
    const reshareResponse = await reader.response(reshareId);
    if (reshareResponse.success !== true || reshareResponse.data?.disposition !== "handled") {
      throw new Error("Pi rejected /steermate share after unshare");
    }

    await waitFor(
      async () => {
        const log = await readLog(logPath);
        const registrations = log.match(/"event":"registry.registered"/g) ?? [];
        return registrations.length >= 2;
      },
      5_000,
      "real Pi re-registration",
    );

    const newSessionId = `req-${randomUUID()}`;
    pi.stdin.write(`${JSON.stringify({ id: newSessionId, type: "new_session" })}\n`);
    const newSessionResponse = await reader.response(newSessionId);
    if (newSessionResponse.success !== true) {
      throw new Error("Pi new_session failed");
    }

    await waitFor(
      async () => (await readLog(logPath)).includes('"event":"registry.removed"'),
      5_000,
      "real Pi session replacement cleanup",
    );

    const postReplacementStatusId = `req-${randomUUID()}`;
    pi.stdin.write(
      `${JSON.stringify({ id: postReplacementStatusId, type: "prompt", message: "/steermate status" })}\n`,
    );
    const postReplacementStatus = await reader.response(postReplacementStatusId);
    if (
      postReplacementStatus.success !== true ||
      postReplacementStatus.data?.disposition !== "handled"
    ) {
      throw new Error("Pi did not handle /steermate status after session replacement");
    }

    const disableId = `req-${randomUUID()}`;
    pi.stdin.write(
      `${JSON.stringify({ id: disableId, type: "prompt", message: "/steermate disable" })}\n`,
    );
    const disableResponse = await reader.response(disableId);

    if (disableResponse.success !== true || disableResponse.data?.disposition !== "handled") {
      throw new Error("Pi rejected /steermate disable");
    }

    const finalStateId = `req-${randomUUID()}`;
    pi.stdin.write(`${JSON.stringify({ id: finalStateId, type: "get_state" })}\n`);
    const finalState = await reader.response(finalStateId);

    if (finalState.success !== true) {
      throw new Error("Pi did not remain operational after Steermate commands");
    }

    daemonPid = JSON.parse(await readFile(lockPath, "utf8")).pid;
    pi.stdin.end();
    const piExit = await waitForExit(pi);

    if (piExit.code !== 0) {
      throw new Error(`Pi exited with ${piExit.code}; stderr: ${reader.stderr}`);
    }

    process.kill(daemonPid, "SIGTERM");
    await waitFor(
      async () => {
        try {
          await stat(lockPath);
          return false;
        } catch {
          return true;
        }
      },
      5_000,
      "daemon lock removal",
    );

    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        piVersion: execFileSync(piBinary, ["--version"], { encoding: "utf8" }).trim(),
        steermateCommandRegistered: true,
        statusHandled: true,
        daemonStarted: true,
        registrationObserved: true,
        browserPort,
        browserSnapshot,
        browserSubscription,
        daemonCrashRecoveryObserved: true,
        unshareObserved: true,
        sessionReplacementObserved: true,
        disableHandled: true,
        piRemainedOperational: true,
        daemonStopped: true,
      })}\n`,
    );
  } finally {
    if (pi.exitCode === null && pi.signalCode === null) {
      pi.kill("SIGKILL");
    }

    try {
      if (daemonPid) {
        process.kill(daemonPid, "SIGTERM");
      }
    } catch (error) {
      void error;
    }

    await rm(base, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
