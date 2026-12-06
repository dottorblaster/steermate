import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { SessionIdentitySchema, type BrowserCommand, type SessionInfo } from "@steermate/protocol";

import {
  BrowserTestClient,
  cleanupBrowserHarnesses,
  isRecord,
  snapshotOf,
  startBrowserHarness,
  startExtension,
} from "./browser-helpers.js";
import { identityOf, makeSession } from "./helpers.js";

afterEach(async () => {
  await cleanupBrowserHarnesses();
});

function targetOf(session: SessionInfo) {
  return identityOf(session);
}

describe("browser WebSocket gateway", () => {
  it("rejects unauthenticated and cross-origin upgrades", async () => {
    const harness = await startBrowserHarness();
    const wsUrl = `${harness.baseUrl.replace(/^http/, "ws")}/ws`;

    expect(await upgradeStatus(wsUrl, { Origin: harness.origin })).toBe(401);

    const client = await BrowserTestClient.paired(harness);
    expect(
      await upgradeStatus(wsUrl, {
        Origin: "http://evil.example",
        Cookie: client.cookie ?? "",
      }),
    ).toBe(403);
  });

  it("lists only shared sessions and enforces read/control capabilities", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSession({ state: "running" }),
      snapshot: snapshotOf(makeSession({ state: "running" }), 0),
    });
    const target = targetOf(extension.session);
    extension.setSnapshot(snapshotOf(extension.session, 0));

    const full = await BrowserTestClient.paired(harness);
    await full.connect();
    const list = await full.request({ type: "sessions.list", payload: {} });
    expect(list.ok).toBe(true);
    const sessions = (list.result as { sessions: Array<Record<string, unknown>> }).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      instanceId: extension.session.instanceId,
      shared: true,
      control: true,
      connectionState: "connected",
    });

    const prompt = await full.request({
      type: "session.prompt",
      payload: { target, message: "hello" },
    });
    expect(prompt.ok).toBe(true);
    expect((prompt.result as { status: string }).status).toBe("accepted");
    expect(extension.commands.at(-1)?.type).toBe("session.prompt");

    const readOnlyGrant = await harness.browserServer.createPairing(["read"]);
    const readOnly = await BrowserTestClient.paired(harness, readOnlyGrant.code);
    await readOnly.connect();
    const denied = await readOnly.request({
      type: "session.prompt",
      payload: { target, message: "hello" },
    });
    expect(denied.ok).toBe(false);
    expect((denied.error as { code: string }).code).toBe("not_authorized");

    readOnly.close();
    full.close();
  });

  it("subscribes with a synchronized snapshot and delivers ordered live events", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSession({ state: "running" }),
      snapshot: snapshotOf(makeSession({ state: "running" }), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const target = targetOf(extension.session);
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();

    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: { target },
    });
    expect(subscribed.ok).toBe(true);
    const result = subscribed.result as {
      subscriptionId: string;
      mode: string;
      stream: { daemonInstanceId: string };
      snapshot: { sequenceWatermark: number };
    };
    expect(result.mode).toBe("snapshot");
    expect(result.stream.daemonInstanceId).toBe(harness.daemon.instanceId);
    expect(result.snapshot.sequenceWatermark).toBe(0);

    extension.sendEvent();
    extension.sendEvent();
    const first = await browser.nextSessionEvent();
    const second = await browser.nextSessionEvent();
    expect(first.subscriptionId).toBe(result.subscriptionId);
    expect(first.sequence).toBe(1);
    expect(second.sequence).toBe(2);
    expect(first.stream.instanceId).toBe(extension.session.instanceId);

    browser.close();
  });

  it("isolates sessions and revokes subscriptions when sharing ends", async () => {
    const harness = await startBrowserHarness();
    const first = await startExtension(harness.daemon, {
      session: makeSession({ state: "running" }),
      snapshot: snapshotOf(makeSession({ state: "running" }), 0),
    });
    first.setSnapshot(snapshotOf(first.session, 0));
    const second = await startExtension(harness.daemon, {
      session: makeSession({ state: "running" }),
      snapshot: snapshotOf(makeSession({ state: "running" }), 0),
    });
    second.setSnapshot(snapshotOf(second.session, 0));

    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(first.session) },
    });
    expect(subscribed.ok).toBe(true);

    second.sendEvent();
    first.sendEvent();
    const event = await browser.nextSessionEvent();
    expect(event.sequence).toBe(1);
    expect(event.stream.instanceId).toBe(first.session.instanceId);

    await first.client.request({
      type: "extension.setSharing",
      payload: { target: identityOf(first.session), shared: false, control: false },
    });
    const resync = await browser.nextResync();
    expect(resync.reason).toBe("sharing_revoked");

    const list = await browser.request({ type: "sessions.list", payload: {} });
    const sessions = (list.result as { sessions: unknown[] }).sessions;
    expect(sessions).toHaveLength(1);

    const denied = await browser.request({
      type: "session.snapshot",
      payload: { target: targetOf(first.session) },
    });
    expect(denied.ok).toBe(false);
    expect((denied.error as { code: string }).code).toBe("sharing_disabled");

    browser.close();
  });

  it("rejects stale generations and unknown targets without exposing sessions", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSession({ state: "running", generation: 2 }),
      snapshot: snapshotOf(makeSession({ state: "running", generation: 2 }), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();

    const stale = await browser.request({
      type: "session.snapshot",
      payload: { target: { ...identityOf(extension.session), generation: 1 } },
    });
    expect(stale.ok).toBe(false);
    expect((stale.error as { code: string }).code).toBe("stale_session_generation");

    const unknown = await browser.request({
      type: "session.snapshot",
      payload: {
        target: SessionIdentitySchema.parse({
          ...identityOf(extension.session),
          instanceId: "missing",
        }),
      },
    });
    expect(unknown.ok).toBe(false);
    expect((unknown.error as { code: string }).code).toBe("sharing_disabled");

    browser.close();
  });

  it("deduplicates repeated request ids and closes revoked authentication", async () => {
    const harness = await startBrowserHarness();
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();

    const command: BrowserCommand = { type: "sessions.list", payload: {} };
    const requestId = "duplicate-request";
    const first = await browser.requestWithId(command, requestId);
    const second = await browser.requestWithId(command, requestId);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);

    const closed = new Promise<void>((resolve) => {
      browser.ws?.once("close", () => resolve());
    });
    const response = await browser.logout();
    expect(response.status).toBe(200);
    await closed;
    expect((await browser.authState()).authenticated).toBe(false);
  });

  it("routes steering, follow-up, cancellation, and rejects a disconnected instance", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSession({ state: "running" }),
      snapshot: snapshotOf(makeSession({ state: "running" }), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const target = targetOf(extension.session);
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();

    for (const [type, message] of [
      ["session.steer", "steer"],
      ["session.followUp", "follow"],
    ] as const) {
      const response = await browser.request({
        type,
        payload: { target, message },
      });
      expect(response.ok).toBe(true);
    }

    const abort = await browser.request({ type: "session.abort", payload: { target } });
    expect(abort.ok).toBe(true);
    expect(extension.commands.map((command) => command.type)).toEqual([
      "session.steer",
      "session.followUp",
      "session.abort",
    ]);

    await extension.client.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const disconnected = await browser.request({
      type: "session.prompt",
      payload: { target, message: "too late" },
    });
    expect(disconnected.ok).toBe(false);
    expect((disconnected.error as { code: string }).code).toBe("sharing_disabled");
    browser.close();
  });

  it("enforces frame and concurrent connection limits", async () => {
    const harness = await startBrowserHarness(undefined, {
      maxMessageBytes: 512,
      maxHttpBodyBytes: 512,
      maxConnections: 1,
    });
    const first = await BrowserTestClient.paired(harness);
    await first.connect();

    const second = await BrowserTestClient.paired(harness);
    const status = await upgradeStatus(`${harness.baseUrl.replace(/^http/, "ws")}/ws`, {
      Origin: harness.origin,
      Cookie: second.cookie ?? "",
    });
    expect(status).toBe(429);

    const closed = new Promise<number>((resolve) => {
      first.ws?.once("close", (code) => resolve(code));
    });
    first.send({
      type: "request",
      requestId: "oversized",
      timestamp: Date.now(),
      command: { type: "sessions.list", payload: { x: "x".repeat(1_000) } },
    });
    expect(await closed).toBe(1009);
  });
  it("does not let an idle browser connection prevent idle shutdown", async () => {
    const harness = await startBrowserHarness({ idleShutdownTimeoutMs: 100 });
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();

    const reason = await Promise.race([
      harness.daemon.waitForStop(),
      new Promise<string>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Idle shutdown did not occur")), 2_000),
      ),
    ]);
    expect(reason).toBe("idle");
    expect(harness.daemon.status.state).toBe("stopped");
  });
  it("rejects malformed and unsupported messages without crashing", async () => {
    const harness = await startBrowserHarness();
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();

    browser.send({
      type: "request",
      requestId: "bad",
      timestamp: Date.now(),
      command: { type: "nope" },
    });
    const protocolError = await browser.next(
      (message) => isRecord(message) && message.type === "protocol_error",
    );
    expect(protocolError).toMatchObject({ type: "protocol_error" });
    expect(await browser.authState()).toMatchObject({ authenticated: true });
    browser.close();
  });
});

function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("Timed out waiting for upgrade rejection"));
    }, 2_000);
    timer.unref();
    ws.once("unexpected-response", (_request, response) => {
      clearTimeout(timer);
      ws.terminate();
      resolve(response.statusCode ?? 0);
    });
    ws.once("open", () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error("Expected the upgrade to be rejected"));
    });
    ws.once("error", () => undefined);
  });
}
