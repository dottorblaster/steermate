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
- The protocol package stays independent of React, Node networking, and Pi runtime modules.
- Distribution is one npm package (`steermate`) containing the extension, daemon, and compiled web assets.
- Installing the package must not enable remote access or start background processes.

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
- Browser tests for authentication, rendering, steering, and reconnection.
- Standard CI must not require model API credentials.
- Keep the lockfile frozen in CI. Never publish, push, or create releases without approval.
- Run `pnpm check` before handing off changes.

## Upstream compatibility

- Verify Pi APIs and event names against the installed upstream version before use.
- Current verified baseline: Pi 1.8.0, Node.js >=22.19.0.
- Record compatibility findings and limitations in [docs/architecture.md](./docs/architecture.md).
- Prefer documented public APIs such as the extension API, `SessionManager` reads, and RPC/SDK surfaces.
