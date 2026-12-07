# Steermate

> Your Pi sessions. Any screen. Same agent.

Steermate is a lightweight, self-hosted remote companion for the [Pi coding agent](https://pi.dev). It lets you discover, monitor, and steer existing native Pi sessions from a mobile or desktop browser without replacing the terminal workflow.

Steermate is not a coding agent, IDE, terminal emulator, or orchestration platform. Pi remains the source of truth for conversation state, agent execution, and message ordering.

## Status

Phase 5 (web application and remote steering UX) is complete. Steermate now ships a responsive React interface for pairing, discovering shared Pi sessions, reading snapshots and live events, inspecting tool executions, and sending prompts, steering instructions, queued follow-ups, or cancellation through the authenticated Phase 4 transport.

The interface is intentionally a compact coding tool rather than a generic AI dashboard. It supports desktop two-pane navigation and a mobile list/detail flow, with reconnect recovery, deterministic conversation state, safe Markdown, and read-only/control permissions. The native Pi terminal remains independent and authoritative.

## Requirements

- Node.js 22.19.0 or newer (matches Pi 1.8.x)
- pnpm 11.29.0 (pinned through `packageManager`)

## Development

```bash
pnpm install
pnpm dev            # Vite dev server for the web application
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm check          # formatting, linting, type checking, tests, and builds
pnpm demo:ipc       # builds and runs the two-process IPC demonstration
pnpm demo:phase2    # builds and runs concurrent startup, registry, and recovery
pnpm demo:phase4    # cross-process browser transport, replay, and authorization demo
pnpm test:e2e       # builds and runs Playwright against a real daemon + simulated Pi clients
pnpm smoke:pi       # real Pi 1.8.0 RPC transport smoke test
pnpm smoke:pi:ui    # real Pi + real browser UI smoke test
pnpm smoke:pi:multi # two real Pi processes sharing one daemon
pnpm pair           # creates a local single-use browser pairing code (terminal fallback)
```

Pi is not required for the standard checks or the daemon/browser demonstrations. The smoke scripts require an installed `pi` executable and do not require model credentials. Playwright E2E tests use a local Chromium; on musl-based systems the test config prefers `/usr/bin/chromium` when present, otherwise install Playwright's Chromium build.

## Browser access

The daemon listens on `127.0.0.1:7420` by default. Start Steermate in Pi with `/steermate enable`, share the current session with `/steermate share`, then generate a single-use code with:

```text
/steermate pair
```

Pi shows the code and the browser URL. Add `read-only` (`/steermate pair read-only`) to sign in without remote control. Open the URL and enter the code in the pairing screen. Pairing codes and browser sessions are intentionally in-memory; a daemon restart requires pairing again.

For terminal-only or scripted setups, `pnpm pair` in this repository, or the packaged `steermate-pair` command, creates a code over the local Unix socket.

The per-user daemon reads its `STEERMATE_*` configuration only at startup. After changing environment variables, use `/steermate restart` in Pi: it stops the verified daemon process and relaunches it from the current environment, then restores the session registration and sharing state.

The application provides:

- A session list showing only explicitly shared sessions, with agent state and model information.
- A conversation view built from the synchronized snapshot and live event stream.
- Safe Markdown, code blocks with copy actions, thinking sections, and explicit unsupported-content fallbacks.
- Collapsible tool executions with arguments, output, errors, and truncation notes.
- Send, Steer, Queue, and Stop actions with session-generation targeting and no automatic command replay.
- Read-only handling driven by browser capabilities and per-session control permissions.
- Context-window usage in the session list and detail header, with warning and critical thresholds.
- Compact desktop and mobile navigation, smart auto-scroll, keyboard focus states, and light/dark/system themes.
- Reconnect, replay, replay-gap, sharing-revocation, and authentication-expiration handling.

For frontend development, `pnpm dev` proxies `/api` and `/ws` to `http://127.0.0.1:7420`. Set `STEERMATE_DEV_TARGET` to use another daemon origin. The proxy rewrites the development Origin to the target origin; production remains same-origin.

Non-loopback binding is disabled unless explicitly configured with an origin allowlist. For remote use, keep the daemon on loopback and place it behind an authenticated TLS proxy such as Tailscale Serve, setting `STEERMATE_PUBLIC_ORIGIN` to the external HTTPS origin. Do not forward `X-Forwarded-Proto` as a trust signal; configure HTTPS and secure cookies explicitly.

See [docs/protocol.md](./docs/protocol.md), [docs/architecture.md](./docs/architecture.md), and [docs/security.md](./docs/security.md) for the endpoint list, configuration table, snapshot/replay guarantees, and security model.

## Repository layout

```text
packages/
  extension/   Pi adapter, native commands, snapshots, event forwarding, supervisor
  daemon/      Per-user daemon: lifecycle, IPC, HTTP/WebSocket, auth, broker, routing
  protocol/    Shared Zod contracts, browser streams, and protocol versioning
  web/         Mobile-first React single-page application
docs/          Architecture, protocol, and security documentation
tests/         Real-socket/HTTP/WebSocket integration tests, plus Playwright E2E
scripts/       Development demonstrations and real Pi smoke tests
```

The IPC demonstration exercises the transport directly. The Phase 2 demonstration starts two independent client processes concurrently, verifies a single daemon, registers two mock sessions, checks heartbeats and cleanup, kills one client and then the daemon, verifies reconnection and re-registration, and checks final socket and lock removal. The Phase 4 demonstration starts a real daemon and two simulated extension processes, pairs a browser, discovers and isolates sessions, synchronizes snapshots, routes steering, reconnects from a cursor, forces a replay gap, resynchronizes from a snapshot, revokes sharing, and verifies cleanup.

The Playwright suite starts the real daemon and HTTP/WebSocket transport with simulated Pi extensions. It covers pairing, shared/unshared discovery, snapshot rendering, streaming, tool executions, all four command actions, read-only permissions, reconnect replay, replay-gap resynchronization, sharing revocation, logout cleanup, and mobile navigation. The real Pi UI smoke test loads the built extension in Pi 1.8.0, pairs a real browser, discovers the real session, renders its snapshot, and observes sharing revocation.

## Documentation

- [Architecture](./docs/architecture.md)
- [Protocol](./docs/protocol.md)
- [Security](./docs/security.md)
- [Roadmap](./ROADMAP.md)
- [Agent instructions](./AGENTS.md)

## Distribution

The planned distribution is a single npm package installed with:

```bash
pi install npm:steermate
```

Packaging and release automation are Phase 6 work. No package is published yet.

## License

MIT. See [LICENSE](./LICENSE).
