import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Resolve the package manifest that owns the running module.
 *
 * Both development builds and the release bundle place entry points one
 * directory below the package root (`dist/daemon.js`, `dist/extension.js`,
 * `dist/pair.js`), so `../package.json` is the stable contract.
 */
export function resolvePackageJsonPath(moduleUrl: string = import.meta.url): string {
  return fileURLToPath(new URL("../package.json", moduleUrl));
}

export function readPackageVersion(moduleUrl: string = import.meta.url): string | undefined {
  try {
    const raw = readFileSync(resolvePackageJsonPath(moduleUrl), "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) {
      return undefined;
    }

    const version = (parsed as { version?: unknown }).version;
    return typeof version === "string" && version.length > 0 && version.length <= 32
      ? version
      : undefined;
  } catch {
    return undefined;
  }
}
