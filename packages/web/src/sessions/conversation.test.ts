import { describe, expect, it } from "vitest";

import {
  BrowserStreamIdentitySchema,
  SessionInfoSchema,
  SessionSnapshotSchema,
  SnapshotMessageSchema,
  type BrowserStreamEvent,
  type SessionEvent,
  type SnapshotMessage,
} from "@steermate/protocol";

import {
  applyReplayEvents,
  applyStreamEvent,
  beginRecovery,
  clearConversation,
  initialConversation,
  loadSnapshot,
} from "./conversation.js";

const session = SessionInfoSchema.parse({
  instanceId: "instance-1",
  sessionId: "session-1",
  generation: 2,
  pid: 123,
  cwd: "/home/dev/project",
  name: "project",
  state: "idle",
  startedAt: 1_700_000_000_000,
  lastActivityAt: 1_700_000_000_000,
});

const stream = BrowserStreamIdentitySchema.parse({
  daemonInstanceId: "daemon-1",
  instanceId: session.instanceId,
  sessionId: session.sessionId,
  generation: session.generation,
});

function snapshot(messages: SnapshotMessage[] = []) {
  return SessionSnapshotSchema.parse({
    session,
    branch: { leafId: "leaf-1", entryCount: messages.length },
    messages,
    sequenceWatermark: 0,
    capturedAt: 1_700_000_000_000,
    truncated: false,
  });
}

function event(sequence: number, body: SessionEvent): BrowserStreamEvent {
  return {
    stream,
    sequence,
    timestamp: 1_700_000_000_000 + sequence,
    event: body,
  };
}

const user = SnapshotMessageSchema.parse({
  kind: "user",
  id: "user-1",
  timestamp: 1_700_000_000_000,
  content: [{ type: "text", text: "hello" }],
});

const assistantStart = SnapshotMessageSchema.parse({
  kind: "assistant",
  id: "assistant-1",
  timestamp: 1_700_000_000_001,
  content: [{ type: "text", text: "hel" }],
  provider: "test",
  model: "test",
});

const assistantDone = SnapshotMessageSchema.parse({
  ...assistantStart,
  content: [{ type: "text", text: "hello" }],
  stopReason: "stop",
});

describe("conversation reducer", () => {
  it("loads snapshots with stable ordering and watermark", () => {
    const state = loadSnapshot(snapshot([user, assistantDone]), stream);
    expect(state.status).toBe("ready");
    expect(state.lastSequence).toBe(0);
    expect(state.messages.map((message) => message.id)).toEqual(["user-1", "assistant-1"]);
    expect(state.stream).toEqual(stream);
  });

  it("applies starts, deltas, and completing replacements without duplication", () => {
    let state = loadSnapshot(snapshot([user]), stream);
    state = applyStreamEvent(state, event(1, { type: "message.started", message: assistantStart }));
    expect(state.streaming.has("assistant-1")).toBe(true);

    state = applyStreamEvent(
      state,
      event(2, {
        type: "message.delta",
        messageId: "assistant-1",
        contentIndex: 0,
        block: "text",
        delta: "lo",
        replace: false,
      }),
    );
    expect(state.messages[1]).toMatchObject({
      kind: "assistant",
      content: [{ type: "text", text: "hello" }],
    });

    state = applyStreamEvent(
      state,
      event(3, { type: "message.completed", message: assistantDone, replace: true }),
    );
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]).toMatchObject({ content: [{ type: "text", text: "hello" }] });
    expect(state.streaming.size).toBe(0);
    expect(state.lastSequence).toBe(3);
  });

  it("ignores duplicate events and detects sequence gaps", () => {
    let state = loadSnapshot(snapshot([user]), stream);
    state = applyStreamEvent(state, event(1, { type: "agent.started" }));
    const duplicate = applyStreamEvent(state, event(1, { type: "agent.started" }));
    expect(duplicate).toBe(state);

    const gap = applyStreamEvent(state, event(3, { type: "agent.started" }));
    expect(gap.status).toBe("recovering");
    expect(gap.resyncReason).toBe("replay_gap");
  });

  it("rejects events from another generation", () => {
    const state = loadSnapshot(snapshot([user]), stream);
    const next = applyStreamEvent(state, {
      ...event(1, { type: "agent.started" }),
      stream: { ...stream, generation: stream.generation + 1 },
    });
    expect(next.status).toBe("recovering");
    expect(next.resyncReason).toBe("generation_changed");
  });

  it("associates parallel tools by stable tool call id", () => {
    let state = loadSnapshot(snapshot(), stream);
    state = applyStreamEvent(
      state,
      event(1, {
        type: "tool.started",
        toolCallId: "tool-a",
        toolName: "read",
        arguments: { path: "a" },
      }),
    );
    state = applyStreamEvent(
      state,
      event(2, {
        type: "tool.started",
        toolCallId: "tool-b",
        toolName: "grep",
        arguments: { pattern: "x" },
      }),
    );
    state = applyStreamEvent(
      state,
      event(3, {
        type: "tool.completed",
        toolCallId: "tool-a",
        toolName: "read",
        content: [{ type: "text", text: "done" }],
        isError: false,
      }),
    );

    expect([...state.tools.keys()]).toEqual(["tool-a", "tool-b"]);
    expect(state.tools.get("tool-a")?.status).toBe("completed");
    expect(state.tools.get("tool-b")?.status).toBe("running");
    expect(state.tools.get("tool-b")?.arguments).toEqual({ pattern: "x" });
  });

  it("marks running tools canceled when an aborted agent settles", () => {
    let state = loadSnapshot(snapshot(), stream);
    state = applyStreamEvent(
      state,
      event(1, {
        type: "tool.started",
        toolCallId: "tool-a",
        toolName: "bash",
        arguments: { command: "sleep 10" },
      }),
    );
    state = applyStreamEvent(state, event(2, { type: "agent.settled", aborted: true }));
    expect(state.tools.get("tool-a")?.status).toBe("canceled");
    expect(state.agentState).toBe("idle");
  });

  it("applies replay events incrementally and stops on a gap", () => {
    let state = loadSnapshot(snapshot([user]), stream);
    state = applyReplayEvents(state, [
      event(1, { type: "agent.started" }),
      event(2, { type: "agent.settled", aborted: false }),
    ]);
    expect(state.status).toBe("ready");
    expect(state.lastSequence).toBe(2);
    expect(state.agentState).toBe("idle");

    const gap = applyReplayEvents(state, [event(4, { type: "agent.started" })]);
    expect(gap.status).toBe("recovering");
  });

  it("applies context usage updates and clears them", () => {
    let state = loadSnapshot(snapshot(), stream);
    state = applyStreamEvent(
      state,
      event(1, {
        type: "session.context_usage_changed",
        contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 },
      }),
    );

    expect(state.contextUsage).toEqual({
      tokens: 50_000,
      contextWindow: 200_000,
      percent: 25,
    });
    expect(state.session?.contextUsage).toEqual(state.contextUsage);

    state = applyStreamEvent(state, event(2, { type: "session.context_usage_changed" }));
    expect(state.contextUsage).toBeUndefined();
    expect(state.session?.contextUsage).toBeUndefined();
  });

  it("loads context usage from the snapshot session", () => {
    const state = loadSnapshot(
      SessionSnapshotSchema.parse({
        ...snapshot(),
        session: {
          ...session,
          contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 6 },
        },
      }),
      stream,
    );

    expect(state.contextUsage).toEqual({
      tokens: 12_000,
      contextWindow: 200_000,
      percent: 6,
    });
  });

  it("handles recovery and explicit resets", () => {
    const state = loadSnapshot(snapshot([user]), stream);
    const recovering = beginRecovery(state, "daemon_restart", "Resynchronizing…");
    expect(recovering.status).toBe("recovering");
    expect(recovering.error).toBe("Resynchronizing…");
    expect(clearConversation()).toEqual(initialConversation());
  });
});
