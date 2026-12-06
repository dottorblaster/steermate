# Protocol

The protocol is shared by the extension, daemon, and web client. It is transport-independent, JSON-based, and validated at runtime.

## Status

Phase 0 defines only the protocol identity and current version in `@steermate/protocol`:

- `PROTOCOL_NAME = "steermate"`
- `PROTOCOL_VERSION = 1`
- `ProtocolVersionSchema`
- `isSupportedProtocolVersion(version)`

Envelopes, commands, events, snapshots, and errors are scheduled for Phase 1. This document records the intended contract so later implementations share one design.

## Version negotiation

Every connection begins with a versioned handshake before application messages:

1. Client sends its protocol name and version plus transport role (`extension` or `browser`).
2. Daemon validates the payload with Zod.
3. Daemon accepts a supported version or rejects the connection with a structured error.
4. Only then are registration, subscription, or command messages accepted.

The protocol version is independent of the npm package version. Backward-compatible additions are preferred over renumbering. Incompatible changes require a protocol version increase and a documented compatibility window.

## Framing

- Extension to daemon: Unix domain socket, newline-delimited JSON (`\n`).
- Browser to daemon: WebSocket text frames carrying one JSON message each.
- Enforce a maximum message size before parsing.
- Handle partial reads, multiple messages per read, malformed JSON, unknown message types, and slow consumers.
- Close connections that exceed size or rate limits with a structured error when possible.

## Envelope shape

All application messages are discriminated unions. Planned common fields:

```typescript
interface RequestEnvelope<T> {
  type: "request";
  requestId: string;
  timestamp: number;
  command: T;
}

interface ResponseEnvelope<T> {
  type: "response";
  requestId: string;
  timestamp: number;
  result: T;
}

interface EventEnvelope<T> {
  instanceId: string;
  sessionId: string;
  generation: number;
  sequence: number;
  timestamp: number;
  event: T;
}
```

Request identifiers are unique per client connection. Responses reference the originating request. Events are scoped to a live instance and session generation.

## Browser commands

- `sessions.list`
- `session.subscribe`
- `session.unsubscribe`
- `session.snapshot`
- `session.prompt`
- `session.steer`
- `session.followUp`
- `session.abort`

## Extension commands and messages

- `extension.register`
- `extension.unregister`
- `extension.heartbeat`
- `extension.snapshot`
- `extension.event`
- `extension.commandResult`

## Command result states

Commands distinguish:

- received
- accepted
- queued
- delivered
- rejected
- failed

Steermate claims only states the underlying Pi API can substantiate. Pi 1.8.0's `sendUserMessage()` returns `void`, so an accepted call cannot by itself prove model delivery. The initial implementation should report acceptance and queueing, and reserve `delivered` for cases with observable evidence.

## Event model

Pi events are mapped into stable Steermate event types rather than forwarded as arbitrary objects. Planned categories include:

- Session lifecycle and metadata changes.
- Agent started, settled, aborted, and errored.
- User, assistant, and tool-result message start, update, and completion.
- Tool execution start, update, and completion.
- Model and thinking-level changes.
- Pending local UI interaction.
- Conversation branch and generation changes.

Large or unsafe payloads are truncated at a documented limit. Unsupported Pi events are omitted rather than serialized loosely.

## Synchronization

- Each session has a bounded ring buffer of recent events.
- A snapshot includes the sequence watermark corresponding to its state.
- Subscription establishes the live stream from that watermark, avoiding snapshot/subscribe races.
- On reconnect, clients resume after their last observed sequence when the buffer still contains it.
- Otherwise the daemon sends a fresh snapshot and the client resets its projection.
- A generation change forces full client reset.
- Buffers and queues are bounded. No unbounded replay or offline command queue exists.

## Validation and errors

- Every incoming message passes runtime schema validation before use.
- Unknown or malformed messages produce structured errors and do not mutate registry state.
- Stale `instanceId`, `sessionId`, or `generation` targets are rejected.
- State-changing requests are never replayed automatically after reconnect.
- Request identifiers and a bounded deduplication window prevent duplicate prompts from retries.
