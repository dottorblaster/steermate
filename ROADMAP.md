# Roadmap

Steermate is implemented in independently testable phases. Mark a task complete only after its behavior is verified.

## Phase 0 — Repository scaffolding

- [x] Inspect the existing repository and preserve any existing work.
- [x] Research current Pi upstream documentation and package requirements.
- [x] Initialize the pnpm workspace.
- [x] Create the four logical workspace packages.
- [x] Configure strict TypeScript and ESM.
- [x] Configure internal package dependency relationships.
- [x] Configure shared TypeScript settings.
- [x] Configure ESLint and Prettier.
- [x] Configure Vitest.
- [x] Scaffold a minimal React and Vite application.
- [x] Create minimal compilable entry points for the extension, daemon, and protocol packages.
- [x] Configure root build, dev, lint, format, typecheck, and test commands.
- [x] Establish deterministic workspace build ordering.
- [x] Configure basic GitHub Actions CI.
- [x] Create initial README.md.
- [x] Create AGENTS.md containing persistent engineering constraints.
- [x] Create ROADMAP.md containing this phased implementation plan.
- [x] Create initial architecture, security, and protocol documentation.
- [x] Add `.gitignore` and `.editorconfig`.
- [x] Generate and retain the pnpm lockfile.
- [x] Verify clean dependency installation.
- [x] Verify all workspace checks and builds pass.

## Phase 1 — Shared protocol and IPC

- [x] Define versioned protocol envelopes.
- [x] Define command and event schemas.
- [x] Define runtime session identities.
- [x] Implement protocol validation.
- [x] Implement request correlation.
- [x] Implement IPC framing and parsing.
- [x] Implement Unix socket server.
- [x] Implement Unix socket client.
- [x] Implement version negotiation.
- [x] Add malformed-message and framing tests.
- [x] Add connection and disconnection integration tests.
- [x] Define structured wire errors with safe local diagnostics.
- [x] Bound frame sizes, buffered input, and outbound write queues.
- [x] Add a cross-process IPC demonstration.
- [x] Document the implemented wire format, limits, and error behavior.

## Phase 2 — Daemon lifecycle and session registry

- [x] Implement runtime directory resolution.
- [x] Implement singleton daemon startup.
- [x] Implement startup locking.
- [x] Implement stale socket recovery.
- [x] Implement detached daemon spawning.
- [x] Implement daemon readiness detection.
- [x] Implement session registration.
- [x] Implement session deregistration.
- [x] Implement heartbeat and stale connection detection.
- [x] Implement extension reconnection.
- [x] Implement graceful shutdown.
- [x] Implement idle shutdown.
- [x] Test concurrent daemon startup.
- [x] Test daemon restart recovery.
- [x] Implement validated daemon configuration and secure runtime fallback.
- [x] Implement the standalone daemon entry point and structured logging.
- [x] Implement registry ownership, metadata updates, and generation rules.
- [x] Implement the reusable extension launcher and reconnecting supervisor.
- [x] Add the Phase 2 cross-process integration demonstration.
- [x] Document runtime directories, lifecycle behavior, registry rules, and compatibility limits.

## Phase 3 — Pi integration

- [x] Implement the Pi extension lifecycle.
- [x] Implement extension registration.
- [x] Implement explicit session sharing and revocation.
- [x] Implement session metadata extraction.
- [x] Implement session snapshots.
- [x] Forward native agent lifecycle events.
- [x] Forward streaming message events.
- [x] Forward tool execution events.
- [x] Implement ordinary prompt delivery.
- [x] Implement steering.
- [x] Implement queued follow-up delivery.
- [x] Implement cancellation.
- [x] Handle session switches and reloads.
- [x] Implement core Pi commands.
- [x] Test with multiple real native Pi processes.
- [x] Implement bidirectional daemon-to-extension command routing.
- [x] Add sharing and control authorization to the registry and router.
- [x] Add normalized snapshot, event, and sharing protocol contracts.
- [x] Add mock Pi adapter, snapshot, routing, and event tests.
- [x] Add real Pi RPC smoke tests for extension loading, sharing, and session replacement.
- [x] Add a two-process real Pi smoke test with one daemon.

## Phase 4 — Browser transport and security

- [x] Implement browser configuration loading and secure defaults.
- [x] Implement the HTTP server, health endpoint, and graceful lifecycle integration.
- [x] Implement safe static asset serving with traversal and source-map protections.
- [x] Implement local pairing-code creation through the Unix socket and a pairing CLI.
- [x] Generate pairing codes from the native `/steermate pair` command.
- [x] Implement single-use pairing, HttpOnly browser sessions, expiry, revocation, and logout.
- [x] Implement Host, Origin, CSRF, and cookie security boundaries.
- [x] Implement authorization for session discovery, snapshots, subscriptions, replay, and commands.
- [x] Implement separate read-only and interactive browser capabilities.
- [x] Implement authenticated WebSocket upgrades and the browser handshake protocol.
- [x] Implement session subscriptions and deterministic unsubscribe/cleanup.
- [x] Implement browser command routing through the existing daemon IPC route.
- [x] Implement daemon epochs, stream identities, extension-owned sequence cursors, and bounded event buffers.
- [x] Implement snapshot checkpoints with synchronous extension-side linearization and registry revalidation.
- [x] Implement replay, explicit replay gaps, and resynchronization-required responses.
- [x] Implement reconnect recovery without automatic command replay.
- [x] Implement frame, body, connection, subscription, request, command, and outbound queue limits.
- [x] Implement slow-consumer handling and ping/pong liveness.
- [x] Test unauthorized access, cross-origin rejection, session isolation, stale targets, duplicate requests, and revocation.
- [x] Test deterministic snapshot/event races A–J and end-to-end reconstruction.
- [x] Add the cross-process Phase 4 demonstration.
- [x] Add authenticated browser checks to the real Pi 1.8.0 smoke test.
- [x] Update architecture, protocol, security, README, and agent documentation.

## Phase 5 — Web application

- [x] Implement the typed browser transport client and handshake.
- [x] Implement request correlation, timeouts, structured errors, and no automatic command replay.
- [x] Implement the connection manager with bounded exponential backoff and jitter.
- [x] Implement authentication state verification, pairing, errors, logout, and expiration handling.
- [x] Implement session discovery and shared/unshared visibility.
- [x] Implement the session list, compact statuses, and desktop sidebar.
- [x] Implement the session detail view and mobile list/detail navigation.
- [x] Implement the deterministic conversation reducer and snapshot loading.
- [x] Implement message starts, deltas, completions, duplicate checks, and sequence-gap recovery.
- [x] Implement streaming message rendering and stable message identity.
- [x] Implement safe Markdown, tables, links, inline code, and code blocks with copy actions.
- [x] Implement tool execution rendering, parallel tool association, failures, truncation, and expand/collapse.
- [x] Implement the message composer with Send, Steer, Queue, and Stop.
- [x] Implement command acknowledgment, uncertain-outcome handling, and generation targeting.
- [x] Implement read-only and permission-revocation UI behavior.
- [x] Implement replay recovery, resynchronization, and session switching.
- [x] Implement smart auto-scroll and jump-to-latest behavior.
- [x] Implement light, dark, and system themes plus reduced-motion support.
- [x] Implement accessible controls, labels, focus states, and live status announcements.
- [x] Add unit/component tests for transport, auth, reducers, rendering, and the composer.
- [x] Add the daemon-backed Playwright end-to-end suite.
- [x] Add the real Pi 1.8.0 browser UI smoke test.
- [x] Update README, architecture, security, and roadmap documentation.

## Phase 6 — Packaging and release

- [x] Build distributable extension.
- [x] Build distributable daemon.
- [x] Build frontend assets.
- [x] Assemble the publishable npm package.
- [x] Verify Pi package manifest.
- [x] Verify production dependency resolution.
- [x] Test npm tarball contents.
- [x] Test installation through Pi with an isolated staged package.
- [x] Test daemon startup from the installed package.
- [x] Test operation without pnpm or a compiler at runtime.
- [x] Test package upgrade behavior.
- [x] Document daemon protocol compatibility.
- [x] Document uninstall and shutdown behavior.
- [x] Document Tailscale deployment.
- [ ] Add PWA capabilities if appropriate. Deferred: the web app remains a normal authenticated SPA; offline conversation storage is intentionally out of scope.
- [x] Prepare the initial v0.1.0 release artifact. Publication remains an explicitly authorized step.

## Progress notes

### 2026-12-06

- Bootstrapped the pnpm workspace, four packages, strict TypeScript, linting, formatting, tests, Vite/React landing screen, CI, and initial documentation.
- Verified Pi 1.8.0 requires Node.js 22.19.0 or newer.
- Confirmed the Pi package manifest shape, host-provided peer dependencies, extension lifecycle event names, and the absence of a public remote prompt-answer API.
- Verified a clean `pnpm install --frozen-lockfile` and the full `pnpm check` pipeline. The Vite development server served the landing screen over IPv6 loopback.
- The npm name `steermate` appeared unclaimed on 2026-12-06; recheck before release.
- No application networking, daemon spawning, authentication, or remote command handling exists yet.

### 2026-12-06 — Phase 1

- Implemented protocol `1.0` major/minor negotiation, handshake envelopes, request/response/event/protocol-error envelopes, command contracts, session identities, and structured wire errors.
- Implemented bounded NDJSON framing with explicit frame, buffer, and outbound queue limits.
- Implemented the Unix socket server with per-connection handshake state, validation, command dispatch, correlated responses, server-originated events, and graceful cleanup.
- Implemented the reusable IPC client with concurrent request correlation, per-request timeouts, event subscriptions, disconnect handling, and deterministic closure.
- Added 70 passing tests across protocol, framing, write-queue, and real Unix socket integration suites.
- Verified the cross-process demo: two independent Node.js processes completed a handshake, registration request/response, server event, and clean exit.
- No daemon lifecycle management, session registry, Pi lifecycle integration, browser transport, authentication, or remote command execution exists yet.

### 2026-12-06 — Phase 2

- Implemented secure runtime path resolution with XDG and private temporary fallback, ownership and permission validation, and isolated test paths.
- Implemented an atomically acquired daemon lock with dead-holder recovery, live-holder protection, and stale socket probing/recovery.
- Implemented a standalone daemon entry point, detached launcher, readiness polling, structured bounded logging, graceful signal shutdown, and optional idle shutdown.
- Implemented the in-memory session registry with connection ownership, metadata updates, monotonic generations, unregistration, disconnect cleanup, and heartbeat expiry.
- Implemented the extension connection supervisor with bounded exponential backoff, heartbeats, re-registration, session updates while disconnected, and cancellation on stop.
- Added protocol `daemon.info`, daemon identity metadata, and structured registry/lifecycle errors as additive `1.1` changes.
- Added 132 passing tests across protocol, framing, IPC, runtime paths, locking, registry, daemon runtime, configuration, logging, and supervisor recovery.
- Verified the Phase 2 cross-process demo: concurrent clients produced one daemon, two mock sessions registered and heartbeated, one client was killed and cleaned up, the daemon was killed and restarted, the survivor reconnected and re-registered, and the final socket/lock were removed.
- No Pi lifecycle integration, session snapshots, event forwarding, steering, browser transport, authentication, or web features exist yet.

### 2026-12-06 — Phase 3

- Implemented the real Pi 1.8.0 extension factory, session lifecycle adaptation, process-wide generation tracking, metadata synchronization, branch/tree handling, and native `/steermate` commands.
- Implemented explicit enablement, share/unshare, and remote-control authorization. Enablement and sharing default off and are not persisted across Pi restarts.
- Implemented compaction- and branch-aware snapshots from `buildSessionProjection()`, with normalized user/assistant/tool/bash/custom/compaction/branch-summary DTOs and bounded text/JSON payloads.
- Implemented normalized agent, message streaming, tool execution, model, branch, and local interaction events with per-generation sequence numbers.
- Implemented daemon-to-extension correlated requests and Pi-native prompt, steering, follow-up, abort, and snapshot execution.
- Implemented daemon routing validation for instance, session, generation, connection ownership, sharing, and control permissions.
- Added protocol `1.2` additive snapshot/event/sharing/model contracts and bidirectional request envelopes.
- Added 157 passing tests across protocol, IPC, daemon lifecycle, registry, supervisor, mock Pi integration, snapshots, event forwarding, routing, and sharing.
- Real Pi 1.8.0 RPC smoke test passed: extension loaded, `/steermate` registered, status/enable/share/unshare/disable worked, a daemon crash was recovered and the session re-registered, session replacement cleaned up, Pi remained operational, and the daemon stopped cleanly.
- Real two-process Pi smoke test passed: two independent Pi 1.8.0 processes shared one daemon, registered independently, one unshared, and both exited cleanly.
- Live-model delivery of remote prompts, steering, follow-ups, and cancellation settlement remains untested without provider credentials. Browser transport, authentication, event replay, and the web UI remain future work.

### 2026-12-06 — Phase 4

- Implemented the daemon-owned HTTP server on `127.0.0.1:7420` with safe static asset delivery, health checks, authentication endpoints, and one WebSocket upgrade path.
- Implemented short-lived single-use pairing codes created through the local Unix socket, `steermate-pair`, HttpOnly SameSite cookies, server-side hashed browser sessions, CSRF logout, expiry, revocation, and restart invalidation.
- Implemented Host and Origin validation, explicit public-origin configuration for reverse proxies, no permissive CORS, no proxy-header trust, and secure cookies for HTTPS public origins.
- Implemented authenticated browser WebSocket handshakes, request correlation, bounded duplicate-response caching, frame/body/connection/subscription/request limits, and slow-consumer disconnection.
- Implemented shared-session discovery with separate read/control capabilities and per-operation revalidation. Unshared sessions remain hidden and revocation is immediate.
- Implemented browser command routing through the existing daemon `routeCommand` and extension IPC path; stale generations and disconnected instances are rejected.
- Implemented daemon epochs, extension-owned per-generation sequence cursors, bounded per-stream event buffers, and replay.
- Implemented extension snapshot checkpoints: synchronous snapshot capture, watermark verification, daemon-side registry revalidation, paused subscriptions, and post-acknowledgement flush.
- Implemented explicit replay-gap and resynchronization responses, generation/epoch invalidation, and no automatic command replay.
- Added deterministic tests for event-before/during/after snapshot, concurrent tool events, buffer exhaustion, generation replacement, daemon epoch restart, IPC interruption, duplicate delivery, auth revocation, reconnect replay, and end-to-end reconstruction.
- Added 212 passing tests at the Phase 4 checkpoint. The cross-process Phase 4 demo passed with two simulated extensions, authenticated browser discovery, isolated subscriptions, steering, replay, gap detection, fresh resynchronization, sharing revocation, and clean resource removal.
- The real Pi 1.8.0 smoke test passed with authenticated browser discovery and an empty real-session snapshot/subscription, in addition to daemon crash recovery and session replacement cleanup.
- Live-model prompt/steer/follow-up/abort delivery and populated real-session snapshots remain unverified without provider credentials. The React dashboard was still Phase 5 at that checkpoint.

### 2026-12-07 — Phase 5

- Implemented a typed browser transport client and connection manager over the Phase 4 protocol, including handshake, validation, request correlation, timeouts, structured errors, reconnect backoff, auth interruptions, and no automatic command replay.
- Implemented the React pairing and authentication experience with the existing HttpOnly cookie flow, accurate local pairing instructions, logout, expiration handling, and no browser credential persistence.
- Implemented shared-session discovery, desktop/mobile navigation, compact metadata, empty/error/loading states, and read-only capability handling.
- Implemented a pure deterministic conversation reducer with snapshot loading, message start/delta/completion updates, duplicate suppression, sequence-gap detection, generation changes, replay application, tool association, and agent/interaction state.
- Implemented safe Markdown rendering with no raw HTML, constrained external links, GFM tables, code blocks with copy actions, unsupported content fallbacks, and collapsible tool executions with truncation indicators.
- Implemented the composer for ordinary prompts, native steering, queued follow-ups, and cancellation, preserving drafts on failure or uncertain outcomes.
- Implemented reconnect/replay recovery, fresh-snapshot resynchronization, sharing revocation cleanup, session switching, smart auto-scroll, desktop two-pane layout, mobile list/detail flow, light/dark/system themes, and reduced-motion support.
- Added 246 passing unit/component/integration tests and 12 passing Playwright E2E tests against the real daemon/browser transport with simulated Pi extensions.
- The real Pi 1.8.0 browser UI smoke test passed: pairing, session discovery, snapshot rendering, sharing revocation, Pi operational state, and daemon shutdown.
- Live-model streaming, populated real-session snapshots, real steering/follow-up testing, and cancellation settlement remain unverified without model credentials. Packaging remains Phase 6.

### 2026-12-07 — Daemon browser binding visibility

- Added optional `browser` binding metadata (`host`, `port`, `publicOrigin`) to protocol `daemon.info` as an additive `1.4` change, sourced from the actual HTTP listen address.
- `/steermate status` now reports the browser binding, so a daemon started with a stale or partial environment (for example a loopback-only daemon reused after `STEERMATE_HTTP_HOST` changed) is visible instead of silently unreachable.
- Added `/steermate restart`, which signals the pid recorded in the daemon lock file (cross-checked against the connected daemon or a live listening socket), relaunches the daemon from the current Pi environment, and restores the active registration and sharing state. Added the `daemon_stop_failed` error code for a daemon that ignores `SIGTERM` past a bounded timeout.

### 2026-12-07 — Pairing from Pi

- Added `/steermate pair` and `/steermate pair read-only`, which create single-use browser pairing codes through the extension's existing daemon connection. Pi displays the code, expiry, capabilities, browser URL, and a warning when no session is shared; the code is never logged, stored, or placed in model context.
- Kept `steermate-pair`/`pnpm pair` as a terminal-only and scripted fallback, and updated the pairing screen and documentation to lead with the native command.
- Added integration coverage for pairing through a live daemon, HTTP redemption of the generated code, read-only capabilities, invalid arguments, and disconnected/disabled states.

### 2026-12-07 — Phase 6 production packaging

- Added `pnpm pack:release`, which builds the web application into a staging directory, bundles the extension, daemon, and pairing CLI directly from TypeScript source with esbuild, generates the single-package npm manifest, validates the tarball, and writes `release/steermate-<version>.tgz` plus reports.
- Bundles resolved internal `@steermate/*` imports from source. The published package has no workspace dependencies, no lifecycle scripts, no source maps, and no development-only files. `zod` and `ws` remain external runtime dependencies; `@earendil-works/pi-coding-agent` stays a host-provided peer.
- Added installed-path resolution for the daemon entry point and web assets, independent of the current working directory. `STEERMATE_WEB_ROOT` remains an explicit override.
- Added optional `DaemonInfo.packageVersion` as additive protocol `1.6`, extension handshake package-version reporting, `/steermate status` version diagnostics, and an explicit incompatibility hint. Package versions remain independent of protocol versions.
- Added isolated installed-package tests: the tarball is installed into a temporary npm prefix and unique `HOME`/XDG/runtime directories, the daemon runs from an unrelated working directory, the installed web UI and pairing CLI are exercised, a shared session is discovered through the installed extension bundle, a prompt is routed, and sharing is revoked.
- Added a real Pi 1.8.0 packaged smoke test: two isolated RPC processes load the staged package, register against one daemon launched from the installed package path, serve the installed web UI, pair a browser, discover both sessions, read a real snapshot, unshare, exit cleanly, stop the daemon, and verify package removal preserves unrelated agent files.
- Added an upgrade smoke test covering a compatible old daemon, explicit daemon replacement with a new package version on the same port, browser auth invalidation and re-pairing, sessions from mixed extension versions, and an incompatible protocol error with an `incompatible` supervisor state.
- Added package tarball validation for required files, forbidden source/test/fixture/map/log/env files, workspace references, absolute development paths, unresolved internal imports, and lifecycle scripts.
- Added `CHANGELOG.md`, production packaging documentation, Tailscale deployment guidance, upgrade/uninstall/data-retention behavior, and a reversible dogfooding migration procedure. Migration was documented, not executed, so the active development installation remained untouched.
- Rechecked the npm name `steermate` on 2026-12-07: the registry returned 404. No package was published, no Git commit was created, and no release was pushed.
- Verified `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (277 tests), `pnpm build`, the production packaging command, the isolated installed-package smoke test, the real Pi packaged smoke test, and the upgrade/uninstall smoke test.
- Live-model prompt/steer/follow-up/abort delivery remains unverified without provider credentials. Interactive Pi prompts remain unsupported. Windows daemon IPC remains unsupported.

### 2026-12-07 — Context-window usage

- Added optional `contextUsage` (`tokens`, `contextWindow`, `percent`) to `SessionInfo`, browser session summaries, and snapshots, plus a `session.context_usage_changed` event, as additive protocol `1.5` changes.
- The extension reads Pi's `ctx.getContextUsage()`, clamps and rounds it, refreshes it on model selection, assistant message completion, agent settle, and snapshot capture, and emits an event only when the values change.
- The browser shows context percentage in the session list and a labelled progress bar in the detail header, with warning and critical tones above 75% and 90%. Usage is hidden while Pi reports no valid post-compaction estimate.
