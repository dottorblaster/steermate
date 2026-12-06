import { afterEach, describe, expect, it } from "vitest";

import {
  EventEnvelopeSchema,
  SessionInfoSchema,
  SnapshotMessageSchema,
  type BrowserSessionEventMessage,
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
import { identityOf, makeSession } from "./helpers.js";

afterEach(async () => {
  await cleanupBrowserHarnesses();
});

function session(): SessionInfo {
  return SessionInfoSchema.parse({
    ...makeSession({ state: "running" }),
    instanceId: "reconstruction-instance",
    sessionId: "reconstruction-session",
    generation: 1,
  });
}

function messageEvent(
  target: SessionInfo,
  sequence: number,
  event: EventEnvelope["event"],
): EventEnvelope {
  return EventEnvelopeSchema.parse({
    type: "event",
    instanceId: target.instanceId,
    sessionId: target.sessionId,
    generation: target.generation,
    sequence,
    timestamp: 1_700_000_000_000 + sequence,
    event,
  });
}

describe("browser conversation reconstruction", () => {
  it("reconstructs snapshot plus stream without duplicates or lost updates", async () => {
    const harness = await startBrowserHarness();
    const target = session();
    const initialUser = SnapshotMessageSchema.parse({
      kind: "user",
      id: "user-1",
      timestamp: 1_700_000_000_000,
      content: [{ type: "text", text: "start" }],
    });
    const initialAssistant = SnapshotMessageSchema.parse({
      kind: "assistant",
      id: "assistant-1",
      timestamp: 1_700_000_000_001,
      content: [{ type: "text", text: "hello" }],
      provider: "test",
      model: "test",
      stopReason: "stop",
    });
    const extension = await startExtension(harness.daemon, {
      session: target,
      snapshot: snapshotOf(target, 0, [initialUser, initialAssistant]),
    });
    extension.setSnapshot(snapshotOf(target, 0, [initialUser, initialAssistant]));

    const browser = await BrowserTestClient.paired(harness);
    await browser.connect();
    const subscribed = await browser.request({
      type: "session.subscribe",
      payload: { target: identityOf(target) },
    });
    expect(subscribed.ok).toBe(true);
    const snapshot = (subscribed.result as { snapshot: { messages: SnapshotMessage[] } }).snapshot;

    extension.sendEvent((_session, sequence) =>
      messageEvent(target, sequence, {
        type: "message.started",
        message: SnapshotMessageSchema.parse({
          kind: "assistant",
          id: "assistant-2",
          timestamp: 1_700_000_000_002,
          content: [{ type: "text", text: "wor" }],
          provider: "test",
          model: "test",
        }),
      }),
    );
    extension.sendEvent((_session, sequence) =>
      messageEvent(target, sequence, {
        type: "message.delta",
        messageId: "assistant-2",
        contentIndex: 0,
        block: "text",
        delta: "ld",
        replace: false,
      }),
    );
    extension.sendEvent((_session, sequence) =>
      messageEvent(target, sequence, {
        type: "message.completed",
        message: SnapshotMessageSchema.parse({
          kind: "assistant",
          id: "assistant-2",
          timestamp: 1_700_000_000_002,
          content: [{ type: "text", text: "world" }],
          provider: "test",
          model: "test",
          stopReason: "stop",
        }),
        replace: true,
      }),
    );
    extension.sendEvent((_session, sequence) =>
      messageEvent(target, sequence, {
        type: "tool.started",
        toolCallId: "tool-1",
        toolName: "read",
        arguments: { path: "README.md" },
      }),
    );
    extension.sendEvent((_session, sequence) =>
      messageEvent(target, sequence, {
        type: "tool.completed",
        toolCallId: "tool-1",
        toolName: "read",
        content: [{ type: "text", text: "contents" }],
        isError: false,
      }),
    );

    const events: BrowserSessionEventMessage[] = [];
    for (let index = 0; index < 5; index += 1) {
      events.push(await browser.nextSessionEvent());
    }

    const reconstructed = reconstruct(snapshot.messages, events);
    expect(reconstructed.messages.map((message) => message.id)).toEqual([
      "user-1",
      "assistant-1",
      "assistant-2",
    ]);
    expect(reconstructed.messages[2]).toMatchObject({
      kind: "assistant",
      content: [{ type: "text", text: "world" }],
    });
    expect(reconstructed.tools.get("tool-1")).toMatchObject({
      status: "completed",
      content: [{ type: "text", text: "contents" }],
    });
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5]);
    browser.close();
  });
});

interface Reconstruction {
  messages: SnapshotMessage[];
  tools: Map<string, Record<string, unknown>>;
}

function reconstruct(
  snapshotMessages: SnapshotMessage[],
  events: BrowserSessionEventMessage[],
): Reconstruction {
  const messages = new Map(snapshotMessages.map((message) => [message.id, message]));
  const tools = new Map<string, Record<string, unknown>>();

  for (const envelope of events) {
    const event = envelope.event;

    if (event.type === "message.started") {
      messages.set(event.message.id, event.message);
    } else if (event.type === "message.delta") {
      const current = messages.get(event.messageId);

      if (current?.kind === "assistant" || current?.kind === "user") {
        const content = [...current.content];
        const block = content[event.contentIndex];

        if (block?.type === "text") {
          content[event.contentIndex] = {
            ...block,
            text: `${block.text}${event.delta}`,
          };
          messages.set(current.id, { ...current, content });
        }
      }
    } else if (event.type === "message.completed") {
      messages.set(event.message.id, event.message);
    } else if (event.type === "tool.started") {
      tools.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: "started",
        arguments: event.arguments,
      });
    } else if (event.type === "tool.completed") {
      tools.set(event.toolCallId, {
        ...(tools.get(event.toolCallId) ?? {}),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: "completed",
        content: event.content,
        isError: event.isError,
      });
    }
  }

  return { messages: [...messages.values()], tools };
}
