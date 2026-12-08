import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Resolve the daemon entry point next to the running extension module.
 *
 * Development layout:
 *   packages/daemon/dist/runtime/entryPath.js -> packages/daemon/dist/daemon.js
 * Release layout:
 *   <package>/dist/extension.js -> <package>/dist/daemon.js
 *
 * The candidates are checked in order so a single source module works in both
 * layouts without relying on the current working directory.
 */
export function resolveDaemonEntryPath(moduleUrl: string = import.meta.url): string {
  const candidates = [
    new URL("../daemon.js", moduleUrl),
    new URL("./daemon.js", moduleUrl),
    new URL("./daemon/daemon.js", moduleUrl),
  ];

  for (const candidate of candidates) {
    const path = fileURLToPath(candidate);

    if (existsSync(path)) {
      return path;
    }
  }

  // Preserve the development-layout error message when nothing exists yet.
  return fileURLToPath(candidates[0]!);
}
