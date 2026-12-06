# Steermate

> Your Pi sessions. Any screen. Same agent.

Steermate is a lightweight, self-hosted remote companion for the [Pi coding agent](https://pi.dev). It lets you discover, monitor, and steer existing native Pi sessions from a mobile or desktop browser without replacing the terminal workflow.

Steermate is not a coding agent, IDE, terminal emulator, or orchestration platform. Pi remains the source of truth for conversation state, agent execution, and message ordering.

## Status

Phase 1 (shared protocol and IPC) is complete, following Phase 0 repository scaffolding. The repository now contains a validated, versioned IPC protocol and a working Unix socket server/client that can exchange requests and events between independent Node.js processes.

The application is not usable as a remote companion yet. Pi lifecycle integration, daemon startup and locking, session registration, browser transport, authentication, and the interactive web UI remain future phases. See [ROADMAP.md](./ROADMAP.md).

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
```

Pi itself is not required for the standard checks or the IPC demonstration.

## Repository layout

```text
packages/
  extension/   Pi extension: session registration and native event forwarding
  daemon/      Per-user local daemon: IPC, browser transport, routing
  protocol/    Shared Zod contracts and protocol versioning
  web/         Mobile-first React single-page application
docs/          Architecture, protocol, and security documentation
tests/         Real-socket integration tests; browser end-to-end tests later
scripts/       Development demonstrations using built packages
```

The current IPC demonstration starts a temporary daemon-side server and a separate client process, performs a version handshake, registers a test session, receives a server-originated event, and shuts both processes down.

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
