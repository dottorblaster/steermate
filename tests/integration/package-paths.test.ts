import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defaultWebRoot } from "../../packages/daemon/src/browser/static.js";
import { resolveDaemonEntryPath } from "../../packages/daemon/src/runtime/entryPath.js";
import {
  readPackageVersion,
  resolvePackageJsonPath,
} from "../../packages/daemon/src/runtime/packageInfo.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "steermate-package-paths-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function moduleUrl(...segments: string[]): string {
  return pathToFileURL(join(root, ...segments)).href;
}

describe("installed package path resolution", () => {
  it("resolves the daemon entry point in a development layout", async () => {
    await mkdir(join(root, "daemon", "dist", "runtime"), { recursive: true });
    await writeFile(join(root, "daemon", "dist", "daemon.js"), "");
    await writeFile(join(root, "daemon", "dist", "runtime", "entryPath.js"), "");

    expect(resolveDaemonEntryPath(moduleUrl("daemon", "dist", "runtime", "entryPath.js"))).toBe(
      join(root, "daemon", "dist", "daemon.js"),
    );
  });

  it("resolves the daemon entry point in a bundled release layout", async () => {
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "dist", "extension.js"), "");
    await writeFile(join(root, "dist", "daemon.js"), "");

    expect(resolveDaemonEntryPath(moduleUrl("dist", "extension.js"))).toBe(
      join(root, "dist", "daemon.js"),
    );
  });

  it("prefers installed web assets next to a bundled daemon", async () => {
    await mkdir(join(root, "dist", "web"), { recursive: true });
    await writeFile(join(root, "dist", "web", "index.html"), "<!doctype html>");
    await writeFile(join(root, "dist", "daemon.js"), "");

    expect(resolve(defaultWebRoot(moduleUrl("dist", "daemon.js")))).toBe(join(root, "dist", "web"));
  });

  it("keeps the development web root working from the daemon build", async () => {
    await mkdir(join(root, "web", "dist"), { recursive: true });
    await writeFile(join(root, "web", "dist", "index.html"), "<!doctype html>");
    await mkdir(join(root, "daemon", "dist", "browser"), { recursive: true });
    await writeFile(join(root, "daemon", "dist", "browser", "static.js"), "");

    expect(resolve(defaultWebRoot(moduleUrl("daemon", "dist", "browser", "static.js")))).toBe(
      join(root, "web", "dist"),
    );
  });

  it("reads the package version from the owning manifest", async () => {
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "steermate", version: "0.1.0" }),
    );
    await writeFile(join(root, "dist", "daemon.js"), "");

    expect(resolvePackageJsonPath(moduleUrl("dist", "daemon.js"))).toBe(join(root, "package.json"));
    expect(readPackageVersion(moduleUrl("dist", "daemon.js"))).toBe("0.1.0");
    expect(readPackageVersion(moduleUrl("dist", "missing.js"))).toBe("0.1.0");
  });

  it("returns undefined for missing or invalid package manifests", async () => {
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "dist", "daemon.js"), "");

    expect(readPackageVersion(moduleUrl("dist", "daemon.js"))).toBeUndefined();

    await writeFile(join(root, "package.json"), "{not json");
    expect(readPackageVersion(moduleUrl("dist", "daemon.js"))).toBeUndefined();

    await writeFile(join(root, "package.json"), JSON.stringify({ version: 7 }));
    expect(readPackageVersion(moduleUrl("dist", "daemon.js"))).toBeUndefined();
  });
});
