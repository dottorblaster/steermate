import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  Logger,
  SteermateDaemon,
  readSteermateConfigFile,
  resolveDaemonConfig,
  type DaemonConfig,
  type DaemonConfigOverrides,
} from "@steermate/daemon";
import {
  SteermatePiExtension,
  type DaemonSupervisorOptions,
  type SteermatePiExtensionStatus,
} from "@steermate/extension";
import {
  InstanceIdSchema,
  SessionIdSchema,
  type EventEnvelope,
  type SessionIdentity,
} from "@steermate/protocol";

import {
  MockPi,
  assistantMessage,
  projectionFromMessages,
  toolResultMessage,
  userMessage,
} from "./mock-pi.js";
import { createTempSocket, identityOf, runCleanups, waitFor, type Cleanup } from "./helpers.js";

const cleanups: Cleanup[] = [];
const silentLogger = new Logger({ level: "error", sink: () => undefined });
const fakeDaemonEntry = fileURLToPath(new URL("./fixtures/fake-daemon.mjs", import.meta.url));

afterEach(async () => {
  await runCleanups(cleanups);
});

function daemonConfig(
  runtimeDirectory: string,
  overrides: DaemonConfigOverrides = {},
): DaemonConfig {
  return resolveDaemonConfig({
    runtimeDirectory,
    startupTimeoutMs: 1_000,
    shutdownTimeoutMs: 500,
    heartbeatIntervalMs: 40,
    heartbeatTimeoutMs: 200,
    heartbeatSweepIntervalMs: 20,
    browser: { enabled: false },
    ...overrides,
  });
}

async function startDaemonAt(
  directory: string,
  overrides: DaemonConfigOverrides = {},
): Promise<{
  daemon: SteermateDaemon;
  directory: string;
  events: EventEnvelope[];
}> {
  const events: EventEnvelope[] = [];
  const daemon = new SteermateDaemon({
    config: daemonConfig(directory, overrides),
    logger: silentLogger,
    onExtensionEvent: (event) => {
      events.push(event);
    },
  });

  cleanups.push(async () => {
    await daemon.stop("test-cleanup");
  });

  await daemon.start();
  return { daemon, directory, events };
}

async function startDaemon(overrides: DaemonConfigOverrides = {}): Promise<{
  daemon: SteermateDaemon;
  directory: string;
  events: EventEnvelope[];
}> {
  const temp = await createTempSocket();
  cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));
  return startDaemonAt(temp.dir, overrides);
}

function createRuntime(
  pi: MockPi,
  directory: string,
  overrides: Partial<DaemonSupervisorOptions> = {},
): SteermatePiExtension {
  const runtime = new SteermatePiExtension(pi.api, {
    supervisorOptions: {
      runtimeDirectory: directory,
      autoStart: false,
      requestTimeoutMs: 500,
      handshakeTimeoutMs: 500,
      startupTimeoutMs: 1_000,
      heartbeatIntervalMs: 40,
      heartbeatTimeoutMs: 200,
      reconnectInitialDelayMs: 20,
      reconnectMaxDelayMs: 100,
      reconnectJitterRatio: 0,
      random: () => 0.5,
      ...overrides,
    },
  });
  runtime.register();
  cleanups.push(() => runtime.shutdown());
  return runtime;
}

function target(status: SteermatePiExtensionStatus): SessionIdentity {
  if (!status.session) {
    throw new Error("Expected a session");
  }

  return identityOf(status.session);
}

async function startSharedRuntime(): Promise<{
  pi: MockPi;
  runtime: SteermatePiExtension;
  daemon: SteermateDaemon;
  directory: string;
  events: EventEnvelope[];
}> {
  const { daemon, directory, events } = await startDaemon();
  const pi = new MockPi();
  const runtime = createRuntime(pi, directory);

  await pi.emit("session_start", { reason: "startup" });
  await pi.invokeCommand("enable");
  await pi.invokeCommand("share");

  await waitFor(() => daemon.status.sessionCount === 1, 2_000, "shared registration");

  return { pi, runtime, daemon, directory, events };
}

describe("Pi extension adapter", () => {
  it("registers lifecycle handlers and commands without starting a daemon", () => {
    const pi = new MockPi();
    const runtime = createRuntime(pi, "/tmp/steermate-pi-extension-test");

    expect(pi.handlers.has("session_start")).toBe(true);
    expect(pi.handlers.has("agent_start")).toBe(true);
    expect(pi.handlers.has("message_update")).toBe(true);
    expect(pi.handlers.has("tool_execution_end")).toBe(true);
    expect(pi.commands.has("steermate")).toBe(true);
    expect(runtime.getStatus().enabled).toBe(false);
    expect(runtime.getStatus().supervisor).toBeUndefined();
  });

  it("builds session metadata on session start and updates name and model", async () => {
    const { daemon, directory } = await startDaemon();
    const pi = new MockPi();
    const runtime = createRuntime(pi, directory);

    pi.sessionManager.sessionName = "Initial name";
    await pi.emit("session_start", { reason: "startup" });

    const initial = runtime.getStatus();
    expect(initial.session).toMatchObject({
      sessionId: "session-test",
      generation: 1,
      pid: process.pid,
      cwd: "/tmp/pi-project",
      name: "Initial name",
      modelProvider: "test-provider",
      modelId: "test-model",
      state: "idle",
    });

    await pi.invokeCommand("enable");
    await pi.invokeCommand("share");
    await waitFor(() => daemon.status.sessionCount === 1, 2_000, "shared registration");

    pi.setSessionName("Renamed");
    await pi.emit("session_info_changed", { name: "Renamed" });
    pi.model = { provider: "next-provider", id: "next-model", name: "Next Model" };
    await pi.emit("model_select", { model: pi.model, previousModel: undefined, source: "set" });

    await waitFor(
      () =>
        daemon.sessions[0]?.session.name === "Renamed" &&
        daemon.sessions[0]?.session.modelProvider === "next-provider" &&
        daemon.sessions[0]?.session.modelId === "next-model",
      2_000,
      "metadata synchronization",
    );
  });

  it("enables, shares, routes commands, and unshares the active session", async () => {
    const { pi, runtime, daemon } = await startSharedRuntime();
    const shared = runtime.getStatus();
    const sessionTarget = target(shared);

    expect(shared.enabled).toBe(true);
    expect(shared.shared).toBe(true);
    expect(shared.control).toBe(true);
    expect(daemon.sessions[0]?.shared).toBe(true);
    expect(daemon.sessions[0]?.control).toBe(true);

    pi.sessionManager.projection = projectionFromMessages([
      userMessage("hello"),
      assistantMessage([
        { type: "text", text: "hi" },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } },
      ]),
      toolResultMessage("call-1", "read", "file contents"),
    ]);
    pi.sessionManager.leafId = "entry-2";

    const snapshotResult = await daemon.routeCommand({
      type: "session.snapshot",
      payload: { target: sessionTarget },
    });
    expect(snapshotResult.snapshot.branch.leafId).toBe("entry-2");
    expect(snapshotResult.snapshot.messages.map((message) => message.kind)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);
    expect(snapshotResult.snapshot.messages[1]?.kind).toBe("assistant");
    expect(snapshotResult.snapshot.truncated).toBe(false);

    const promptResult = await daemon.routeCommand({
      type: "session.prompt",
      payload: { target: sessionTarget, message: "do the thing" },
    });
    expect(promptResult.status).toBe("accepted");
    expect(pi.sentMessages.at(-1)).toEqual({ content: "do the thing", options: undefined });

    pi.setIdle(false);
    const steerResult = await daemon.routeCommand({
      type: "session.steer",
      payload: { target: sessionTarget, message: "focus" },
    });
    expect(steerResult.status).toBe("accepted");
    expect(pi.sentMessages.at(-1)).toEqual({
      content: "focus",
      options: { deliverAs: "steer" },
    });

    const followUpResult = await daemon.routeCommand({
      type: "session.followUp",
      payload: { target: sessionTarget, message: "then summarize" },
    });
    expect(followUpResult.status).toBe("accepted");
    expect(pi.sentMessages.at(-1)).toEqual({
      content: "then summarize",
      options: { deliverAs: "followUp" },
    });

    const abortResult = await daemon.routeCommand({
      type: "session.abort",
      payload: { target: sessionTarget },
    });
    expect(abortResult.status).toBe("accepted");
    expect(pi.abortCount).toBe(1);

    await expect(
      daemon.routeCommand({
        type: "session.prompt",
        payload: { target: sessionTarget, message: "busy" },
      }),
    ).rejects.toMatchObject({ code: "agent_busy" });

    await pi.invokeCommand("unshare");
    expect(runtime.getStatus().shared).toBe(false);
    await waitFor(() => daemon.status.sessionCount === 0, 2_000, "unshared registration");

    await expect(
      daemon.routeCommand({
        type: "session.snapshot",
        payload: { target: sessionTarget },
      }),
    ).rejects.toMatchObject({ code: "registration_not_found" });
  });

  it("reports Pi context usage in metadata, snapshots, and live events", async () => {
    const { pi, runtime, daemon, events } = await startSharedRuntime();

    pi.contextUsage = { tokens: 50_000, contextWindow: 200_000, percent: 25 };
    await pi.emit("agent_settled", { aborted: false });

    await waitFor(
      () => daemon.sessions[0]?.session.contextUsage?.percent === 25,
      2_000,
      "context usage metadata",
    );

    const snapshot = await daemon.routeCommand({
      type: "session.snapshot",
      payload: { target: target(runtime.getStatus()) },
    });

    expect(snapshot.snapshot.session.contextUsage).toEqual({
      tokens: 50_000,
      contextWindow: 200_000,
      percent: 25,
    });

    const usageEvent = events.findLast(
      (entry) => entry.event.type === "session.context_usage_changed",
    );
    expect(usageEvent?.event).toEqual({
      type: "session.context_usage_changed",
      contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
    });

    pi.contextUsage = { tokens: 90_000, contextWindow: 100_000, percent: 140 };
    await pi.emit("agent_settled", { aborted: false });

    await waitFor(
      () => daemon.sessions[0]?.session.contextUsage?.percent === 100,
      2_000,
      "clamped context usage metadata",
    );

    pi.contextUsage = undefined;
    await pi.emit("agent_settled", { aborted: false });

    await waitFor(
      () => daemon.sessions[0]?.session.contextUsage === undefined,
      2_000,
      "cleared context usage metadata",
    );

    const cleared = events.findLast(
      (entry) => entry.event.type === "session.context_usage_changed",
    );
    expect(cleared?.event).toEqual({ type: "session.context_usage_changed" });
  });

  it("rejects remote commands for the wrong target and idle agent state", async () => {
    const { pi, runtime, daemon } = await startSharedRuntime();
    const sessionTarget = target(runtime.getStatus());

    await pi.invokeCommand("share");

    await expect(
      daemon.routeCommand({
        type: "session.snapshot",
        payload: {
          target: { ...sessionTarget, instanceId: InstanceIdSchema.parse("wrong-instance") },
        },
      }),
    ).rejects.toMatchObject({ code: "registration_not_found" });

    await expect(
      daemon.routeCommand({
        type: "session.snapshot",
        payload: {
          target: { ...sessionTarget, sessionId: SessionIdSchema.parse("wrong-session") },
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_session_identity" });

    await expect(
      daemon.routeCommand({
        type: "session.snapshot",
        payload: { target: { ...sessionTarget, generation: sessionTarget.generation + 1 } },
      }),
    ).rejects.toMatchObject({ code: "stale_session_generation" });

    await expect(
      daemon.routeCommand({
        type: "session.steer",
        payload: { target: sessionTarget, message: "idle steering" },
      }),
    ).rejects.toMatchObject({ code: "agent_idle" });

    await expect(
      daemon.routeCommand({
        type: "session.followUp",
        payload: { target: sessionTarget, message: "idle follow-up" },
      }),
    ).rejects.toMatchObject({ code: "agent_idle" });

    const abortResult = await daemon.routeCommand({
      type: "session.abort",
      payload: { target: sessionTarget },
    });
    expect(abortResult.message).toContain("already idle");
    expect(pi.abortCount).toBe(0);
  });

  it("does not forward events until the session is explicitly shared", async () => {
    const { daemon, directory, events } = await startDaemon();
    const pi = new MockPi();
    const runtime = createRuntime(pi, directory);

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("enable");
    await pi.emit("agent_start");
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(runtime.getStatus().enabled).toBe(true);
    expect(runtime.getStatus().shared).toBe(false);
    expect(daemon.status.sessionCount).toBe(0);
    expect(events).toHaveLength(0);
  });

  it("forwards agent, message, tool, and interaction events with sequence ordering", async () => {
    const { pi, runtime, daemon, events } = await startSharedRuntime();
    const sessionTarget = target(runtime.getStatus());

    await pi.emit("agent_start");
    await waitFor(() => daemon.sessions[0]?.session.state === "running", 2_000, "running state");

    const message = assistantMessage([{ type: "text", text: "hello" }], 1_700_000_001_000);
    await pi.emit("message_start", { message });
    await pi.emit("message_update", {
      message,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "hello",
        partial: message,
      },
    });
    await pi.emit("message_end", { message });
    await pi.emit("tool_execution_start", {
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "a.txt" },
    });
    await pi.emit("tool_execution_update", {
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "a.txt" },
      partialResult: { content: [{ type: "text", text: "partial" }] },
    });
    await pi.emit("tool_execution_end", {
      toolCallId: "tool-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "done" }] },
      isError: false,
      durationMs: 5,
    });
    await pi.emit("ui_prompt_start", { kind: "confirm", title: "Continue?" });
    await waitFor(() => daemon.sessions[0]?.session.state === "waiting", 2_000, "waiting state");
    await pi.emit("ui_prompt_end", { kind: "confirm", title: "Continue?" });
    await pi.emit("agent_end", { messages: [message] });
    await waitFor(
      () => daemon.sessions[0]?.session.state === "running",
      2_000,
      "non-idle agent end",
    );
    await pi.emit("agent_settled", { aborted: false });

    await waitFor(
      () => events.some((event) => event.event.type === "agent.settled"),
      2_000,
      "forwarded events",
    );

    const eventTypes = events.map((event) => event.event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        "agent.started",
        "message.started",
        "message.delta",
        "message.completed",
        "tool.started",
        "tool.updated",
        "tool.completed",
        "interaction.waiting",
        "interaction.resolved",
        "agent.ended",
        "agent.settled",
      ]),
    );
    expect(events.every((event) => event.instanceId === sessionTarget.instanceId)).toBe(true);
    expect(events.map((event) => event.sequence)).toEqual(
      [...events].map((event) => event.sequence).sort((left, right) => left - right),
    );
    expect(new Set(events.map((event) => event.sequence)).size).toBe(events.length);

    const completed = events.find((event) => event.event.type === "message.completed");
    expect(completed?.event).toMatchObject({
      type: "message.completed",
      replace: true,
      message: { kind: "assistant", content: [{ type: "text", text: "hello" }] },
    });
    expect(events.filter((event) => event.event.type === "message.completed")).toHaveLength(1);

    await waitFor(() => daemon.sessions[0]?.session.state === "idle", 2_000, "idle state");
  });

  it("increments generation on branch changes and updates the daemon registration", async () => {
    const { pi, runtime, daemon, events } = await startSharedRuntime();
    const oldTarget = target(runtime.getStatus());

    await pi.emit("session_tree", { newLeafId: "leaf-2", oldLeafId: "leaf-1" });

    await waitFor(
      () => daemon.sessions[0]?.session.generation === oldTarget.generation + 1,
      2_000,
      "generation update",
    );

    const newTarget = target(runtime.getStatus());
    expect(newTarget.generation).toBe(oldTarget.generation + 1);

    await expect(
      daemon.routeCommand({
        type: "session.snapshot",
        payload: { target: oldTarget },
      }),
    ).rejects.toMatchObject({ code: "stale_session_generation" });

    await waitFor(
      () => events.some((event) => event.event.type === "session.branch_changed"),
      2_000,
      "branch event",
    );
  });

  it("registers multiple independent Pi instances and routes commands per owner", async () => {
    const { daemon, directory } = await startDaemon();
    const piA = new MockPi();
    const piB = new MockPi();
    piA.sessionManager.sessionId = "session-a";
    piB.sessionManager.sessionId = "session-b";
    const runtimeA = createRuntime(piA, directory);
    const runtimeB = createRuntime(piB, directory);

    await piA.emit("session_start", { reason: "startup" });
    await piB.emit("session_start", { reason: "startup" });
    await piA.invokeCommand("enable");
    await piB.invokeCommand("enable");
    await piA.invokeCommand("share");
    await piB.invokeCommand("share");

    await waitFor(() => daemon.status.sessionCount === 2, 2_000, "two registrations");

    const targetA = target(runtimeA.getStatus());
    const targetB = target(runtimeB.getStatus());
    expect(targetA.instanceId).not.toBe(targetB.instanceId);

    await daemon.routeCommand({
      type: "session.prompt",
      payload: { target: targetA, message: "for A" },
    });

    expect(piA.sentMessages.at(-1)?.content).toBe("for A");
    expect(piB.sentMessages).toHaveLength(0);

    await piA.emit("session_shutdown", { reason: "quit" });
    await waitFor(() => daemon.status.sessionCount === 1, 2_000, "owner cleanup");
    expect(daemon.sessions[0]?.session.sessionId).toBe("session-b");

    await daemon.routeCommand({
      type: "session.prompt",
      payload: { target: targetB, message: "for B" },
    });
    expect(piB.sentMessages.at(-1)?.content).toBe("for B");
  });

  it("restores explicit sharing after a daemon restart", async () => {
    const { runtime, daemon, directory } = await startSharedRuntime();
    const originalTarget = target(runtime.getStatus());

    await daemon.stop("restart");

    const restarted = await startDaemonAt(directory);
    await waitFor(
      () =>
        restarted.daemon.status.sessionCount === 1 && restarted.daemon.sessions[0]?.shared === true,
      3_000,
      "sharing restoration",
    );

    expect(restarted.daemon.sessions[0]?.control).toBe(true);
    expect(restarted.daemon.sessions[0]?.session.generation).toBe(originalTarget.generation);
    expect(restarted.daemon.sessions[0]?.session.instanceId).toBe(originalTarget.instanceId);
  });

  it("cleans up its registration on session shutdown and does not affect other sessions", async () => {
    const first = await startSharedRuntime();
    const second = await startSharedRuntime();

    expect(first.daemon.status.sessionCount).toBe(1);
    expect(second.daemon.status.sessionCount).toBe(1);

    await first.pi.emit("session_shutdown", { reason: "reload" });
    await waitFor(() => first.daemon.status.sessionCount === 0, 2_000, "first cleanup");

    expect(first.runtime.getStatus()).toMatchObject({
      enabled: false,
      shared: false,
      session: undefined,
    });
    expect(second.daemon.status.sessionCount).toBe(1);

    await first.pi.emit("session_start", { reason: "reload" });
    expect(first.runtime.getStatus().enabled).toBe(false);
    expect(first.runtime.getStatus().session?.sessionId).toBe("session-test");
  });

  it("reports the browser binding in local status", async () => {
    const { daemon, directory } = await startDaemon({
      browser: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    const pi = new MockPi();
    const runtime = createRuntime(pi, directory);

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("enable");
    await waitFor(
      () => runtime.getStatus().supervisor?.state === "connected",
      2_000,
      "supervisor connection",
    );

    const port = daemon.status.browser?.port;
    expect(port).toBeGreaterThan(0);

    await pi.invokeCommand("status");
    expect(pi.ui.notifications.at(-1)?.message).toContain(`Browser: 127.0.0.1:${port}`);
  });

  it("creates a usable browser pairing code from the native command", async () => {
    const { daemon, directory } = await startDaemon({
      browser: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    const pi = new MockPi();
    const runtime = createRuntime(pi, directory);

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("enable");
    await pi.invokeCommand("share");
    await waitFor(
      () => runtime.getStatus().supervisor?.state === "connected",
      2_000,
      "supervisor connection",
    );

    const port = daemon.status.browser?.port;
    expect(port).toBeGreaterThan(0);

    await pi.invokeCommand("pair");

    const notification = pi.ui.notifications.at(-1);
    const message = notification?.message ?? "";
    expect(notification?.type).toBe("info");
    expect(message).toContain("Pairing code: ");
    expect(message).toContain("Capabilities: read, control");
    expect(message).toContain(`Open: http://127.0.0.1:${port}`);
    expect(message).not.toContain("No session is shared yet");

    const code = /Pairing code: ([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(message)?.[1];
    expect(code).toBeDefined();

    const origin = `http://127.0.0.1:${port}`;
    const response = await fetch(`${origin}/api/auth/pair`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      authenticated: true,
      capabilities: ["read", "control"],
    });
  });

  it("creates read-only pairing codes and rejects invalid pairing arguments", async () => {
    const { directory } = await startDaemon({
      browser: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    const pi = new MockPi();
    const runtime = createRuntime(pi, directory);

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("enable");
    await waitFor(
      () => runtime.getStatus().supervisor?.state === "connected",
      2_000,
      "supervisor connection",
    );

    await pi.invokeCommand("pair read-only");

    const message = pi.ui.notifications.at(-1)?.message ?? "";
    expect(message.split("\n")).toContain("Capabilities: read");
    expect(message).toContain("No session is shared yet");

    await pi.invokeCommand("pair read-only extra");
    expect(pi.ui.notifications.at(-1)).toMatchObject({
      type: "warning",
      message: "Usage: /steermate pair [read-only]",
    });
  });

  it("refuses to pair before Steermate is enabled", async () => {
    const pi = new MockPi();
    createRuntime(pi, "/tmp/steermate-pi-extension-pair-test");

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("pair");

    expect(pi.ui.notifications.at(-1)?.type).toBe("error");
    expect(pi.ui.notifications.at(-1)?.message).toContain("/steermate enable");
  });

  it("restarts the daemon from the native command and keeps the session shared", async () => {
    const temp = await createTempSocket();
    cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));

    const pi = new MockPi();
    const runtime = createRuntime(pi, temp.dir, {
      autoStart: true,
      daemonEntryPoint: fakeDaemonEntry,
      nodeExecutable: process.execPath,
      startupTimeoutMs: 3_000,
    });

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("enable");
    await pi.invokeCommand("share");

    const firstPid = runtime.getStatus().supervisor?.daemon?.pid;
    expect(firstPid).toBeGreaterThan(0);

    await pi.invokeCommand("restart");

    const status = runtime.getStatus();
    const secondPid = status.supervisor?.daemon?.pid;

    cleanups.push(() => {
      if (secondPid === undefined) {
        return;
      }

      try {
        process.kill(secondPid, "SIGKILL");
      } catch {
        // The daemon already exited.
      }
    });

    expect(pi.ui.notifications.at(-1)?.type).toBe("info");
    expect(pi.ui.notifications.at(-1)?.message).toContain("Steermate daemon restarted");
    expect(status.shared).toBe(true);
    expect(status.control).toBe(true);
    expect(status.supervisor?.state).toBe("connected");
    expect(status.supervisor?.sharing).toEqual({ shared: true, control: true });
    expect(secondPid).toBeGreaterThan(0);
    expect(secondPid).not.toBe(firstPid);
  });

  it("reports a restart failure without dropping sharing", async () => {
    const { pi, runtime } = await startSharedRuntime();

    await pi.invokeCommand("restart");

    expect(pi.ui.notifications.at(-1)?.type).toBe("error");
    expect(pi.ui.notifications.at(-1)?.message).toContain("automatic daemon startup");

    const status = runtime.getStatus();
    expect(status.shared).toBe(true);
    expect(status.control).toBe(true);
    expect(status.supervisor?.state).toBe("connected");
  });

  it("reports local status and supports share without enable", async () => {
    const { pi, runtime } = await startSharedRuntime();

    await pi.invokeCommand("status");
    expect(pi.ui.notifications.at(-1)?.message).toContain("Steermate: enabled");
    expect(pi.ui.notifications.at(-1)?.message).toContain("Browser: disabled");
    expect(pi.ui.statuses.get("steermate")).toContain("connected");

    await pi.invokeCommand("disable");
    expect(runtime.getStatus().enabled).toBe(false);
    expect(pi.ui.statuses.get("steermate")).toBeUndefined();

    await pi.invokeCommand("share");
    expect(pi.ui.notifications.at(-1)?.type).toBe("error");
  });

  it("validates the expose command arguments", async () => {
    const pi = new MockPi();
    createRuntime(pi, "/tmp/steermate-pi-extension-expose-usage-test");

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("expose");

    expect(pi.ui.notifications.at(-1)).toMatchObject({
      type: "warning",
      message: "Usage: /steermate expose [lan|off]",
    });
  });

  it("refuses exposure changes when STEERMATE_EXPOSE overrides the configuration", async () => {
    const previousExpose = process.env.STEERMATE_EXPOSE;
    process.env.STEERMATE_EXPOSE = "loopback";
    cleanups.push(async () => {
      if (previousExpose === undefined) {
        delete process.env.STEERMATE_EXPOSE;
      } else {
        process.env.STEERMATE_EXPOSE = previousExpose;
      }
    });

    const pi = new MockPi();
    createRuntime(pi, "/tmp/steermate-pi-extension-expose-env-test");

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("expose lan");

    expect(pi.ui.notifications.at(-1)?.type).toBe("error");
    expect(pi.ui.notifications.at(-1)?.message).toContain("STEERMATE_EXPOSE");
  });

  it("persists exposure mode and restarts the daemon from the native command", async () => {
    const temp = await createTempSocket();
    cleanups.push(() => rm(temp.dir, { recursive: true, force: true }));

    const configPath = join(temp.dir, "steermate", "config.json");
    const previousConfigPath = process.env.STEERMATE_CONFIG_PATH;
    const previousExpose = process.env.STEERMATE_EXPOSE;
    delete process.env.STEERMATE_EXPOSE;
    process.env.STEERMATE_CONFIG_PATH = configPath;
    cleanups.push(async () => {
      if (previousConfigPath === undefined) {
        delete process.env.STEERMATE_CONFIG_PATH;
      } else {
        process.env.STEERMATE_CONFIG_PATH = previousConfigPath;
      }

      if (previousExpose === undefined) {
        delete process.env.STEERMATE_EXPOSE;
      } else {
        process.env.STEERMATE_EXPOSE = previousExpose;
      }
    });

    const pi = new MockPi();
    const runtime = createRuntime(pi, temp.dir, {
      autoStart: true,
      daemonEntryPoint: fakeDaemonEntry,
      nodeExecutable: process.execPath,
      startupTimeoutMs: 3_000,
    });

    await pi.emit("session_start", { reason: "startup" });
    await pi.invokeCommand("expose lan");

    expect(pi.ui.notifications.at(-1)?.type).toBe("info");
    expect(pi.ui.notifications.at(-1)?.message).toContain("Steermate exposed");
    expect(readSteermateConfigFile(configPath)).toEqual({ expose: "lan" });

    const exposedPid = runtime.getStatus().supervisor?.daemon?.pid;
    cleanups.push(() => {
      if (exposedPid === undefined) {
        return;
      }

      try {
        process.kill(exposedPid, "SIGKILL");
      } catch {
        // The daemon already exited.
      }
    });

    await pi.invokeCommand("expose off");

    expect(pi.ui.notifications.at(-1)?.type).toBe("info");
    expect(pi.ui.notifications.at(-1)?.message).toContain("loopback exposure restored");
    expect(readSteermateConfigFile(configPath)).toEqual({ expose: "loopback" });

    const loopbackPid = runtime.getStatus().supervisor?.daemon?.pid;
    cleanups.push(() => {
      if (loopbackPid === undefined) {
        return;
      }

      try {
        process.kill(loopbackPid, "SIGKILL");
      } catch {
        // The daemon already exited.
      }
    });

    expect(loopbackPid).toBeGreaterThan(0);
    expect(loopbackPid).not.toBe(exposedPid);
  });
});
