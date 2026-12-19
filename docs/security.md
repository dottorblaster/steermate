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

- Bind HTTP and WebSocket listeners to loopback only by default. Non-loopback binding requires an explicit opt-in: `allowRemote` with a public origin or origin allowlist, `/steermate expose lan`, or an explicitly stored `expose` mode in the user configuration file. The configuration file must be a regular file owned by the current user without group or other permissions, and symlinks are rejected.
- Exposed mode binds concrete private LAN and tailnet (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, ULA) interface addresses rather than wildcard sockets, skips container and bridge interfaces, and keeps Host and Origin validation strict. Allowed names are enumerated from the machine hostname, `<hostname>.local`, the Tailscale MagicDNS name when the CLI is available, and `STEERMATE_ALLOWED_HOSTS`; hostnames are never accepted because they resolve to a local address at request time, which would reopen DNS rebinding and cross-site WebSocket hijacking. Exposed HTTP is plaintext and does not mark cookies `Secure` unless an HTTPS public origin is configured.
- Sharing is explicit opt-in per session. Installing the package never enables sharing.
- No public internet exposure by default.
- No anonymous access to session metadata, events, or commands.
- No implicit terminal, filesystem, model-provider, or extension-confirmation endpoints.
- Refuse to start with invalid or insecure configuration rather than silently downgrading.
- Reject invalid Host and Origin headers and cross-site WebSocket upgrade attempts.
- Require authentication for every session API and WebSocket upgrade, including localhost.
- Use short-lived, single-use pairing codes created only through the protected local IPC socket.
- Use restrictive permissions on runtime directories and Unix sockets: directory `0700`, socket `0600`, owned by the current OS user.
- Generate authentication material with a cryptographically secure random source.
- Do not log secrets, model credentials, or complete conversation payloads by default.

## Unix socket IPC

- The daemon resolves a per-user runtime directory. XDG_RUNTIME_DIR is preferred when it is absolute and owned by the current user with no group/other access. Otherwise the daemon uses a private `steermate-<uid>` directory under the system temporary directory.
- Runtime directories are created with mode `0700`. Existing directories are rejected if they are symlinks, owned by another user, or accessible by group/other. Steermate never changes ownership or permissions of directories it does not own.
- The daemon creates the Unix socket with mode `0600` and does not create a shared writable parent.
- The browser HTTP listener is separate from the Unix socket and does not weaken IPC ownership checks. The Unix socket remains the privileged local pairing boundary.
- Peer identity relies on Unix filesystem permissions. Peer credential checks such as Linux `SO_PEERCRED` are not implemented yet.
- Singleton ownership uses an atomically created `0600` lock containing pid, start time, and a random nonce. A live lock holder is never treated as stale. Dead holders and aged malformed locks are recovered with content rechecks.
- A live socket is detected by connecting to it and is never unlinked. A refused socket is treated as stale and recovered only while holding the daemon lock. Atomic socket binding is the final singleton guard.
- Graceful shutdown closes the server, clears the registry, releases the owned lock, and unlinks the socket path created by the server.
- Daemon logs are structured JSON, bounded to 1 MiB by default, and written to a `0600` file in the runtime directory when detached. Heartbeat noise is debug-level.
- Unexpected process termination leaves a lock and socket behind; the next daemon validates the dead lock owner and stale socket before recovery.
- Incoming frames are limited to 4 MiB by default, buffered input to 8 MiB, and the outbound queue to 8 MiB. Exceeding a limit closes the connection; slow consumers are not buffered without bound.
- Protocol errors expose only a stable error code and a short message. Node.js errors, stack traces, and filesystem details remain local.
- Malformed JSON, invalid UTF-8, oversized frames, unknown commands, and invalid application messages are rejected without crashing the daemon process.

## Browser HTTP and WebSocket security

- The browser listener defaults to `127.0.0.1:7420`. It does not bind non-loopback addresses unless `allowRemote` and an explicit public origin or origin allowlist are configured, or exposed mode is enabled through the configuration file or `STEERMATE_EXPOSE=lan`.
- Host headers are always validated against the loopback hosts, bound addresses, and enumerated hostnames, including when remote binding is enabled. A trailing dot on a fully qualified Host header is normalized; wildcard resolution of arbitrary hostnames is never performed.
- Host headers are validated against the loopback/configured hosts. Origin is required on pairing, logout, and WebSocket upgrades. Missing Origin is rejected by default; the test-only relaxation is explicit.
- `X-Forwarded-Proto`, `X-Forwarded-Host`, and similar proxy headers are not trusted. HTTPS termination must be declared through `publicOrigin`; secure cookies are forced for HTTPS public origins.
- Authentication is mandatory even for localhost. Static assets contain no session data. `/healthz` contains only a liveness boolean.
- Pairing codes are generated only by `daemon.pairing.create` over the local Unix socket, normally through `/steermate pair`. Codes use cryptographically secure randomness, are stored as hashes, expire, are single-use, and are never placed in URLs or logs.
- Pairing and login attempts are rate-limited by client address. Invalid, expired, and reused codes return the same generic failure.
- Browser session tokens are opaque random values stored only as SHA-256 hashes server-side. Cookies are `HttpOnly`, `SameSite=Strict`, path-scoped, and `Secure` when HTTPS is configured. Browser sessions are invalidated on daemon restart and can be revoked immediately.
- Logout requires the per-session CSRF token returned by `/api/auth/session`, plus valid Origin and JSON content type. CORS is not enabled.
- Authentication is checked at WebSocket upgrade time, on each command, and periodically while the socket remains open. Logout, expiry, or server-side revocation closes associated sockets immediately.
- Host/origin checks, cookie flags, CSRF, pairing expiry, session expiry, and unauthorized upgrades have integration tests.

## Browser authorization and data boundaries

- Session discovery returns only registry entries with `shared: true`.
- `read` permits listing, snapshots, subscriptions, and replay. `control` is separately required for prompt, steer, follow-up, and abort.
- Session-level sharing and control are rechecked on every operation and on the routed extension command. A browser capability cannot grant access to an unshared session.
- Unshared sessions are hidden from lists. Requests for unavailable targets return a generic sharing failure rather than distinguishable existence information.
- Sharing revocation drops broker buffers and subscriptions immediately, closes the affected stream, and causes future commands to fail.
- Browser events contain normalized Pi events, stream identity, sequence, and timestamps. They do not contain IPC connection IDs, daemon socket paths, credentials, raw Pi objects, or browser session tokens.
- Snapshot image bytes, custom details, credentials, and oversized content remain omitted or truncated as in Phase 3.
- Slow consumers are disconnected at bounded outbound queue limits; event processing never waits on a WebSocket write. Per-client request, command, connection, frame, subscription, replay-buffer, and HTTP-body limits are configured and documented.
- Browser request IDs are deduplicated within a bounded cache. State-changing commands are never replayed automatically, and timeout errors explicitly describe an uncertain outcome.

## Web application security

- The UI uses only the existing authenticated HTTP/WebSocket transport. There is no second auth system, unauthenticated session API, or client-side authorization bypass.
- Pairing codes are never placed in URLs or localStorage and are discarded after submission. Browser session tokens remain HttpOnly cookies managed by the daemon.
- Conversation history, tool output, snapshots, and drafts remain in memory only. Logout or authentication expiry unmounts the application and clears live projections. No service worker caches conversations.
- Theme preference is the only local UI setting persisted; it contains no authentication or conversation data.
- Markdown disables raw HTML. Links are restricted to HTTP(S), use `noopener noreferrer`, and tool output is rendered as text/data rather than executable markup.
- External image bytes and unsupported content are not rendered as active resources; they receive explicit fallback text.
- Commands are not automatically retried after a reconnect. Timeout feedback states that the outcome is uncertain and preserves the draft rather than implying delivery.
- Browser capability decisions only hide controls; the daemon and extension still enforce read/control permissions for every operation.
- Playwright tests run against the real daemon and browser transport with simulated extension clients. They do not replace backend authorization tests.

## Reverse proxy deployment

- Bind Steermate to loopback and place it behind an authenticated TLS proxy such as Tailscale Serve or an equivalent private access layer.
- Set `publicOrigin` to the external HTTPS origin and ensure the proxy forwards WebSocket upgrades for `/ws`.
- Do not trust proxy forwarding headers for scheme decisions. Configure secure cookies/origin explicitly.
- Do not expose the daemon port directly to an untrusted network. Binding a non-loopback address requires explicit opt-in, but that does not supply TLS or authentication for the transport itself.
- Keep the upstream listener on loopback and use the proxy's access control in addition to Steermate pairing and session authorization.

## Native Pi sharing and control

- The extension starts disabled. Installing Steermate does not enable daemon connectivity or share sessions.
- Sharing is per active session and is not persisted across Pi restarts.
- `/steermate enable` establishes daemon connectivity without registering a session.
- `/steermate share` registers the current session and sets both `shared` and `control`.
- `/steermate unshare` revokes both and unregisters the session.
- `/steermate pair` creates a single-use pairing code over the connected local socket and displays it only in the Pi UI. `read-only` limits the resulting browser session to reads.
- `/steermate restart` replaces the per-user daemon process without changing sharing state. It only signals the pid recorded in the daemon lock file, and only after matching it against the live daemon (when connected) or confirming the lock pid is alive and its socket is listening. It refuses to signal the current process.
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
- Event sequence gaps are detected by the daemon broker. Phase 4 replays only bounded buffered events and requires explicit resynchronization when continuity cannot be proven.
- Event forwarding is disabled unless the session is explicitly shared.
- Event frames are validated by the daemon against the owning connection, session, generation, and sharing state.

## Authentication and authorization

- Browser clients authenticate before receiving any live session data.
- Browser sessions use HttpOnly, SameSite cookies with server-side opaque tokens; long-lived credentials are not stored in `localStorage`.
- Cookies use `Secure` when served over HTTPS, and the deployment mode documents when HTTP loopback is acceptable.
- Every subscription and command is authorized independently against both browser capabilities and session sharing state.
- Read-only access can list and observe sessions but cannot prompt, steer, follow up, or abort.
- Interactive access is granted explicitly and can be revoked.
- Pairing codes are single-use, short-lived, and generated only through local IPC.
- Session identifiers are not secrets. Authorization must not rely on knowing an `instanceId` or `sessionId`.
- Authentication attempts, pairing attempts, requests, commands, connections, subscriptions, frames, and bodies are bounded and rate-limited.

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

## Packaging and release security

- The published artifact is assembled by `scripts/package-release.mjs` into `release/steermate` and validated before `npm pack`.
- The tarball contains only `package.json`, `README.md`, `LICENSE`, `CHANGELOG.md`, and compiled `dist/` files. Source, tests, fixtures, source maps, logs, caches, environment files, and Git metadata are rejected.
- The generated manifest has no install, prepare, or postinstall scripts. Installing the package starts no daemon, enables no sharing, and opens no listener.
- Internal workspace imports are bundled. No `workspace:` specifier, unresolved `@steermate/*` import, absolute development path, or development-only external import is allowed in the artifact.
- `zod` and `ws` are the only external runtime dependencies. `@earendil-works/pi-coding-agent` remains a host-provided peer dependency and is not bundled.
- The assembler scans bundled JavaScript and the tarball manifest for workspace references and development paths. The installed-package smoke test runs the daemon from an unrelated working directory with isolated `HOME`, XDG directories, runtime directory, and an ephemeral port.
- The installed web root resolves relative to the bundled daemon, not the current working directory. `STEERMATE_WEB_ROOT` is an explicit override and must be absolute.
- Package and protocol versions are reported separately. A daemon restart invalidates in-memory browser sessions and replay buffers. Incompatible protocol versions are rejected with `unsupported_protocol_version`; the extension enters an `incompatible` state instead of a restart loop.
- Package removal is documented and tested to preserve unrelated Pi settings and agent files. Pi does not terminate a detached daemon, so shutdown is an explicit verified step.
- The manual release workflow defaults to build-only. Publication requires selecting `publish`, confirming the exact unpublished version, running from the canonical repository's `main` branch, and passing the `npm-publish` environment's external protection rules. Only the publish job has `id-token: write`; it uses npm trusted publishing without long-lived registry secrets and verifies the downloaded artifact checksum before publishing.

## Operations

- Runtime state lives in an XDG-compatible per-user runtime directory, separate from persistent configuration.
- Startup locks and socket files must be race-safe and recoverable after crashes.
- Daemon shutdown must not terminate Pi processes.
- Logs are structured, bounded, and redact secrets and conversation content.
- Uninstall and access-revocation behavior must be documented and tested.

## Open items

- Peer credential checks and socket ownership verification remain unimplemented; local socket access relies on filesystem permissions.
- Browser event replay is bounded and ephemeral. There is no persistence across daemon restart.
- Real live-model verification of remote prompts, steering, follow-up delivery, and cancellation settlement remains outstanding without provider credentials. Transport and real-Pi command registration are verified, but model-level delivery is not claimed.
- Browser pairing, authorization, reconnect, replay-gap, and revocation flows are covered through the React application by the Playwright suite.
- Markdown rendering uses a raw-HTML-disabled renderer; future rich content must preserve that boundary.
- OS-specific runtime directory fallbacks beyond Linux/macOS remain limited.
- Rate limiting for Unix socket IPC clients remains separate from browser request limits.
- Decline-of-service from a local same-user process remains possible because the Unix socket relies on filesystem permissions and no per-peer IPC rate limit exists.
- The npm package is published as `steermate@0.1.0`. The new CI trusted-publishing path must be verified by an explicitly authorized future release; GitHub environment protection and npm trust/access settings are configured outside the repository.
- The tarball was audited with `npm pack` metadata and content checks, not a third-party registry malware scanner. Re-run a dependency audit at publication time.
