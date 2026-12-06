# Steermate

> Your Pi sessions. Any screen. Same agent.

Steermate is a lightweight, self-hosted remote companion for the [Pi coding agent](https://pi.dev). It lets you discover, monitor, and steer existing native Pi sessions from a mobile or desktop browser without replacing the terminal workflow.

Steermate is not a coding agent, IDE, terminal emulator, or orchestration platform. Pi remains the source of truth for conversation state, agent execution, and message ordering.

## Status

Phase 2 (daemon lifecycle and session registry) is complete, following Phase 1’s protocol and IPC foundation. The repository now contains a self-managing local daemon with secure runtime paths, singleton startup, session registration, heartbeats, stale-connection cleanup, idle shutdown, and an extension-side reconnecting supervisor.

The application is not usable as a remote companion yet. Pi lifecycle integration, session snapshots, event forwarding, steering, browser transport, authentication, and the interactive web UI remain future phases. See [ROADMAP.md](./ROADMAP.md).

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
```

Pi itself is not required for the standard checks or the demonstrations.

## Repository layout

```text
packages/
  extension/   Pi extension: daemon supervisor, reconnection, session registration
  daemon/      Per-user daemon: runtime lifecycle, singleton IPC, session registry
  protocol/    Shared Zod contracts and protocol versioning
  web/         Mobile-first React single-page application
docs/          Architecture, protocol, and security documentation
tests/         Real-socket integration tests; browser end-to-end tests later
scripts/       Development demonstrations using built packages
```

The IPC demonstration exercises the transport directly. The Phase 2 demonstration starts two independent client processes concurrently, verifies a single daemon, registers two mock sessions, checks heartbeats and cleanup, kills one client and then the daemon, verifies reconnection and re-registration, and checks final socket and lock removal.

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
