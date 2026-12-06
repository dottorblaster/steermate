import { describe, expect, it } from "vitest";

import {
  BrowserRequestEnvelopeSchema,
  BrowserServerMessageSchema,
  BrowserSessionEventMessageSchema,
} from "./browser.js";
import { BrowserSessionSummarySchema } from "./browserSession.js";
import { SessionSubscribeResultSchema } from "./commands.js";
import { BrowserStreamIdentitySchema, browserStreamKey } from "./browserEvents.js";
import { SessionSnapshotSchema } from "./snapshot.js";

const stream = BrowserStreamIdentitySchema.parse({
  daemonInstanceId: "daemon-1",
  instanceId: "instance-1",
  sessionId: "session-1",
  generation: 1,
});

const session = {
  instanceId: "instance-1",
  sessionId: "session-1",
  generation: 1,
  pid: 123,
  cwd: "/tmp/project",
  name: "project",
  model: "model",
  modelProvider: "provider",
  modelId: "model-id",
  state: "running" as const,
  startedAt: 1_000,
  lastActivityAt: 2_000,
};

const snapshot = SessionSnapshotSchema.parse({
  session: {
    instanceId: "instance-1",
    sessionId: "session-1",
    generation: 1,
    pid: 123,
    cwd: "/tmp/project",
    state: "running",
    startedAt: 1_000,
    lastActivityAt: 2_000,
  },
  branch: { leafId: "leaf", entryCount: 0 },
  messages: [],
  sequenceWatermark: 4,
  capturedAt: 3_000,
  truncated: false,
});

describe("browser protocol", () => {
  it("defines normalized shared-session summaries", () => {
    expect(
      BrowserSessionSummarySchema.parse({
        ...session,
        shared: true,
        control: true,
        connectionState: "connected",
      }),
    ).toMatchObject({ shared: true, control: true, connectionState: "connected" });

    expect(() =>
      BrowserSessionSummarySchema.parse({
        ...session,
        shared: false,
        control: false,
        connectionState: "connected",
      }),
    ).toThrow();
  });

  it("defines daemon-scoped stream identities and keys", () => {
    expect(browserStreamKey(stream)).toBe("daemon-1:instance-1:session-1:1");
    expect(() => BrowserStreamIdentitySchema.parse({ ...stream, generation: -1 })).toThrow();
  });

  it("validates snapshot and replay subscription outcomes", () => {
    const snapshotResult = SessionSubscribeResultSchema.parse({
      subscriptionId: "sub-1",
      stream,
      mode: "snapshot",
      snapshot,
    });
    expect(snapshotResult.mode).toBe("snapshot");

    const replayResult = SessionSubscribeResultSchema.parse({
      subscriptionId: "sub-2",
      stream,
      mode: "replay",
      replay: {
        fromSequence: 5,
        toSequence: 5,
        events: [
          {
            stream,
            sequence: 5,
            timestamp: 3_000,
            event: { type: "session.notice", level: "info", message: "replayed" },
          },
        ],
      },
    });
    expect(replayResult.replay?.events[0]?.sequence).toBe(5);
  });

  it("validates browser requests and server push messages", () => {
    expect(
      BrowserRequestEnvelopeSchema.parse({
        type: "request",
        requestId: "request-1",
        timestamp: 1_000,
        command: { type: "sessions.list", payload: {} },
      }),
    ).toMatchObject({ command: { type: "sessions.list" } });

    expect(
      BrowserSessionEventMessageSchema.parse({
        type: "session_event",
        subscriptionId: "sub-1",
        stream,
        sequence: 1,
        timestamp: 1_000,
        event: { type: "agent.started" },
      }).sequence,
    ).toBe(1);

    expect(
      BrowserServerMessageSchema.parse({
        type: "session.resync_required",
        subscriptionId: "sub-1",
        reason: "replay_gap",
      }),
    ).toMatchObject({ reason: "replay_gap" });
  });
});
