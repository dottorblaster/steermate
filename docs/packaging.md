# Packaging and release engineering

Steermate is developed as four pnpm workspaces but distributed as one npm package named `steermate`. The package contains a prebuilt Pi extension, the per-user daemon, the pairing CLI, and the compiled React application.

## Package layout

```text
release/steermate/
├── package.json
├── README.md
├── LICENSE
├── NOTICE
├── CHANGELOG.md
└── dist/
    ├── extension.js     # Pi extension entry point
    ├── daemon.js        # detached per-user daemon entry point
    ├── pair.js          # steermate-pair CLI
    └── web/
        ├── index.html
        └── assets/
            ├── index-*.js
            └── index-*.css
```

The npm tarball is written to `release/steermate-<version>.tgz`. Both `release/` paths are ignored by Git.

## Build pipeline

```bash
pnpm pack:release
```

The script in `scripts/package-release.mjs`:

1. Removes the previous `release/` directory.
2. Builds the web application with Vite into `release/steermate/dist/web` using an explicit output directory.
3. Bundles the extension, daemon, and pairing CLI with esbuild directly from TypeScript source.
4. Resolves internal `@steermate/*` imports through explicit source aliases.
5. Copies `README.md`, `LICENSE`, `NOTICE`, and `CHANGELOG.md`.
6. Generates the distributable `package.json`.
7. Writes file hashes and bundle metadata to `release/release-manifest.json`.
8. Runs `npm pack` in the staging directory.
9. Validates required files, forbidden files, workspace references, lifecycle scripts, absolute development paths, and bundled imports.
10. Writes `release/release-report.json` and prints the tarball path, size, and SHA-256.

The release build deliberately does not write into `packages/web/dist` or the daemon's development build output. This keeps an active dogfooding installation serving stable assets while a release is assembled.

The build does not require model credentials, a running Pi process, or network access after dependencies are installed. `npm pack` itself contacts no registry.

## Distribution manifest

The generated manifest has this shape:

```json
{
  "name": "steermate",
  "version": "0.1.0",
  "description": "Self-hosted remote companion for Pi coding agent sessions",
  "license": "Apache-2.0",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/dottorblaster/steermate.git"
  },
  "homepage": "https://github.com/dottorblaster/steermate#readme",
  "bugs": { "url": "https://github.com/dottorblaster/steermate/issues" },
  "type": "module",
  "engines": { "node": ">=22.19.0" },
  "keywords": ["pi-package", "pi-extension", "remote-steering", "steermate"],
  "pi": { "extensions": ["./dist/extension.js"] },
  "bin": {
    "steermate-daemon": "dist/daemon.js",
    "steermate-pair": "dist/pair.js"
  },
  "files": ["dist", "README.md", "LICENSE", "NOTICE", "CHANGELOG.md"],
  "dependencies": { "ws": "^8.23.1", "zod": "^4.6.7" },
  "peerDependencies": { "@earendil-works/pi-coding-agent": "*" }
}
```

- `pi.extensions` lists exactly one explicit extension entry point. The daemon is not exposed as a Pi extension.
- `pi-package` makes the package eligible for Pi gallery discovery.
- `files` excludes source, tests, fixtures, build caches, source maps, logs, and environment files.
- There are no install, prepare, or postinstall scripts.
- The package metadata points to the canonical GitHub repository (`dottorblaster/steermate`) for `repository`, `homepage`, and `bugs`.

The npm package `steermate` is published, starting with version `0.1.0`. Every subsequent release must use a new package version; npm versions cannot be overwritten.

## Dependency strategy

| Dependency                            | Strategy                                            |
| ------------------------------------- | --------------------------------------------------- |
| `@steermate/protocol`                 | Bundled into the extension, daemon, and pairing CLI |
| `@steermate/daemon/runtime`           | Bundled into the extension                          |
| `@steermate/extension`, `daemon`, web | Assembled into the single package                   |
| `zod`                                 | External runtime dependency                         |
| `ws`                                  | External runtime dependency                         |
| `@earendil-works/pi-coding-agent`     | Host-provided peer dependency with `"*"` range      |
| React and web dependencies            | Bundled into the Vite output                        |

No `workspace:` specifier is allowed in the published manifest. Bundle validation resolves every internal input and fails if an `@steermate/*` or `@earendil-works/*` input remains unresolved.

Pi must supply its own runtime. The extension imports only types from `@earendil-works/pi-coding-agent`, so no second copy of Pi classes or registries is embedded.

## Installed-path resolution

Two paths are resolved relative to the running module, never from `process.cwd()`:

- `resolveDaemonEntryPath()` checks the development daemon build and the bundled `dist/daemon.js` next to the extension bundle.
- `defaultWebRoot()` checks `dist/web/` next to the bundled daemon and the development `packages/web/dist/` path.

`STEERMATE_WEB_ROOT` remains an explicit development and test override. The daemon refuses to use a non-absolute web root and static requests remain contained to the resolved directory.

Package version reporting uses the manifest one level above `dist/`. Both development builds and the release bundle satisfy that contract.

## Verification

```bash
pnpm pack:release
pnpm test:package
pnpm test:package:pi
pnpm test:package:upgrade
```

- `test:package` installs the tarball into an isolated npm prefix, starts the daemon from an unrelated working directory with isolated `HOME`, XDG directories, runtime directory, and ephemeral port, fetches the installed web UI, pairs through the packaged CLI, discovers a shared session through the installed extension bundle, routes a prompt, revokes sharing, and shuts down.
- `test:package:pi` installs the tarball into an isolated npm prefix, registers it through Pi's local package mechanism with an isolated agent directory, starts two real Pi 1.8.0 RPC processes, verifies two registrations against one packaged daemon, serves the installed web UI, pairs a browser, discovers both sessions, reads a real snapshot, unshares, exits cleanly, stops the daemon, and verifies that Pi package removal preserves unrelated files.
- `test:package:upgrade` runs a compatible new extension against an old daemon, replaces the daemon with a new package version on the same port, verifies old browser authentication is invalidated, pairs again, discovers sessions from mixed extension versions, and verifies an incompatible protocol is rejected with `unsupported_protocol_version` and an `incompatible` state.

None of these tests touch the developer's real agent directory, Pi settings, runtime directory, daemon socket, browser cookies, or active sessions. They refuse to use the default runtime directory or port.

Local-path Pi installs do not install package dependencies. The installed-package Pi test therefore stages the tarball through npm first, which matches what Pi does for a managed npm package.

## CI and release preparation

The CI workflow runs the normal checks and Playwright suite, then assembles the production package, validates the tarball, runs the installed-package smoke test, and runs the real Pi packaged smoke test using the workspace Pi binary. The upgrade smoke test also runs in CI.

The release workflow (`.github/workflows/release.yml`) is manual (`workflow_dispatch`) and defaults to `build-only`. It runs `pnpm check`, Playwright, package assembly, and all three installed-package smoke tests, writes a SHA-256 checksum, and uploads the artifact. Build-only runs never publish to npm and can build already published versions. The workflow does not create GitHub releases.

## Publishing when explicitly authorized

The `publish` mode adds a publication dry run against the tarball and a separate job using the protected GitHub environment `npm-publish`. Only the canonical repository's `main` branch can publish. The build job checks that the requested version exactly matches the root `package.json` and is not already on npm; a registry error fails the request rather than being treated as availability. The dry run is limited to publish mode because npm rejects even dry-run publication of an existing version.

Configure the npm trusted publisher outside the repository with these exact values:

| Field                | Value           |
| -------------------- | --------------- |
| Organization or user | `dottorblaster` |
| Repository           | `steermate`     |
| Workflow filename    | `release.yml`   |
| Environment name     | `npm-publish`   |

Allow direct `npm publish` if the npm settings offer an allowed-actions selector. Configure environment reviewers and deployment restrictions in GitHub where available. Create the trusted publisher shortly before its first use; npm currently requires a new configuration's first successful publication within two days.

To request a release:

1. Update the root `package.json` to a new semantic version and update `CHANGELOG.md`. Version `0.1.0` is already published; it cannot be reused.
2. Commit the intended release changes to `main` through the normal review process.
3. In GitHub Actions, select **Release package → Run workflow**, select `main`, choose mode `publish`, and enter the exact package version in the `version` input.
4. Wait for the checks and package smoke tests to pass, then approve the `npm-publish` deployment if required.
5. Verify the registry tarball and `pi install npm:steermate@<version>` in an isolated environment before announcing the release.

The publish job downloads the already validated artifact and checks its SHA-256 before publishing that exact tarball; it does not rebuild. It uses a GitHub-hosted runner, Node.js 22.19.0, npm CLI 11.x (trusted publishing requires 11.5.1 or newer), and job-scoped `id-token: write`. npm obtains short-lived OIDC credentials automatically. There is no `NODE_AUTH_TOKEN`, npm secret, or interactive login in CI. Provenance requires the source repository and package to be public.

After the first successful OIDC publication, consider selecting **Require two-factor authentication and disallow tokens** in npm's publishing-access settings and revoking any obsolete bootstrap tokens. The environment and npm trust configuration are external controls; a local build cannot verify them.

## Reproducibility

The generated JavaScript bundles and Vite assets are deterministic for the same source and dependency versions. The release report records SHA-256 hashes for every staged file and for the tarball. `npm pack` and gzip metadata may include timestamps, so compare extracted file hashes rather than only the outer tarball hash when checking reproducibility.

## Security properties

- The tarball contains no credentials, session files, environment files, logs, test fixtures, Git metadata, or source maps.
- Browser authentication remains in memory; no token, pairing code, or conversation is written by the package build.
- Installation starts no processes and enables no sharing.
- The daemon and pairing CLI are normal ESM entry points with executable modes set by npm's `bin` handling.
