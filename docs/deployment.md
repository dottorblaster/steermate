# Deployment and remote access

Steermate is designed to stay on loopback and be reached through a private, authenticated network. The recommended remote setup is Tailscale Serve. Do not expose the Steermate daemon directly to the public internet and do not use Tailscale Funnel for the default deployment.

```text
Phone / laptop
      |
      | private tailnet, HTTPS
      v
Tailscale Serve
      |
      | 127.0.0.1:7420
      v
Steermate daemon
      |
      | local Unix socket
      v
Native Pi sessions
```

## Prerequisites

- Tailscale installed and signed in on the machine running Pi.
- MagicDNS and HTTPS certificates enabled for the tailnet.
- Steermate enabled in Pi with at least one shared session.
- The daemon left on its default loopback binding.

## Configure Steermate

The daemon must keep its browser listener on loopback. Configure the public HTTPS origin so cookies are marked `Secure` and Origin validation accepts the Tailscale hostname. Set these variables in the environment that starts Pi, then apply them with `/steermate restart`:

```bash
export STEERMATE_HTTP_HOST=127.0.0.1
export STEERMATE_HTTP_PORT=7420
export STEERMATE_PUBLIC_ORIGIN="https://<machine>.<tailnet>.ts.net"
```

Do not enable `STEERMATE_HTTP_ALLOW_REMOTE` for this deployment. Tailscale Serve connects to the loopback listener; the daemon does not need to bind a tailnet address.

In Pi:

```text
/steermate restart
/steermate status
/steermate pair
```

`/steermate status` should show the loopback binding and the public origin. Use the printed `https://…ts.net` URL on the remote device.

## Configure Tailscale Serve

Expose only the loopback port to the tailnet:

```bash
tailscale serve --bg 7420
tailscale serve status
```

Tailscale provisions the HTTPS certificate for the `ts.net` hostname and proxies HTTP and WebSocket traffic to `127.0.0.1:7420`. The `--bg` flag keeps Serve running after the command exits. Use `tailscale serve reset` to remove the configuration.

Verify from the Tailscale admin console or another tailnet device:

```bash
curl -fsS "https://<machine>.<tailnet>.ts.net/healthz"
```

Expected response: `{"ok":true}`. Then open the same origin in a browser and pair with a new code.

If the tailnet hostname changes, update `STEERMATE_PUBLIC_ORIGIN` and run `/steermate restart`. A stale public origin causes Origin or cookie failures even though the daemon itself is healthy.

## Trusted local networks (expose lan)

When Tailscale Serve is not available and every device on the local network is trusted, opt into exposed mode from Pi:

```text
/steermate expose lan
/steermate status
```

The daemon enumerates private LAN and tailnet interface addresses at startup and binds one listener per address alongside loopback. It allows the machine hostname, `<hostname>.local`, the Tailscale MagicDNS name when the `tailscale` CLI is present, and any `STEERMATE_ALLOWED_HOSTS` entries. Host and Origin validation remain enforced; unknown hosts are rejected.

Exposed mode serves plaintext HTTP, so pairing codes and browser cookies are only protected by the network path. Use it only on networks you control, and prefer Tailscale Serve or an SSH tunnel for anything remote. Revert with:

```text
/steermate expose off
```

The toggle is stored in `~/.config/steermate/config.json` (or `$XDG_CONFIG_HOME/steermate/config.json`, mode `0600`); `STEERMATE_EXPOSE=lan|loopback` overrides the file. Apply the change with `/steermate restart`, which invalidates browser sessions.

## Security boundaries

- Tailscale authenticates devices on the tailnet, but it does not replace Steermate pairing. Every browser still needs a single-use code and a browser session.
- Read-only pairing remains available with `/steermate pair read-only`.
- The daemon does not trust `X-Forwarded-Proto`, `X-Forwarded-Host`, or similar headers. HTTPS is declared only through `STEERMATE_PUBLIC_ORIGIN`.
- Host and Origin are validated against the loopback host and the configured public origin. Permissive CORS is never enabled.
- WebSocket upgrades require authentication and Origin validation.
- Browser sessions and pairing codes are in memory. A daemon restart, logout, expiry, or sharing revocation ends access immediately.
- Sharing revocation closes the affected subscription and drops its replay buffer.
- No conversation history, pairing code, CSRF token, or browser token is written to browser storage by the application.

## Firewall and network

- Keep inbound port 7420 closed at the host and network firewall. Tailscale Serve reaches it over loopback.
- Leave port 7420 unpublished on LAN interfaces for the default and Tailscale Serve setups. `STEERMATE_HTTP_ALLOW_REMOTE` is intended only for an explicitly configured trusted proxy deployment; use `/steermate expose lan` only on trusted networks and revert it afterwards.
- Do not enable Funnel or a public reverse proxy as part of the default installation.
- Do not run the daemon as root. Runtime directories, sockets, and locks are per-user and validated for ownership and permissions.

## Trusted reverse proxies

A different TLS reverse proxy can be used instead of Tailscale Serve if it terminates HTTPS and forwards WebSocket upgrades. In that case:

1. Keep the daemon bound to `127.0.0.1`.
2. Set `STEERMATE_PUBLIC_ORIGIN` to the exact external `https://` origin.
3. Add any additional browser origins to `STEERMATE_ALLOWED_ORIGINS` only when they are genuinely trusted.
4. Do not rely on forwarded headers for protocol detection.
5. Re-run `/steermate restart` after configuration changes.

Steermate does not implement a hosted relay, cloud login, or public sharing service.

## Troubleshooting remote access

- **`/healthz` works locally but not from the tailnet:** check `tailscale serve status`, MagicDNS, HTTPS certificates, and the tailnet ACL.
- **Origin rejected:** the browser origin must exactly match `STEERMATE_PUBLIC_ORIGIN` or an allowed origin. Scheme, host, and port all matter.
- **Cookie is not set:** HTTPS origins require secure cookies and a trusted certificate chain. Do not access the `ts.net` host over plain HTTP.
- **WebSocket fails but HTTP works:** verify the proxy forwards upgrades and preserves the `Origin` header.
- **Pairing succeeds then immediately expires:** browser sessions are in memory; confirm the daemon was not restarted by another `/steermate restart`.
- **Session list is empty:** sharing is per session. Run `/steermate share` in the Pi process that owns the session.
