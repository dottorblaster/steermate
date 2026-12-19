#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RELEASE_ROOT = join(ROOT, "release");
const STAGE = join(RELEASE_ROOT, "steermate");
const DIST = join(STAGE, "dist");
const PACKAGE_NAME = "steermate";
const PI_HOST_DEPENDENCY = "@earendil-works/pi-coding-agent";

const sourcePath = (...parts) => join(ROOT, ...parts);
const stagePath = (...parts) => join(STAGE, ...parts);
const releasePath = (...parts) => join(RELEASE_ROOT, ...parts);

async function main() {
  const rootManifest = await readJson(sourcePath("package.json"));
  const version = String(rootManifest.version ?? "");
  const wsVersion = (await readJson(sourcePath("packages/daemon/package.json"))).dependencies.ws;
  const zodVersion = (await readJson(sourcePath("packages/protocol/package.json"))).dependencies
    .zod;

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Root package.json must contain a semantic version, found "${version}"`);
  }

  await rm(RELEASE_ROOT, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });

  await buildWebAssets();
  const bundleReport = await bundleRuntime();
  await copyDocuments();

  const manifest = {
    name: PACKAGE_NAME,
    version,
    description: "Self-hosted remote companion for Pi coding agent sessions",
    license: "Apache-2.0",
    repository: {
      type: "git",
      url: "git+https://github.com/dottorblaster/steermate.git",
    },
    homepage: "https://github.com/dottorblaster/steermate#readme",
    bugs: {
      url: "https://github.com/dottorblaster/steermate/issues",
    },
    type: "module",
    engines: {
      node: ">=22.19.0",
    },
    keywords: ["pi-package", "pi-extension", "remote-steering", "steermate"],
    pi: {
      extensions: ["./dist/extension.js"],
    },
    bin: {
      "steermate-daemon": "dist/daemon.js",
      "steermate-pair": "dist/pair.js",
    },
    files: ["dist", "README.md", "LICENSE", "NOTICE", "CHANGELOG.md"],
    dependencies: {
      ws: wsVersion,
      zod: zodVersion,
    },
    peerDependencies: {
      [PI_HOST_DEPENDENCY]: "*",
    },
  };

  await writeJson(stagePath("package.json"), manifest);
  await writeJson(releasePath("release-manifest.json"), {
    name: PACKAGE_NAME,
    version,
    protocolVersion: await readProtocolVersion(),
    createdAt: new Date().toISOString(),
    files: await fileHashes(STAGE),
    bundles: bundleReport,
  });

  const packOutput = execFileSync(
    "npm",
    ["pack", "--pack-destination", RELEASE_ROOT, "--json", "--ignore-scripts"],
    { cwd: STAGE, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const parsedPack = JSON.parse(packOutput);
  const tarball =
    (Array.isArray(parsedPack) ? parsedPack[0] : Object.values(parsedPack)[0]) ?? undefined;
  const tarballName = tarball?.filename;

  if (!tarballName) {
    throw new Error("npm pack did not report a tarball name");
  }

  const tarballPath = releasePath(tarballName);
  const files = (tarball.files ?? []).map((file) => file.path);
  const problems = validateTarball(manifest, files, await fileContents(tarballPath, files));

  if (problems.length > 0) {
    throw new Error(`Release validation failed:\n- ${problems.join("\n- ")}`);
  }

  const tarballHash = createHash("sha256")
    .update(await readFile(tarballPath))
    .digest("hex");

  await writeJson(releasePath("release-report.json"), {
    tarball: tarballName,
    tarballPath,
    size: tarball.size,
    unpackedSize: tarball.unpackedSize,
    sha256: tarballHash,
    fileCount: files.length,
    files: tarball.files,
    bundles: bundleReport,
  });

  process.stdout.write(
    [
      `Assembled ${PACKAGE_NAME}@${version}`,
      `Package: ${STAGE}`,
      `Tarball: ${tarballPath}`,
      `Size: ${formatBytes(tarball.size)} (unpacked ${formatBytes(tarball.unpackedSize)})`,
      `SHA-256: ${tarballHash}`,
      `Files: ${files.length}`,
      "",
    ].join("\n"),
  );
}

async function buildWebAssets() {
  const outDir = join(DIST, "web");
  execFileSync(
    "pnpm",
    ["--filter", "@steermate/web", "exec", "vite", "build", "--outDir", outDir, "--emptyOutDir"],
    { cwd: ROOT, stdio: "inherit" },
  );

  for (const required of ["index.html", "assets"]) {
    await assertExists(join(outDir, required));
  }

  const files = await walk(outDir);
  const sourceMaps = files.filter((file) => file.endsWith(".map"));

  if (sourceMaps.length > 0) {
    throw new Error(`Web build contains source maps: ${sourceMaps.join(", ")}`);
  }

  const scripts = files.filter((file) => file.endsWith(".js"));
  if (scripts.length === 0) {
    throw new Error("Web build did not produce JavaScript assets");
  }
}

async function bundleRuntime() {
  const aliases = {
    "@steermate/protocol": sourcePath("packages/protocol/src/index.ts"),
    "@steermate/protocol/version": sourcePath("packages/protocol/src/version.ts"),
    "@steermate/daemon": sourcePath("packages/daemon/src/index.ts"),
    "@steermate/daemon/runtime": sourcePath("packages/daemon/src/runtime/index.ts"),
    "@steermate/daemon/browser": sourcePath("packages/daemon/src/browser/index.ts"),
    "@steermate/extension": sourcePath("packages/extension/src/index.ts"),
  };
  const common = {
    absWorkingDir: ROOT,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.19",
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
    alias: aliases,
    external: ["zod", "ws", PI_HOST_DEPENDENCY, `${PI_HOST_DEPENDENCY}/*`],
    metafile: true,
  };

  const report = {};

  for (const target of [
    {
      name: "extension",
      entry: "packages/extension/src/index.ts",
      outfile: "dist/extension.js",
      banner: undefined,
    },
    {
      name: "daemon",
      entry: "packages/daemon/src/daemon.ts",
      outfile: "dist/daemon.js",
      banner: undefined,
    },
    {
      name: "pair",
      entry: "packages/daemon/src/cli/pair.ts",
      outfile: "dist/pair.js",
      banner: undefined,
    },
  ]) {
    const result = await build({
      ...common,
      entryPoints: [target.entry],
      outfile: stagePath(target.outfile),
      ...(target.banner ? { banner: { js: target.banner } } : {}),
    });

    const unresolved = Object.keys(result.metafile.inputs).filter((input) =>
      input.startsWith("node_modules/"),
    );
    const resolvedWorkspace = unresolved.filter(
      (input) => input.includes("@steermate/") || input.includes("@earendil-works/"),
    );
    const externalImports = Object.values(result.metafile.outputs)
      .flatMap((output) => output.imports)
      .filter((entry) => entry.external)
      .map((entry) => entry.path);

    if (resolvedWorkspace.length > 0) {
      throw new Error(
        `${target.name} bundle did not resolve workspace inputs: ${resolvedWorkspace.join(", ")}`,
      );
    }

    const unexpectedExternals = externalImports.filter(
      (name) =>
        !name.startsWith("node:") &&
        name !== "zod" &&
        name !== "ws" &&
        !name.startsWith(PI_HOST_DEPENDENCY),
    );

    if (unexpectedExternals.length > 0) {
      throw new Error(
        `${target.name} bundle has unexpected external imports: ${unexpectedExternals.join(", ")}`,
      );
    }

    await stripSourcePathComments(stagePath(target.outfile));

    report[target.name] = {
      entry: target.entry,
      outfile: target.outfile,
      bytes: (await stat(stagePath(target.outfile))).size,
      inputs: Object.keys(result.metafile.inputs).length,
      externals: [...new Set(externalImports)].sort(),
    };
  }

  return report;
}

async function stripSourcePathComments(path) {
  const source = await readFile(path, "utf8");
  const stripped = source
    .split("\n")
    .filter((line) => !/^\/\/ (packages|node_modules|\.\.)\//.test(line))
    .join("\n");

  if (stripped !== source) {
    await writeFile(path, stripped);
  }
}

async function copyDocuments() {
  for (const name of ["README.md", "LICENSE", "NOTICE", "CHANGELOG.md"]) {
    await copyFile(sourcePath(name), stagePath(name));
  }
}

function validateTarball(manifest, files, contents) {
  const problems = [];
  const required = [
    "package.json",
    "README.md",
    "LICENSE",
    "NOTICE",
    "CHANGELOG.md",
    "dist/extension.js",
    "dist/daemon.js",
    "dist/pair.js",
    "dist/web/index.html",
  ];

  for (const path of required) {
    if (!files.includes(path)) {
      problems.push(`missing required file: ${path}`);
    }
  }

  if (!files.some((file) => file.startsWith("dist/web/assets/") && file.endsWith(".js"))) {
    problems.push("missing compiled web JavaScript assets");
  }

  const forbidden = files.filter(
    (file) =>
      file.startsWith("src/") ||
      file.includes("/src/") ||
      file.startsWith("node_modules/") ||
      file.startsWith("tests/") ||
      file.includes("/fixtures/") ||
      file.endsWith(".map") ||
      file.endsWith(".ts") ||
      file.endsWith(".tsx") ||
      file.endsWith(".log") ||
      file.endsWith(".env") ||
      file.includes(".git/") ||
      file.startsWith("coverage/") ||
      file.startsWith("release/"),
  );

  for (const file of forbidden) {
    problems.push(`forbidden tarball file: ${file}`);
  }

  if (manifest.name !== PACKAGE_NAME) {
    problems.push(`unexpected package name: ${manifest.name}`);
  }

  if (manifest.private === true) {
    problems.push("release manifest must not be private");
  }

  if (manifest.scripts) {
    problems.push("release manifest must not define lifecycle scripts");
  }

  const serializedManifest = JSON.stringify(manifest);
  if (serializedManifest.includes("workspace:")) {
    problems.push("release manifest contains a workspace dependency");
  }

  if (!manifest.pi?.extensions?.includes("./dist/extension.js")) {
    problems.push("release manifest does not expose the extension entry point");
  }

  for (const [name, target] of Object.entries(manifest.bin ?? {})) {
    if (typeof target !== "string" || target.startsWith("./") || !files.includes(target)) {
      problems.push(`invalid bin entry: ${name}`);
    }
  }

  const packageJson = contents.get("package.json");
  if (packageJson) {
    const parsed = JSON.parse(packageJson.toString("utf8"));
    if (JSON.stringify(parsed).includes("workspace:")) {
      problems.push("tarball package.json contains a workspace dependency");
    }
    if (parsed.scripts) {
      problems.push("tarball package.json contains lifecycle scripts");
    }
  }

  for (const [path, content] of contents) {
    if (!path.endsWith(".js")) {
      continue;
    }

    const text = content.toString("utf8");
    if (text.includes("workspace:")) {
      problems.push(`${path} contains a workspace dependency reference`);
    }
    if (text.includes(ROOT)) {
      problems.push(`${path} contains an absolute development path`);
    }
    if (/require\(["']@steermate\//.test(text) || /from\s+["']@steermate\//.test(text)) {
      problems.push(`${path} still imports an internal workspace package`);
    }
  }

  return problems;
}

async function fileContents(tarballPath, files) {
  const contents = new Map();
  const listing = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" })
    .split("\n")
    .filter((entry) => entry.length > 0 && !entry.endsWith("/"));

  for (const entry of listing) {
    const path = entry.replace(/^package\//, "");

    if (!files.includes(path) || (!path.endsWith(".js") && path !== "package.json")) {
      continue;
    }

    const content = execFileSync("tar", ["-xOzf", tarballPath, entry], {
      maxBuffer: 64 * 1024 * 1024,
    });
    contents.set(path, content);
  }

  return contents;
}

async function fileHashes(directory) {
  const files = await walk(directory);
  const result = {};

  for (const file of files) {
    const path = join(directory, file);
    const content = await readFile(path);
    result[file] = {
      bytes: content.length,
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  }

  return result;
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      const nested = await walk(path);
      files.push(...nested.map((file) => join(entry.name, file)));
    } else if (entry.isFile()) {
      files.push(entry.name);
    }
  }

  return files.map((file) => file.split(sep).join("/")).sort();
}

async function readProtocolVersion() {
  const source = await readFile(sourcePath("packages/protocol/src/version.ts"), "utf8");
  const major = /PROTOCOL_VERSION_MAJOR = (\d+)/.exec(source)?.[1];
  const minor = /PROTOCOL_VERSION_MINOR = (\d+)/.exec(source)?.[1];
  return major && minor ? `${major}.${minor}` : "unknown";
}

async function assertExists(path) {
  try {
    await stat(path);
  } catch {
    throw new Error(`Missing release input: ${relative(ROOT, path) || path}`);
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function formatBytes(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `package-release: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
