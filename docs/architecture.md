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
- Reconnects with bounded exponential backoff and re-registers the newest session state.
- Cleans up socket resources on `session_shutdown`.

The extension must not create agent loops, own conversation state, or block Pi execution on network delivery.

### Daemon

- Owns the per-user runtime directory, singleton lock, Unix socket, and future browser listener.
- Resolves XDG runtime directories or a private temporary fallback.
- Maintains an in-memory registry of registered live sessions with connection ownership.
- Tracks heartbeat liveness and removes stale registrations.
- Routes commands by live instance and session generation.
- Maintains bounded per-session event buffers for reconnect recovery in later phases.
- Authenticates and authorizes browser clients in later phases.
- Supports graceful signal shutdown and optional idle shutdown.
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
- Phase 1 provides the transport. Phase 2 adds daemon lifecycle, runtime paths, singleton locking, the session registry, heartbeats, idle shutdown, and extension-side reconnection. Browser transport is not implemented.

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

The implemented Phase 2 lifecycle is:

1. Resolve and validate the per-user runtime directory.
2. Acquire the singleton lock with an exclusive lock file.
3. Probe the daemon socket. A live listener is reused and never unlinked.
4. Recover a stale socket only after the lock is held.
5. Bind the Unix socket; atomic socket binding is the final singleton arbiter.
6. Verify that the lock is still owned by this daemon.
7. Start the registry, heartbeat sweeper, and optional idle timer.
8. Serve registration, unregistration, heartbeat, and daemon-info requests.
9. On shutdown, stop accepting connections, close clients, clear the registry, release the lock, and remove the socket.

The lock is owned by the daemon process, not by the client that requested startup. This means a starter process exiting does not leave an active startup lock, while daemon crashes leave recoverable artifacts. Multiple clients may spawn short-lived competing daemon processes, but the lock and socket bind ensure at most one live daemon.

Runtime files follow XDG conventions. XDG_RUNTIME_DIR is preferred when set and valid; otherwise a private `steermate-<uid>` directory under the system temporary directory is used. Existing directories are validated for ownership, non-symlink status, and `0700` permissions. The daemon socket is `0600`. Locks and sockets are removed safely during graceful shutdown.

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

- Protocol `1.1` uses a `{ major, minor }` version. The server accepts the same major when the client minor is less than or equal to the server minor; newer minors and different majors are rejected.
- Envelopes are JSON with explicit `type` discriminants: `handshake`, `handshake_response`, `request`, `response`, `event`, and `protocol_error`.
- IPC framing is NDJSON over a Unix domain socket. Defaults are 4 MiB per frame, 8 MiB buffered input, and an 8 MiB outbound queue.
- Request IDs are UUIDs. Requests may be concurrent and responses are correlated regardless of order.
- Client request timeout defaults to 5 seconds and is overridable per request. Handshake timeout defaults to 5 seconds.
- Closing or losing a connection rejects all outstanding requests with `connection_closed`.
- Server command handlers return command-specific results that are validated by the protocol schemas before transmission. Handler exceptions become safe failed responses.
- Bare event envelopes carry `instanceId`, `sessionId`, `generation`, `sequence`, and `timestamp`. Sequence enforcement and replay are deferred.
- Snapshots currently contain session metadata, a sequence watermark, and a capture timestamp. Conversation entries will follow the verified Pi mapping in Phase 3.
- The IPC socket is created with mode `0600`. The caller must provide a socket path in a protected directory, normally `0700`. Peer credentials are not separately verified; access relies on filesystem permissions.

## Phase 2 lifecycle decisions

- Runtime paths are resolved by `@steermate/daemon/runtime` and reused by the extension launcher.
- Explicit test and development runtime directories are supported without global state.
- XDG_RUNTIME_DIR is used only when absolute and present. A missing, nonexistent, or relative XDG value falls back to the private temporary directory. An unsafe XDG directory causes startup failure rather than a silent downgrade.
- The daemon lock is an atomically created `0600` file containing pid, start time, and a random nonce. A live holder is never replaced. Dead holders and aged malformed locks are recovered with content rechecks; atomic socket binding is the final protection against duplicate daemons.
- The daemon probes an existing socket by connecting. A live listener is reused, a refused socket is treated as stale, and unknown probe outcomes cause startup failure rather than deletion.
- Registration records are keyed by `instanceId` and owned by a `connectionId`. The same connection may update metadata; another connection cannot overwrite a live registration.
- Session generation is monotonic per instance. A lower generation is rejected, and changing `sessionId` at the same generation is rejected.
- Multiple instances may share one `sessionId`. `sessionId` is not used as the registry key.
- Heartbeat defaults are 5 seconds interval, 15 seconds timeout, and 1 second sweep. Heartbeats refresh internal liveness only, never `lastActivityAt`.
- Disconnect cleanup is immediate. Heartbeat expiry is the fallback for an open but unresponsive connection; the connection is closed after its registrations expire.
- Idle shutdown is disabled by default. When enabled, it is scheduled only when there are no registrations and no open connections, and a newly opened connection cancels it.
- The daemon logs structured JSON lifecycle events. A detached daemon writes to a bounded `daemon.log` in the runtime directory; heartbeat entries are debug-level. Protocol and handshake failures are logged with safe identifiers and error codes.
- Signal handlers are installed after successful startup. Termination during the startup window may leave a lock and socket that the next daemon validates and recovers.
- The extension uses `node:child_process` with `shell: false`, a detached process, and a resolved daemon entry point. It prefers an explicit Node executable, then `STEERMATE_NODE_EXECUTABLE`, then a Node-like `process.execPath`, then `node`/`nodejs` on PATH.
- Windows is unsupported for daemon IPC. Standalone Pi installations without an accessible Node.js executable can run the daemon manually but cannot auto-start it. This is documented as a runtime limitation.

## Daemon configuration

The daemon executable reads environment variables. The extension launcher sets the path and timing values for the daemon it starts.

| Variable                                | Default                      | Purpose                             |
| --------------------------------------- | ---------------------------- | ----------------------------------- |
| `STEERMATE_RUNTIME_DIR`                 | XDG or private temp fallback | Explicit runtime directory          |
| `STEERMATE_SOCKET_PATH`                 | `<runtime>/daemon.sock`      | Explicit socket path                |
| `STEERMATE_LOCK_PATH`                   | `<runtime>/daemon.lock`      | Explicit singleton lock path        |
| `STEERMATE_LOG_FILE`                    | `<runtime>/daemon.log`       | Structured log output               |
| `STEERMATE_LOG_LEVEL`                   | `info`                       | `error`, `warn`, `info`, or `debug` |
| `STEERMATE_LOG_MAX_BYTES`               | 1 MiB                        | Log truncation threshold            |
| `STEERMATE_STARTUP_TIMEOUT_MS`          | 10 s                         | Startup and handshake bound         |
| `STEERMATE_SHUTDOWN_TIMEOUT_MS`         | 3 s                          | Graceful shutdown bound             |
| `STEERMATE_HEARTBEAT_INTERVAL_MS`       | 5 s                          | Client heartbeat interval           |
| `STEERMATE_HEARTBEAT_TIMEOUT_MS`        | 15 s                         | Server liveness timeout             |
| `STEERMATE_HEARTBEAT_SWEEP_INTERVAL_MS` | 1 s                          | Stale-registration sweep            |
| `STEERMATE_IDLE_SHUTDOWN_MS`            | disabled (`0`)               | Optional idle shutdown              |
| `STEERMATE_NODE_EXECUTABLE`             | discovered                   | Node.js executable for auto-start   |

Run the daemon directly with `node <daemon-entry>` when debugging or when automatic runtime discovery is unavailable.

## Provisional decisions

- The extension package still has a no-op Pi factory. The reusable IPC client, daemon launcher, and reconnecting supervisor exist, but Pi lifecycle integration begins in Phase 3.
- The daemon executable, runtime resolution, singleton locking, session registry, heartbeat sweep, idle shutdown, and structured logging are implemented.
- Browser transport, authentication, Pi event forwarding, and remote steering remain later phases.
- Authentication will use secure cookies by default; long-lived browser credentials must not be stored in local storage.
- The npm name `steermate` returned 404 from the registry on 2026-12-06, so it appeared unclaimed. Availability must be rechecked immediately before release.
