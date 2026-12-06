# Protocol

The protocol is shared by the extension, daemon, and web client. It is transport-independent, JSON-based, and validated at runtime with Zod.

## Status

Phase 3 builds on the Phase 1/2 transport with native Pi integration:

- Major/minor protocol version negotiation.
- Handshake, request, response, event, and protocol-error envelopes.
- Extension and browser-facing command contracts.
- Session identity, metadata, daemon identity, and lifecycle schemas.
- Registration ownership, generation handling, and heartbeat contracts.
- Sharing and remote-control flags.
- Normalized conversation snapshots and agent, message, tool, and interaction events.
- Bidirectional requests over the extension IPC transport.
- Structured wire errors and bounded NDJSON framing.

The browser HTTP/WebSocket transport, authentication, browser event replay, and browser UI remain later phases. The internal daemon command router and extension command execution path are implemented and tested.

## Version negotiation

The protocol identity is `steermate`. The current version is `1.2`.

```typescript
interface ProtocolVersion {
  major: number;
  minor: number;
}
```

Every connection begins with a handshake before any application message:

1. The client sends its role, protocol name, and version.
2. The server validates the message shape and protocol name.
3. The server accepts the same major version when the client minor is less than or equal to the server minor.
4. The server responds with its selected version, role, and connection ID.
5. Application messages are accepted only after a successful handshake.

Different major versions, a newer client minor, duplicate handshakes, and non-extension roles on the extension IPC socket are rejected with a structured `protocol_error`, after which the server closes the connection.

The protocol version is independent of the npm package version. Backward-compatible additions normally increase the minor version. Incompatible envelope or semantic changes require a major increase.

Phase 2 added `daemon.info` and lifecycle error codes. Phase 3 adds snapshot DTOs, normalized events, sharing state, model metadata fields, bidirectional requests, and new command errors. These are additive within major version 1. A `1.1` client can connect to a `1.2` server, while a `1.2` client rejects a server that only supports an older minor.

## Wire format

### Framing

- Newline-delimited JSON over a Unix domain socket.
- One UTF-8 JSON value per frame, terminated by `\n`.
- `\r\n` is accepted; a trailing carriage return is ignored.
- Empty and whitespace-only frames are ignored.
- The encoder always emits `\n` and validates the configured frame limit.
- The decoder buffers raw bytes, so multibyte UTF-8 characters may be split across socket chunks without corruption.
- Partial frames, multiple frames per chunk, and frames ending exactly at a chunk boundary are supported.
- Incomplete trailing data at connection close is a framing error.

Default limits:

| Limit                  | Default | Purpose                              |
| ---------------------- | ------: | ------------------------------------ |
| Maximum frame          |   4 MiB | One JSON message                     |
| Maximum buffered input |   8 MiB | Unterminated NDJSON data             |
| Maximum outbound queue |   8 MiB | Slow consumers                       |
| Handshake timeout      |     5 s | Server and client                    |
| Request timeout        |     5 s | Client default, per-request override |

Limits are configurable on both transports. Oversized frames, excessive buffered input, invalid UTF-8, invalid JSON, and incomplete frames produce structured errors. Framing errors close the connection. Invalid application messages after a successful handshake are reported with `protocol_error` without necessarily closing the connection.

### Backpressure

Each connection has a bounded outbound write queue. When a peer cannot keep up and the queue would exceed its limit, the connection is closed and `outbound_queue_overflow` is reported locally. Application messages are never appended to an unbounded queue. Protocol error messages use their own small encoding path so an oversized frame can still be reported when the configured frame limit is very small.

## Envelopes

All messages are JSON objects with an explicit `type` discriminant.

### Handshake request

```json
{
  "type": "handshake",
  "requestId": "7f78d4e8-2f88-4d84-a8a4-8f5b1ec3bb9a",
  "timestamp": 1700000000000,
  "protocol": "steermate",
  "version": { "major": 1, "minor": 2 },
  "role": "extension",
  "client": { "name": "steermate-extension", "version": "0.1.0" }
}
```

### Handshake response

```json
{
  "type": "handshake_response",
  "requestId": "7f78d4e8-2f88-4d84-a8a4-8f5b1ec3bb9a",
  "timestamp": 1700000000000,
  "protocol": "steermate",
  "version": { "major": 1, "minor": 2 },
  "role": "extension",
  "connectionId": "af7d3c77-1a8b-4eb6-ab77-04e6f64d7a86"
}
```

### Request

```json
{
  "type": "request",
  "requestId": "e0e38c1a-0f50-48d2-a228-4bf72d71a2d8",
  "timestamp": 1700000000000,
  "command": {
    "type": "extension.register",
    "payload": {
      "session": {
        "instanceId": "instance-1",
        "sessionId": "session-1",
        "generation": 0,
        "pid": 1234,
        "cwd": "/home/user/project",
        "state": "idle",
        "startedAt": 1700000000000,
        "lastActivityAt": 1700000000000
      }
    }
  }
}
```

### Successful response

```json
{
  "type": "response",
  "requestId": "e0e38c1a-0f50-48d2-a228-4bf72d71a2d8",
  "timestamp": 1700000000000,
  "ok": true,
  "result": {
    "accepted": true,
    "connectionId": "af7d3c77-1a8b-4eb6-ab77-04e6f64d7a86"
  }
}
```

### Failed response

```json
{
  "type": "response",
  "requestId": "e0e38c1a-0f50-48d2-a228-4bf72d71a2d8",
  "timestamp": 1700000000000,
  "ok": false,
  "error": {
    "code": "invalid_session_identity",
    "message": "Unknown session"
  }
}
```

### Event

```json
{
  "type": "event",
  "instanceId": "instance-1",
  "sessionId": "session-1",
  "generation": 0,
  "sequence": 1,
  "timestamp": 1700000000000,
  "event": {
    "type": "session.notice",
    "level": "info",
    "message": "registration accepted"
  }
}
```

Event sequences are non-negative integers scoped to a session generation. Buffering, enforcement, and replay remain later-phase work.

### Protocol error

```json
{
  "type": "protocol_error",
  "timestamp": 1700000000000,
  "requestId": "e0e38c1a-0f50-48d2-a228-4bf72d71a2d8",
  "error": {
    "code": "unknown_command",
    "message": "Unknown command type: extension.unknown"
  }
}
```

`requestId` is included when the offending message contained a valid request identifier.

## Request correlation

- Request IDs are unique per connection, generated as UUIDs by the client.
- Multiple requests may be outstanding simultaneously.
- Responses are matched by `requestId` and may arrive out of order.
- Each request has a bounded timeout; a timed-out request rejects with `request_timeout`.
- A response for an already-settled or unknown request does not mutate pending state and is reported locally as an invalid message.
- Closing or losing the connection rejects all outstanding requests with `connection_closed`.
- The client does not replay state-changing requests after reconnection.

A successful response means the daemon accepted the command and a handler produced a valid result. For future Pi commands, this must not be treated as proof that Pi executed the command. The command status model distinguishes `received`, `accepted`, `queued`, `delivered`, `rejected`, and `failed`; `delivered` must only be used with real evidence.

## Commands

### Extension commands

| Command                   | Request payload                        | Result                                |
| ------------------------- | -------------------------------------- | ------------------------------------- |
| `extension.register`      | `{ session: SessionInfo }`             | `{ accepted: true, connectionId }`    |
| `extension.unregister`    | `{ target: SessionIdentity }`          | `{ accepted: true }`                  |
| `extension.heartbeat`     | `{ target, observedAt }`               | `{ receivedAt }`                      |
| `extension.snapshot`      | `{ target }`                           | `{ snapshot: SessionSnapshot }`       |
| `extension.event`         | `{ event: EventEnvelope }`             | `{ accepted: true }`                  |
| `extension.commandResult` | `{ commandRequestId, status, error? }` | `{ acknowledged: true }`              |
| `extension.setSharing`    | `{ target, shared, control }`          | `{ accepted: true, shared, control }` |
| `daemon.info`             | `{}`                                   | `{ daemon: DaemonInfo }`              |

Bare `event` envelopes are the normal live event path. `extension.event` provides an acknowledged request wrapper for cases that require correlation.

### Daemon metadata

```typescript
interface DaemonInfo {
  instanceId: string;
  pid: number;
  startedAt: number;
  protocolVersion: ProtocolVersion;
  idleShutdownTimeoutMs?: number;
}
```

`daemon.info` is available immediately after handshake and before registration. Clients use it to report daemon identity and lifecycle state.

### Registration ownership and generation

- `instanceId` is the registry key.
- A registration is owned by the IPC `connectionId` that created it.
- The same connection may re-register the same instance to update metadata.
- A different live connection cannot overwrite another connection’s instance registration.
- A lower `generation` is rejected as stale.
- Changing `sessionId` with the same generation is rejected; a binding change requires a newer generation.
- Multiple instances may share a `sessionId`, including instances in the same working directory.
- Disconnect cleanup removes all registrations owned by the lost connection.
- Re-registration after reconnect is allowed once the old ownership is cleaned up.
- `shared` and `control` default to `false`; registry membership does not imply browser visibility or remote control.
- `extension.setSharing` updates sharing and control for the owning registration. `control: true` requires `shared: true`.
- The daemon routes snapshot requests only when `shared` is true, and prompt/steer/follow-up/abort commands only when both `shared` and `control` are true.

### Heartbeats and liveness

- Heartbeats target `{ instanceId, sessionId, generation }` and are accepted only from the owning connection.
- The daemon uses its own clock for liveness. `observedAt` is informational and never overwrites the session’s `lastActivityAt`.
- Defaults: heartbeat interval 5 seconds, heartbeat timeout 15 seconds, sweep interval 1 second.
- A registration with no heartbeat for longer than the timeout is removed and its connection is closed.
- A closed connection removes its registrations immediately.
- Heartbeat expiry is not treated as agent activity or completion.

### Browser-facing commands

These contracts are defined for browser transport in Phase 4. The internal daemon router already sends them to the owning Pi extension connection.

| Command               | Request payload              | Result                         |
| --------------------- | ---------------------------- | ------------------------------ |
| `sessions.list`       | `{}`                         | `{ sessions: SessionInfo[] }`  |
| `session.subscribe`   | `{ target, afterSequence? }` | `{ subscriptionId, snapshot }` |
| `session.unsubscribe` | `{ subscriptionId }`         | `{ unsubscribed: true }`       |
| `session.snapshot`    | `{ target }`                 | `{ snapshot }`                 |
| `session.prompt`      | `{ target, message }`        | `CommandExecutionResult`       |
| `session.steer`       | `{ target, message }`        | `CommandExecutionResult`       |
| `session.followUp`    | `{ target, message }`        | `CommandExecutionResult`       |
| `session.abort`       | `{ target }`                 | `CommandExecutionResult`       |

Prompts are limited to 64,000 characters. Targets always include `instanceId`, `sessionId`, and the expected `generation`.

### Snapshot shape

```typescript
interface SessionSnapshot {
  session: SessionInfo;
  branch: { leafId: string | null; entryCount: number };
  messages: SnapshotMessage[];
  sequenceWatermark: number;
  capturedAt: number;
  model?: { provider: string; id: string; name?: string };
  thinkingLevel?: string;
  truncated: boolean;
}
```

Snapshot messages are discriminated DTOs: `user`, `assistant`, `toolResult`, `bash`, `custom`, `compaction`, and `branchSummary`. Content blocks are `text`, `thinking`, `image` metadata, and `toolCall` with sanitized JSON arguments. Image bytes and custom-message details are not transmitted. The extension builds snapshots from Pi's `buildSessionProjection()` and current leaf, so the active branch and compaction boundaries are respected. Oversized text, JSON, message counts, and total payloads are truncated with explicit `truncated` flags.

## Remote command routing

The daemon routes `session.snapshot`, `session.prompt`, `session.steer`, `session.followUp`, and `session.abort` to the extension connection that owns the target instance.

Before routing, the daemon verifies:

- the live `instanceId`,
- the persistent `sessionId`,
- the expected `generation`,
- the registration owner connection,
- the `shared` flag and, for interactive commands, the `control` flag.

The extension revalidates the target against its active session before invoking Pi. Stale targets are rejected rather than retried. The request/response transport may time out; the daemon does not replay state-changing commands.

Command semantics:

- `session.snapshot`: read-only, requires sharing.
- `session.prompt`: only when Pi is idle; uses `pi.sendUserMessage()` without slash-command expansion.
- `session.steer`: only while Pi is running; uses native `sendUserMessage(..., { deliverAs: "steer" })`.
- `session.followUp`: only while Pi is running; uses native `sendUserMessage(..., { deliverAs: "followUp" })`.
- `session.abort`: uses `ctx.abort()` when running; idle abort is accepted without calling abort.

Results report `accepted`, not model completion. Steering/follow-up delivery and cancellation settlement remain Pi-controlled.

## Events

The protocol defines stable Steermate event bodies rather than forwarding arbitrary Pi objects:

- Session: `session.state_changed`, `session.info_changed`, `session.model_changed`, `session.branch_changed`, `session.notice`.
- Agent: `agent.started`, `agent.ended`, `agent.settled`.
- Messages: `message.started`, incremental `message.delta` with `replace: false`, and authoritative `message.completed` with `replace: true`.
- Tools: `tool.started`, `tool.updated`, `tool.completed`, keyed by native `toolCallId`.
- Local interaction: `interaction.waiting`, `interaction.resolved`.

Events carry the owning instance, session, generation, monotonic sequence, timestamp, and a normalized payload. Sequence gaps indicate lost events; the daemon does not claim reliable replay before Phase 4. `agent_end` does not imply idle; `agent_settled` is the final idle signal.

## Structured errors

Wire error codes:

- `invalid_message`
- `invalid_handshake`
- `unsupported_protocol_version`
- `invalid_json`
- `invalid_encoding`
- `message_too_large`
- `buffer_limit_exceeded`
- `incomplete_frame`
- `unknown_command`
- `invalid_session_identity`
- `request_timeout`
- `connection_closed`
- `connection_failed`
- `outbound_queue_overflow`
- `internal_error`
- `invalid_configuration`
- `runtime_directory_invalid`
- `daemon_already_running`
- `daemon_unavailable`
- `daemon_start_failed`
- `daemon_incompatible`
- `registration_conflict`
- `registration_not_found`
- `registration_owner_mismatch`
- `stale_session_generation`
- `command_not_available`
- `heartbeat_timeout`
- `sharing_disabled`
- `control_disabled`
- `session_not_active`
- `agent_busy`
- `agent_idle`
- `snapshot_too_large`

Wire errors contain only a stable code and a short, safe message. Stack traces, filesystem details, environment values, and underlying Node.js errors remain local. Unexpected handler failures are returned as `internal_error` with a generic message.

## Transport APIs

### Daemon

```typescript
const server = new IpcServer({
  socketPath,
  onRequest: async (command, context) => {
    return handleCommand(command, context);
  },
  onEvent: (event, connectionId) => {
    observe(event, connectionId);
  },
});

await server.start();
server.sendEvent(connectionId, event);
server.broadcastEvent(event);
await server.close();
```

### Extension transport

```typescript
const client = new IpcClient({ socketPath, requestTimeoutMs: 5000 });

await client.connect();

const response = await client.request({
  type: "extension.register",
  payload: { session },
});

const unsubscribe = client.onEvent((event) => {
  observe(event);
});

client.sendEvent(event);

await client.close();
```

`sendEvent()` is fire-and-forget and does not wait for an acknowledgment. Use the `extension.event` request when an acknowledged event submission is required.

The transport code is independent of Pi's extension runtime and can be tested without a running Pi process.
