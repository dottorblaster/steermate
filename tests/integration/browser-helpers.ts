import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WebSocket } from "ws";

import { Logger, SteermateDaemon, resolveDaemonConfig, type DaemonConfig } from "@steermate/daemon";
import { IpcClient } from "@steermate/extension";
import {
  BrowserAuthStateSchema,
  EventEnvelopeSchema,
  SessionSnapshotSchema,
  type BrowserAuthState,
  type BrowserCommand,
  type Command,
  type BrowserSessionEventMessage,
  type SessionInfo,
  type SessionSnapshot,
} from "@steermate/protocol";

import {
  createTempSocket,
  identityOf,
  makeEvent,
  makeSession,
  runCleanups,
  type Cleanup,
} from "./helpers.js";

const silentLogger = new Logger({ level: "error", sink: () => undefined });

export interface BrowserTestHarness {
  daemon: SteermateDaemon;
  directory: string;
  webRoot: string;
  origin: string;
  baseUrl: string;
  browserServer: NonNullable<SteermateDaemon["browser"]>;
}

export async function startBrowserHarness(
  overrides: Partial<DaemonConfig> = {},
  browserOverrides: Partial<DaemonConfig["browser"]> = {},
): Promise<BrowserTestHarness> {
  const temp = await createTempSocket();
  const webRoot = await mkdtemp(join(tmpdir(), "steermate-web-"));
  await chmod(webRoot, 0o700);
  await mkdir(join(webRoot, "assets"), { recursive: true });
  await writeFile(
    join(webRoot, "index.html"),
    '<!doctype html><html><body><div id="root">Steermate</div></body></html>',
  );
  await writeFile(join(webRoot, "assets", "app.js"), "console.log('steermate');\n");

  const config = resolveDaemonConfig({
    runtimeDirectory: temp.dir,
    startupTimeoutMs: 1_000,
    shutdownTimeoutMs: 500,
    heartbeatIntervalMs: 50,
    heartbeatTimeoutMs: 200,
    heartbeatSweepIntervalMs: 20,
    browser: {
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      webRoot,
      authSessionTtlMs: 60_000,
      pairingCodeTtlMs: 60_000,
      eventBufferMaxEvents: 20,
      eventBufferMaxBytes: 256 * 1024,
      wsPingIntervalMs: 60_000,
      authCheckIntervalMs: 20,
      ...browserOverrides,
    },
    ...overrides,
  });
  const daemon = new SteermateDaemon({ config, logger: silentLogger });
  const cleanup: Cleanup = async () => {
    await daemon.stop("browser-test-cleanup");
    await rm(temp.dir, { recursive: true, force: true });
    await rm(webRoot, { recursive: true, force: true });
  };

  const harness: BrowserTestHarness = {
    daemon,
    directory: temp.dir,
    webRoot,
    origin: "",
    baseUrl: "",
    browserServer: daemon.browser as NonNullable<SteermateDaemon["browser"]>,
  };

  (harness as unknown as { cleanup: Cleanup }).cleanup = cleanup;

  try {
    await daemon.start();
    const address = daemon.status.browser;

    if (!address) {
      throw new Error("Expected a browser address");
    }

    harness.origin = `http://127.0.0.1:${address.port}`;
    harness.baseUrl = harness.origin;
    harness.browserServer = daemon.browser as NonNullable<SteermateDaemon["browser"]>;
  } catch (error) {
    await cleanup();
    throw error;
  }

  cleanupsForHarness.push(cleanup);
  return harness;
}

const cleanupsForHarness: Cleanup[] = [];

export async function cleanupBrowserHarnesses(): Promise<void> {
  await runCleanups(cleanupsForHarness);
}

export async function addCleanup(cleanup: Cleanup): Promise<void> {
  cleanupsForHarness.push(cleanup);
}

export class BrowserTestClient {
  readonly origin: string;
  readonly baseUrl: string;
  cookie: string | undefined;
  auth: BrowserAuthState | undefined;
  ws: WebSocket | undefined;

  private readonly messages: unknown[] = [];
  private readonly waiters: Array<{
    predicate: (message: unknown) => boolean;
    resolve: (message: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(origin: string) {
    this.origin = origin;
    this.baseUrl = origin;
  }

  static async paired(harness: BrowserTestHarness, code?: string): Promise<BrowserTestClient> {
    const client = new BrowserTestClient(harness.origin);
    await client.pair(code ?? (await harness.browserServer.createPairing()).code);
    return client;
  }

  async pair(code: string): Promise<BrowserAuthState> {
    const response = await fetch(`${this.baseUrl}/api/auth/pair`, {
      method: "POST",
      headers: {
        Origin: this.origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ code }),
    });

    if (response.status !== 200) {
      throw new Error(`Pairing failed with ${response.status}: ${await response.text()}`);
    }

    const setCookie = response.headers.get("set-cookie");

    if (!setCookie) {
      throw new Error("Pairing response did not set a cookie");
    }

    this.cookie = setCookie.split(";", 1)[0];
    this.auth = BrowserAuthStateSchema.parse(await response.json());
    return this.auth;
  }

  async authState(): Promise<BrowserAuthState> {
    const response = await fetch(`${this.baseUrl}/api/auth/session`, {
      headers: this.cookie ? { Cookie: this.cookie } : {},
    });

    if (response.status !== 200) {
      throw new Error(`Auth state failed with ${response.status}`);
    }

    this.auth = BrowserAuthStateSchema.parse(await response.json());
    return this.auth;
  }

  async logout(): Promise<Response> {
    if (!this.cookie || !this.auth?.csrfToken) {
      throw new Error("Client is not authenticated");
    }

    return fetch(`${this.baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Origin: this.origin,
        Cookie: this.cookie,
        "x-steermate-csrf": this.auth.csrfToken,
      },
    });
  }

  async connect(): Promise<void> {
    if (!this.cookie) {
      throw new Error("Client is not authenticated");
    }

    const ws = new WebSocket(`${this.baseUrl.replace(/^http/, "ws")}/ws`, {
      headers: { Cookie: this.cookie, Origin: this.origin },
    });
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening WebSocket")), 2_000);
      timer.unref();
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    ws.on("message", (data) => {
      let parsed: unknown;

      try {
        parsed = JSON.parse(String(data));
      } catch {
        return;
      }

      this.deliver(parsed);
    });
    ws.on("close", () => {
      if (this.ws !== ws) {
        return;
      }

      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("WebSocket closed"));
      }
    });

    const handshakeId = `req-${randomUUID()}`;
    this.sendRaw({
      type: "handshake",
      requestId: handshakeId,
      timestamp: Date.now(),
      protocol: "steermate",
      version: { major: 1, minor: 3 },
      role: "browser",
      client: { name: "browser-test" },
    });
    const response = await this.next(
      (message) =>
        isRecord(message) &&
        message.type === "handshake_response" &&
        message.requestId === handshakeId,
      2_000,
    );
    if (!isRecord(response) || response.type !== "handshake_response") {
      throw new Error("Invalid handshake response");
    }
  }

  async request(command: BrowserCommand, timeoutMs = 3_000): Promise<Record<string, unknown>> {
    return this.requestWithId(command, `req-${randomUUID()}`, timeoutMs);
  }

  async requestWithId(
    command: BrowserCommand,
    requestId: string,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    this.sendRaw({
      type: "request",
      requestId,
      timestamp: Date.now(),
      command,
    });
    const response = await this.next(
      (message) =>
        isRecord(message) && message.type === "response" && message.requestId === requestId,
      timeoutMs,
    );

    if (!isRecord(response) || response.type !== "response") {
      throw new Error("Invalid response");
    }

    return response;
  }

  send(message: unknown): void {
    this.sendRaw(message);
  }

  async nextSessionEvent(timeoutMs = 2_000): Promise<BrowserSessionEventMessage> {
    const message = await this.next(
      (value) => isRecord(value) && value.type === "session_event",
      timeoutMs,
    );
    return message as BrowserSessionEventMessage;
  }

  async nextResync(timeoutMs = 2_000): Promise<Record<string, unknown>> {
    const message = await this.next(
      (value) => isRecord(value) && value.type === "session.resync_required",
      timeoutMs,
    );
    return message as Record<string, unknown>;
  }

  async next(predicate: (message: unknown) => boolean, timeoutMs = 2_000): Promise<unknown> {
    for (let index = 0; index < this.messages.length; index += 1) {
      const message = this.messages[index];

      if (message !== undefined && predicate(message)) {
        this.messages.splice(index, 1);
        return message;
      }
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);

        if (index >= 0) {
          this.waiters.splice(index, 1);
        }

        reject(new Error("Timed out waiting for a browser message"));
      }, timeoutMs);
      timer.unref();
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close(): void {
    this.ws?.close();
  }

  private sendRaw(value: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }

    this.ws.send(JSON.stringify(value));
  }

  private deliver(message: unknown): void {
    const waiter = this.waiters.find((candidate) => candidate.predicate(message));

    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(message);
      return;
    }

    this.messages.push(message);
  }
}

export interface ExtensionTestClient {
  client: IpcClient;
  session: SessionInfo;
  nextSequence: number;
  commands: Command[];
  setSnapshot: (
    snapshot: SessionSnapshot | (() => SessionSnapshot | Promise<SessionSnapshot>),
  ) => void;
  sendEvent: (event?: EventEnvelopeFactory) => void;
}

export type EventEnvelopeFactory = (
  session: SessionInfo,
  sequence: number,
) => ReturnType<typeof makeEvent>;

export async function startExtension(
  daemon: SteermateDaemon,
  options: {
    session?: SessionInfo;
    shared?: boolean;
    control?: boolean;
    snapshot?: SessionSnapshot | (() => SessionSnapshot | Promise<SessionSnapshot>);
  } = {},
): Promise<ExtensionTestClient> {
  const session = options.session ?? makeSession({ state: "running" });
  let snapshotFactory = options.snapshot;
  const commands: Command[] = [];
  const client = new IpcClient({
    socketPath: daemon.paths?.socketPath ?? "",
    requestTimeoutMs: 2_000,
    onProtocolError: () => undefined,
    onRequest: async (command) => {
      commands.push(command);

      if (command.type === "session.snapshot") {
        if (!snapshotFactory) {
          throw new Error("No snapshot configured");
        }

        const snapshot =
          typeof snapshotFactory === "function" ? await snapshotFactory() : snapshotFactory;
        return { snapshot: SessionSnapshotSchema.parse(snapshot) };
      }

      if (
        command.type === "session.prompt" ||
        command.type === "session.steer" ||
        command.type === "session.followUp" ||
        command.type === "session.abort"
      ) {
        return { status: "accepted", message: "extension-test" };
      }

      throw new Error(`Unsupported extension command ${command.type}`);
    },
  });

  await client.connect();
  await client.request({ type: "extension.register", payload: { session } });
  await client.request({
    type: "extension.setSharing",
    payload: {
      target: identityOf(session),
      shared: options.shared ?? true,
      control: options.control ?? true,
    },
  });

  await addCleanup(() => client.close());

  const result: ExtensionTestClient = {
    client,
    session,
    nextSequence: 1,
    commands,
    setSnapshot: (next) => {
      snapshotFactory = next;
    },
    sendEvent: (factory) => {
      const sequence = result.nextSequence;
      result.nextSequence += 1;
      const event = factory ? factory(session, sequence) : makeEvent(session, sequence);
      client.sendEvent(EventEnvelopeSchema.parse(event));
    },
  };

  return result;
}

export function snapshotOf(
  session: SessionInfo,
  sequenceWatermark: number,
  messages: SessionSnapshot["messages"] = [],
): SessionSnapshot {
  return SessionSnapshotSchema.parse({
    session,
    branch: { leafId: "leaf-1", entryCount: messages.length },
    messages,
    sequenceWatermark,
    capturedAt: Date.now(),
    model: { provider: "test-provider", id: "test-model" },
    thinkingLevel: "off",
    truncated: false,
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
