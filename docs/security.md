# Security

Steermate controls a coding agent that may read files, modify repositories, and execute commands on the host. Control of a Pi session is treated as privileged access.

## Threat model

### Assets

- Pi conversation history and tool output.
- Ability to send prompts, steering messages, follow-ups, and aborts.
- Host files and processes reachable through Pi's tools.
- Authentication material and daemon configuration.
- Local Pi credentials and model provider keys. Steermate must never expose these.

### Adversaries

- Unauthenticated clients on the local network.
- Malicious web pages attempting cross-site WebSocket hijacking.
- Other local OS users.
- Malicious or compromised browser extensions.
- Accidental exposure through reverse proxies or port forwarding.
- Untrusted tool output rendered in the browser.

### Trust boundaries

- The Pi process trusts the installed Steermate extension.
- The extension and daemon trust the local OS user boundary, but still validate every message.
- Browsers are untrusted until authenticated.
- Tool output is untrusted content, never executable markup.

## Secure defaults

- Bind HTTP and WebSocket listeners to loopback only by default.
- Sharing is explicit opt-in per session. Installing the package never enables sharing.
- No public internet exposure by default.
- No anonymous access to session metadata, events, or commands.
- No implicit terminal, filesystem, model-provider, or extension-confirmation endpoints.
- Refuse to start with invalid or insecure configuration rather than silently downgrading.
- Reject invalid Origin headers and cross-site WebSocket upgrade attempts.
- Use restrictive permissions on runtime directories and Unix sockets: directory `0700`, socket `0600`, owned by the current OS user.
- Generate authentication material with a cryptographically secure random source.
- Do not log secrets, model credentials, or complete conversation payloads by default.

## Unix socket IPC

- The daemon resolves a per-user runtime directory. XDG_RUNTIME_DIR is preferred when it is absolute and owned by the current user with no group/other access. Otherwise the daemon uses a private `steermate-<uid>` directory under the system temporary directory.
- Runtime directories are created with mode `0700`. Existing directories are rejected if they are symlinks, owned by another user, or accessible by group/other. Steermate never changes ownership or permissions of directories it does not own.
- The daemon creates the Unix socket with mode `0600` and does not create a shared writable parent.
- Phase 2 binds no TCP or HTTP port. No browser listener exists yet.
- Peer identity relies on Unix filesystem permissions. Peer credential checks such as Linux `SO_PEERCRED` are not implemented yet.
- Singleton ownership uses an atomically created `0600` lock containing pid, start time, and a random nonce. A live lock holder is never treated as stale. Dead holders and aged malformed locks are recovered with content rechecks.
- A live socket is detected by connecting to it and is never unlinked. A refused socket is treated as stale and recovered only while holding the daemon lock. Atomic socket binding is the final singleton guard.
- Graceful shutdown closes the server, clears the registry, releases the owned lock, and unlinks the socket path created by the server.
- Daemon logs are structured JSON, bounded to 1 MiB by default, and written to a `0600` file in the runtime directory when detached. Heartbeat noise is debug-level.
- Unexpected process termination leaves a lock and socket behind; the next daemon validates the dead lock owner and stale socket before recovery.
- Incoming frames are limited to 4 MiB by default, buffered input to 8 MiB, and the outbound queue to 8 MiB. Exceeding a limit closes the connection; slow consumers are not buffered without bound.
- Protocol errors expose only a stable error code and a short message. Node.js errors, stack traces, and filesystem details remain local.
- Malformed JSON, invalid UTF-8, oversized frames, unknown commands, and invalid application messages are rejected without crashing the daemon process.

## Native Pi sharing and control

- The extension starts disabled. Installing Steermate does not enable daemon connectivity or share sessions.
- Sharing is per active session and is not persisted across Pi restarts.
- `/steermate enable` establishes daemon connectivity without registering a session.
- `/steermate share` registers the current session and sets both `shared` and `control`.
- `/steermate unshare` revokes both and unregisters the session.
- `shared` permits snapshot reads. `control` is required for prompt, steer, follow-up, and abort. Control cannot be enabled without sharing.
- The daemon validates the live instance, session ID, generation, connection owner, sharing flag, and control flag before routing a command.
- The extension revalidates the same identity and permissions against its active Pi context before calling Pi.
- Commands for stale generations or other instances are rejected, never redirected.
- Remote prompts call `pi.sendUserMessage()` without slash-command or prompt-template expansion.
- Remote steering and follow-up use Pi's native queue semantics; they do not claim immediate interruption or guaranteed execution timing.
- Remote abort calls the documented `ctx.abort()`. It does not terminate the Pi process or the daemon.
- Remote command results report acceptance, not model completion.
- Command requests are not automatically replayed after IPC disconnection.
- The extension does not answer arbitrary extension UI prompts remotely. It reports a waiting state only.

## Snapshot and event data boundaries

- Snapshots use Pi's active `buildSessionProjection()` rather than reading JSONL files or walking the whole session tree.
- Snapshots omit image bytes, provider credentials, custom-message `details`, and raw Pi internals.
- Text, JSON tool data, message count, and overall snapshot size are bounded and marked as truncated.
- Agent, message, and tool events use normalized DTOs and native tool call IDs.
- Event sequence gaps may indicate events lost during a temporary disconnect. Phase 3 does not claim reliable replay.
- Event forwarding is disabled unless the session is explicitly shared.
- Event frames are validated by the daemon against the owning connection, session, generation, and sharing state.

## Authentication and authorization

- Browser clients authenticate before receiving any live session data.
- Prefer secure, HTTP-only, SameSite cookies over long-lived credentials in `localStorage`.
- Cookies use `Secure` when served over HTTPS, and the deployment mode documents when HTTP loopback is acceptable.
- Every subscription and command is authorized independently.
- Read-only access can list and observe sessions but cannot prompt, steer, follow up, or abort.
- Interactive access is granted explicitly and can be revoked.
- Provide an explicit way to revoke browser access and disable sharing for a session.
- Session identifiers are not secrets. Authorization must not rely on knowing an `instanceId` or `sessionId`.
- Rate-limit authentication attempts and command traffic.

## Transport and browser security

- Serve the web app and browser API from the same origin.
- Validate WebSocket `Origin` against an explicit allowlist derived from configuration.
- Validate every incoming frame with Zod before acting.
- Enforce maximum frame size, connection count, subscription count, and command rate limits.
- Disconnect slow consumers rather than buffering without bound.
- Render Markdown with raw HTML disabled and sanitize the result.
- Never evaluate tool output as JavaScript, HTML, or shell commands.
- Do not cache sensitive conversations in a service worker. PWA assets may be cached later, but not session payloads.
- Apply a restrictive Content Security Policy when serving the SPA.

## Remote access

The MVP does not implement a hosted relay, NAT traversal, or public reverse tunneling. Users who need remote access should place the daemon behind an authenticated private network such as Tailscale Serve or an equivalent reverse proxy with TLS and access control.

Documentation must make clear that binding to a non-loopback address without an authenticated proxy is unsafe.

## Pi boundaries

- Do not simulate terminal keystrokes.
- Do not bypass Pi tool confirmations, permission gates, or extension dialogs.
- Do not expose Pi's model credentials to the browser.
- Do not create Pi sessions or manage agent lifecycles.
- If Pi is waiting on a local interactive prompt, show that state. Remote resolution is unsupported unless Pi exposes a documented public API.

## Operations

- Runtime state lives in an XDG-compatible per-user runtime directory, separate from persistent configuration.
- Startup locks and socket files must be race-safe and recoverable after crashes.
- Daemon shutdown must not terminate Pi processes.
- Logs are structured, bounded, and redact secrets and conversation content.
- Uninstall and access-revocation behavior must be documented and tested.

## Open items for later phases

- Concrete cookie names, token lifetime, and revocation storage.
- Exact origin allowlist rules for loopback and Tailscale deployments.
- Content Security Policy and Markdown sanitizer selection.
- Peer credential checks and socket ownership verification.
- OS-specific runtime directory fallbacks beyond Linux/macOS.
- Browser authentication and authorization for the Phase 4 command/snapshot routes.
- Real live-model verification of remote prompts, steering, follow-up delivery, and cancellation settlement.
- Idle-shutdown policy and its interaction with open browser subscriptions.
- Rate limiting for IPC clients and command traffic.
- Threat model review after browser authentication is implemented.
