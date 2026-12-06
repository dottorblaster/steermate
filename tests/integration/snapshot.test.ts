import { describe, expect, it } from "vitest";

import { buildSessionSnapshot } from "@steermate/extension";
import type { SessionProjection } from "@earendil-works/pi-coding-agent";

import { makeSession } from "./helpers.js";
import {
  MockSessionManager,
  assistantMessage,
  projectionFromMessages,
  toolResultMessage,
  userMessage,
} from "./mock-pi.js";

function snapshotFor(projection: SessionProjection, leafId: string | null = "entry-0") {
  const sessionManager = new MockSessionManager();
  sessionManager.projection = projection;
  sessionManager.leafId = leafId;

  return buildSessionSnapshot({
    session: makeSession({ state: "idle" }),
    sessionManager: sessionManager as never,
    sequenceWatermark: 7,
    capturedAt: 1_700_000_100_000,
  });
}

describe("session snapshots", () => {
  it("handles an empty session", () => {
    const snapshot = snapshotFor(projectionFromMessages([]), null);

    expect(snapshot.branch).toEqual({ leafId: null, entryCount: 0 });
    expect(snapshot.messages).toEqual([]);
    expect(snapshot.sequenceWatermark).toBe(7);
    expect(snapshot.truncated).toBe(false);
  });

  it("normalizes user, assistant, tool call, and tool result messages", () => {
    const messages = [
      userMessage("hello"),
      assistantMessage([
        { type: "text", text: "looking" },
        { type: "thinking", thinking: "reasoning" },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } },
      ]),
      toolResultMessage("call-1", "read", "contents"),
    ];
    const snapshot = snapshotFor(projectionFromMessages(messages), "entry-2");

    expect(snapshot.messages.map((message) => message.kind)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);
    expect(snapshot.messages[1]).toMatchObject({
      kind: "assistant",
      provider: "test-provider",
      model: "test-model",
      content: [
        { type: "text", text: "looking" },
        { type: "thinking", text: "reasoning" },
        { type: "toolCall", toolCallId: "call-1", name: "read", arguments: { path: "a.txt" } },
      ],
    });
    expect(snapshot.messages[2]).toMatchObject({
      kind: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "contents" }],
      isError: false,
    });
  });

  it("omits image data and preserves only image metadata", () => {
    const snapshot = snapshotFor(
      projectionFromMessages([
        {
          role: "user",
          content: [
            { type: "text", text: "see image" },
            { type: "image", mimeType: "image/png", data: "c2VjcmV0LWJhc2U2NA==" },
          ],
          timestamp: 1,
        },
      ]),
    );

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("c2VjcmV0LWJhc2U2NA==");
    expect(snapshot.messages[0]).toMatchObject({
      kind: "user",
      content: [
        { type: "text", text: "see image" },
        { type: "image", mimeType: "image/png" },
      ],
    });
  });

  it("supports custom messages and compaction summaries without forwarding details", () => {
    const projection = {
      entries: [
        {
          sourceEntry: {
            type: "custom_message",
            id: "custom-1",
            parentId: null,
            timestamp: "2026-01-01T00:00:00.000Z",
            customType: "steermate.test",
            content: "custom text",
            display: true,
            details: { secret: "do-not-expose" },
          },
          messages: [],
        },
        {
          sourceEntry: {
            type: "compaction",
            id: "compact-1",
            parentId: "custom-1",
            timestamp: "2026-01-01T00:00:01.000Z",
            summary: "compacted summary",
            firstKeptEntryId: "custom-1",
            tokensBefore: 1234,
          },
          messages: [],
        },
        {
          sourceEntry: {
            type: "branch_summary",
            id: "branch-1",
            parentId: "compact-1",
            timestamp: "2026-01-01T00:00:02.000Z",
            fromId: "old-branch",
            summary: "branch summary",
          },
          messages: [],
        },
      ],
      messages: [],
      thinkingLevel: "high",
      model: { provider: "test-provider", modelId: "test-model" },
    } as unknown as SessionProjection;
    const snapshot = snapshotFor(projection, "branch-1");

    expect(snapshot.messages.map((message) => message.kind)).toEqual([
      "custom",
      "compaction",
      "branchSummary",
    ]);
    expect(snapshot.thinkingLevel).toBe("high");
    expect(JSON.stringify(snapshot)).not.toContain("do-not-expose");
  });

  it("truncates oversized text and tool arguments", () => {
    const snapshot = snapshotFor(
      projectionFromMessages([
        userMessage("x".repeat(250_000), 1),
        assistantMessage(
          [
            {
              type: "toolCall",
              id: "call-big",
              name: "write",
              arguments: { content: "y".repeat(250_000) },
            },
          ],
          2,
        ),
      ]),
    );

    expect(snapshot.truncated).toBe(true);
    expect(snapshot.messages[0]?.kind).toBe("user");
    expect(JSON.stringify(snapshot).length).toBeLessThan(1_600_000);
    expect(JSON.stringify(snapshot)).toContain("[truncated]");
  });
});
