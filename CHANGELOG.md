# Changelog

Steermate follows [Semantic Versioning](https://semver.org/). The npm package version is independent of the Steermate IPC/browser protocol version.

## [0.2.0] - 2026-12-20

### Added

- Opt-in LAN and tailnet exposure through `/steermate expose lan|off`, persisted in a private per-user configuration file (`STEERMATE_CONFIG_PATH` or XDG config). Exposed mode binds concrete private LAN and tailnet interface addresses, allows machine hostnames, `.local`, Tailscale MagicDNS, and `STEERMATE_ALLOWED_HOSTS` entries, and keeps Host and Origin validation strict.

### Changed

- Added opt-in CI publication through npm trusted publishing and the protected `npm-publish` environment, with exact-version confirmation and validated-artifact checksum verification. Manual release builds still default to build-only.
- Updated installation and release documentation for the published npm package.
- Updated both GitHub workflows to the latest stable action releases, pinned to immutable commit SHAs, and explicitly disabled package-manager caching in the OIDC publish job.

## [0.1.0] - 2026-12-07

Initial public release.

### Added

- Native Pi extension integration for Pi 1.8.0 with explicit enablement, session sharing, and remote-control authorization.
- Session discovery from live Pi processes. Session files are never treated as evidence of a running agent.
- Authenticated browser access through single-use local pairing codes, HttpOnly sessions, Origin/Host validation, and separate read/control capabilities.
- Mobile-first React interface with desktop two-pane and mobile list/detail navigation.
- Branch- and compaction-aware conversation snapshots from Pi's active session projection.
- Live agent, message, tool, interaction, model, branch, and context-window events with sequence-checked reconstruction.
- Deterministic replay, explicit replay gaps, resynchronization, and reconnect recovery without automatic command replay.
- Remote ordinary prompts, native steering, queued follow-ups, and cancellation through Pi's documented APIs.
- Safe Markdown rendering with raw HTML disabled, plus collapsible tool executions and copy actions.
- Self-hosted per-user daemon with a Unix socket IPC boundary, singleton locking, stale socket recovery, heartbeat liveness, and graceful shutdown.
- Single npm package containing the extension bundle, daemon bundle, pairing CLI, and compiled web assets.
- Isolated package smoke tests, installed-package Pi smoke tests, and upgrade/uninstall verification.
- Tailscale Serve deployment guidance for private remote access.

### Packaging

- Steermate is licensed under the Apache License, Version 2.0. See `LICENSE` and `NOTICE`.
- Distribution is one npm package: `pi install npm:steermate`.
- The package is runtime-only: no pnpm, TypeScript, Vite, container, system service, or root access is required.
- Internal workspace packages are bundled; `zod` and `ws` remain external runtime dependencies, and `@earendil-works/pi-coding-agent` stays a host-provided peer dependency.
- Installation does not enable sharing, start the daemon, or open a network listener.

### Known limitations

- Live-model delivery of prompts, steering, follow-ups, and cancellation is verified through protocol and transport tests but not against provider credentials in CI.
- Remote answers to Pi's interactive local prompts are unsupported because Pi exposes no documented public API for them.
- Windows daemon IPC is unsupported; Linux and macOS are the supported daemon platforms.
- Browser authentication state and event buffers are in memory. A daemon restart requires pairing again and invalidates replay buffers.
- Peer credential verification beyond Unix filesystem permissions is not implemented.
- Automatic daemon replacement across incompatible package upgrades is not performed. `/steermate restart` is explicit and affects every Pi session using that daemon.
- The web application is not an installable PWA yet and does not cache conversations offline.
