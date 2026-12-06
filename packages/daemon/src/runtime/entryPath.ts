import { fileURLToPath } from "node:url";

export function resolveDaemonEntryPath(): string {
  return fileURLToPath(new URL("../daemon.js", import.meta.url));
}
