# Protocol

The protocol is shared by the extension, daemon, and web client. It is transport-independent, JSON-based, and validated at runtime with Zod.

## Status

Phase 2 builds on the Phase 1 extension-to-daemon transport:

- Major/minor protocol version negotiation.
- Handshake, request, response, event, and protocol-error envelopes.
- Extension and future browser command contracts.
- Session identity, metadata, daemon identity, and lifecycle schemas.
- Structured wire errors.
- Bounded NDJSON framing.
- Unix socket server and client transports.
- Registration ownership, generation handling, and heartbeat contracts.
- Additive `daemon.info` command.

The browser WebSocket transport, authentication, event replay, Pi event forwarding, and actual Pi command execution remain later phases. Snapshot contracts currently carry session metadata and a sequence watermark; conversation entry payloads will be added when the verified Pi event mapping is implemented.

## Version negotiation

The protocol identity is `steermate`. The current version is `1.1`.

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

Phase 2 adds `daemon.info` and new structured error codes without changing the Phase 1 registration result. A `1.0` client can therefore still connect to a `1.1` server, while a `1.1` client rejects a server that only supports `1.0`.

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
  "version": { "major": 1, "minor": 1 },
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
  "version": { "major": 1, "minor": 1 },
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

| Command                   | Request payload                        | Result                             |
| ------------------------- | -------------------------------------- | ---------------------------------- |
| `extension.register`      | `{ session: SessionInfo }`             | `{ accepted: true, connectionId }` |
| `extension.unregister`    | `{ target: SessionIdentity }`          | `{ accepted: true }`               |
| `extension.heartbeat`     | `{ target, observedAt }`               | `{ receivedAt }`                   |
| `extension.snapshot`      | `{ target }`                           | `{ snapshot: SessionSnapshot }`    |
| `extension.event`         | `{ event: EventEnvelope }`             | `{ accepted: true }`               |
| `extension.commandResult` | `{ commandRequestId, status, error? }` | `{ acknowledged: true }`           |
| `daemon.info`             | `{}`                                   | `{ daemon: DaemonInfo }`           |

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
- `shared` is daemon-internal and defaults to `false`; registry membership does not imply browser visibility.

### Heartbeats and liveness

- Heartbeats target `{ instanceId, sessionId, generation }` and are accepted only from the owning connection.
- The daemon uses its own clock for liveness. `observedAt` is informational and never overwrites the session’s `lastActivityAt`.
- Defaults: heartbeat interval 5 seconds, heartbeat timeout 15 seconds, sweep interval 1 second.
- A registration with no heartbeat for longer than the timeout is removed and its connection is closed.
- A closed connection removes its registrations immediately.
- Heartbeat expiry is not treated as agent activity or completion.

### Browser-facing commands

These contracts are defined for later browser transport but are not handled by the extension IPC server.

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
  sequenceWatermark: number;
  capturedAt: number;
}
```

Conversation entries will be added once Pi message mapping is verified.

## Events

The protocol defines stable Steermate event bodies rather than forwarding arbitrary Pi objects:

- `session.state_changed`: `{ state: "idle" | "running" | "waiting" | "disconnected" }`
- `session.info_changed`: `{ name?, model? }`
- `session.notice`: `{ level: "info" | "warning" | "error", message }`

Additional agent, message, and tool events will be added after verifying their Pi semantics.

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
