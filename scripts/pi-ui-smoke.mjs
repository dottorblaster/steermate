import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, expect } from "@playwright/test";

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
        reject(new Error(`Timed out waiting for Pi RPC output: ${this.stderr}`));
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
    throw new Error(`Timed out waiting for Pi response ${id}`);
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

async function waitForExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for Pi to exit")),
      timeoutMs,
    );
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function main() {
  const base = await mkdtemp(join(tmpdir(), "steermate-pi-ui-"));
  const runtimeRoot = join(base, "runtime");
  const agentDir = join(base, "agent");
  await chmod(base, 0o700);
  await mkdir(runtimeRoot, { mode: 0o700 });
  await mkdir(agentDir, { mode: 0o700 });

  const socketPath = join(runtimeRoot, "steermate", "daemon.sock");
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
  let browser;
  let daemonPid;

  try {
    const commandsId = `req-${Date.now()}`;
    pi.stdin.write(`${JSON.stringify({ id: commandsId, type: "get_commands" })}\n`);
    const commandsResponse = await reader.response(commandsId);
    const commands = commandsResponse.data?.commands?.map((command) => command.name) ?? [];
    if (!commands.includes("steermate")) {
      throw new Error("Real Pi did not register /steermate");
    }

    for (const message of ["/steermate enable", "/steermate share"]) {
      const id = `req-${Date.now()}`;
      pi.stdin.write(`${JSON.stringify({ id, type: "prompt", message })}\n`);
      const response = await reader.response(id);
      if (response.success !== true || response.data?.disposition !== "handled") {
        throw new Error(`Pi rejected ${message}`);
      }
    }

    await waitFor(
      async () => (await readLog(logPath)).includes('"event":"registry.registered"'),
      10_000,
      "real Pi registration",
    );

    const port = await waitFor(
      async () => {
        const match = /"event":"browser\.started".*?"port":(\d+)/.exec(await readLog(logPath));
        return match ? Number(match[1]) : undefined;
      },
      10_000,
      "real Pi browser server",
    );
    const origin = `http://127.0.0.1:${port}`;
    const grant = await requestPairingCode({ socketPath });

    browser = await chromium.launch({
      executablePath: existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined,
      args: existsSync("/usr/bin/chromium") ? ["--no-sandbox"] : undefined,
      headless: true,
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(origin);
    await page.getByLabel("Pairing code").fill(grant.code);
    await page.getByRole("button", { name: "Pair" }).click();
    await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible();
    await expect(page.locator(".session-item")).toHaveCount(1);
    await page.locator(".session-item").click();
    await expect(page.locator(".session-view h1")).toBeVisible();
    await expect(page.getByText("No messages yet.")).toBeVisible();

    const unshareId = `req-${Date.now()}`;
    pi.stdin.write(
      `${JSON.stringify({ id: unshareId, type: "prompt", message: "/steermate unshare" })}\n`,
    );
    const unshare = await reader.response(unshareId);
    if (unshare.success !== true) {
      throw new Error("Pi rejected /steermate unshare");
    }

    await expect(
      page.getByRole("heading", { name: "This session is no longer shared." }),
    ).toBeVisible();

    const finalStateId = `req-${Date.now()}`;
    pi.stdin.write(`${JSON.stringify({ id: finalStateId, type: "get_state" })}\n`);
    const finalState = await reader.response(finalStateId);
    if (finalState.success !== true) {
      throw new Error("Pi stopped responding after browser access");
    }

    daemonPid = JSON.parse(
      await readFile(join(runtimeRoot, "steermate", "daemon.lock"), "utf8"),
    ).pid;
    pi.stdin.end();
    const exit = await waitForExit(pi);
    if (exit.code !== 0) {
      throw new Error(`Pi exited with ${exit.code}; stderr: ${reader.stderr}`);
    }

    process.kill(daemonPid, "SIGTERM");
    await waitFor(
      async () => {
        try {
          await stat(join(runtimeRoot, "steermate", "daemon.lock"));
          return false;
        } catch {
          return true;
        }
      },
      5_000,
      "daemon shutdown",
    );

    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        piVersion: execFileSync(piBinary, ["--version"], { encoding: "utf8" }).trim(),
        browserPaired: true,
        sessionDiscovered: true,
        snapshotRendered: true,
        sharingRevokedInUi: true,
        piRemainedOperational: true,
        daemonStopped: true,
      })}\n`,
    );
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    if (pi.exitCode === null && pi.signalCode === null) {
      pi.kill("SIGKILL");
    }
    try {
      if (daemonPid) {
        process.kill(daemonPid, "SIGTERM");
      }
    } catch {
      // Ignore cleanup errors.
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
