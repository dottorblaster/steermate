import { describe, expect, it } from "vitest";

import {
  ConnectionIdSchema,
  InstanceIdSchema,
  RequestIdSchema,
  SessionGenerationSchema,
  SessionIdentitySchema,
  SessionIdSchema,
  SessionInfoSchema,
} from "./identity.js";

const validSession = {
  instanceId: "instance-1",
  sessionId: "session-1",
  generation: 0,
  pid: 1234,
  cwd: "/home/user/project",
  name: "Refactor auth",
  model: "provider/model",
  state: "idle",
  startedAt: 1_700_000_000_000,
  lastActivityAt: 1_700_000_000_500,
};

describe("session identity", () => {
  it("parses valid session metadata", () => {
    const session = SessionInfoSchema.parse(validSession);

    expect(session.instanceId).toBe("instance-1");
    expect(session.sessionId).toBe("session-1");
    expect(session.generation).toBe(0);
  });

  it("validates identity targets independently of full metadata", () => {
    const identity = SessionIdentitySchema.parse({
      instanceId: "instance-1",
      sessionId: "session-1",
      generation: 3,
    });

    expect(identity.generation).toBe(3);
  });

  it("rejects empty or unsafe identifiers", () => {
    expect(InstanceIdSchema.safeParse("").success).toBe(false);
    expect(InstanceIdSchema.safeParse("has spaces").success).toBe(false);
    expect(InstanceIdSchema.safeParse("line\nbreak").success).toBe(false);
    expect(SessionIdSchema.safeParse("-leading").success).toBe(false);
    expect(ConnectionIdSchema.safeParse("x".repeat(129)).success).toBe(false);
    expect(RequestIdSchema.safeParse("request-1").success).toBe(true);
  });

  it("rejects invalid generations and process metadata", () => {
    expect(SessionGenerationSchema.safeParse(-1).success).toBe(false);
    expect(SessionGenerationSchema.safeParse(1.5).success).toBe(false);
    expect(SessionInfoSchema.safeParse({ ...validSession, generation: -1 }).success).toBe(false);
    expect(SessionInfoSchema.safeParse({ ...validSession, pid: 0 }).success).toBe(false);
    expect(SessionInfoSchema.safeParse({ ...validSession, state: "unknown" }).success).toBe(false);
    expect(SessionInfoSchema.safeParse({ ...validSession, extra: true }).success).toBe(false);
  });
});
