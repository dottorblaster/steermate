# Upgrading, uninstall, and dogfooding migration

Steermate has two independent version numbers:

- The **npm package version** (`0.1.0`, `0.2.0`, …) follows Semantic Versioning.
- The **IPC/browser protocol version** (`1.6`, …) changes only when wire or semantic contracts change. Additive changes normally increase the minor version.

Neither number implies the other. Read `/steermate status`, which reports the extension package version, the running daemon package version, and the negotiated protocol version separately.

## Upgrade policy

The daemon is a per-user singleton. Replacing package files on disk does not upgrade a daemon that is already running. Multiple Pi processes may be connected to the same daemon, and they may temporarily run different extension versions.

| Situation                                     | Behavior                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| Same extension and daemon version             | Normal operation.                                                        |
| Newer extension, compatible daemon protocol   | Connects. `/steermate status` reports the version difference.            |
| Newer extension, incompatible daemon protocol | Connection state becomes `incompatible` with a structured error.         |
| Older extension, newer compatible daemon      | Connects when the server accepts the older client minor.                 |
| Two Pi processes, different package versions  | Each connects independently; sessions are routed by instance/generation. |
| Package files replaced while daemon runs      | The old process keeps running from its already-loaded code.              |
| `/steermate restart`                          | Explicit replacement of the daemon for every connected Pi session.       |

Steermate does not automatically kill a daemon that might serve another Pi process. `/steermate restart` is the supported explicit action. It:

1. Reads and verifies the daemon lock.
2. Stops the daemon process.
3. Relaunches the daemon from the currently installed package and environment.
4. Re-registers the active session and restores its sharing state.

A restart invalidates in-memory browser authentication, pairing codes, and replay buffers. Browsers must pair again.

Do not create a retry or restart loop on protocol incompatibility. The extension records the incompatibility and stops reconnecting until the daemon is replaced or the process is reconfigured.

## Compatible protocol matrix

| Extension protocol | Daemon protocol | Result                                          |
| ------------------ | --------------- | ----------------------------------------------- |
| `1.6`              | `1.6`           | Connected                                       |
| `1.6`              | `1.5`           | Rejected: client minor is newer                 |
| `1.5`              | `1.6`           | Connected: server accepts an older client minor |
| `1.6`              | `2.0`           | Rejected: major mismatch                        |
| `2.0`              | `1.6`           | Rejected: major mismatch                        |

The installed-package upgrade test verifies a compatible old daemon, a new daemon on the same port, browser auth invalidation after restart, mixed extension versions, and an incompatible handshake error. It uses isolated runtime directories and does not touch the developer's installation.

## Recommended upgrade procedure

For a normal update while other Pi sessions may be active:

1. Install the new package version through Pi.
2. Open `/steermate status` in one Pi process.
3. If the protocol is compatible, keep working and plan a restart when convenient.
4. If the protocol is incompatible, coordinate with the owners of other Pi sessions before restarting.
5. Run `/steermate restart` from a Pi process that should own the new daemon.
6. Re-run `/steermate pair` and pair the browser again.
7. Verify `/steermate status` shows the new package version and a connected state.

If Pi itself is restarted, the extension starts disabled and unshared by design. Run `/steermate enable` and `/steermate share` again.

## Uninstall procedure

Removing the Pi package does not terminate a detached daemon. Stop sharing and the connection first:

```text
/steermate unshare
/steermate disable
```

Then remove the package:

```bash
pi remove npm:steermate
```

For a local staging install:

```bash
pi remove ./release/steermate
```

If the daemon is still running, stop it explicitly. Read the lock file, confirm the process command line points at the installed daemon, and send `SIGTERM`:

```bash
cat "${XDG_RUNTIME_DIR:-/tmp}/steermate-$(id -u)/daemon.lock"
ps -p <pid> -o pid=,command=
kill -TERM <pid>
```

Wait for the socket and lock to be removed. If the package directory was already deleted while the process was running, the process can still be identified by the lock file and command line; stop it the same way.

Do not delete runtime files owned by a live daemon. Do not run `pkill` patterns that could affect unrelated processes.

### Data retention

| Data                               | Retention                                                         |
| ---------------------------------- | ----------------------------------------------------------------- |
| Pi conversation history            | Owned by Pi; never modified by Steermate uninstall.               |
| Pi project settings and packages   | Managed by `pi install` / `pi remove`.                            |
| Steermate runtime directory        | Ephemeral; removed after a clean shutdown except the log file.    |
| Unix socket and singleton lock     | Ephemeral; removed on clean shutdown and recovered after crashes. |
| Structured daemon log              | Bounded file in the runtime directory; retained until deleted.    |
| Browser sessions and pairing codes | In memory only; lost when the daemon stops.                       |
| Event replay buffers               | In memory only; lost when the daemon stops.                       |
| Conversation snapshots             | Never persisted by Steermate.                                     |

After uninstall, the daemon log may remain. It can contain process IDs, session identifiers, paths, and error codes, but it never logs pairing codes, browser tokens, CSRF tokens, cookies, or full conversation payloads. Delete the runtime directory manually only when no daemon is running.

## Dogfooding migration

This section is for the current development installation that loads the extension from the source workspace. It is a documented procedure, not an automatic migration. The active Pi process, browser session, and daemon must stay usable until each step is deliberately performed.

### Before migration

Inspect the current state without changing it:

```bash
pi list
cat .pi/settings.json
cat ~/.pi/agent/settings.json
cat "${XDG_RUNTIME_DIR:-/tmp}/steermate-$(id -u)/daemon.lock"
ps -p <daemon-pid> -o pid=,ppid=,etimes=,command=
```

In Pi, run `/steermate status` and note the daemon path, browser binding, shared state, and package versions.

Identify the loaded extension source. A project-local development installation normally appears in `.pi/settings.json` as a path such as `../packages/extension` relative to the settings file. The development daemon command line normally points at `packages/daemon/dist/daemon.js`.

### Prepare the packaged build

In a separate terminal:

```bash
cd /path/to/steermate
pnpm install --frozen-lockfile
pnpm pack:release
ls -l release/steermate-*.tgz
```

For a local-path Pi install, dependencies must exist in the package directory because Pi does not modify local packages:

```bash
cd release/steermate
npm install --omit=dev --ignore-scripts --legacy-peer-deps
cd ../..
```

Alternatively, install the tarball through npm in a staging prefix and point Pi at the installed package directory. After publication, `pi install npm:steermate` handles this automatically.

Do not replace or delete `packages/extension` while the current Pi process depends on it.

If the source build on disk has advanced beyond the extension loaded in the running Pi process, the running extension may still use an older protocol minor. The daemon accepts an older client minor, and the daemon omits fields the older client cannot parse. Replace the daemon first with `/steermate restart`, then run `/reload` when convenient so Pi loads the newer extension. Reversing that order can make the newer extension reject the older daemon's protocol minor, which is the intended fail-safe but interrupts remote access until the daemon is replaced.

### Switch to the packaged extension

1. In Pi, run `/steermate unshare`. Verify the browser no longer sees the session.
2. Run `/steermate disable`. This stops the extension's daemon connection.
3. Stop the old daemon explicitly. Confirm the pid from the lock file and its command line, then send `SIGTERM`. Wait for the socket and lock to disappear.
4. Remove the development package declaration only when you are ready to switch:

   ```bash
   pi remove ../packages/extension
   ```

   Confirm `.pi/settings.json` no longer lists the development package.

5. Install the packaged build:

   ```bash
   pi install ./release/steermate
   ```

   Or, after publication:

   ```bash
   pi install npm:steermate
   ```

6. Run `/reload` in Pi. Start a fresh Pi session if the tool still reports the old extension.
7. Run `/steermate status`, then `/steermate enable` and `/steermate share`.
8. Run `/steermate pair`, pair the browser again, and confirm session discovery and a snapshot.

### Confirm there is no duplicate extension

- `pi list` should show one Steermate source.
- `.pi/settings.json` and `~/.pi/agent/settings.json` must not both configure development and packaged Steermate for the same scope.
- `/steermate status` should report the packaged version from `release/steermate/package.json`.
- The daemon process command line should point at the installed package's `dist/daemon.js`.
- Only one daemon should own the runtime socket and lock.

### Roll back to the development installation

1. Run `/steermate unshare` and `/steermate disable`.
2. Confirm and stop the packaged daemon with `SIGTERM`.
3. Remove the packaged source:

   ```bash
   pi remove ./release/steermate
   ```

   After publication, use `pi remove npm:steermate` instead.

4. Restore the development package declaration. Either run `pi install ../packages/extension` or restore the previous `.pi/settings.json` entry.
5. Rebuild the source workspace if needed:

   ```bash
   pnpm build
   ```

6. Run `/reload`, then `/steermate enable` and `/steermate share`.
7. Pair the browser again.

The rollback preserves Pi sessions, conversation history, and unrelated Pi settings. If any step leaves a stale socket or lock, verify no daemon is alive before removing it, then start a new daemon.

## Troubleshooting upgrades and removal

- **Status shows different versions but connects:** the protocol is compatible. Plan an explicit restart; do not assume the daemon upgraded from files on disk.
- **Status shows `incompatible`:** stop the old daemon or run `/steermate restart` after confirming no other Pi session depends on it.
- **Restart fails with `daemon_stop_failed`:** the lock pid did not match the live daemon or the process ignored `SIGTERM`. Inspect the lock, command line, and daemon log before acting.
- **Removal leaves a running process:** Pi does not terminate detached processes. Stop the daemon using the verified pid.
- **A browser still shows an old session after unshare:** the browser should receive an immediate revocation or resync. Reconnect or reload the page; verify `/steermate status`.
- **A local package install fails to load:** dependencies are missing. Install the tarball through npm or run `npm install --omit=dev` in the local package directory.
