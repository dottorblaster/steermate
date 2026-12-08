import { createReadStream, existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerResponse } from "node:http";

export interface StaticFile {
  path: string;
  size: number;
  mimeType: string;
  cacheControl: string;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

export function defaultWebRoot(moduleUrl: string = import.meta.url): string {
  const candidates = [
    // Release bundle: <package>/dist/daemon.js -> <package>/dist/web/
    new URL("./web/", moduleUrl),
    // Development build: packages/daemon/dist/browser/static.js -> packages/web/dist/
    new URL("../../../web/dist/", moduleUrl),
  ];

  for (const candidate of candidates) {
    const path = fileURLToPath(candidate);

    if (existsSync(path)) {
      return path;
    }
  }

  return fileURLToPath(candidates[0]!);
}

export async function resolveStaticFile(
  root: string,
  pathname: string,
  options: { spaFallback: boolean } = { spaFallback: true },
): Promise<StaticFile | undefined> {
  const decoded = decodePath(pathname);

  if (!decoded) {
    return undefined;
  }

  if (isForbiddenPath(decoded)) {
    return undefined;
  }

  const rootPath = await safeRealpath(resolve(root));

  if (!rootPath) {
    return undefined;
  }

  const requested = decoded === "/" ? "/index.html" : decoded;
  const direct = await resolveFile(rootPath, requested);

  if (direct) {
    return direct;
  }

  if (options.spaFallback) {
    return resolveFile(rootPath, "/index.html");
  }

  return undefined;
}

export function sendFile(res: ServerResponse, file: StaticFile, headOnly = false): void {
  res.statusCode = 200;
  res.setHeader("Content-Type", file.mimeType);
  res.setHeader("Content-Length", file.size);
  res.setHeader("Cache-Control", file.cacheControl);

  if (headOnly) {
    res.end();
    return;
  }

  const stream = createReadStream(file.path);
  stream.on("error", () => {
    if (!res.headersSent) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
    }

    res.end();
  });
  stream.pipe(res);
}

async function resolveFile(root: string, requestPath: string): Promise<StaticFile | undefined> {
  const candidate = join(root, requestPath);

  if (!isInside(root, candidate)) {
    return undefined;
  }

  const real = await safeRealpath(candidate);

  if (!real || !isInside(root, real)) {
    return undefined;
  }

  let fileStat;

  try {
    fileStat = await stat(real);
  } catch {
    return undefined;
  }

  if (!fileStat.isFile()) {
    return undefined;
  }

  const extension = extname(real).toLowerCase();
  const mimeType = MIME_TYPES[extension];

  if (!mimeType) {
    return undefined;
  }

  const cacheControl = requestPath.startsWith("/assets/")
    ? "public, max-age=31536000, immutable"
    : "no-cache";

  return { path: real, size: fileStat.size, mimeType, cacheControl };
}

function decodePath(pathname: string): string | undefined {
  if (!pathname.startsWith("/") || pathname.includes("\0") || pathname.includes("\\")) {
    return undefined;
  }

  let decoded: string;

  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }

  if (!decoded.startsWith("/") || decoded.includes("\0") || decoded.includes("\\")) {
    return undefined;
  }

  return decoded;
}

function isForbiddenPath(pathname: string): boolean {
  const segments = pathname.split("/").filter((segment) => segment.length > 0);

  if (segments.some((segment) => segment === "." || segment === ".." || segment.startsWith("."))) {
    return true;
  }

  if (segments[0] === "src" || segments.includes("node_modules")) {
    return true;
  }

  return pathname.endsWith(".map") || pathname.endsWith(".ts") || pathname.endsWith(".tsx");
}

function isInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${"/"}`) && !isAbsolute(path));
}

async function safeRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}
