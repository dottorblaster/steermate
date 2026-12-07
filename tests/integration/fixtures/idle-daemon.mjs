// Minimal stand-in for the Steermate daemon process used by termination tests.
// It listens on the configured Unix socket and records its pid in the lock file,
// but speaks no protocol. It exits on SIGTERM unless IDLE_DAEMON_IGNORE_SIGTERM=1.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";

const socketPath = process.env.STEERMATE_SOCKET_PATH;
const lockPath = process.env.STEERMATE_LOCK_PATH;

if (!socketPath || !lockPath) {
  process.exit(2);
}

if (process.env.IDLE_DAEMON_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => undefined);
}

const server = createServer((socket) => {
  socket.destroy();
});

server.on("error", () => {
  process.exit(3);
});

server.listen(socketPath, () => {
  writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: randomUUID() })}\n`,
    { mode: 0o600 },
  );
  process.stdout.write("ready\n");
});
