# Steermate

> Your Pi sessions. Any screen. Same agent.

Steermate is a lightweight, self-hosted remote companion for the [Pi coding agent](https://pi.dev). It lets you discover, monitor, and steer existing native Pi sessions from a mobile or desktop browser without replacing the terminal workflow.

Steermate is not a coding agent, IDE, terminal emulator, or orchestration platform. Pi remains the source of truth for conversation state, agent execution, and message ordering.

## Status

Phase 0 (repository scaffolding) is complete. The application is not usable yet. See [ROADMAP.md](./ROADMAP.md) for the implementation plan.

The repository currently contains a pnpm workspace with strict TypeScript, a minimal protocol package, Pi extension and daemon entry points, and a Vite/React landing screen.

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
```

Pi itself is not required for the standard checks.

## Repository layout

```text
packages/
  extension/   Pi extension: session registration and native event forwarding
  daemon/      Per-user local daemon: IPC, browser transport, routing
  protocol/    Shared Zod contracts and protocol versioning
  web/         Mobile-first React single-page application
docs/          Architecture, protocol, and security documentation
tests/         Integration and browser end-to-end tests (later phases)
```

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
