# Steermate

> Your Pi sessions. Any screen. Same agent.

Steermate is a lightweight, self-hosted remote companion for the [Pi coding agent](https://pi.dev). It lets you discover, monitor, and steer existing native Pi sessions from a mobile or desktop browser without replacing the terminal workflow.

Steermate is not a coding agent, IDE, terminal emulator, or orchestration platform. Pi remains the source of truth for conversation state, agent execution, and message ordering.

## Status

Phase 4 (browser transport, authentication, and live synchronization) is complete. The daemon now serves an authenticated HTTP/WebSocket endpoint alongside the existing Unix socket IPC, with local pairing, HttpOnly browser sessions, per-session read/control authorization, bounded event replay, snapshot checkpoints, reconnect recovery, and rate/backpressure limits.

The React session dashboard is still Phase 5. The current web page is a minimal landing screen used to verify static delivery. See [ROADMAP.md](./ROADMAP.md).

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
pnpm smoke:pi       # real Pi 1.8.0 RPC smoke test, including authenticated browser access
pnpm smoke:pi:multi # two real Pi processes sharing one daemon
pnpm pair           # creates a local single-use browser pairing code
```

Pi is not required for the standard checks or the daemon/browser demonstrations. The smoke scripts require an installed `pi` executable and do not require model credentials.

## Browser access

The daemon listens on `127.0.0.1:7420` by default. Start Steermate in Pi with `/steermate enable` and share the current session with `/steermate share`. Generate a single-use local code with:

```bash
pnpm pair
```

Or, after building, run `node packages/daemon/dist/cli/pair.js`. Open the Steermate URL, submit the code through `POST /api/auth/pair`, and use the authenticated WebSocket at `/ws`. Pairing codes and browser sessions are intentionally in-memory; a daemon restart requires pairing again.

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
tests/         Real-socket, HTTP, WebSocket, auth, replay, and snapshot tests
scripts/       Development demonstrations using built packages
```

The IPC demonstration exercises the transport directly. The Phase 2 demonstration starts two independent client processes concurrently, verifies a single daemon, registers two mock sessions, checks heartbeats and cleanup, kills one client and then the daemon, verifies reconnection and re-registration, and checks final socket and lock removal. The Phase 4 demonstration starts a real daemon and two simulated extension processes, pairs a browser, discovers and isolates sessions, synchronizes snapshots, routes steering, reconnects from a cursor, forces a replay gap, resynchronizes from a snapshot, revokes sharing, and verifies cleanup. The Pi smoke tests load the built extension in real Pi RPC processes and verify native commands, real session registration, authenticated browser discovery and snapshot subscription, daemon crash recovery, session replacement cleanup, and multiple independent Pi clients.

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
