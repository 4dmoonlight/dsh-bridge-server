# Deploy the hub on a Linux server

Target: a Debian/Ubuntu-style VPS with root, systemd, git and curl. The script
installs Node 22 if needed, creates a @@hub@@ system user, writes a systemd unit,
generates the instance token, starts the service, health-checks it, and can add a
Caddy site for TLS.

> The macOS app is installed separately with @@install.sh mac@@.

## One command

The repository is public, so the server only needs outbound HTTPS to GitHub:

```
git clone --recurse-submodules https://github.com/4dmoonlight/dsh-bridge-server.git
cd dsh-bridge-server
sudo bash scripts/deploy-server.sh --domain hub.example.com
```

No domain / no TLS (LAN or behind your own tunnel):

```
sudo bash scripts/deploy-server.sh --no-caddy
```

Preview without changing anything:

```
bash scripts/deploy-server.sh --print-only --domain hub.example.com
```

If you later fork the repository privately, pass read access once:
```
export GITHUB_TOKEN=github_pat_xxx
sudo -E bash scripts/deploy-server.sh --domain hub.example.com
```

The script prints the hub URL and the instance token at the end. That token is a
password: anyone holding it can read every stored session.

## What it does

1. Verifies Node ≥ 22.5; if missing or too old, installs a private Node 22 runtime
   under @@/opt/node22@@ and links @@node@@/@@npm@@ into @@/usr/local/bin@@.
2. Creates the system user @@hub@@ and the directories @@/opt/dsh-bridge@@
   (code), @@/var/lib/dsh-bridge@@ (data), @@/etc/dsh-bridge@@ (env).
3. Clones or updates the repository (depth 1). When @@--github-token@@ is used, the
   token is removed from the git remote afterwards.
4. Generates @@BRIDGE_TOKEN@@ once into @@/etc/dsh-bridge/env@@ (0640, root:hub)
   and appends @@BRIDGE_PORT@@, @@BRIDGE_HOST=127.0.0.1@@, @@BRIDGE_DATA_DIR@@.
5. Writes @@/etc/systemd/system/dsh-bridge.service@@ with
   @@NoNewPrivileges@@, @@ProtectSystem=strict@@, @@ProtectHome@@ and
   @@ReadWritePaths=$DATA_DIR@@; enables and restarts it.
6. Polls @@http://127.0.0.1:$PORT/healthz@@ until healthy; on failure prints the last
   30 journal lines and exits non-zero.
7. With @@--domain@@ and Caddy installed, writes
   @@/etc/caddy/conf.d/dsh-bridge.caddy@@ (reverse proxy to 127.0.0.1) and reloads
   Caddy. It reminds you to add @@import conf.d/*.caddy@@ if your Caddyfile lacks it.

The hub binds @@127.0.0.1@@ on purpose: only the TLS proxy reaches it.

## Hub traffic logs

The Hub writes a `traffic.summary` JSON line to stdout every 60 seconds when
there is activity. Graceful shutdown flushes the last partial window. On a
systemd installation, follow the summaries and Web relay lease totals with

```sh
journalctl -u dsh-bridge.service -o cat -f | grep -E '"event":"(traffic\.summary|lease\.close)"'
```

The default macOS Hub LaunchAgent writes to `~/.dsh-bridge/hub.log`.
These records contain counters and timings. They omit addresses, request
URLs, headers, credentials and content.

- Sum `bytes_in` and `bytes_out` separately across windows for Hub ingress and
  egress. Divide by `window_ms / 1000` for bytes per second. The counters
  include HTTP headers, SSE and WebSocket frames on the main listener, plus
  TLS overhead on the optional built-in HTTPS listener. They exclude external
  proxy overhead, direct device connections, FRP and the separate mobile relay.
- `connections_opened` counts new TCP connections. `active_connections` is
  the number still open at the end of the window. `upgrade_requests` counts
  upgrade attempts separately from ordinary HTTP requests.
- `http_requests` counts requests started. `http_completed`, `http_4xx`,
  `http_5xx` and `http_avg_ms` describe responses completed in the window,
  including time spent waiting on long polls. The mean is `null` when none
  completed. `http_aborted` counts responses interrupted before completion.
- Each `lease.close` reports `viewer_to_host_bytes` and `host_to_viewer_bytes`
  for the full [Web relay lease](WEB-ACCESS.md#connection-diagnostics).
  Each forwarded ciphertext chunk counts once, including probes and
  reconnects. Control frames and Base64 expansion are excluded. These bytes
  are already part of the socket totals, so keep the two measures separate.

## Verify the optional browser portal

These checks apply to older target plugins that support portal opt-in. Set `DSH_LEGACY_PLUGIN_DIR` to that plugin checkout when running the portal or manual FRP compatibility modes of `scripts/e2e-web.mjs`.

Enable this only on a Hub and HTTPS edge trusted to handle decrypted DSH
traffic. See [browser portal configuration](WEB-ACCESS.md#browser-only-entry-optional).
The marketing or preview site's certificate is not evidence that random view
hosts are covered. Before testing with real data:

1. Use a fresh, arbitrary DNS label under the dedicated data domain to test
   DNS, the TLS certificate and forwarding of the original Host. On this
   unleased host, /healthz must return HTTP 404 from the portal, not the Hub
   health page. The control origin must still return HTTP 200 for /healthz.
2. Verify GET /remote serves the login page over HTTPS and that
   /remote/api/devices returns HTTP 401 with no session. Confirm the edge
   bypasses caching, preserves WebSocket upgrades and rate-limits new sign-ins.
3. Use an opted-in test device and a modern browser, with no viewer plugin:
   sign in, verify the distinct HTTPS view hostname, load native JS and open
   the native WebSocket. Another account must not see or open the device.
4. Sign out and verify the browser's view disconnects. Reopen it, turn off
   server-web access on the target, and verify the old view cannot reconnect.
   The browser portal requires separate local opt-in after each DSH restart.

On rollback, disable the data-origin edge route first, then revert or disable
the Hub portal. An older Hub or a Hub with the portal disabled must not receive
requests from the wildcard data origin.

## Parameters

| Flag | Default | Meaning |
| --- | --- | --- |
| @@--port@@ | 8787 | hub port (loopback) |
| @@--domain@@ | – | public hostname for Caddy/TLS |
| @@--repo@@ | repository URL | clone source |
| @@--github-token@@ | @@$GITHUB_TOKEN@@ | optional read access (private forks) |
| @@--install-dir@@ | /opt/dsh-bridge | code checkout |
| @@--data-dir@@ | /var/lib/dsh-bridge | @@hub-store.json@@ (plaintext) |
| @@--no-caddy@@ | off | skip Caddy integration |
| @@--print-only@@ | off | print the plan only |

Environment alternatives: @@BRIDGE_PORT@@, @@BRIDGE_REPO_URL@@, @@GITHUB_TOKEN@@,
@@BRIDGE_INSTALL_DIR@@, @@BRIDGE_DATA_DIR@@, @@BRIDGE_TOKEN@@ (pin the token instead of
generating one).

## After deploy (on the Mac)

```
git clone --recurse-submodules https://github.com/4dmoonlight/dsh-bridge-server.git && cd dsh-bridge-server
./install.sh mac --hub https://hub.example.com --token "<token>" --yes
~/.local/bin/dsh-bridge doctor
~/.local/bin/dsh-bridge push --limit 20
```

Check from anywhere: @@curl -fsS https://hub.example.com/healthz@@.

## Upgrade / re-run

```
cd /opt/dsh-bridge && sudo bash scripts/deploy-server.sh --domain hub.example.com
```

Idempotent: pulls `origin/main`, keeps the existing token and data, restarts the
service, and checks health again. Do not run the bootstrap installer to update
a Hub that is managed by the release puller below.

## Optional release-driven automatic deployments

A push to `main` runs CI only. On a reviewed `main` commit, publish a new
version by pushing a stable `hub-vMAJOR.MINOR.PATCH` tag. The GitHub release
workflow runs tests before publishing a server-only archive and its SHA-256
checksum in a GitHub Release. Use a new, increasing version for each rollout.
When builds finish out of order, the promotion job selects the highest published
stable Hub version with its release assets before updating GitHub's Latest pointer.
The [plugin repository](https://github.com/4dmoonlight/dsh-bridge-plugin/releases) publishes the generic plugin tarball and `dsh-cross-device-update.json` under its own `plugin-vX.Y.Z` tags. The Cross-device panel verifies the size and SHA-256 digest before installation.

Limit creation, updates and deletion of `hub-v*` tags to trusted maintainers,
and protect `main` in the GitHub repository settings. Never move a released tag.

For example, after reviewing the current `origin/main` commit:

```bash
git fetch origin main
git tag -a hub-v0.1.0 origin/main -m "Hub v0.1.0"
git push origin refs/tags/hub-v0.1.0
```

On an existing systemd installation, create a root-only JSON configuration such as:

```json
{
  "repository": "4dmoonlight/dsh-bridge-server",
  "public_origin": "https://hub.example.com",
  "loopback_port": 8787,
  "portal_data_domain": "views.example.com",
  "portal_data_port": 8443,
  "portal_data_public_probe": true
}
```

Omit the portal fields if the portal is disabled. For a separate reverse proxy
on port 443, use `portal_data_port: 443`. For the direct HTTPS listener,
enable the public data probe to verify wildcard DNS and TLS at rollout.

```bash
sudo bash scripts/install-server-release-pull.sh /absolute/path/release.json --enable
sudo systemctl start dsh-bridge-release.service
sudo systemctl status dsh-bridge-release.timer
sudo journalctl -u dsh-bridge-release.service -n 30 --no-pager
```

The timer checks the latest published public release about every five minutes.
It uses outbound HTTPS, without a GitHub token or incoming SSH from Actions.
The puller validates the archive and manifest, extracts only the server
package into a new version directory, and switches only the Hub process.
The existing unit, Google config, TLS key and database are left in place.
Loopback and public checks gate promotion. To allow for cold starts the puller
tries up to 20 times, starting attempts within a 30-second window. A failed switch restores the
previous selector, and that failed version is not retried automatically.
The privileged puller itself is not part of these releases and does not
self-update. Upgrade it separately as an operator. A known-good newer release
is the normal recovery path. To stop picking up
new releases, run `sudo systemctl disable --now dsh-bridge-release.timer`.

New puller installations record the Node executable used by the running Hub.
Existing installations without this record continue to use `/opt/node22/bin/node`.
During rollback, the puller records when the previous process has restarted.
If public health checks are still failing, later timer runs recheck the locally
healthy Hub and retry the public probes without restarting it again.

This is not a database rollback. Promote only backward-compatible database
migrations, or plan a separate tested backup and restore before publishing.

## Mobile protocol relay

The `vendor/dsh-mobile-server` Git submodule pins the upstream mobile relay
and its wire protocol. To check out the source, run
`git submodule update --init vendor/dsh-mobile-server`. To sync a new version,
fetch and check out the reviewed upstream commit inside the submodule, then
commit the updated submodule pointer in this repository.

Each Hub release tests the protocol and relay, builds static x86_64 and
aarch64 Linux binaries, and runs upstream's HTTP, WebSocket, streaming and
mirror tests. Each mobile asset includes the upstream MIT license. The Hub
package records the upstream commit and SHA-256 for each architecture.

1. On a release-managed Hub, run `sudo bash scripts/install-mobile-relay.sh`
   from a reviewed checkout. The systemd service listens on `127.0.0.1:8788`
   and requires a separate host registration secret. It downloads the binary
   for the selected tag, verifies its digest, and follows Hub tag changes and
   rollbacks. Tags that predate the relay leave it stopped. The service uses
   forwarding mode with the management console, offline mirror cache, blob
   storage and independent self-updates disabled.
2. Route a dedicated HTTPS hostname through a TLS reverse proxy or Cloudflare
   Tunnel to `http://127.0.0.1:8788`. Forward WebSocket upgrades on `/tunnel`
   and retain the existing Hub and FRP routes.
3. In the desktop mobile plugin, set the relay URL to this HTTPS origin and
   the registration secret to the value in the server's root-only
   `/etc/dsh-bridge-mobile-relay/registration.env`. Use only trusted relay
   addresses in the plugin's list, since the registration secret is shared
   across that list. Phones pair with the plugin using its QR code.
4. Check `systemctl status dsh-bridge-mobile-relay`, the public `/healthz`
   response and the plugin's connected tunnel state. To disable this service,
   remove its HTTPS route and run
   `sudo systemctl disable --now dsh-bridge-mobile-relay.service`.

## Mobile plugin FRP

On a release-managed Linux Hub, an optional systemd service accepts the
AI-HUB mobile plugin's frpc connection. The Mac opens an outbound TLS
connection. The phone connects to one TCP port on the server and pairs with
the mobile plugin. The existing Bridge relay continues serving its clients.

1. From a reviewed checkout of the published Hub tag, install the companion
   once. Supply a DNS name resolving directly to the server or its public IPv4.

   ```bash
   sudo bash scripts/install-mobile-frps.sh frp.example.com
   ```

2. For a Mac and phone that switch networks, allow inbound TCP 7000 and 6000
   from any IPv4 source (`0.0.0.0/0`) in the cloud and host firewalls.
   The Mac authenticates to frps on 7000 with its token and verifies the
   server certificate. Enable pairing by code in the plugin for phones using
   6000. If the Mac always uses a known public IPv4, you can optionally
   restrict 7000 to that address (`/32`).

3. On the Mac, copy the client config, token and public TLS certificate from
   the server over your SSH connection. Use your own SSH host in this example.

   ```bash
   set -o pipefail
   umask 077
   mkdir -p ~/.config/dsh-bridge-frp
   ssh my-hub 'sudo -n tar -C /etc/dsh-bridge-frp -cf - frpc.toml token frps.crt' |
     tar -xf - -C ~/.config/dsh-bridge-frp
   ```

4. In the mobile plugin's network settings, import the contents of
   `~/.config/dsh-bridge-frp/frpc.toml` and save. The plugin aligns
   `localPort` with its dedicated ingress listener. It advertises
   `frp.example.com:6000` for TCP direct access. Scan the plugin's pairing
   code from the phone and check the connection over mobile data.

On the server, check `systemctl status dsh-bridge-frps`. Port 7000 listens
when frps is ready. Port 6000 starts listening after a client registers its
proxy. The plugin validates the server certificate using the copied cert.
Keep the token private. Renew the two-year self-signed certificate and copy
the new public cert to the Mac before it expires.

After one-time setup, each release carries the version and upstream SHA-256
digests in `apps/server/package.json`. When the Hub switches tags, systemd
restarts the companion under a separate service identity. It downloads a
missing distribution over HTTPS, checks its digest, and runs the binary.
Rollback selects the previous tag’s pin. A tag without a mobile FRP pin
leaves the companion stopped. Hub activation probes cover the Hub endpoints.
Verify the mobile route separately. Disable the companion with
`sudo systemctl disable --now dsh-bridge-frps.service` and remove its two
firewall rules when retiring it.

## Uninstall

```
sudo systemctl disable --now dsh-bridge
sudo rm -f /etc/systemd/system/dsh-bridge.service /etc/caddy/conf.d/dsh-bridge.caddy
sudo rm -rf /opt/dsh-bridge /etc/dsh-bridge
# data (session snapshots) is separate on purpose:
sudo rm -rf /var/lib/dsh-bridge
sudo userdel hub
```

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| @@could not resolve a Node 22 tarball@@ | no outbound HTTPS to nodejs.org; install Node ≥ 22.5 manually and re-run |
| @@git clone@@ asks for credentials | repo is private/renamed, or outbound GitHub blocked; pass @@--repo@@ + @@--github-token@@ |
| health check fails, journal shows @@EADDRINUSE@@ | another process owns the port; pick @@--port@@ or stop it |
| 403/502 through Caddy | Caddyfile missing @@import conf.d/*.caddy@@, or @@--domain@@ DNS not pointing here yet |
| hub can read but Mac gets @@401@@ | token mismatch: compare @@/etc/dsh-bridge/env@@ with the Mac config |

## Security notes

- The instance token is printed once and stored at @@/etc/dsh-bridge/env@@; treat
  it as a password and never paste it into a group chat or a commit.
- @@GITHUB_TOKEN@@ passed via environment is preferable to @@--github-token@@ (which
  shows up in the process list); both are removed from git config afterwards.
- The hub stores **plaintext** session snapshots; see [SECURITY.md](SECURITY.md).
  Disk encryption / restricted access on the VPS is your protection.

## Google STCP

On a release-managed Hub with Google login enabled, run the following once from the matching checkout. Choose a direct DNS record and a free TCP port allowed by the server and cloud firewall. Reserve that single port for STCP. If a legacy FRP service allocates TCP proxy ports, exclude the STCP listener from its allocation. For example:

```sh
sudo bash scripts/install-google-stcp.sh frp.example.com 6010
```

The installer restarts the Hub and installs a dedicated systemd frps companion using the release-pinned binary. Its TLS certificate covers the specified DNS name. The private authorization hook listens on loopback port 18791. Keep that hook local. The hook admits enrolled devices and restricts each device to its own STCP and XTCP services with distinct secrets. The two proxies share the existing frps control listener and callback. XTCP needs UDP connectivity on the Macs for NAT traversal. Inspect `systemctl status dsh-bridge-stcp` after activation. The Hub serves its public certificate over authenticated HTTPS. Rotate the two-year service certificate and key together and restart both services before expiry.

Produce a plugin package for the deployment on the build machine. Use an output directory outside the public checkout. The generated package embeds the public HTTPS Hub origin. Distribute it through the deployment's trusted installation channel.

```sh
bash packages/dsh-cross-device/scripts/package-google-plugin.sh https://hub.example.com "$HOME/Downloads/dsh-plugin"
dsh plugin --profile web add "$HOME/Downloads/dsh-plugin/dsh-cross-device-$(node -p "require('./packages/dsh-cross-device/package.json').version").tgz"
```

On each Mac restart the active DSH profile and sign in. Existing installations use the already selected Hub. A generic source installation can obtain the same default from the process environment variable `DSH_BRIDGE_HUB_URL`. Without the optional STCP service, the same sign-in and one-click flow uses mutually authenticated encryption over the Hub.
