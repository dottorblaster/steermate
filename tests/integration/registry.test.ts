import { describe, expect, it } from "vitest";

import { SessionRegistry } from "@steermate/daemon";
import { ConnectionIdSchema, SessionIdSchema, type SessionInfo } from "@steermate/protocol";

import { identityOf, makeSession } from "./helpers.js";

function connection(id: string) {
  return ConnectionIdSchema.parse(id);
}

describe("session registry", () => {
  it("registers, updates, lists, and finds sessions", () => {
    const registry = new SessionRegistry();
    const session = makeSession();

    const created = registry.register(connection("connection-a"), session, 1_000);

    expect(created.created).toBe(true);
    expect(created.updated).toBe(false);
    expect(registry.size).toBe(1);
    expect(registry.find(session.instanceId)?.session.instanceId).toBe(session.instanceId);
    expect(registry.list()).toEqual([session]);
  });

  it("supports multiple instances sharing one persistent session id", () => {
    const registry = new SessionRegistry();
    const sessionA = makeSession({ sessionId: SessionIdSchema.parse("shared-session") });
    const sessionB = makeSession({ sessionId: SessionIdSchema.parse("shared-session") });

    registry.register(connection("connection-a"), sessionA, 1_000);
    registry.register(connection("connection-b"), sessionB, 1_000);

    expect(registry.size).toBe(2);
    expect(registry.list().map((session) => session.sessionId)).toEqual([
      "shared-session",
      "shared-session",
    ]);
  });

  it("allows multiple instances from the same connection", () => {
    const registry = new SessionRegistry();
    const connectionId = connection("connection-a");
    registry.register(connectionId, makeSession(), 1_000);
    registry.register(connectionId, makeSession(), 1_000);

    expect(registry.size).toBe(2);
  });

  it("updates metadata idempotently for the same connection", () => {
    const registry = new SessionRegistry();
    const connectionId = connection("connection-a");
    const session = makeSession({ name: "old", model: "model-a" });
    registry.register(connectionId, session, 1_000);

    const result = registry.register(
      connectionId,
      { ...session, name: "new", model: "model-b", state: "running" } as SessionInfo,
      2_000,
    );

    expect(result.created).toBe(false);
    expect(result.updated).toBe(true);
    expect(registry.find(session.instanceId)?.session.name).toBe("new");
    expect(registry.find(session.instanceId)?.session.state).toBe("running");
    expect(registry.find(session.instanceId)?.lastHeartbeatAt).toBe(2_000);
  });

  it("rejects a registration owned by another connection", () => {
    const registry = new SessionRegistry();
    const session = makeSession();
    registry.register(connection("connection-a"), session, 1_000);

    expect(() => registry.register(connection("connection-b"), session, 2_000)).toThrowError(
      expect.objectContaining({ code: "registration_owner_mismatch" }),
    );
  });

  it("enforces generation monotonicity and session binding rules", () => {
    const registry = new SessionRegistry();
    const connectionId = connection("connection-a");
    const session = makeSession({ generation: 2 });
    registry.register(connectionId, session, 1_000);

    expect(() =>
      registry.register(connectionId, { ...session, generation: 1 }, 2_000),
    ).toThrowError(expect.objectContaining({ code: "stale_session_generation" }));

    expect(() =>
      registry.register(
        connectionId,
        { ...session, sessionId: SessionIdSchema.parse("different-session") },
        2_000,
      ),
    ).toThrowError(expect.objectContaining({ code: "registration_conflict" }));

    const updated = registry.register(
      connectionId,
      { ...session, sessionId: SessionIdSchema.parse("different-session"), generation: 3 },
      2_000,
    );
    expect(updated.created).toBe(false);
    expect(registry.find(session.instanceId)?.session.sessionId).toBe("different-session");
    expect(registry.find(session.instanceId)?.session.generation).toBe(3);
  });

  it("requires updates to target an existing registration", () => {
    const registry = new SessionRegistry();

    expect(() => registry.update(connection("connection-a"), makeSession(), 1_000)).toThrowError(
      expect.objectContaining({ code: "registration_not_found" }),
    );
  });

  it("updates sharing permissions with ownership and generation validation", () => {
    const registry = new SessionRegistry();
    const session = makeSession();
    registry.register(connection("connection-a"), session, 1_000);

    const updated = registry.setSharing(
      connection("connection-a"),
      identityOf(session),
      true,
      true,
      2_000,
    );
    expect(updated.shared).toBe(true);
    expect(updated.control).toBe(true);

    expect(() =>
      registry.setSharing(connection("connection-b"), identityOf(session), true, true, 3_000),
    ).toThrowError(expect.objectContaining({ code: "registration_owner_mismatch" }));

    expect(() =>
      registry.setSharing(
        connection("connection-a"),
        { ...identityOf(session), generation: 1 },
        true,
        true,
        3_000,
      ),
    ).toThrowError(expect.objectContaining({ code: "stale_session_generation" }));

    expect(() =>
      registry.setSharing(connection("connection-a"), identityOf(session), false, true, 3_000),
    ).toThrowError(expect.objectContaining({ code: "registration_conflict" }));
  });

  it("unregisters only the owning connection and matching identity", () => {
    const registry = new SessionRegistry();
    const session = makeSession();
    registry.register(connection("connection-a"), session, 1_000);

    expect(() =>
      registry.unregister(connection("connection-b"), identityOf(session), 2_000),
    ).toThrowError(expect.objectContaining({ code: "registration_owner_mismatch" }));

    expect(() =>
      registry.unregister(
        connection("connection-a"),
        { ...identityOf(session), generation: 1 },
        2_000,
      ),
    ).toThrowError(expect.objectContaining({ code: "stale_session_generation" }));

    expect(() =>
      registry.unregister(
        connection("connection-a"),
        { ...identityOf(session), sessionId: SessionIdSchema.parse("wrong") },
        2_000,
      ),
    ).toThrowError(expect.objectContaining({ code: "invalid_session_identity" }));

    const removed = registry.unregister(connection("connection-a"), identityOf(session), 2_000);
    expect(removed.session.instanceId).toBe(session.instanceId);
    expect(registry.size).toBe(0);
  });

  it("updates heartbeat liveness without changing agent activity", () => {
    const registry = new SessionRegistry();
    const connectionId = connection("connection-a");
    const session = makeSession({ lastActivityAt: 500 });
    registry.register(connectionId, session, 1_000);

    const result = registry.heartbeat(connectionId, identityOf(session), 2_000);
    const record = registry.find(session.instanceId);

    expect(result.receivedAt).toBe(2_000);
    expect(record?.lastHeartbeatAt).toBe(2_000);
    expect(record?.session.lastActivityAt).toBe(500);
    expect(record?.heartbeatCount).toBe(1);
  });

  it("rejects heartbeats for unregistered instances", () => {
    const registry = new SessionRegistry();

    expect(() =>
      registry.heartbeat(connection("connection-a"), identityOf(makeSession()), 1_000),
    ).toThrowError(expect.objectContaining({ code: "registration_not_found" }));
  });

  it("rejects heartbeats from other connections or stale targets", () => {
    const registry = new SessionRegistry();
    const session = makeSession();
    registry.register(connection("connection-a"), session, 1_000);

    expect(() =>
      registry.heartbeat(connection("connection-b"), identityOf(session), 2_000),
    ).toThrowError(expect.objectContaining({ code: "registration_owner_mismatch" }));

    expect(() =>
      registry.heartbeat(
        connection("connection-a"),
        { ...identityOf(session), generation: 1 },
        2_000,
      ),
    ).toThrowError(expect.objectContaining({ code: "stale_session_generation" }));

    expect(() =>
      registry.heartbeat(
        connection("connection-a"),
        { ...identityOf(session), sessionId: SessionIdSchema.parse("wrong") },
        2_000,
      ),
    ).toThrowError(expect.objectContaining({ code: "invalid_session_identity" }));
  });

  it("expires stale registrations", () => {
    const registry = new SessionRegistry();
    const oldSession = makeSession({ startedAt: 1 });
    const freshSession = makeSession({ startedAt: 2 });
    registry.register(connection("connection-a"), oldSession, 1_000);
    registry.register(connection("connection-b"), freshSession, 3_000);

    const expired = registry.expireStale(3_500, 1_000);

    expect(expired.map((record) => record.session.instanceId)).toEqual([oldSession.instanceId]);
    expect(registry.size).toBe(1);
    expect(registry.find(freshSession.instanceId)).toBeDefined();
  });

  it("removes all registrations belonging to a disconnected connection", () => {
    const registry = new SessionRegistry();
    const connectionId = connection("connection-a");
    registry.register(connectionId, makeSession(), 1_000);
    registry.register(connectionId, makeSession(), 1_000);
    registry.register(connection("connection-b"), makeSession(), 1_000);

    const removed = registry.removeConnection(connectionId);

    expect(removed).toHaveLength(2);
    expect(registry.size).toBe(1);
    expect(registry.removeConnection(connectionId)).toEqual([]);
  });

  it("allows re-registration after cleanup and rejects invalid payloads", () => {
    const registry = new SessionRegistry();
    const connectionId = connection("connection-a");
    const session = makeSession();
    registry.register(connectionId, session, 1_000);
    registry.removeConnection(connectionId);

    expect(registry.register(connection("connection-b"), session, 2_000).created).toBe(true);

    expect(() =>
      registry.register(connectionId, { ...makeSession(), pid: 0 } as SessionInfo, 3_000),
    ).toThrow();
  });
});
