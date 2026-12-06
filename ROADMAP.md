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

- [ ] Implement runtime directory resolution.
- [ ] Implement singleton daemon startup.
- [ ] Implement startup locking.
- [ ] Implement stale socket recovery.
- [ ] Implement detached daemon spawning.
- [ ] Implement daemon readiness detection.
- [ ] Implement session registration.
- [ ] Implement session deregistration.
- [ ] Implement heartbeat and stale connection detection.
- [ ] Implement extension reconnection.
- [ ] Implement graceful shutdown.
- [ ] Implement idle shutdown.
- [ ] Test concurrent daemon startup.
- [ ] Test daemon restart recovery.

## Phase 3 — Pi integration

- [ ] Implement the Pi extension lifecycle.
- [ ] Implement extension registration.
- [ ] Implement explicit session sharing and revocation.
- [ ] Implement session metadata extraction.
- [ ] Implement session snapshots.
- [ ] Forward native agent lifecycle events.
- [ ] Forward streaming message events.
- [ ] Forward tool execution events.
- [ ] Implement ordinary prompt delivery.
- [ ] Implement steering.
- [ ] Implement queued follow-up delivery.
- [ ] Implement cancellation.
- [ ] Handle session switches and reloads.
- [ ] Implement core Pi commands.
- [ ] Test with multiple real native Pi processes.

## Phase 4 — Browser transport and security

- [ ] Implement configuration loading.
- [ ] Implement authentication.
- [ ] Implement authorization.
- [ ] Implement read-only and interactive access.
- [ ] Implement HTTP static asset serving.
- [ ] Implement WebSocket server.
- [ ] Implement session subscriptions.
- [ ] Implement command routing.
- [ ] Implement sequence numbers and event buffers.
- [ ] Implement snapshot synchronization.
- [ ] Implement reconnect recovery.
- [ ] Implement frame size and rate limits.
- [ ] Implement Origin validation.
- [ ] Test unauthorized access rejection.
- [ ] Test session isolation.
- [ ] Test stale command rejection and duplicate handling.

## Phase 5 — Web application

- [ ] Implement browser transport client.
- [ ] Implement authentication interface.
- [ ] Implement session list.
- [ ] Implement session detail view.
- [ ] Implement conversation state management.
- [ ] Implement streaming message rendering.
- [ ] Implement safe Markdown rendering.
- [ ] Implement code block rendering.
- [ ] Implement collapsible tool calls.
- [ ] Implement the message composer.
- [ ] Implement steer, queue, and stop actions.
- [ ] Implement responsive mobile layout.
- [ ] Implement desktop sidebar layout.
- [ ] Implement light and dark themes.
- [ ] Implement reconnect indicators.
- [ ] Add Playwright end-to-end tests.

## Phase 6 — Packaging and release

- [ ] Build distributable extension.
- [ ] Build distributable daemon.
- [ ] Build frontend assets.
- [ ] Assemble the publishable npm package.
- [ ] Verify Pi package manifest.
- [ ] Verify production dependency resolution.
- [ ] Test npm tarball contents.
- [ ] Test installation through Pi.
- [ ] Test daemon startup from the installed package.
- [ ] Test operation without pnpm or a compiler at runtime.
- [ ] Test package upgrade behavior.
- [ ] Document daemon protocol compatibility.
- [ ] Document uninstall and shutdown behavior.
- [ ] Document Tailscale deployment.
- [ ] Add PWA capabilities if appropriate.
- [ ] Prepare the initial v0.1.0 release.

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
