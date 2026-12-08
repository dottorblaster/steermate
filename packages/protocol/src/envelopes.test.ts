import { describe, expect, it } from "vitest";

import { CommandSchema, parseCommandResult } from "./commands.js";
import {
  ClientMessageSchema,
  ProtocolErrorMessageSchema,
  RequestEnvelopeSchema,
  ResponseEnvelopeSchema,
  ServerMessageSchema,
} from "./envelopes.js";
import { ProtocolError } from "./errors.js";
import { EventEnvelopeSchema, SessionEventSchema } from "./events.js";
import { PROTOCOL_NAME, PROTOCOL_VERSION } from "./version.js";

const session = {
  instanceId: "instance-1",
  sessionId: "session-1",
  generation: 1,
  pid: 4321,
  cwd: "/home/user/project",
  state: "idle",
  startedAt: 1_700_000_000_000,
  lastActivityAt: 1_700_000_000_000,
};

const handshake = {
  type: "handshake",
  requestId: "request-1",
  timestamp: 1_700_000_000_000,
  protocol: PROTOCOL_NAME,
  version: PROTOCOL_VERSION,
  role: "extension",
  client: { name: "steermate-extension", version: "0.0.0" },
};

const registerRequest = {
  type: "request",
  requestId: "request-2",
  timestamp: 1_700_000_000_000,
  command: {
    type: "extension.register",
    payload: { session },
  },
};

describe("protocol envelopes", () => {
  it("parses a valid handshake", () => {
    expect(ClientMessageSchema.parse(handshake)).toMatchObject({
      type: "handshake",
      role: "extension",
    });
  });

  it("rejects a malformed handshake", () => {
    expect(
      ClientMessageSchema.safeParse({ ...handshake, version: { major: 1, minor: 99 } }).success,
    ).toBe(true);
    expect(ClientMessageSchema.safeParse({ ...handshake, requestId: "" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ ...handshake, role: "daemon" }).success).toBe(false);
  });

  it("parses a typed request with a validated command payload", () => {
    expect(RequestEnvelopeSchema.parse(registerRequest).command.type).toBe("extension.register");
  });

  it("rejects missing and invalid command payload fields", () => {
    expect(
      RequestEnvelopeSchema.safeParse({
        ...registerRequest,
        command: { type: "extension.register", payload: {} },
      }).success,
    ).toBe(false);

    expect(
      RequestEnvelopeSchema.safeParse({
        ...registerRequest,
        command: {
          type: "extension.register",
          payload: { session: { ...session, generation: -1 } },
        },
      }).success,
    ).toBe(false);

    expect(
      RequestEnvelopeSchema.safeParse({
        ...registerRequest,
        command: { type: "extension.register", payload: { session }, extra: true },
      }).success,
    ).toBe(false);
  });

  it("rejects unknown message and command types", () => {
    expect(ClientMessageSchema.safeParse({ type: "unknown" }).success).toBe(false);
    expect(CommandSchema.safeParse({ type: "extension.unknown", payload: {} }).success).toBe(false);
  });

  it("parses correlated success and failure responses", () => {
    const success = {
      type: "response",
      requestId: "request-2",
      timestamp: 1_700_000_000_000,
      ok: true,
      result: { accepted: true, connectionId: "connection-1" },
    };
    const failure = {
      type: "response",
      requestId: "request-2",
      timestamp: 1_700_000_000_000,
      ok: false,
      error: { code: "invalid_session_identity", message: "Unknown session" },
    };

    expect(ResponseEnvelopeSchema.parse(success).ok).toBe(true);
    expect(ResponseEnvelopeSchema.parse(failure).ok).toBe(false);
    expect(ServerMessageSchema.safeParse({ ...success, ok: false }).success).toBe(false);
  });

  it("validates command-specific results", () => {
    expect(
      parseCommandResult("extension.register", {
        accepted: true,
        connectionId: "connection-1",
      }),
    ).toEqual({ accepted: true, connectionId: "connection-1" });

    expect(() => parseCommandResult("extension.register", { accepted: true })).toThrow();
  });

  it("supports client responses and server-initiated requests", () => {
    const response = {
      type: "response",
      requestId: "request-9",
      timestamp: 1_700_000_000_000,
      ok: true,
      result: { receivedAt: 1_700_000_000_000 },
    };
    const request = {
      type: "request",
      requestId: "request-10",
      timestamp: 1_700_000_000_000,
      command: { type: "daemon.info", payload: {} },
    };

    expect(ClientMessageSchema.parse(response).type).toBe("response");
    expect(ServerMessageSchema.parse(request).type).toBe("request");
  });

  it("parses normalized agent, message, tool, and interaction events", () => {
    expect(SessionEventSchema.parse({ type: "agent.started" }).type).toBe("agent.started");
    expect(
      SessionEventSchema.parse({
        type: "message.delta",
        messageId: "assistant:1",
        contentIndex: 0,
        block: "text",
        delta: "hi",
        replace: false,
      }),
    ).toMatchObject({ type: "message.delta", replace: false });
    expect(
      SessionEventSchema.parse({
        type: "tool.completed",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "done" }],
        isError: false,
      }),
    ).toMatchObject({ type: "tool.completed", toolCallId: "call-1" });
    expect(
      SessionEventSchema.parse({
        type: "interaction.waiting",
        kind: "confirm",
        title: "Continue?",
      }),
    ).toMatchObject({ type: "interaction.waiting", kind: "confirm" });
  });

  it("parses sharing updates and daemon.info commands", () => {
    expect(
      parseCommandResult("extension.setSharing", {
        accepted: true,
        shared: true,
        control: true,
      }),
    ).toEqual({ accepted: true, shared: true, control: true });

    expect(
      CommandSchema.parse({
        type: "extension.setSharing",
        payload: {
          target: { instanceId: "instance-1", sessionId: "session-1", generation: 1 },
          shared: true,
          control: true,
        },
      }).type,
    ).toBe("extension.setSharing");
  });

  it("parses the daemon.info command and lifecycle metadata", () => {
    expect(CommandSchema.parse({ type: "daemon.info", payload: {} })).toEqual({
      type: "daemon.info",
      payload: {},
    });

    expect(
      parseCommandResult("daemon.info", {
        daemon: {
          instanceId: "daemon-1",
          pid: 123,
          startedAt: 1_700_000_000_000,
          protocolVersion: PROTOCOL_VERSION,
          packageVersion: "0.1.0",
          idleShutdownTimeoutMs: 60_000,
          browser: {
            host: "127.0.0.1",
            port: 7420,
            publicOrigin: "https://steermate.example",
          },
        },
      }),
    ).toMatchObject({
      daemon: {
        instanceId: "daemon-1",
        pid: 123,
        packageVersion: "0.1.0",
        browser: {
          host: "127.0.0.1",
          port: 7420,
          publicOrigin: "https://steermate.example",
        },
      },
    });

    expect(() =>
      parseCommandResult("daemon.info", {
        daemon: {
          instanceId: "daemon-1",
          pid: 123,
          startedAt: 1,
          protocolVersion: PROTOCOL_VERSION,
          browser: { host: "127.0.0.1", port: 0 },
        },
      }),
    ).toThrow();

    expect(() =>
      parseCommandResult("daemon.info", {
        daemon: {
          instanceId: "daemon-1",
          pid: 0,
          startedAt: 1,
          protocolVersion: PROTOCOL_VERSION,
        },
      }),
    ).toThrow();
  });

  it("parses a session-scoped event envelope", () => {
    const event = {
      type: "event",
      instanceId: "instance-1",
      sessionId: "session-1",
      generation: 1,
      sequence: 4,
      timestamp: 1_700_000_000_000,
      event: { type: "session.notice", level: "info", message: "registered" },
    };

    expect(EventEnvelopeSchema.parse(event)).toMatchObject({
      sequence: 4,
      event: { type: "session.notice" },
    });
    expect(EventEnvelopeSchema.safeParse({ ...event, sequence: -1 }).success).toBe(false);
  });

  it("parses structured protocol errors", () => {
    const error = {
      type: "protocol_error",
      requestId: "request-2",
      timestamp: 1_700_000_000_000,
      error: { code: "unsupported_protocol_version", message: "Protocol 2.0 is unsupported" },
    };

    expect(ProtocolErrorMessageSchema.parse(error).error.code).toBe("unsupported_protocol_version");
    expect(
      ProtocolErrorMessageSchema.safeParse({
        ...error,
        error: { code: "not_a_code", message: "x" },
      }).success,
    ).toBe(false);
  });

  it("round-trips messages through JSON", () => {
    const serialized = JSON.stringify(registerRequest);
    const parsed = RequestEnvelopeSchema.parse(JSON.parse(serialized));
    expect(parsed).toEqual(registerRequest);
  });

  it("keeps protocol error details local and serializable", () => {
    const error = new ProtocolError("invalid_message", "Bad frame", {
      cause: new Error("sensitive local detail"),
      requestId: "request-2",
    });

    expect(error.toWireError()).toEqual({
      code: "invalid_message",
      message: "Bad frame",
    });

    expect(
      new ProtocolError("invalid_message", "x".repeat(1_000)).toWireError().message,
    ).toHaveLength(500);
  });
});
