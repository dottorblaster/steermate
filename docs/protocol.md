# Protocol

The protocol is shared by the extension, daemon, and web client. It is transport-independent, JSON-based, and validated at runtime with Zod.

## Status

Phase 4 builds on the Phase 1–3 transport with an authenticated browser surface:

- Major/minor protocol version negotiation.
- Handshake, request, response, event, and protocol-error envelopes.
- Extension and browser-facing command contracts.
- Session identity, metadata, daemon identity, and lifecycle schemas.
- Registration ownership, generation handling, and heartbeat contracts.
- Sharing and remote-control flags.
- Normalized conversation snapshots and agent, message, tool, and interaction events.
- Bidirectional requests over the extension IPC transport.
- Authenticated HTTP pairing, HttpOnly browser sessions, and WebSocket upgrades.
- Browser stream identities, daemon epochs, sequence cursors, bounded replay, and snapshot checkpoints.
- Structured wire errors and bounded NDJSON framing.

Phase 5 consumes these browser contracts in the React web application. Phase 6 adds package-version diagnostics without changing browser command semantics. The current protocol version is `1.6`.

## Version negotiation

The protocol identity is `steermate`. The current version is `1.6`.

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

Phase 2 added `daemon.info` and lifecycle error codes. Phase 3 added snapshot DTOs, normalized events, sharing state, model metadata fields, bidirectional requests, and new command errors. Phase 4 adds browser stream identities, subscription snapshot/replay results, `session.resync_required`, and local pairing command contracts. Phase 5 adds the optional `DaemonInfo.browser` binding metadata reported by `/steermate status` and the `daemon_stop_failed` lifecycle error code. Phase 5 also adds optional per-session context-window usage and the `session.context_usage_changed` event. Phase 6 adds optional `DaemonInfo.packageVersion` for release diagnostics. These are additive within major version 1. Older minor clients may connect to a `1.6` server, while a `1.6` client rejects a server that only supports an older minor.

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
  "version": { "major": 1, "minor": 3 },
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
  "version": { "major": 1, "minor": 3 },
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

## Browser HTTP transport

The daemon owns one HTTP server, one WebSocket gateway, and the existing Unix socket listener. The browser listener starts and stops with the daemon.

| Endpoint            | Method      | Purpose                                                                      |
| ------------------- | ----------- | ---------------------------------------------------------------------------- |
| `/healthz`          | GET         | Liveness only; returns `{ "ok": true }` with no session data.                |
| `/`                 | GET         | Compiled web application.                                                    |
| `/assets/*`         | GET         | Compiled Vite assets with a restrictive MIME allowlist and path containment. |
| `/api/auth/session` | GET         | Current browser authentication state, capabilities, expiry, and CSRF token.  |
| `/api/session`      | GET         | Alias for the browser authentication state.                                  |
| `/api/auth/pair`    | POST        | Redeems a short-lived local pairing code and sets the browser cookie.        |
| `/api/auth/logout`  | POST        | Revokes the current browser session; requires CSRF.                          |
| `/ws`               | GET/Upgrade | Authenticated browser WebSocket.                                             |

The HTTP server defaults to `127.0.0.1:7420`. Non-loopback binding requires explicit remote binding plus a configured public origin or origin allowlist. Host and Origin are validated before serving API data, pairing, or upgrading a WebSocket. CORS is not enabled. Cookies are `HttpOnly`, `SameSite=Strict`, `Path=/`, and add `Secure` when configured for HTTPS termination. Browser sessions are opaque random tokens stored only as SHA-256 hashes server-side and are invalidated on daemon restart.

Pairing codes are generated only through the local Unix socket command `daemon.pairing.create`, normally via `/steermate pair` in Pi or the `steermate-pair` CLI. Codes are short-lived, single-use, and are never accepted in a URL or logged. Pairing attempts are rate-limited by client address.

## WebSocket protocol

The WebSocket upgrade is authenticated using the browser session cookie. The gateway validates Host, Origin, session expiry, and the `read` capability before accepting the upgrade. Missing Origin is rejected by default.

After the upgrade, the browser sends the normal protocol handshake with `role: "browser"`:

```json
{
  "type": "handshake",
  "requestId": "request-1",
  "timestamp": 1700000000000,
  "protocol": "steermate",
  "version": { "major": 1, "minor": 3 },
  "role": "browser",
  "client": { "name": "steermate-web" }
}
```

The server responds with a `handshake_response` containing a unique browser connection ID. Requests use the same correlated request/response envelope as the extension transport, but the command must be a browser command. Responses are matched by `requestId`; duplicate request IDs are answered from a bounded response cache rather than re-executed. Incoming and outgoing frames are bounded, and slow consumers are disconnected rather than buffered without limit.

Server-pushed event messages have this shape:

```json
{
  "type": "session_event",
  "subscriptionId": "subscription-1",
  "stream": {
    "daemonInstanceId": "daemon-1",
    "instanceId": "instance-1",
    "sessionId": "session-1",
    "generation": 3
  },
  "sequence": 17,
  "timestamp": 1700000000000,
  "event": {
    "type": "message.delta",
    "messageId": "message-1",
    "contentIndex": 0,
    "block": "text",
    "delta": "hello",
    "replace": false
  }
}
```

A continuity failure is explicit:

```json
{
  "type": "session.resync_required",
  "subscriptionId": "subscription-1",
  "reason": "replay_gap",
  "message": "The requested events are no longer available"
}
```

Reasons include `replay_gap`, `buffer_unavailable`, `generation_changed`, `session_changed`, `sharing_revoked`, `daemon_restart`, and `subscription_invalid`. A browser must discard the old cursor and request a fresh snapshot subscription.

## Commands

### Extension commands

| Command                   | Request payload                          | Result                                |
| ------------------------- | ---------------------------------------- | ------------------------------------- |
| `extension.register`      | `{ session: SessionInfo }`               | `{ accepted: true, connectionId }`    |
| `extension.unregister`    | `{ target: SessionIdentity }`            | `{ accepted: true }`                  |
| `extension.heartbeat`     | `{ target, observedAt }`                 | `{ receivedAt }`                      |
| `extension.snapshot`      | `{ target }`                             | `{ snapshot: SessionSnapshot }`       |
| `extension.event`         | `{ event: EventEnvelope }`               | `{ accepted: true }`                  |
| `extension.commandResult` | `{ commandRequestId, status, error? }`   | `{ acknowledged: true }`              |
| `extension.setSharing`    | `{ target, shared, control }`            | `{ accepted: true, shared, control }` |
| `daemon.info`             | `{}`                                     | `{ daemon: DaemonInfo }`              |
| `daemon.pairing.create`   | `{ capabilities?: BrowserCapability[] }` | `{ code, expiresAt, capabilities }`   |

Bare `event` envelopes are the normal live event path. `extension.event` provides an acknowledged request wrapper for cases that require correlation.

### Daemon metadata

```typescript
interface DaemonInfo {
  instanceId: string;
  pid: number;
  startedAt: number;
  protocolVersion: ProtocolVersion;
  packageVersion?: string;
  idleShutdownTimeoutMs?: number;
  browser?: BrowserBinding;
}

interface BrowserBinding {
  host: string;
  port: number;
  publicOrigin?: string;
}
```

`packageVersion` reports the npm package version of the running daemon and is independent of `protocolVersion`. It is optional so that older daemons remain readable by newer clients within the same protocol major. The daemon includes the field only for clients that negotiated protocol minor `6` or newer; older clients receive the previous strict shape and continue to parse it. New clients accept the field when present. `browser` is present only when the daemon has a listening browser server. `host` and `port` are the actual bound address, so a daemon started with a stale or partial environment is visible to clients before any registration happens. `publicOrigin` mirrors the configured `STEERMATE_PUBLIC_ORIGIN`, which may differ from the bind address when a reverse proxy fronts the daemon.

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

These commands are accepted only over the authenticated browser WebSocket and are authorized independently for every operation.

| Command               | Request payload                       | Result                                                  |
| --------------------- | ------------------------------------- | ------------------------------------------------------- |
| `sessions.list`       | `{}`                                  | `{ sessions: BrowserSessionSummary[] }`                 |
| `session.subscribe`   | `{ target, afterSequence?, stream? }` | `{ subscriptionId, stream, mode, snapshot? , replay? }` |
| `session.unsubscribe` | `{ subscriptionId }`                  | `{ unsubscribed: true }`                                |
| `session.snapshot`    | `{ target }`                          | `{ snapshot }`                                          |
| `session.prompt`      | `{ target, message }`                 | `CommandExecutionResult`                                |
| `session.steer`       | `{ target, message }`                 | `CommandExecutionResult`                                |
| `session.followUp`    | `{ target, message }`                 | `CommandExecutionResult`                                |
| `session.abort`       | `{ target }`                          | `CommandExecutionResult`                                |

`BrowserSessionSummary` is a `SessionInfo` plus `shared: true`, `control`, and `connectionState: "connected"`. `SessionInfo.contextUsage` optionally carries Pi's current context-window estimate as `{ tokens, contextWindow, percent }`; `tokens` and `percent` are `null` while Pi has no valid post-compaction usage yet. Only explicitly shared sessions are listed. Prompts are limited to 64,000 characters. Targets always include `instanceId`, `sessionId`, and the expected `generation`.

The first subscription has no cursor. It returns `mode: "snapshot"` with an active-branch snapshot. A reconnecting subscription supplies both the last applied `afterSequence` and the complete `stream` identity. If the daemon still has the events, it returns `mode: "replay"` with an ordered replay array. If the stream identity is from a different daemon epoch or generation, or the buffer no longer covers the cursor, the request fails with `resync_required` or `replay_gap`. The client must request a fresh snapshot.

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

## Snapshot synchronization and replay

The extension owns the per-generation event sequence. `DaemonSupervisor.sendEvent()` increments the sequence before every attempted event send, including events emitted while the extension is temporarily disconnected. A reconnect therefore exposes a sequence gap rather than silently hiding lost events. The daemon does not renumber upstream events.

A snapshot's `sequenceWatermark` is the extension sequence observed at the snapshot linearization point:

1. The extension command handler runs on Pi's event loop.
2. It reads the current extension sequence.
3. It synchronously builds the active `buildSessionProjection()` snapshot.
4. It verifies the extension sequence did not change and returns the snapshot.

JavaScript event handlers cannot interleave inside that synchronous region. No asynchronous snapshot work is performed on the extension side. Events already represented in the snapshot have sequence values at or below the watermark; events after the watermark are in the daemon broker buffer or arrive later.

The daemon broker is independent of WebSocket connections and buffers validated shared-session events from the moment sharing begins. A subscription performs this sequence:

1. The browser request is authenticated and authorized for the target session.
2. The daemon requests a snapshot checkpoint from the owning extension.
3. The broker continues buffering all events for the stream while the request is in flight.
4. After the snapshot returns, the daemon revalidates the live registry record; if the generation changed, the subscription fails instead of combining old and new state.
5. The broker creates a paused subscription at the snapshot watermark and returns both in the subscription response.
6. The WebSocket response is queued first; then the broker activates the subscription and flushes only events with sequence greater than the watermark.

Events with sequence lower than or equal to the watermark are never delivered separately. Duplicate upstream sequence numbers are ignored. If the buffer cannot cover the interval after the watermark or cursor, the subscription fails explicitly; events are not silently skipped.

The broker's buffer is a bounded, in-memory per-stream ring with event-count and byte limits. It is cleared on session unregister, sharing revocation, generation change, daemon shutdown, and daemon restart. Cursors are scoped to `{ daemonInstanceId, instanceId, sessionId, generation }`; timestamps are never used for ordering. A daemon restart necessarily invalidates previous cursors and browser authentication sessions.

Known Pi limitation: not every transient event is represented in persisted session projections. A fresh snapshot after a gap is authoritative for persisted conversation state; transient interaction or tool progress events that were lost are not reconstructed by replay. They are replaced by the next authoritative event or snapshot, and the browser is required to resynchronize when continuity cannot be proven.

## Events

The protocol defines stable Steermate event bodies rather than forwarding arbitrary Pi objects:

- Session: `session.state_changed`, `session.info_changed`, `session.model_changed`, `session.branch_changed`, `session.context_usage_changed`, `session.notice`.
- Agent: `agent.started`, `agent.ended`, `agent.settled`.
- Messages: `message.started`, incremental `message.delta` with `replace: false`, and authoritative `message.completed` with `replace: true`.
- Tools: `tool.started`, `tool.updated`, `tool.completed`, keyed by native `toolCallId`.
- Local interaction: `interaction.waiting`, `interaction.resolved`.

Events carry the owning instance, session, generation, monotonic sequence, timestamp, and a normalized payload. Browser deliveries additionally carry a daemon epoch and subscription ID. `agent_end` does not imply idle; `agent_settled` is the final idle signal.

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
- `daemon_stop_failed`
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
- `not_authenticated`
- `not_authorized`
- `invalid_origin`
- `invalid_host`
- `pairing_invalid`
- `pairing_expired`
- `pairing_rate_limited`
- `subscription_not_found`
- `subscription_limit_exceeded`
- `replay_gap`
- `resync_required`
- `slow_consumer`
- `too_many_connections`
- `rate_limited`
- `request_body_too_large`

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
