# Architecture

## Purpose

Steermate is an additional interaction surface for existing native Pi coding agent sessions. It discovers live sessions, streams their activity to browsers, and forwards user instructions back into the same Pi process. The native Pi TUI remains a first-class interface.

Pi remains the source of truth for conversation state, agent execution, tool execution, and message ordering.

## Components

```text
Browser (mobile or desktop)
  |  HTTPS + WebSocket
  v
Steermate daemon (one per OS user)
  ^  Unix domain socket, newline-delimited JSON
  |
Pi process + Steermate extension (one or more)
```

### Pi extension

- Runs inside each Pi process that opts in.
- Registers the live process and active session with the daemon.
- Translates selected Pi lifecycle events into Steermate protocol events.
- Produces bounded session snapshots.
- Receives remote commands and maps them to documented Pi APIs.
- Reconnects with bounded exponential backoff.
- Cleans up socket resources on `session_shutdown`.

The extension must not create agent loops, own conversation state, or block Pi execution on network delivery.

### Daemon

- Owns the per-user Unix socket and browser-facing HTTP/WebSocket listener.
- Maintains an in-memory registry of registered live sessions.
- Routes commands by live instance and session generation.
- Maintains bounded per-session event buffers for reconnect recovery.
- Authenticates and authorizes browser clients.
- Serves compiled web assets and WebSocket traffic from one origin.
- Does not persist conversations, spawn Pi sessions, or control Pi agent lifecycles.

### Protocol

- Shared Zod schemas and inferred TypeScript types.
- Major/minor version negotiation and discriminated envelope unions.
- Session identities, extension/browser command contracts, stable event bodies, and structured wire errors.
- Reusable NDJSON framing and a bounded outbound write queue.
- No dependency on React, Node networking, or Pi runtime modules.

### IPC transport

- `@steermate/daemon` owns the Unix socket listener, connection state, handshake validation, command dispatch, response correlation, and server-originated events.
- `@steermate/extension` owns the reusable `IpcClient`: connection establishment, handshake, request correlation, per-request timeouts, event subscriptions, and disconnect handling.
- Both transports use the protocol package for framing, validation, error types, and limits.
- Each connection is bounded by maximum frame size, maximum buffered input, and a maximum outbound queue. Slow consumers are disconnected rather than buffered without limit.
- Phase 1 does not implement daemon lifecycle management, a session registry, reconnection loops, or browser transport.

### Web application

- Mobile-first React SPA.
- Lists shared sessions, displays conversation activity and tool calls, and sends prompts, steering messages, follow-ups, and aborts.
- Holds only disposable client projections of Pi state.
- Never talks to model providers and never requires model credentials.

## Source of truth and identity

Session files are persistent history. They are not evidence that an agent is running. A session is listed only after its extension registers a live IPC connection.

Three identifiers are kept separate:

- `instanceId`: identifies one live Pi process or extension runtime.
- `sessionId`: identifies the persistent Pi conversation.
- `generation`: increments when the active session binding changes, including switches, forks, reloads, and reconnects with a new runtime.

Commands target `instanceId`, `sessionId`, and the expected `generation`. The daemon rejects stale or mismatched targets. Event sequences are scoped to `instanceId` and `generation`.

## Event and command flow

1. The extension connects and performs a versioned handshake.
2. The extension registers its live session and sharing mode.
3. The daemon creates a registry entry and bounded event buffer.
4. The extension forwards selected Pi events with monotonically increasing sequence numbers.
5. A browser authenticates, subscribes, and receives a snapshot plus a sequence watermark.
6. Browser commands reach the daemon, are validated and authorized, then routed to the matching extension.
7. The extension invokes the documented Pi API and returns a structured command result.

The daemon never replays state-changing browser commands automatically. Request identifiers and bounded deduplication protect against accidental duplicate delivery.

## Daemon lifecycle

The planned lifecycle is:

1. Resolve the per-user runtime directory and socket path.
2. Try to connect to an existing daemon.
3. If absent, acquire a startup lock.
4. Recheck for a daemon after acquiring the lock.
5. Spawn the packaged daemon detached with ignored stdio.
6. Wait for readiness with a bounded timeout.
7. Perform the protocol handshake and register opted-in sessions.

The daemon must survive the Pi process that caused its startup, must handle stale socket files, and must not terminate Pi processes during shutdown. Idle shutdown is optional and policy-driven. Linux is the primary target; macOS is desirable. Windows is out of scope for the MVP.

Runtime files follow XDG conventions, with a restrictive runtime directory and socket permissions. Locks and socket files must be cleaned up or recovered safely after crashes.

## Packaging

The eventual npm package contains the extension bundle, the daemon bundle, and compiled web assets. Host-provided Pi packages stay in `peerDependencies` with `"*"` ranges. Internal workspace packages are bundled or converted into resolvable runtime dependencies, and no `workspace:` specifier may leak into the published tarball.

Installation must not enable sharing, start the daemon, or expose a listener.

## Verified upstream compatibility

Verified against the installed Pi package and documentation on 2026-12-06:

- Pi version: `@earendil-works/pi-coding-agent` 1.8.0 (current npm `latest`).
- Pi runtime requirement: Node.js `>=22.19.0`.
- Pi packages are ordinary npm packages. The `pi-package` keyword enables gallery discovery, and the `pi.extensions` manifest lists extension entry points.
- Host-provided modules (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, `typebox`) must be `peerDependencies` with `"*"`, not bundled dependencies.
- Extensions are ESM modules exporting a default factory that receives `ExtensionAPI`. Pi loads extensions through jiti, so TypeScript works without a separate build step for local use.
- Extension factories may run without a session. Background resources must start from `session_start` or later, and `session_shutdown` must be idempotent.
- `session_start` reasons: `startup`, `reload`, `new`, `resume`, `fork`. `session_shutdown` reasons: `quit`, `reload`, `new`, `resume`, `fork`.
- Session switching and forking tear down the old extension runtime, reload extensions, and emit `session_start` with `previousSessionFile`.
- `session_info_changed` reports renames. `session_before_switch`, `session_before_fork`, `session_before_tree`, and `session_tree` cover other session changes.
- `pi.sendUserMessage(content, options?)` returns `void`. `deliverAs` accepts `steer` or `followUp` and is required while streaming. Because no delivery receipt is returned, Steermate cannot claim end-to-end delivery from this API alone.
- `pi.sendMessage(...)` supports `steer`, `followUp`, and `nextTurn`, but creates custom messages rather than user messages.
- `ctx.isIdle()`, `ctx.hasPendingMessages()`, and `ctx.abort()` are available on `ExtensionContext`. `abort()` returns `void`.
- `ctx.sessionManager` exposes read-only session data including `getCwd()`, `getSessionId()`, `getSessionFile()`, `getSessionName()`, `getEntries()`, and `getLeafId()`.
- Agent events include `agent_start`, `agent_end`, `agent_before_settle`, and `agent_settled`. The settled event reports `aborted`.
- Streaming and tool events include `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_update`, and `tool_execution_end`.
- `ui_prompt_start` and `ui_prompt_end` expose that Pi is waiting on a blocking extension prompt, including prompt kind and optional title. No public API was found to answer another extension's prompt remotely. Remote resolution is therefore out of scope; the web UI will show a waiting state.

## Phase 1 transport decisions

- Protocol `1.0` uses a `{ major, minor }` version. The server accepts the same major when the client minor is less than or equal to the server minor; newer minors and different majors are rejected.
- Envelopes are JSON with explicit `type` discriminants: `handshake`, `handshake_response`, `request`, `response`, `event`, and `protocol_error`.
- IPC framing is NDJSON over a Unix domain socket. Defaults are 4 MiB per frame, 8 MiB buffered input, and an 8 MiB outbound queue.
- Request IDs are UUIDs. Requests may be concurrent and responses are correlated regardless of order.
- Client request timeout defaults to 5 seconds and is overridable per request. Handshake timeout defaults to 5 seconds.
- Closing or losing a connection rejects all outstanding requests with `connection_closed`.
- Server command handlers return command-specific results that are validated by the protocol schemas before transmission. Handler exceptions become safe failed responses.
- Bare event envelopes carry `instanceId`, `sessionId`, `generation`, `sequence`, and `timestamp`. Sequence enforcement and replay are deferred.
- Snapshots currently contain session metadata, a sequence watermark, and a capture timestamp. Conversation entries will follow the verified Pi mapping in Phase 3.
- The IPC socket is created with mode `0600`. The caller must provide a socket path in a protected directory, normally `0700`. Peer credentials are not separately verified in Phase 1; access relies on filesystem permissions.

## Provisional decisions

- The extension package still has a no-op Pi factory. The reusable IPC client exists, but Pi lifecycle integration begins in Phase 3.
- The daemon package exports the IPC server and constants. Singleton startup, locking, stale socket recovery, and idle shutdown begin in Phase 2.
- Logging, lock implementation, and idle-shutdown policy are deferred until their phases.
- Authentication will use secure cookies by default; long-lived browser credentials must not be stored in local storage.
- The npm name `steermate` returned 404 from the registry on 2026-12-06, so it appeared unclaimed. Availability must be rechecked immediately before release.
