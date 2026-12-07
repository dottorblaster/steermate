// Minimal IPC-protocol stand-in for the Steermate daemon, used to exercise the
// extension supervisor's launch, registration, sharing, and restart paths without
// building the real daemon. It implements only the commands the supervisor uses.
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";

const socketPath = process.env.STEERMATE_SOCKET_PATH;
const lockPath = process.env.STEERMATE_LOCK_PATH;

if (!socketPath || !lockPath) {
  process.exit(2);
}

const instanceId = randomUUID();
const startedAt = Date.now();
const activityPath = process.env.FAKE_DAEMON_ACTIVITY_PATH;

let negotiatedVersion = { major: 1, minor: 0 };

function record(entry) {
  if (!activityPath) {
    return;
  }

  try {
    writeFileSync(activityPath, `${JSON.stringify({ pid: process.pid, ...entry })}\n`, {
      flag: "a",
    });
  } catch {
    // Recording is best effort.
  }
}

function send(socket, message) {
  socket.write(`${JSON.stringify(message)}\n`);
}

function respond(socket, requestId, result) {
  send(socket, { type: "response", requestId, timestamp: Date.now(), ok: true, result });
}

function handleMessage(socket, connectionId, message) {
  if (message.type === "handshake") {
    negotiatedVersion = message.version;
    record({ event: "handshake", version: message.version });
    send(socket, {
      type: "handshake_response",
      requestId: message.requestId,
      timestamp: Date.now(),
      protocol: "steermate",
      version: message.version,
      role: "extension",
      connectionId,
    });
    return;
  }

  if (message.type !== "request") {
    return;
  }

  const { requestId, command } = message;
  record({ event: "command", command: command.type, payload: command.payload });

  switch (command.type) {
    case "daemon.info":
      respond(socket, requestId, {
        daemon: {
          instanceId,
          pid: process.pid,
          startedAt,
          protocolVersion: negotiatedVersion,
        },
      });
      return;
    case "extension.register":
      respond(socket, requestId, { accepted: true, connectionId });
      return;
    case "extension.unregister":
      respond(socket, requestId, { accepted: true });
      return;
    case "extension.heartbeat":
      respond(socket, requestId, { receivedAt: Date.now() });
      return;
    case "extension.setSharing":
      respond(socket, requestId, {
        accepted: true,
        shared: command.payload.shared,
        control: command.payload.control,
      });
      return;
    default:
      send(socket, {
        type: "response",
        requestId,
        timestamp: Date.now(),
        ok: false,
        error: { code: "unknown_command", message: `Unsupported command ${command.type}` },
      });
  }
}

const server = createServer((socket) => {
  const connectionId = randomUUID();
  let buffer = "";

  socket.setEncoding("utf8");
  socket.on("error", () => undefined);
  socket.on("data", (chunk) => {
    buffer += chunk;

    let index = buffer.indexOf("\n");

    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");

      if (line.length === 0) {
        continue;
      }

      try {
        handleMessage(socket, connectionId, JSON.parse(line));
      } catch {
        socket.destroy();
        return;
      }
    }
  });
});

server.on("error", () => {
  process.exit(3);
});

// The restart flow reuses the runtime directory, so drop a socket left behind by
// the previous (now stopped) fixture process.
try {
  unlinkSync(socketPath);
} catch {
  // No stale socket to remove.
}

server.listen(socketPath, () => {
  writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: process.pid, startedAt, nonce: randomUUID() })}\n`,
    { mode: 0o600 },
  );
  record({ event: "listening" });
});
