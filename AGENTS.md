# AGENTS.md

Persistent engineering constraints for Steermate. Detailed tasks live in [ROADMAP.md](./ROADMAP.md).

## Product scope

- Steermate is a remote interaction surface for existing native Pi sessions.
- Pi owns the agent lifecycle, conversation state, execution, and message ordering.
- Non-goals include terminal emulation, filesystem management, remote session creation, agent orchestration, model configuration, hosted relays, databases, mandatory Docker/systemd, and distribution packages.
- Do not expand scope without explicit approval.

## Architecture

- Four packages: Pi extension, per-user daemon, shared protocol, mobile-first web app.
- One daemon per operating-system user. The daemon never creates or owns Pi agent instances.
- The extension connects out to the daemon over a Unix domain socket. Pi processes must survive daemon failure.
- Use explicit registration for live sessions. Session files are history, not evidence of a running agent.
- Route commands by live `instanceId`, `sessionId`, and session generation; reject stale targets.
- The Pi adapter must use documented Pi APIs. Never answer arbitrary TUI prompts or simulate terminal input.
- Enablement, session registration, sharing, and remote control are distinct. Sharing defaults to off; control requires sharing.
- Snapshots use Pi's active session projection, never direct JSONL parsing. Keep snapshots bounded and omit image bytes, credentials, and arbitrary custom details.
- Agent idle state is authoritative only at `agent_settled`, not `agent_end`.
- Remote prompts must not expand Pi slash commands or templates. Steering/follow-up use native `deliverAs`; abort uses `ctx.abort()`.
- The protocol package stays independent of React, Node networking, and Pi runtime modules.
- Distribution is one npm package (`steermate`) containing the extension, daemon, and compiled web assets.
- Installing the package must not enable remote access or start background processes.
- Browser access is authenticated and authorized separately from Pi sharing. Pairing is initiated only through the protected local Unix socket.
- Browser discovery shows only shared sessions. Read and control are separate capabilities and both require a live shared registration.
- Browser commands must use the existing daemon `routeCommand` path, never a parallel execution path.
- The extension owns event sequence numbers. Snapshots carry a watermark taken at a synchronous snapshot checkpoint; daemon replay must never silently skip a gap.
- Browser event buffers, replay ranges, request caches, outbound queues, frames, and connection counts are bounded. Slow consumers are disconnected.
- Browser session tokens, pairing codes, CSRF tokens, and cookies must never be logged. Browser authentication is in-memory unless a future phase explicitly adds protected persistence.
- The web app uses the Phase 4 browser protocol. React components must not parse raw WebSocket frames; validate transport messages and reduce them into pure application state.
- Conversation reconstruction is deterministic and sequence-aware. Do not duplicate messages, concatenate deltas in components, or ignore replay gaps.
- No authentication secret, pairing code, or conversation history goes into localStorage, service workers, or other persistent browser storage.
- Render untrusted model/tool content with raw HTML disabled and safe external-link handling. Never use `dangerouslySetInnerHTML` for Pi content.
- State-changing UI actions must not be automatically replayed. Preserve drafts on failure or uncertain outcomes.

## Implementation rules

- TypeScript strict mode, native ESM, Node.js 22.19 or newer.
- Prefer native Node and browser APIs. Add runtime dependencies only with justification.
- Validate every transport boundary at runtime with Zod. Avoid `any` and unchecked assertions.
- Map Pi events into stable Steermate types. Never expose arbitrary Pi objects across transports.
- Bound every buffer, queue, event log, and timeout.
- Pi's state wins over browser state. Do not replay state-changing requests after reconnect.
- Use secure defaults: localhost-only binding, explicit sharing, authentication before session data, authorization per subscription and command, restrictive runtime permissions, Origin validation.
- Do not log credentials, model keys, or full conversation payloads by default.
- Do not simulate terminal keystrokes or bypass Pi confirmation mechanisms.
- Do not create placeholder behavior that appears to work but does not.

## Testing and quality

- Unit tests for schemas, parsing, registry, buffering, authorization, and identities.
- Integration tests for IPC, multiple sessions, daemon startup/restart, and recovery.
- Browser transport tests for authentication, authorization, session isolation, command routing, replay, snapshot synchronization, and reconnection. React rendering, reducer, and Playwright end-to-end tests cover the web application.
- Standard CI must not require model API credentials.
- Keep the lockfile frozen in CI. Never publish, push, or create releases without approval.
- Run `pnpm check` before handing off changes.

## Upstream compatibility

- Verify Pi APIs and event names against the installed upstream version before use.
- Current verified baseline: Pi 1.8.0, Node.js >=22.19.0.
- Real RPC smoke tests must load the built extension, register `/steermate`, exercise enable/share/unshare, verify session replacement cleanup, and keep Pi operational. Where feasible, also verify authenticated browser discovery and snapshot subscription against a real Pi session. Do not require model credentials for CI.
- Record compatibility findings and limitations in [docs/architecture.md](./docs/architecture.md).
- Prefer documented public APIs such as the extension API, `SessionManager` reads, and RPC/SDK surfaces.
