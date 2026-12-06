import { afterEach, describe, expect, it } from "vitest";

import {
  EventEnvelopeSchema,
  SessionInfoSchema,
  SnapshotMessageSchema,
  type BrowserStreamIdentity,
  type EventEnvelope,
  type SessionInfo,
  type SnapshotMessage,
} from "@steermate/protocol";

import {
  BrowserTestClient,
  cleanupBrowserHarnesses,
  snapshotOf,
  startBrowserHarness,
  startExtension,
} from "./browser-helpers.js";
import { identityOf, makeEvent, makeSession, waitFor } from "./helpers.js";

afterEach(async () => {
  await cleanupBrowserHarnesses();
});

function targetOf(session: SessionInfo) {
  return identityOf(session);
}

function userMessage(id: string, text: string): SnapshotMessage {
  return SnapshotMessageSchema.parse({
    kind: "user",
    id,
    timestamp: 1_700_000_000_000,
    content: [{ type: "text", text }],
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("snapshot and event synchronization", () => {
  it("A: an event before snapshot capture is represented only in the snapshot", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: snapshotOf(makeSessionForSync(), 1, [userMessage("m1", "before")]),
    });
    extension.setSnapshot(snapshotOf(extension.session, 1, [userMessage("m1", "before")]));
    extension.sendEvent();

    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    expect(subscribed.ok).toBe(true);
    const snapshot = (subscribed.result as { snapshot: { sequenceWatermark: number } }).snapshot;
    expect(snapshot.sequenceWatermark).toBe(1);

    extension.sendEvent();
    const event = await browser.nextSessionEvent();
    expect(event.sequence).toBe(2);
    browser.close();
  });

  it("B: an event during snapshot capture is replayed exactly once after acknowledgement", async () => {
    const harness = await startBrowserHarness();
    const gate = deferred<void>();
    let snapshotStarted = false;
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: async () => {
        snapshotStarted = true;
        await gate.promise;
        return snapshotOf(extension.session, 0);
      },
    });

    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const pending = browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    await waitFor(() => snapshotStarted, 2_000, "snapshot capture start");
    extension.sendEvent();
    gate.resolve();

    const subscribed = await pending;
    expect(subscribed.ok).toBe(true);
    expect(
      (subscribed.result as { snapshot: { sequenceWatermark: number } }).snapshot.sequenceWatermark,
    ).toBe(0);
    const event = await browser.nextSessionEvent();
    expect(event.sequence).toBe(1);
    browser.close();
  });

  it("C: an event after checkpoint creation but before browser delivery is buffered", async () => {
    const harness = await startBrowserHarness();
    const holder: { extension?: Awaited<ReturnType<typeof startExtension>> } = {};
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: () => {
        holder.extension?.sendEvent();
        return snapshotOf(extension.session, 0);
      },
    });
    holder.extension = extension;

    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    expect(subscribed.ok).toBe(true);
    const event = await browser.nextSessionEvent();
    expect(event.sequence).toBe(1);
    browser.close();
  });

  it("D: interleaved tool events preserve tool identity and order", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: snapshotOf(makeSessionForSync(), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });

    extension.sendEvent((_session, sequence) =>
      EventEnvelopeSchema.parse({
        type: "event",
        instanceId: extension.session.instanceId,
        sessionId: extension.session.sessionId,
        generation: extension.session.generation,
        sequence,
        timestamp: Date.now(),
        event: {
          type: "tool.started",
          toolCallId: "tool-a",
          toolName: "read",
          arguments: { path: "a" },
        },
      }),
    );
    extension.sendEvent((_session, sequence) =>
      EventEnvelopeSchema.parse({
        type: "event",
        instanceId: extension.session.instanceId,
        sessionId: extension.session.sessionId,
        generation: extension.session.generation,
        sequence,
        timestamp: Date.now(),
        event: {
          type: "tool.started",
          toolCallId: "tool-b",
          toolName: "grep",
          arguments: { pattern: "x" },
        },
      }),
    );
    extension.sendEvent((_session, sequence) =>
      EventEnvelopeSchema.parse({
        type: "event",
        instanceId: extension.session.instanceId,
        sessionId: extension.session.sessionId,
        generation: extension.session.generation,
        sequence,
        timestamp: Date.now(),
        event: {
          type: "tool.completed",
          toolCallId: "tool-a",
          toolName: "read",
          content: [{ type: "text", text: "done" }],
          isError: false,
        },
      }),
    );

    const events = [
      await browser.nextSessionEvent(),
      await browser.nextSessionEvent(),
      await browser.nextSessionEvent(),
    ];
    expect(events.map((event) => event.event.type)).toEqual([
      "tool.started",
      "tool.started",
      "tool.completed",
    ]);
    expect(events[2]?.event).toMatchObject({ toolCallId: "tool-a", isError: false });
    browser.close();
  });

  it("replays events after a reconnect cursor and then returns to live delivery", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: snapshotOf(makeSessionForSync(), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const first = await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    expect(first.ok).toBe(true);
    const stream = (first.result as { stream: BrowserStreamIdentity }).stream;
    extension.sendEvent();
    const initial = await browser.nextSessionEvent();
    expect(initial.sequence).toBe(1);
    browser.close();

    extension.sendEvent();
    extension.sendEvent();
    await browser.connect();
    const resumed = await browser.request({
      type: "session.subscribe",
      payload: {
        target: targetOf(extension.session),
        afterSequence: 1,
        stream,
      },
    });
    expect(resumed.ok).toBe(true);
    const replay = resumed.result as {
      mode: string;
      replay: { events: Array<{ sequence: number }> };
    };
    expect(replay.mode).toBe("replay");
    expect(replay.replay.events.map((event) => event.sequence)).toEqual([2, 3]);

    extension.sendEvent();
    const live = await browser.nextSessionEvent();
    expect(live.sequence).toBe(4);
    browser.close();
  });

  it("E: replay gap after buffer eviction requires a fresh snapshot", async () => {
    const harness = await startBrowserHarness(undefined, { eventBufferMaxEvents: 1 });
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: snapshotOf(makeSessionForSync(), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const first = await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    expect(first.ok).toBe(true);
    const stream = (first.result as { stream: BrowserStreamIdentity }).stream;
    extension.sendEvent();
    await browser.nextSessionEvent();
    browser.close();

    extension.sendEvent();
    extension.sendEvent();
    await browser.connect();
    const replay = await browser.request({
      type: "session.subscribe",
      payload: {
        target: targetOf(extension.session),
        afterSequence: 1,
        stream,
      },
    });
    expect(replay.ok).toBe(false);
    expect((replay.error as { code: string }).code).toBe("replay_gap");

    extension.setSnapshot(snapshotOf(extension.session, 3));
    const fresh = await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    expect(fresh.ok).toBe(true);
    browser.close();
  });

  it("F: a session generation change invalidates the old stream cursor", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: snapshotOf(makeSessionForSync(), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const first = await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    expect(first.ok).toBe(true);

    const nextSession = { ...extension.session, generation: extension.session.generation + 1 };
    await extension.client.request({
      type: "extension.register",
      payload: { session: nextSession },
    });

    const resync = await browser.nextResync();
    expect(resync.reason).toBe("generation_changed");

    const oldCursor = await browser.request({
      type: "session.subscribe",
      payload: {
        target: targetOf(extension.session),
        afterSequence: 0,
        stream: (first.result as { stream: BrowserStreamIdentity }).stream,
      },
    });
    expect(oldCursor.ok).toBe(false);
    browser.close();
  });

  it("F2: a generation change during snapshot capture cannot form a mixed stream", async () => {
    const harness = await startBrowserHarness();
    const gate = deferred<void>();
    let snapshotStarted = false;
    const oldSession = makeSessionForSync();
    const extension = await startExtension(harness.daemon, {
      session: oldSession,
      snapshot: async () => {
        snapshotStarted = true;
        await gate.promise;
        return snapshotOf(oldSession, 0);
      },
    });

    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const pending = browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(oldSession) },
    });
    await waitFor(() => snapshotStarted, 2_000, "snapshot start");

    await extension.client.request({
      type: "extension.register",
      payload: { session: { ...oldSession, generation: oldSession.generation + 1 } },
    });
    gate.resolve();

    const subscribed = await pending;
    expect(subscribed.ok).toBe(false);
    expect((subscribed.error as { code: string }).code).toBe("stale_session_generation");
    browser.close();
  });

  it("H: an extension disconnect invalidates continuity instead of hiding a gap", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: snapshotOf(makeSessionForSync(), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });

    await extension.client.close();
    const resync = await browser.nextResync();
    expect(resync.reason).toBe("sharing_revoked");
    browser.close();
  });

  it("I: duplicate upstream deliveries do not duplicate reconstructed messages", async () => {
    const harness = await startBrowserHarness();
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: snapshotOf(makeSessionForSync(), 0),
    });
    extension.setSnapshot(snapshotOf(extension.session, 0));
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    await browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });

    const event: EventEnvelope = makeEvent(extension.session, 1, "duplicate");
    extension.client.sendEvent(event);
    extension.client.sendEvent(event);
    const delivered = await browser.nextSessionEvent();
    expect(delivered.sequence).toBe(1);

    extension.nextSequence = 2;
    extension.sendEvent();
    const next = await browser.nextSessionEvent();
    expect(next.sequence).toBe(2);
    browser.close();
  });

  it("J: authentication revocation during snapshot synchronization closes the browser", async () => {
    const harness = await startBrowserHarness();
    const gate = deferred<void>();
    let snapshotStarted = false;
    const extension = await startExtension(harness.daemon, {
      session: makeSessionForSync(),
      snapshot: async () => {
        snapshotStarted = true;
        await gate.promise;
        return snapshotOf(extension.session, 0);
      },
    });
    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();

    const pending = browser.request({
      type: "session.subscribe",
      payload: { target: targetOf(extension.session) },
    });
    await waitFor(() => snapshotStarted, 2_000, "snapshot start");
    const logout = await browser.logout();
    expect(logout.status).toBe(200);
    gate.resolve();
    await expect(pending).rejects.toThrow();
    expect((await browser.authState()).authenticated).toBe(false);
  });
});

function makeSessionForSync(): SessionInfo {
  return SessionInfoSchema.parse({
    ...makeSession({ state: "running" }),
    instanceId: "sync-instance",
    sessionId: "sync-session",
  });
}
