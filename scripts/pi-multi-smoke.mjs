import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const extensionEntry = fileURLToPath(
  new URL("../packages/extension/dist/index.js", import.meta.url),
);

class RpcProcess {
  records = [];
  waiters = [];
  buffer = "";
  stderr = "";

  constructor(child) {
    this.child = child;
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
        reject(new Error(`Timed out waiting for Pi RPC. stderr: ${this.stderr}`));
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

  async command(type, payload = {}, timeoutMs) {
    const id = `req-${randomUUID()}`;
    this.child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`);
    return this.response(id, timeoutMs);
  }

  flush() {
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) {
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
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Pi exit")), timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main() {
  const base = await mkdtemp(join(tmpdir(), "steermate-pi-multi-"));
  const runtimeRoot = join(base, "runtime");
  const agentA = join(base, "agent-a");
  const agentB = join(base, "agent-b");
  await chmod(base, 0o700);
  await mkdir(runtimeRoot, { mode: 0o700 });
  await mkdir(agentA, { mode: 0o700 });
  await mkdir(agentB, { mode: 0o700 });

  const socketPath = join(runtimeRoot, "steermate", "daemon.sock");
  const lockPath = join(runtimeRoot, "steermate", "daemon.lock");
  const logPath = join(runtimeRoot, "steermate", "daemon.log");
  const piBinary = process.env.PI_BIN ?? "pi";
  let daemonPid;

  const spawnPi = (agentDir) =>
    new RpcProcess(
      spawn(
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
          env: { ...process.env, XDG_RUNTIME_DIR: runtimeRoot, STEERMATE_HTTP_PORT: "0" },
        },
      ),
    );

  const first = spawnPi(agentA);
  const second = spawnPi(agentB);

  try {
    for (const process of [first, second]) {
      const commands = await process.command("get_commands");
      const names = Array.isArray(commands.data?.commands)
        ? commands.data.commands.map((command) => command.name)
        : [];
      if (!names.includes("steermate")) {
        throw new Error("A real Pi process did not register /steermate");
      }

      for (const message of ["/steermate enable", "/steermate share"]) {
        const response = await process.command("prompt", { message });
        if (response.success !== true || response.data?.disposition !== "handled") {
          throw new Error(`Pi rejected ${message}`);
        }
      }
    }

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
      "shared daemon socket",
    );

    await waitFor(
      async () => {
        const log = await readFile(logPath, "utf8");
        const registrations = log.match(/"event":"registry.registered"/g) ?? [];
        const shared = log.match(/"event":"registry.sharing_changed"/g) ?? [];
        return registrations.length >= 2 && shared.length >= 2;
      },
      5_000,
      "two real Pi registrations",
    );

    daemonPid = JSON.parse(await readFile(lockPath, "utf8")).pid;

    const stateA = await first.command("get_state");
    const stateB = await second.command("get_state");
    if (stateA.success !== true || stateB.success !== true) {
      throw new Error("Pi get_state failed for one of the processes");
    }

    const unshare = await first.command("prompt", { message: "/steermate unshare" });
    if (unshare.success !== true || unshare.data?.disposition !== "handled") {
      throw new Error("Pi rejected /steermate unshare");
    }

    await waitFor(
      async () => (await readFile(logPath, "utf8")).includes('"event":"registry.unregistered"'),
      5_000,
      "first Pi unregister",
    );

    for (const process of [first, second]) {
      const disable = await process.command("prompt", { message: "/steermate disable" });
      if (disable.success !== true || disable.data?.disposition !== "handled") {
        throw new Error("Pi rejected /steermate disable");
      }
      process.child.stdin.end();
    }

    const exits = await Promise.all([waitForExit(first.child), waitForExit(second.child)]);

    if (exits.some((exit) => exit.code !== 0)) {
      throw new Error(`A Pi process did not exit cleanly: ${JSON.stringify(exits)}`);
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
      "daemon removal",
    );

    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        piVersion: execFileSync(piBinary, ["--version"], { encoding: "utf8" }).trim(),
        piProcesses: 2,
        sharedDaemon: true,
        registrations: 2,
        independentUnshareObserved: true,
        cleanExits: true,
        daemonStopped: true,
      })}\n`,
    );
  } finally {
    for (const process of [first, second]) {
      if (process.child.exitCode === null && process.child.signalCode === null) {
        process.child.kill("SIGKILL");
      }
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
