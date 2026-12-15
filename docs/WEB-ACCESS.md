# Open remote DSH Web with Google

1. Install the plugin built for your Hub on both Macs. Open **跨设备 → 使用 Google 登录** and choose the same Google account.
2. Click **打开 Web** next to an online Mac. Each plugin keeps its private key on that Mac. The trusted Hub introduces same-account device fingerprints; both ends pin the first fingerprint and require mutual TLS before opening native DSH.
3. Online Macs receive a macOS notification when another device enrolls. The device list also marks new enrollments for 24 hours. Choose **撤销设备** to invalidate that device’s Web credential across the account and close its active connections. Rejoining requires a fresh Google login.

### Automatic FRP

With the [Google STCP service](DEPLOY.md#google-stcp) enabled on the deployment, both plugins start outbound frpc clients. The target registers private STCP and XTCP services with separate secrets. The viewer opens a loopback visitor for each candidate it tries. Both obtain scoped credentials through the authenticated Hub. Each Mac needs only the deployment plugin and a Google login. On a clean Mac the plugin downloads the pinned macOS frpc release and verifies its SHA-256. The encrypted Hub carrier remains available during download or an FRP outage.

### Devices and route selection

Deploy the updated Hub and plugin. A deployment package provides the Hub origin. A generic plugin accepts it at first sign-in. Google enrollment creates a separate identity on each Mac. The plugin refreshes the device directory on sign-in, startup, panel refresh and each 25-second presence update. Device names and first-seen certificate pins are saved atomically alongside the local Web identity. Conflicting pins and previously blocked peers stay blocked.

In the local panel, open the dropdown next to a device to see the recommended route and its measured round trip, compare results, retest or choose a route for the next connection. The viewing browser saves this choice per device. Automatic routing compares on-link private addresses, global IPv6, XTCP, Tailcat, WebRTC, iroh, STCP and encrypted Hub. Selecting Hub restricts the next Web connection to that relay. Other manual preferences allow fallback.

The viewing Mac shares a fresh comparison with the initial automatic connection. It compares again every ten minutes while connected. An unstable network triggers an early check. Each new check must start more than 60 seconds after the previous one. An early request inside that interval waits.

On a route change, new requests use the selected carrier. A long-lived WebSocket can keep using the previous carrier until it closes. The Hub allows a second data carrier on a latency-enabled lease so the viewer can switch back while that WebSocket is still open.

New plugins use local preferences without changing the stored account setting for older clients. Existing connections retain their original selection mode.

### Before connecting

From plugin 0.5.5 and Hub 0.2.9, the panel requests a short-lived measurement lease for online, paired, ready devices. It compares authenticated round trips per candidate in parallel, excluding helper startup and negotiation. Two plugins at version 0.5.6 or later and Hub 0.2.10 or later use the median of three samples. Older combinations use the mean of two. The viewer closes these channels without requesting browser access. The dropdown sorts before rounding, and a dash means no valid measurement. A legacy Hub or target may only support the older control WebSocket ping, identified as via Hub. Failed previews leave Open Web available. Connected devices show actual path latency.

### How the viewer chooses a route

The viewer tries confirmed direct paths first, then paths with insufficient evidence, then known relays. Within each group it uses unrounded RTT. A cached path is checked again on connection. The menu sorts by RTT, so the recommendation can differ from the fastest result. Manual preferences take precedence. Signaling, previews, accounting and control messages can still use the Hub when the application data uses a direct path.

For WebRTC the helper checks the selected ICE candidate pair at data channel open. Either relay candidate indicates TURN. If both types are known and neither uses TURN, the channel is direct at the ICE layer. The separate ICE RTT shown where available comes from a connectivity check. XTCP requires evidence of a successful UDP hole punch in the dedicated visitor and an authenticated TLS channel. A missing signal leaves the path unconfirmed. The UI does not infer physical routing, the presence of intermediate networks or an ongoing guarantee from a setup-time sample. Tailcat and iroh have no direct-path evidence in this version.

### Encrypted path negotiation

The Hub advertises `paths` and `latency` on enrollment. A paired host opts in during registration. Both parties get the supported flags on eligible leases. A viewer may open one extra binary WebSocket with `probe: true` alongside its data carrier. A separate lease binding inside pinned mutual TLS prevents negotiation from granting access to the Web service. Each HTTP/2 stream negotiates one route. Only the winner sends the normal admission proof. On reconnect the plugin negotiates a fresh carrier without replaying pending requests.

LAN and IPv6 offers temporarily listen on eligible interface addresses. LAN dialing requires a matching subnet. Firewall rules may prevent direct inbound traffic. Native helpers exchange short-lived offers and answers inside the encrypted probe. Tailcat can use DERP, WebRTC can use a configured TURN service and iroh can use its own relays. A transport label describes the selected protocol and does not certify a direct path. See the [plugin setup](https://github.com/4dmoonlight/dsh-bridge-plugin#自动连接和诊断) for build instructions and network settings.

### Connection renewal

An active paired Mac view requests renewed authorization five minutes before its 29-minute lease ends. The Hub rechecks both Google device bindings and enrolled keys. The target confirms its saved peer and an authenticated browser session with an open request, WebSocket or recent activity. A successful renewal preserves the browser origin, session cookie and encrypted carrier. After a tab closes, the viewer releases its idle listener after 60 seconds. A Hub outage permits retries only until the last confirmed expiry. Older peers and portal views retain their original expiration. The Hub logs `lease.renew` and the viewer logs `view.renewed` under the original connection ID.

## Connection diagnostics

The viewing plugin counts browser upload and download bytes by lease and route. Each minute and on close, it reports nonzero deltas as `route.traffic`. Old streams keep their original route while draining. Counts include HTTP and WebSocket bytes, excluding negotiation, TLS and tunnel overhead. The 24-hour summary covers all retained matching events, even outside the recent list. These measurements overlap with the Hub's network and relay counters. Do not add them together.

The local owner opens **跨设备 → 连接诊断（近 24 小时）** to see successful and failed opens, fallbacks and recent events from the same Google account. Refresh to load new reports. A failed candidate can still lead to a successful open. Look for `route.selected`, `view.opened` or `view.failed` under the same connection ID.

The Web presence handshake enables reporting on compatible Hubs. Devices submit up to 16 allowlisted events per 8 KiB request to `POST /api/v1/web/diagnostics`. The Hub accepts up to 240 new events per device per minute and deduplicates retries by device and event ID. The sender retries transient failures with backoff and keeps up to 256 events in memory per login. Pending events can be lost on shutdown. SQLite prunes at startup and on upload, retaining the latest 10,000 records per device for up to seven days by server receipt time. Device revocation cascades to stored reports. Journal retention is independent.

`GET /api/v1/web/diagnostics` requires a Google-bound Web device bearer, as does POST. The response contains `since`, byte totals in `traffic`, grouped `summary` rows with counts and mean elapsed times, and up to 100 `recent` events. Optional filters are `hours` (1–168, default 24), `route`, `device_id`, and `connection_id`. Only current same-account devices are visible. Reports are client observations. Use the Hub's own lease events to corroborate them.

The device row shows the current carrier, the last successful connection’s setup time, the round-trip time when available and a 24-character log ID. The ID is a truncated, domain-separated hash of the lease ID. It grants no access. A reopened view receives a new lease, while a carrier reconnect inside a view keeps the ID.

The Hub emits one JSON object per event on stdout. The installed systemd service sends stdout to the journal, whose retention follows the server’s journald configuration. Each Mac plugin writes newline-delimited JSON to `~/.dsh/cross-device/connections.jsonl` with mode 0600. At 1 MiB it keeps the previous file as `connections.jsonl.1`. The Hub also journals accepted device reports. Local logs remain useful when the Hub was unreachable. Timestamps are UTC; elapsed times are measured locally.

On the Hub, paste the log ID from the device row after `cid=` and search the intended time window:

```sh
cid=0123456789abcdef01234567
journalctl -u dsh-bridge.service --since '24 hours ago' -o cat --grep="$cid"
```

On either Mac, use the same ID. This command also works before the first rotation:

```sh
cid=0123456789abcdef01234567
rg --no-filename --fixed-strings "$cid" "$HOME/.dsh/cross-device" -g 'connections.jsonl*'
```

- `lease.open` and `lease.close` delimit authorization on the Hub. `hub.carrier_requested` means a standby was prepared. `route.selected` on the viewer identifies the actual path. The target records `carrier.accept` or `carrier.rejected` when it can associate a request with a lease.
- `route.measured` reports a candidate's round-trip time in `rtt_ms`. Compare these measurements within a single check. A candidate can take longer to set up yet have lower latency once connected.
- `route.failed` records a bounded reason such as `dns`, `refused`, `timeout` or `authentication`. `frp_slow` means Hub won the race. `cooldown` means recent failures gave the Hub a head start. `endpoint.updated` confirms a verified address change.
- `view.lease_received` measures the Hub lease request on the viewing Mac. Compare it with `route.selected` to distinguish lease setup from the carrier handshake. On the hosting Mac, `host.retry` records when the control connection will retry, and `frp.host_retry` or `frp.listener_failed` identifies a private FRP startup problem. Retry delays are in `retry_ms`.
- For missed state changes, search the plugin file for `state.catchup` or `state.resync`. The `feed`, `cursor_seq` and `changed_rows` fields distinguish Google presence from the sync sidebar. An expired cursor or Hub restart triggers a fresh snapshot. Session lists are refreshed per changed device. Commands and terminal input are never replayed.
- The Hub records forwarded bytes in each direction on `lease.close`. See [Hub traffic logs](DEPLOY.md#hub-traffic-logs) for counting rules and per-minute totals.
- Connection diagnostics contain only event names, correlation IDs, timing, route, byte counts and bounded status fields. Device keys, tokens, addresses, request URLs, session content and terminal input are excluded. Local files are bounded and best effort. Long-term storage can ingest the existing JSON stream without changing the protocol.

The field selection follows the [OpenTelemetry log data model](https://opentelemetry.io/docs/specs/otel/logs/data-model/) and the [OWASP guidance on log content](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude).

## Browser-only entry (optional)

This Hub feature serves older targets with an explicit portal opt-in. The current Cross-device plugin registers for paired Mac access only.

A configured Hub serves the device list at its HTTPS origin plus /remote.
A viewing phone or computer needs only a browser. Sign into Google with the
same account as the target, then select an online target that has explicitly
allowed access from the server website. This opens the target’s actual DSH
Web, not a copy of its UI. The portal switch starts off after a DSH restart.
Turning it off disconnects active browser sessions. The original
plugin-to-plugin mode does not require enabling the browser mode.

**Trust the Hub and its HTTPS reverse proxy.** This mode terminates the Web
session on your server, which can read the DSH content and act with DSH owner
permissions while the portal lease is valid. The target’s native DSH cookie
stays on the target. The browser never receives a persistent Web device token.

Set BRIDGE_PORTAL_ORIGIN to the exact HTTPS origin of the existing Hub Google
callback, without a trailing slash. Set BRIDGE_PORTAL_DATA_DOMAIN to a separate
dedicated subdomain, such as views.example.net. Configure wildcard DNS and
correctly validated HTTPS for *.views.example.net. Route those hosts to the
same Hub process, preserving the original Host, and allow WebSocket upgrades.
By default the data origin uses standard HTTPS (443). For a separate HTTPS
listener on 8443, set BRIDGE_PORTAL_DATA_PORT=8443 and forward the complete
Host including :8443. This setting alone only changes the public data URL.
For direct TLS, also set BRIDGE_PORTAL_TLS_CERT_FILE and
BRIDGE_PORTAL_TLS_KEY_FILE to absolute paths readable by the Hub service. The
built-in listener binds IPv4 port 8443 and serves only the data origin. The
ordinary Hub stays on loopback. Renew the trusted wildcard certificate before
it expires; the built-in listener reads it on restart. A DNS-only listener
publishes the origin IP and may be unreachable from networks that block 8443.
Make the wildcard data host scope exclusive to the portal; disable response
caching, content modification and logging of query strings, headers or bodies.
Rate-limit new login attempts by trusted client IP at the edge. Verify TLS
on both legs if an external edge terminates public TLS. Never cache /remote or
data responses. The portal is off when both variables are unset. Partial or
mismatched configuration fails startup. Do not use path-based isolation on
the main Hub origin or reuse data hostnames across sessions. The login session
lasts one hour; individual views follow bounded relay leases and each uses a
different origin. The portal exposes native DSH Web and its MUX; it does not
expose target sign-in, cross-device controls, or arbitrary custom HTTP routes.
Use a current browser (Safari 16.4 or later); some native operations require
[Fetch Metadata headers](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site).

## Measuring the web tunnel

With an updated Hub and plugins, requests in a view share a pinned TLS tunnel.
Binary frames carry the encrypted bytes and each logical stream has its own
HTTP/2 flow-control window. Upgrading the Hub and target enables this for the
browser portal. For plugin-to-plugin access, upgrade the viewer plugin too.

Run `node scripts/bench-web-relay.mjs` for a repeatable portal benchmark.
It starts an isolated loopback Hub and host, launches a fresh headless Chrome
profile per sample, and measures first contentful paint of a synthetic page
with four blocking scripts totaling 480 KiB. It then downloads and uploads a reproducible
1 MiB binary fixture and verifies the content in both directions.
The navigation includes lease activation. Google login and device discovery
precede the measurement. Defaults are three samples and 80 ms of added round-trip
latency between the target and Hub. Set `CHROME_BIN`, `RTT_MS` or `SAMPLES` to
change the browser executable or test conditions.

## Hub setup: enable Google sign-in

Each computer signs in with the same allowlisted account. Upgrade both ends of
the device relay with the Hub. Old invitation-based Web identities can sign in
with Google without resetting their identity or legacy sync settings.

1. In [Google Auth Platform](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid),
   configure the consent screen, add your account as a test user if the app
   is in Testing, and create a **Web application** OAuth client. Add this exact
   **Authorized redirect URI** (use the Hub’s real public HTTPS origin):
   `https://hub.example.com/api/v1/web/google/callback`.
2. Set the following environment variables **only for the Hub process**.
   Store the client secret in a restricted file or in your service manager,
   not in the plugin, shell history, chat, or Git:

   ```dotenv
   BRIDGE_GOOGLE_CLIENT_ID=<Web OAuth client ID>
   BRIDGE_GOOGLE_CLIENT_SECRET=<Web OAuth client secret>
   BRIDGE_GOOGLE_REDIRECT_URI=https://hub.example.com/api/v1/web/google/callback
   BRIDGE_GOOGLE_ALLOWED_EMAILS=owner@example.com
   # Optional: only if signing in from DSH itself served at a non-loopback HTTPS origin:
   # BRIDGE_GOOGLE_RETURN_ORIGINS=https://dsh-mac.example.com,https://dsh-laptop.example.com
   ```

   If using the Linux systemd installer, keep these values in a separate
   root-only file (for example `/etc/dsh-bridge/google.env`) and point to it
   from a `systemctl edit dsh-bridge` drop-in with `[Service]` and
   `EnvironmentFile=/etc/dsh-bridge/google.env`. The deploy script regenerates
   the main environment file. Restart the Hub after configuring it. An
   unauthenticated `GET /api/v1/web/google/status` should return `{"enabled":true}`.
   Loopback HTTP is supported for local development. Other Hub origins must
   use HTTPS; use the exact same root Hub URL in the plugin.
3. On each computer, open **跨设备 → 使用 Google 登录**. Use the same Hub and
   Google account. With local DSH at `http://127.0.0.1:<port>` or `http://localhost:<port>`,
   no additional return origin is needed. If you are signing in from a DSH
   page already served at HTTPS, add its exact origin to the return allowlist.
   Finish in the browser where you started. Devices appear automatically.

## Access and revocation

- Mutually paired Macs on the same Google account have **DSH owner access**
  while the target plugin is running. This includes actions DSH itself allows, such as
  running Agent turns and using enabled terminals. It is not OS screen sharing.
- Revoking a device from another Mac deletes its registered identity and key, denies its existing token, and terminates its inbound and outbound Web leases. The account owner can explicitly sign in again. Other DSH credentials and work already performed have their own lifecycle.
- The first automatic key exchange trusts Google and the deployment Hub. A compromised account can enroll a new device, and a compromised Hub can introduce a new identity. Locally saved pins, including previously imported cards, cannot be silently replaced. After loss or expiry of a device key, revoke the old identity from a second Mac and sign in again to create a fresh identity and key. Keep local device keys under `~/.dsh/cross-device/` private.
- The viewing browser uses a fresh local hostname per session to keep cookies
  separate from its own DSH and other local services. Native DSH logins stay
  separate. The target runs
  its ordinary HTTP and WebSocket authentication locally; the new browser tab
  doesn't receive the target's DSH login cookie, and cannot visit the target's
  Cross-device settings or identity endpoints through the relay.
- The old DSH Web invitation and direct URL APIs remain on the Hub for older
  clients, but never grant access to this new relay. Legacy iOS/macOS session
  sync is separate and unchanged.

## Remote view status

In a remote Web tab the Cross-device panel shows the route of the authenticated request stream. While visible, it refreshes every 15 seconds and after focus returns. Manage devices and connection settings from the local Mac.
