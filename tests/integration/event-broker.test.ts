import { describe, expect, it } from "vitest";

import { ReplayUnavailableError, SessionEventBroker } from "@steermate/daemon";
import {
  BrowserStreamIdentitySchema,
  EventEnvelopeSchema,
  type BrowserResyncReason,
  type BrowserStreamEvent,
  type EventEnvelope,
} from "@steermate/protocol";

import { makeSession } from "./helpers.js";

const daemonInstanceId = "daemon-test";
const session = makeSession({ state: "running" });
const identity = BrowserStreamIdentitySchema.parse({
  daemonInstanceId,
  instanceId: session.instanceId,
  sessionId: session.sessionId,
  generation: session.generation,
});

function identityWith(overrides: Record<string, unknown>) {
  return BrowserStreamIdentitySchema.parse({ ...identity, ...overrides });
}

function envelope(sequence: number, stream = session): EventEnvelope {
  return EventEnvelopeSchema.parse({
    type: "event",
    instanceId: stream.instanceId,
    sessionId: stream.sessionId,
    generation: stream.generation,
    sequence,
    timestamp: 1_000 + sequence,
    event: { type: "session.notice", level: "info", message: `event-${sequence}` },
  });
}

function collector() {
  const events: BrowserStreamEvent[] = [];
  const resyncs: Array<{ reason: BrowserResyncReason; message?: string }> = [];
  return {
    events,
    resyncs,
    callbacks: {
      deliver: (event: BrowserStreamEvent) => events.push(event),
      resync: (reason: BrowserResyncReason, message?: string) => resyncs.push({ reason, message }),
    },
  };
}

describe("session event broker", () => {
  it("assigns daemon-scoped stream identity and preserves sequence order", () => {
    const broker = new SessionEventBroker({
      daemonInstanceId,
      maxEvents: 10,
      maxBytes: 100_000,
    });
    broker.ensureStream(session);
    const sink = collector();
    const result = broker.subscribeFromSnapshot(identity, 0, "sub-1", "client-1", sink.callbacks);
    broker.activate(result.subscription.id);

    broker.observe(envelope(1));
    broker.observe(envelope(2));

    expect(sink.events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(sink.events[0]?.stream).toEqual(identity);
    expect(broker.getLatestSequence(identity)).toBe(2);
  });

  it("isolates streams and removes subscribers when a session closes", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 10, maxBytes: 100_000 });
    const other = makeSession({ state: "running" });
    broker.ensureStream(session);
    broker.ensureStream(other);
    const sink = collector();
    broker.subscribeFromSnapshot(identity, 0, "sub-1", "client-1", sink.callbacks);
    broker.activate("sub-1");

    broker.observe(envelope(1, other));
    broker.observe(envelope(1, session));
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]?.stream.instanceId).toBe(session.instanceId);

    broker.onSharingRevoked(session);
    expect(sink.resyncs[0]?.reason).toBe("sharing_revoked");
    expect(broker.subscriptionCount).toBe(0);
  });

  it("detects a live sequence gap and requires resynchronization", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 10, maxBytes: 100_000 });
    broker.ensureStream(session);
    const sink = collector();
    broker.subscribeFromSnapshot(identity, 0, "sub-1", "client-1", sink.callbacks);
    broker.activate("sub-1");

    broker.observe(envelope(1));
    broker.observe(envelope(3));

    expect(sink.events.map((event) => event.sequence)).toEqual([1]);
    expect(sink.resyncs[0]?.reason).toBe("replay_gap");
    expect(broker.subscriptionCount).toBe(0);
  });

  it("seals a snapshot checkpoint over earlier gaps and ignores duplicates", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 10, maxBytes: 100_000 });
    broker.ensureStream(session);
    broker.observe(envelope(3));

    const sink = collector();
    broker.subscribeFromSnapshot(identity, 3, "sub-1", "client-1", sink.callbacks);
    broker.activate("sub-1");
    expect(sink.resyncs).toHaveLength(0);

    broker.observe(envelope(3));
    expect(sink.events).toHaveLength(0);

    broker.observe(envelope(4));
    expect(sink.events.map((event) => event.sequence)).toEqual([4]);
  });

  it("detects evicted replay cursors and returns available replays", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 2, maxBytes: 100_000 });
    broker.ensureStream(session);
    broker.observe(envelope(1));
    broker.observe(envelope(2));
    broker.observe(envelope(3));
    broker.observe(envelope(4));

    expect(() =>
      broker.subscribeFromCursor(identity, 0, "sub-old", "client-1", collector().callbacks),
    ).toThrow(ReplayUnavailableError);

    const sink = collector();
    const result = broker.subscribeFromCursor(identity, 3, "sub-new", "client-1", sink.callbacks);
    expect(result.replay.events.map((event) => event.sequence)).toEqual([4]);
    broker.activate("sub-new");
    broker.observe(envelope(5));
    expect(sink.events.map((event) => event.sequence)).toEqual([5]);
  });

  it("G: rejects cursors after a daemon restart or a generation change", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 10, maxBytes: 100_000 });
    broker.ensureStream(session);
    broker.observe(envelope(1));

    expect(() =>
      broker.subscribeFromCursor(
        identityWith({ daemonInstanceId: "daemon-other" }),
        0,
        "sub-1",
        "client-1",
        collector().callbacks,
      ),
    ).toThrow(ReplayUnavailableError);

    expect(() =>
      broker.subscribeFromCursor(
        identityWith({ generation: identity.generation + 1 }),
        0,
        "sub-2",
        "client-1",
        collector().callbacks,
      ),
    ).toThrow(ReplayUnavailableError);

    const restarted = new SessionEventBroker({
      daemonInstanceId: "daemon-restarted",
      maxEvents: 10,
      maxBytes: 100_000,
    });
    restarted.ensureStream(session);

    expect(() =>
      restarted.subscribeFromCursor(identity, 0, "sub-3", "client-1", collector().callbacks),
    ).toThrow(ReplayUnavailableError);
  });

  it("bounds buffered bytes and reports stream buffer eviction", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 10, maxBytes: 250 });
    broker.ensureStream(session);
    broker.observe(envelope(1));
    broker.observe(envelope(2));
    broker.observe(envelope(3));

    expect(() =>
      broker.subscribeFromCursor(identity, 0, "sub-1", "client-1", collector().callbacks),
    ).toThrow(ReplayUnavailableError);
  });

  it("removes all subscriptions for a disconnected browser", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 10, maxBytes: 100_000 });
    broker.ensureStream(session);
    broker.subscribeFromSnapshot(identity, 0, "sub-1", "client-1", collector().callbacks);
    broker.subscribeFromSnapshot(identity, 0, "sub-2", "client-1", collector().callbacks);
    broker.subscribeFromSnapshot(identity, 0, "sub-3", "client-2", collector().callbacks);

    broker.removeClient("client-1");
    expect(broker.subscriptionCount).toBe(1);
  });

  it("does not deliver duplicates or out-of-order events after reconnect", () => {
    const broker = new SessionEventBroker({ daemonInstanceId, maxEvents: 10, maxBytes: 100_000 });
    broker.ensureStream(session);
    broker.observe(envelope(1));
    broker.observe(envelope(2));
    const sink = collector();
    const result = broker.subscribeFromCursor(identity, 2, "sub-1", "client-1", sink.callbacks);
    expect(result.replay.events).toEqual([]);
    broker.activate("sub-1");
    broker.observe(envelope(2));
    broker.observe(envelope(2));
    broker.observe(envelope(3));
    expect(sink.events.map((event) => event.sequence)).toEqual([3]);
  });
});
