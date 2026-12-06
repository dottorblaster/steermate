# Steermate

> Your Pi sessions. Any screen. Same agent.

Steermate is a lightweight, self-hosted remote companion for the [Pi coding agent](https://pi.dev). It lets you discover, monitor, and steer existing native Pi sessions from a mobile or desktop browser without replacing the terminal workflow.

Steermate is not a coding agent, IDE, terminal emulator, or orchestration platform. Pi remains the source of truth for conversation state, agent execution, and message ordering.

## Status

Phase 3 (native Pi integration) is complete, following the daemon and IPC foundations. The repository now contains a real Pi extension that can enable daemon connectivity, explicitly share a live session, register metadata, produce active-branch snapshots, forward normalized agent/message/tool events, reconnect, and execute remote prompt, steering, follow-up, abort, and snapshot commands through documented Pi APIs.

The application is not usable as a browser remote yet. HTTP/WebSocket transport, browser authentication, event replay, and the interactive web UI remain future phases. See [ROADMAP.md](./ROADMAP.md).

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
pnpm smoke:pi       # real Pi 1.8.0 RPC smoke test for extension commands and sharing
pnpm smoke:pi:multi # two real Pi processes sharing one daemon
```

Pi is not required for the standard checks or the daemon transport demonstrations. The smoke scripts require an installed `pi` executable and do not require model credentials.

## Repository layout

```text
packages/
  extension/   Pi adapter, native commands, snapshots, event forwarding, supervisor
  daemon/      Per-user daemon: lifecycle, registry, sharing, command routing
  protocol/    Shared Zod contracts and protocol versioning
  web/         Mobile-first React single-page application
docs/          Architecture, protocol, and security documentation
tests/         Real-socket integration tests; browser end-to-end tests later
scripts/       Development demonstrations using built packages
```

The IPC demonstration exercises the transport directly. The Phase 2 demonstration starts two independent client processes concurrently, verifies a single daemon, registers two mock sessions, checks heartbeats and cleanup, kills one client and then the daemon, verifies reconnection and re-registration, and checks final socket and lock removal. The Pi smoke tests load the built extension in real Pi RPC processes and verify `/steermate` commands, registration, sharing, daemon crash recovery, session replacement cleanup, and multiple independent Pi clients.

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
