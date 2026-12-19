# Steermate

> Your Pi sessions. Any screen. Same agent.

Steermate is a lightweight, self-hosted remote companion for the [Pi coding agent](https://pi.dev). It lets you discover, monitor, and steer existing native Pi sessions from a mobile or desktop browser without replacing the terminal workflow.

Steermate is not a coding agent, IDE, terminal emulator, orchestration platform, hosted relay, or session manager. Pi remains the source of truth for conversation state, agent execution, session lifecycle, and message ordering. Steermate adds a browser interaction surface for sessions that already exist.

## Status

Phases 0–5 are complete: shared protocol and IPC, the per-user daemon, native Pi integration, the authenticated browser transport, and the responsive React application. Phase 6 production packaging is implemented and verified against Pi 1.8.0.

The npm package is [published as `steermate`](https://www.npmjs.com/package/steermate), starting with version `0.1.0`. Future releases use an explicitly requested, protected CI publication workflow.

## Features

- Discover only live, explicitly shared Pi sessions; session files are never treated as running agents.
- Monitor the native conversation with branch- and compaction-aware snapshots and live events.
- Render safe Markdown, thinking content, code blocks with copy actions, and collapsible tool executions.
- Send ordinary prompts, native steering instructions, queued follow-ups, or cancellation.
- Pair a browser with a short-lived single-use code created over the protected local Unix socket.
- Use separate read-only and control capabilities, with immediate sharing revocation.
- Recover from reconnects, replay gaps, daemon restarts, and authentication expiry without replaying state-changing commands.
- Use a desktop two-pane layout or a mobile list/detail flow with light, dark, and system themes.
- Self-host on loopback, optionally behind a private Tailscale Serve endpoint, or opt into plaintext LAN/tailnet exposure with `/steermate expose lan`.

## Installation

Install the published package:

```bash
pi install npm:steermate
```

Alternatively, build and install a local artifact:

```bash
pnpm install
pnpm pack:release
cd release/steermate
npm install --omit=dev --ignore-scripts --legacy-peer-deps
cd ../..
pi install ./release/steermate
```

The extra `npm install` is required because Pi does not install dependencies for a local-path package. A published npm install supplies them automatically.

Both forms install one package containing the Pi extension, the per-user daemon, the pairing CLI, and the compiled web application. Installation does not enable sharing, start a daemon, or open a listener.

Requirements:

- Node.js 22.19.0 or newer, matching Pi 1.8.x.
- Pi 1.8.0 or a compatible later version.
- Linux or macOS for the daemon's Unix socket. Windows daemon IPC is unsupported.
- No pnpm, TypeScript, Vite, Docker, systemd, root access, or second package manager is needed at runtime.

The package keeps `@earendil-works/pi-coding-agent` as a host-provided peer dependency and externalizes only `zod` and `ws`.

## Getting started

1. Install Steermate and restart Pi, or run `/reload` after installing.
2. Enable the extension in the current Pi session:

   ```text
   /steermate enable
   ```

3. Share the current session:

   ```text
   /steermate share
   ```

4. Check the browser address and connection state:

   ```text
   /steermate status
   ```

5. Open the reported browser URL. The default is `http://127.0.0.1:7420`.
6. Create a single-use pairing code:

   ```text
   /steermate pair
   ```

   Use `/steermate pair read-only` to sign in without remote control.

7. Enter the code on the Steermate sign-in screen.
8. Choose a shared session from the list.
9. Send a message, steer a running agent, queue a follow-up, or stop the agent from the composer.
10. Remove browser visibility at any time:

    ```text
    /steermate unshare
    ```

Disabling the extension with `/steermate disable` stops the daemon connection and clears sharing. `/steermate restart` replaces the per-user daemon from the current environment and restores the active registration. It affects every Pi session using that daemon and invalidates browser sessions and replay buffers.

The per-user daemon reads its `STEERMATE_*` environment only at startup. After changing configuration, run `/steermate restart` from Pi.

Exposure changes persist in the per-user configuration file (`$XDG_CONFIG_HOME/steermate/config.json`, defaulting to `~/.config/steermate/config.json`, mode `0600`). `/steermate expose lan` writes `{"expose":"lan"}` and restarts the daemon; `/steermate expose off` restores loopback. `STEERMATE_EXPOSE` overrides the file when set, and `/steermate expose` refuses to edit the file while that override is active.

## Browser access

The daemon listens on `127.0.0.1:7420` by default. The web application is served from the installed package; it never needs Vite or a development server.

- Pairing codes are created only through the local Unix socket, normally with `/steermate pair`.
- `steermate-pair` remains available for terminal-only or scripted setups. In a source checkout, `pnpm pair` runs the same command.
- Browser sessions use HttpOnly, SameSite cookies and are intentionally in-memory. A daemon restart requires pairing again.
- Only explicitly shared sessions appear. Read and control are separate capabilities.
- Remote commands route through the existing daemon IPC path and are never automatically replayed after reconnect.

For frontend development, `pnpm dev` proxies `/api` and `/ws` to `http://127.0.0.1:7420`. Set `STEERMATE_DEV_TARGET` to use another daemon origin. Production remains same-origin.

Non-loopback binding is disabled unless explicitly configured. For remote access, keep the daemon on loopback behind an authenticated TLS proxy such as Tailscale Serve and set `STEERMATE_PUBLIC_ORIGIN` to the external HTTPS origin. See [docs/deployment.md](./docs/deployment.md).

For trusted local networks, `/steermate expose lan` binds one listener per private LAN and tailnet interface address alongside loopback. It allows the machine hostname, `<hostname>.local`, the Tailscale MagicDNS name when the `tailscale` CLI is available, and any extra `STEERMATE_ALLOWED_HOSTS` entries in Host and Origin validation. Host validation stays enforced. The transport is plaintext HTTP, so pairing codes and session cookies are only protected by the network itself; prefer Tailscale Serve for anything remote.

## Configuration

All variables are read by the daemon at startup. Paths must be absolute; `webRoot` and runtime paths must not escape their expected directories.

| Variable                                | Default                      | Purpose                             |
| --------------------------------------- | ---------------------------- | ----------------------------------- |
| `STEERMATE_RUNTIME_DIR`                 | XDG or private temp fallback | Explicit runtime directory          |
| `STEERMATE_SOCKET_PATH`                 | `<runtime>/daemon.sock`      | Explicit socket path                |
| `STEERMATE_LOCK_PATH`                   | `<runtime>/daemon.lock`      | Explicit singleton lock path        |
| `STEERMATE_LOG_FILE`                    | `<runtime>/daemon.log`       | Structured log output               |
| `STEERMATE_LOG_LEVEL`                   | `info`                       | `error`, `warn`, `info`, or `debug` |
| `STEERMATE_LOG_MAX_BYTES`               | 1 MiB                        | Log truncation threshold            |
| `STEERMATE_STARTUP_TIMEOUT_MS`          | 10 s                         | Startup and handshake bound         |
| `STEERMATE_SHUTDOWN_TIMEOUT_MS`         | 3 s                          | Graceful shutdown bound             |
| `STEERMATE_HEARTBEAT_INTERVAL_MS`       | 5 s                          | Client heartbeat interval           |
| `STEERMATE_HEARTBEAT_TIMEOUT_MS`        | 15 s                         | Server liveness timeout             |
| `STEERMATE_HEARTBEAT_SWEEP_INTERVAL_MS` | 1 s                          | Stale-registration sweep            |
| `STEERMATE_IDLE_SHUTDOWN_MS`            | disabled (`0`)               | Optional idle shutdown              |
| `STEERMATE_NODE_EXECUTABLE`             | discovered                   | Node.js executable for auto-start   |
| `STEERMATE_HTTP_ENABLED`                | `true`                       | Enable the browser listener         |
| `STEERMATE_HTTP_HOST`                   | `127.0.0.1`                  | Browser bind address                |
| `STEERMATE_HTTP_PORT`                   | `7420`                       | Browser port (`0` for ephemeral)    |
| `STEERMATE_HTTP_ALLOW_REMOTE`           | `false`                      | Explicit non-loopback binding       |
| `STEERMATE_PUBLIC_ORIGIN`               | unset                        | External HTTPS origin               |
| `STEERMATE_ALLOWED_ORIGINS`             | unset                        | Comma-separated origin allowlist    |
| `STEERMATE_ALLOWED_HOSTS`               | unset                        | Comma-separated extra allowed hosts |
| `STEERMATE_EXPOSE`                      | from config file             | `lan` or `loopback`; overrides file |
| `STEERMATE_CONFIG_PATH`                 | XDG or `~/.config`           | Explicit configuration file path    |
| `STEERMATE_ALLOW_MISSING_ORIGIN`        | `false`                      | Test-only Origin relaxation         |
| `STEERMATE_SECURE_COOKIES`              | derived from origin          | Secure cookie flag                  |
| `STEERMATE_WEB_ROOT`                    | installed web assets         | Static asset directory override     |
| `STEERMATE_MAX_BROWSER_CONNECTIONS`     | `32`                         | Concurrent browser sockets          |
| `STEERMATE_MAX_BROWSER_MESSAGE_BYTES`   | `256 KiB`                    | Incoming WebSocket frame limit      |
| `STEERMATE_MAX_SUBSCRIPTIONS`           | `16`                         | Subscriptions per browser           |
| `STEERMATE_EVENT_BUFFER_MAX_EVENTS`     | `1000`                       | Per-stream replay event limit       |
| `STEERMATE_EVENT_BUFFER_MAX_BYTES`      | `4 MiB`                      | Per-stream replay byte limit        |
| `STEERMATE_MAX_OUTBOUND_QUEUE_BYTES`    | `8 MiB`                      | Browser outbound queue limit        |
| `STEERMATE_MAX_HTTP_BODY_BYTES`         | `16 KiB`                     | HTTP JSON body limit                |
| `STEERMATE_AUTH_SESSION_TTL_MS`         | `12 h`                       | Browser session lifetime            |
| `STEERMATE_PAIRING_CODE_TTL_MS`         | `5 min`                      | Pairing code lifetime               |

The daemon does not trust `X-Forwarded-*` headers. HTTPS termination must be declared with `STEERMATE_PUBLIC_ORIGIN`; secure cookies are then forced.

## Commands

| Command                     | Behavior                                                               |
| --------------------------- | ---------------------------------------------------------------------- |
| `/steermate`                | Show status                                                            |
| `/steermate enable`         | Connect to the daemon; the session stays unshared                      |
| `/steermate disable`        | Clear sharing and stop the daemon connection                           |
| `/steermate share`          | Register and share the current session with remote control             |
| `/steermate unshare`        | Stop sharing and unregister the current session                        |
| `/steermate pair`           | Create a read/control browser pairing code                             |
| `/steermate pair read-only` | Create a read-only browser pairing code                                |
| `/steermate status`         | Show connection, versions, browser binding, session, and sharing state |
| `/steermate expose lan`     | Persist LAN/tailnet exposure and restart the daemon                    |
| `/steermate expose off`     | Restore loopback-only binding and restart the daemon                   |
| `/steermate restart`        | Replace the per-user daemon and restore the current registration       |

## Troubleshooting

**The extension does not load.** Confirm the package appears in `pi list` and that `pi.extensions` points to `dist/extension.js`. Run `/reload` or restart Pi. For a local-path install, dependencies must be installed in the package directory because Pi does not modify local packages; install the npm package or run `npm install --omit=dev` in the package to mirror a managed install.

**The daemon does not start.** Check `STEERMATE_NODE_EXECUTABLE` and that `node --version` is 22.19.0 or newer. The error text and daemon log explain missing executables or invalid runtime directories. Set `STEERMATE_LOG_LEVEL=debug` and retry.

**Version mismatch.** `/steermate status` reports extension and daemon package versions independently from the protocol version. A compatible older daemon may continue running. Run `/steermate restart` when it is safe to replace the daemon for every connected Pi session. An incompatible protocol reports `/steermate enable` or the connection state as `incompatible`; do not create a restart loop.

**Port already in use.** Change `STEERMATE_HTTP_PORT`, or stop the process holding the port. Use `/steermate restart` after changing the environment.

**The web UI is unavailable.** The daemon resolves assets from its installed package. A source-checkout build can override with `STEERMATE_WEB_ROOT`. Verify `/healthz` and the daemon log's `browser.started` entry.

**Browser authentication fails.** Pairing codes are single-use and expire after five minutes. Create a new code with `/steermate pair`. A daemon restart invalidates all browser sessions.

**A session is missing.** It must be live and explicitly shared. Check `/steermate status`, then run `/steermate share`. Unshared sessions and sessions from dead Pi processes are hidden.

**Reconnection keeps failing.** Check the daemon log for runtime-directory permissions, stale sockets, or protocol errors. A socket or lock owned by another user is never replaced. Do not delete runtime files owned by a live daemon.

**Stale runtime state.** A crash may leave a lock and socket behind. The next daemon validates the dead owner and stale socket before recovery. See [docs/upgrading.md](./docs/upgrading.md) for manual inspection and cleanup.

## Limitations

- Live-model prompt, steering, follow-up, and cancellation delivery is covered by protocol, transport, and real-Pi smoke tests, but CI does not use provider credentials. It is not claimed as model-level verification.
- Pi's local interactive prompts cannot be answered remotely because Pi exposes no documented public API for that.
- Windows daemon IPC is unsupported.
- Browser sessions, pairing codes, and replay buffers are in memory. Daemon restart invalidates them.
- Peer credential verification beyond Unix filesystem permissions is not implemented.
- Automatic daemon replacement across incompatible upgrades is intentionally not performed. `/steermate restart` is explicit and affects all connected Pi sessions.
- The web application is not an installable PWA and does not cache conversations offline.
- Real Pi package installation is verified with a staged npm install. Future registry releases require explicit authorization through the protected manual release workflow.

## Development

The repository keeps the four internal workspaces:

```text
packages/
  extension/   Pi adapter, native commands, snapshots, event forwarding, supervisor
  daemon/      Per-user daemon: lifecycle, IPC, HTTP/WebSocket, auth, broker, routing
  protocol/    Shared Zod contracts, browser streams, and protocol versioning
  web/         Mobile-first React single-page application
docs/          Architecture, protocol, security, packaging, deployment, upgrade docs
tests/         Real-socket/HTTP/WebSocket integration tests, plus Playwright E2E
scripts/       Demonstrations, packaging, installed-package tests, and Pi smoke tests
```

```bash
pnpm install
pnpm dev            # Vite dev server for the web application
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm check          # formatting, linting, type checking, tests, and builds
pnpm demo:ipc       # two-process IPC demonstration
pnpm demo:phase2    # concurrent startup, registry, and recovery
pnpm demo:phase4    # browser transport, replay, and authorization
pnpm test:e2e       # Playwright against a real daemon and simulated Pi clients
pnpm pack:release   # build the production package and npm tarball
pnpm test:package   # installed-package daemon, web, pairing, and routing smoke test
pnpm test:package:pi      # real Pi 1.8.0 installed-package smoke test
pnpm test:package:upgrade # compatible/incompatible upgrade and restart tests
pnpm smoke:pi       # source-build real Pi RPC smoke test
pnpm smoke:pi:ui    # source-build real Pi and browser UI smoke test
pnpm smoke:pi:multi # two real Pi processes sharing one daemon
pnpm pair           # terminal fallback for creating a pairing code
```

The release build does not write into the development `packages/web/dist` or daemon build output. It bundles runtime code directly from source, builds the web application into the staging directory, assembles `release/steermate`, and writes `release/steermate-<version>.tgz`. The source workspace is not required by the installed package.

See [docs/packaging.md](./docs/packaging.md) for the manifest, dependency strategy, validation, and future publication commands.

## Documentation

- [Architecture](./docs/architecture.md)
- [Protocol](./docs/protocol.md)
- [Security](./docs/security.md)
- [Packaging](./docs/packaging.md)
- [Deployment and Tailscale](./docs/deployment.md)
- [Upgrading, uninstall, and dogfooding migration](./docs/upgrading.md)
- [Roadmap](./ROADMAP.md)
- [Changelog](./CHANGELOG.md)
- [Agent instructions](./AGENTS.md)

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
