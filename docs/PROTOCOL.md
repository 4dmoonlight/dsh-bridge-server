# Hub protocol (`bridge/1`)

The Mac app and the hub speak one small HTTP protocol. There is no websocket:
the host keeps an outbound long-poll open, so the Mac never needs an inbound port,
a public IP, or a TLS certificate.

Base URL: whatever you deploy, e.g. `http://127.0.0.1:8787`.
All responses are JSON unless noted. Unknown fields are ignored; unknown paths 404.

## Authentication

`Authorization: Bearer <token>` on every request except `/healthz` and `/v1/meta`.
The SSE endpoint also accepts `?token=` because `EventSource` cannot set headers.

| Token | How you get it | What it can do |
| --- | --- | --- |
| instance token | `BRIDGE_TOKEN`, or generated into `<dataDir>/instance-token` on first start | register devices, list/read/delete sessions, call the hub, read SSE |
| device token | `POST /v1/devices/register` | push sessions, keep a host poll open, report results |

Registering the same `name` again rotates the token and invalidates the old one.
This is a single-tenant hub: every valid token can read every stored session.
See [SECURITY.md](SECURITY.md) before exposing it.

## Session shape

```jsonc
{
  "id": "session-abc",            // required, <= 200 chars
  "title": "Fix the hub",
  "workspace": "/work/example-project",
  "engine": "dsh",
  "createdAt": "2026-11-20T09:00:00.000Z",
  "updatedAt": "2026-11-20T09:42:11.000Z",
  "messages": [
    { "role": "user|assistant|system", "text": "…", "createdAt": "2026-11-20T09:01:00.000Z" }
  ]
}
```

Server limits: 2000 messages per session, 20 000 characters per message,
300 characters per title, 500 per workspace, 16 MiB per request body.
Clients should trim before pushing: `dsh-bridge` keeps the last 200 messages and
8 000 characters per message.

## Endpoints

### `GET /healthz` (no auth)
```json
{ "ok": true, "protocol": "bridge/1", "version": "0.2.6", "serverTime": "…", "uptimeSec": 12, "devices": 1, "sessions": 3 }
```

Starting with Hub 0.2.6, `version` in both health and metadata responses identifies the running server package. Use `protocol` for wire compatibility.
`HEAD /healthz` is answered like `GET` with an empty body, so `curl -I` works.

### `GET /v1/meta` (no auth)
Capabilities, so clients can degrade instead of guessing.

### `POST /v1/devices/register` (instance token)
Request: `{ "name": "mac-mini", "platform": "macos", "hostname": "…", "capabilities": {} }`
Response `201`: `{ "protocol": "bridge/1", "device": { … }, "token": "dev_x.y", "rotated": false }`

### `GET /v1/devices` (instance token)
`{ "devices": [ { "id", "name", "platform", "hostname", "createdAt", "lastSeenAt", "online" } ] }`
`online` is advisory: it means the hub saw this device within 60 s.

### `PUT /v1/devices/self` (device token)
Optional heartbeat / capability update. `204`.

### `POST /v1/sessions/sync` (device token)
```json
{ "protocol": "bridge/1", "full": false, "sessions": [ … ], "deleted": ["session-id"] }
```
Response:
```json
{ "ok": true, "accepted": ["…"], "skipped": ["…"], "removed": ["…"], "cursor": 12 }
```
Rules:
- Identical normalized snapshots are acknowledged in `accepted` and omitted from `changed`. Only changed or deleted sessions cause persistence and notifications.
- `GET /v1/sync/checkpoint` with the device token returns an opaque `checkpoint` for that device’s stored sessions. Sync replies include the checkpoint before and after the batch (`baseCheckpoint`, `checkpoint`). The Mac reuses confirmed file versions only while the Hub confirms the same checkpoint. A restart, deletion or another writer invalidates stale receipts. Older Hubs accept the usual snapshot uploads.
- an incoming session with an older `updatedAt` than the stored one is **skipped**, not rejected;
- a skipped session still counts as present in a full inventory;
- the Hub publishes a batch to readers only after validation and successful persistence;
- `full: true` deletes the device's sessions that are absent from `sessions`;
- `cursor` is the server revision after the write and is monotonic across the whole store.

### `GET /v1/sessions` (any token)
Query parameters include `limit` (1–200, default 50), `cursor`, `device`, and
`q` (case-insensitive match on title/workspace/id). Results are sorted by
`updatedAt` descending, with session ID breaking ties.

A numeric `cursor` returns sessions with a greater revision. To read the next
page of either a full or incremental listing, pass the returned `nextCursor`
string as the URL-encoded `cursor` and repeat the same filters. Stop when
`nextCursor` is `null`. The page cursor retains the original revision filter
and position in the sort order. Each request reads the current store.
Summaries omit `messages` and include `messageCount` and a 160-char `preview`.

### `GET /v1/sessions/{id}` (any token)
Full session. `404 session_not_found` when unknown.

### `DELETE /v1/sessions/{id}` (instance token, or the owning device)
`204`. A device token may only delete its own sessions (`403` otherwise).

### `GET /v1/events` (SSE)
Events: `ready`, `session.updated` (summary + deviceId), `session.deleted`,
`device.updated`. A comment ping is written every 15 s.

### `GET /v1/host/commands?wait=25` (device token)
The host parks this request. The hub answers `200 { "command": { "id", "method", "params", "createdAt" } }`
when it has work, or `204` when `wait` seconds elapse. `wait` is clamped to 0–55 s.
Only the newest poll for a device receives commands; a new poll cancels the old one.

### `POST /v1/host/commands/{id}/result` (device token)
`{ "ok": true, "result": { "session": { … } } }` or
`{ "ok": false, "error": { "code": "session_not_found", "message": "…" } }`. `204`.

### `POST /v1/hub/sessions/{id}/fetch` (instance token)
```json
{ "deviceId": "dev_x", "fallback": "stored", "timeoutMs": 5000 }
```
- host has a parked poll → hubs `session.fetch` and returns
  `200 { "source": "live", "session": { … } }`;
- host is offline → `409 host_offline`, unless `fallback: "stored"` was sent, in which case
  the stored copy comes back as `{ "source": "stored", … }`;
- host does not answer in time → `504 host_timeout`, or the stored copy when
  `fallback: "stored"` was sent. A proxy in front of the hub (a Cloudflare
  tunnel, for instance) cannot report that the host's socket died, so a dead host
  keeps its poll parked until the wait runs out; without this rule the caller would
  see a timeout where an offline host would have produced the stored copy;
- host reports failure → `502`.

If the requesting client disconnects, the Hub releases its pending command and
timer immediately. A host posting the result afterward receives
`404 unknown_command`. A Hub shutdown ends outstanding fetches with
`503 server_closed`.

## Errors

```json
{ "error": { "code": "host_offline", "message": "device dev_x is not connected", "details": {} } }
```

| Status | Codes |
| --- | --- |
| 400 | `invalid_json`, `empty_body`, `protocol_mismatch`, `device_id_required`, `invalid_body` |
| 401 | `unauthorized` |
| 403 | `forbidden`, `wrong_device` |
| 404 | `not_found`, `session_not_found`, `unknown_command` |
| 409 | `host_offline` |
| 413 | `payload_too_large` |
| 422 | `invalid_session`, `invalid_session_id`, `too_many_messages`, `invalid_message`, `invalid_message_role`, `device_name_required` |
| 502 | `host_error` (or the host's own code) |
| 504 | `host_timeout` |

## Legacy Web pairing and direct links (compatibility)

These endpoints are not used by the macOS or iOS clients and do not alter the
existing session credentials, pairing codes, or sidebar. Web credentials bind
one installation to a Web device. REST accepts credentials in the Bearer
header, never in a URL. A pairing code links two specific devices; it neither
joins an entire group nor grants a session-sync credential.

| Method and path | Credentials | Request and result |
| --- | --- | --- |
| POST /api/v1/web/enroll | instance | {device_name} → {device_id, token}; bootstrap a Web identity |
| POST /api/v1/web/pairing/code | Web device | {} → {code, expires_at}; 24 URL-safe characters, once, 10 min |
| POST /api/v1/web/pairing/claim | optional Web device | {code, device_name} → {device_id, token?}; creates an identity only without a Web credential |
| POST /api/v1/web/presence | Web device | {device_name, web_url} → {ok: true}; URL is a credential-free HTTPS origin, or null to stop publishing |
| GET /api/v1/web/devices | Web device | {devices: [{device_id, device_name, status, web_enabled}]}; direct pairs only, including offline peers |
| POST /api/v1/web/open | Web device | {device_id} → {url}; rechecks that the target is directly paired, online and publishing a Web origin |
| POST /api/v1/web/unpair | Web device | {device_id} → {ok: true}; removes the link in both directions |

Success is HTTP 200. A missing/invalid Web credential is 401, an unpaired target
is 404, and an offline (heartbeat older than 60 s) or unpublished Web target is
409. The device list never carries URLs, credentials, or sessions. The Hub
returns an entry address only on these legacy endpoints. New plugins do not use
Web enrollment codes or direct address publication. See [Web access setup](WEB-ACCESS.md).

### Google sign-in for Web devices

All paths below are under `/api/v1/web/google`. These routes neither replace
the invitation endpoints nor authenticate to native DSH.

| Method and path | Request and result |
| --- | --- |
| GET /status | `{enabled}`; no OAuth configuration details |
| POST /start | Optional existing Web Bearer; `{device_name, return_origin, challenge}` → `{flow_id, authorization_url, expires_at}`. The challenge is SHA-256 of a local verifier, in base64url. |
| GET /callback | Google supplies code and state. A verified allowed account receives a 303 to the registered DSH origin and fixed `/dsh-bridge-google` path, carrying a single-use `flow_id` and `grant` in the fragment. |
| POST /redeem | `{flow_id, grant, verifier}` → `{device_id, token?}`. One use, short-lived, and bound to the original challenge. Token is returned only for a new Web identity. |

The DSH host keeps the local verifier, requires native owner access and a
browser-bound flow cookie to complete sign-in, and stores any new Web token
itself. First association pairs the device with other devices having the
same verified Google subject. Reauthenticating an already-bound device does
not restore a removed edge in the legacy APIs. [Configuration](WEB-ACCESS.md#hub-setup-enable-google-sign-in).

## Web relay (additive)

HTTPS routes use the Web Bearer credential of a Google-bound device:

| Route | Body or result |
| --- | --- |
| GET /api/v1/web/relay/devices | {devices, control_ready}; other devices with the same Google subject, with presence and host registration state |
| POST /api/v1/web/relay/open | {device_id, authority, grant_hash} → {lease_id, fingerprint, expires_at} |
| POST /api/v1/web/relay/close | {lease_id} → {closed}; idempotently releases the authenticated viewer’s lease |

There is one outbound control socket per registered target, and two outbound
socket legs per active data connection, at the exact upgrade path
`/api/v1/web/relay`. Initial frames are `host` (fingerprint), `viewer`
(lease_id), or `join` (connection_id), each with the device token in the first
WSS message, never in a URL. The Hub validates the Google binding and lease.
The authority is a fresh 32-hex-character hostname under .dsh-relay.localhost
plus the temporary loopback port. A lease is bound to the current target
control socket and to the requesting Web device. It is memory-only and expires or is revoked when the control
socket closes. The control socket receives only routing information, not the
entry grant. Browser traffic is carried by a separate TLS session across the
two data socket legs. A legacy connection carries one application stream with bounded
base64 chunks and individual acknowledgments.

### Google device enrollment and STCP

`POST /api/v1/web/relay/enroll` accepts a Google-bound Web bearer and its lowercase SHA-256 certificate fingerprint. A host may advertise `account_events: true` to receive a `device_enrolled` control frame when a different device first enrolls on its account. Enrollment is idempotent. Replacing the key of an enrolled device returns HTTP 409. The same-account device list adds `fingerprint` and `enrolled_at` (Unix milliseconds). For two enrolled devices a paired lease includes `viewer_fingerprint` in the target control frame and `account_fingerprint` in the viewer reply. A Mac checks its stored pin before trusting an introduction. Legacy card-paired devices retain their original wire path.

The optional `stcp` profile in the enrollment reply contains the frps host, port, public CA, device user, scoped login ticket and target service secret. A capable host advertises `stcp: true` in its registration. A lease for that host gives the viewer its own FRP credentials plus the target user and service secret. These fields are private to authenticated plugin requests. They must stay out of logs, status responses and URLs.

`POST /api/v1/web/relay/revoke` accepts another same-account `device_id`. It deletes the Web identity and terminates all its leases, including active STCP carriers via the target control channel. A self-revocation returns HTTP 400 and an unknown or foreign identity returns HTTP 404.

### Paired Mac carriers

New plugins register with `mux: true, paired: true` and request a desktop lease with `paired: true`. The Hub requires matching capabilities for each desktop lease. An updated host receives a `paired_lease` control frame with the requesting Google device ID, lease ID, authority, grant hash and expiration. Lease closure sends `paired_close`. The host also expires leases independently and closes their carriers when its control socket closes or a device is unpaired. Only explicitly enabled portal sessions carry the separate `portal: true` incoming flag.

A viewer bootstraps from its local pin or the Google device directory and can verify a fresh address at lease open. Both plugins require TLS 1.3 and the locally pinned SHA-256 digest of the peer's DER certificate. After TLS, the viewer sends a 64-byte preface consisting of the 32 ASCII bytes of the lease ID followed by SHA-256 over UTF-8 `JSON.stringify([lease_id, authority, grant_hash, expires_at])`. The target verifies the lease, binding and viewer fingerprint and sends byte `0x01` before HTTP/2 begins. Fallback performs the same handshake over the existing WSS relay. Neither network path can replace the locally pinned identities. Old unpaired host/viewer implementations can still communicate with each other on an updated Hub.

A paired host can register with `route_proofs: true`. A viewer requests `POST /api/v1/web/relay/open?route_proof=1`. The Hub adds `route_challenge: true` to that host’s `paired_lease`. For a locally paired viewer the host sends `{type:"endpoint_proof",lease_id,proof:{endpoint,revision,cert,signature}}`. The certificate is base64url DER. The RSA/SHA-256 signature covers the UTF-8 JSON array `["bridge-endpoint/1",hubOrigin,targetId,viewerId,leaseId,grantHash,expiresAt,endpoint,revision]`. The target persists an increasing revision on every address change. Viewers ignore older revisions so concurrent opens cannot roll back an address. An empty endpoint withdraws FRP. The viewer checks its local certificate pin, validity and fresh challenge before saving an update. The Hub returns the proof only to the opener and waits up to 1.5 seconds. Absence uses the locally trusted address. An invalid proof aborts the open. Older paired Hubs and hosts can use the original registration and lease.

A host can add `mux: true` to its registration. A supporting Hub includes
`mux: true` in the lease result when the host supports it. A viewer opts in
with the same field on its first frame. The Hub passes it on `incoming` and
requires a matching `join`. Authentication and rendezvous use the existing JSON
messages. After `connected`, both legs carry binary WebSocket messages containing
up to 64 KiB of TLS bytes. By default, each lease allows one multiplexed application
carrier. All carriers use the existing binding, expiry, rate and revocation checks.

Inside the pinned TLS connection, each HTTP request or native WebSocket connection
can use an independent HTTP/2 CONNECT stream to the fixed authority `dsh`.
The host feeds these bytes to the existing lease-bound HTTP/1 parser. Each
direction starts with a 256 KiB stream window and a 1 MiB connection window.
HTTP/2 replenishes credit as data is consumed. A reset cancels one stream.
Loss of the carrier ends all its streams. A subsequent request can reconnect
within the lease. In-flight operations are never replayed by the tunnel.
A legacy viewer can still request a single stream. A new host retries legacy
registration only when an older Hub explicitly rejects its registration shape.

### Device preview and traffic reporting

A directory response with `route_preview: true` supports `POST /api/v1/web/relay/preview` with only `{ "device_id": "target" }`. The Hub requires a distinct, online, enrolled and paired host under the same Google identity with both `paths` and `latency`. It limits each viewer-target pair to one attempt per interval of more than 60 seconds. Preview rate limits are separate from normal opens. At capacity a normal open can displace a preview.

The response and host frame carry `preview: true`, a lease ID, expiry, random local authority and a random digest for the existing TLS binding. There is no corresponding browser grant or local Web listener. The lease cannot be renewed and expires within 20 seconds. The viewer uses only the negotiation and RTT proofs, closes all candidates, then posts the ID to `/api/v1/web/relay/close`. A preview-aware target rejects application admission. A pre-preview target that already supports RTT can echo the same probes. For a paired target lacking RTT the Hub returns `409 preview_unsupported`, permitting a control ping instead.

On a Hub advertising `ping: true` in the configured device list, a Google-bound viewer can send `POST /api/v1/web/relay/ping` with only `{ "device_id": "target" }`. Both devices need registered keys and a current same-account pairing. The Hub sends a random 16-byte WebSocket Ping to the online host and waits up to 2.5 seconds for the matching Pong. Success returns `{ "ok": true }`. The viewer measures the full request. No lease or application stream is created. Only one probe may be outstanding per target. A viewer must wait more than 60 seconds between requests to the same target.

A Google device requesting diagnostics in its presence heartbeat can receive `traffic: true`. Only then may it upload `route.traffic` events. Each requires `connection_id`, `route`, and integer `upload_bytes` and `download_bytes` from 0 to 2^40 inclusive, at least one positive. The diagnostics response adds `traffic` with both byte totals across all matching retained events, capped individually at 2^53 − 1.

### Latency-based selection for paired views

The enrollment reply advertises `paths: true` and `latency: true`. A paired multiplexed host may echo both flags during registration. A viewer sends neither flag. For a host that opted in, the Hub adds `latency: true` to the `paired_lease` control frame and the viewer's open response only when both devices are enrolled and the lease allows private paths. Hub-only leases omit both flags. A host that supports only `paths` keeps the original handshake.

Only a `latency: true` lease permits two concurrent multiplexed application carriers through the Hub. This allows the viewer to switch back to the Hub while a previous carrier finishes serving existing streams. A lease with `paths: true` also permits one separate `probe: true` connection. Pending joins count toward these limits. The overall per-lease and host limits still apply.

On a latency-capable lease, the viewer can measure a candidate after mutual TLS. The 64-byte measurement preface contains the 32 ASCII bytes of the lease ID followed by SHA-256 over the ASCII string `dsh-rtt/1` concatenated with the original 32-byte binary lease binding. The target verifies the lease, fingerprint and measurement preface, then acknowledges with `0x01`. The viewer sends `0x00` and waits for its echo, then repeats with `0x01`. By default the viewer averages those two echo RTTs. Enrollment can advertise `rtt_samples: 3`. A latency-capable host can echo that field in registration. A viewer requests three samples by including `samples=3` once on preview or open. Only when both sides opt in and the lease supports latency does the Hub include `rtt_samples: 3` in both the host frame and viewer response. In that case a third byte `0x02` is echoed and the viewer takes the median. The sample spread is the maximum minus the minimum. Each sample starts after authentication and excludes rendezvous and TLS setup. Measurement alone grants no application access. Only the selected candidate sends the original 32-byte binding and waits for the normal admission acknowledgment before starting HTTP/2. The original unmeasured 64-byte admission preface remains valid.

Authenticated `POST /api/v1/web/diagnostics` batches may include `route.measured` and the optional integer field `rtt_ms` (0–60,000). This field records round-trip latency separately from `elapsed_ms`, which measures the duration of an operation. The same-account diagnostics response exposes reported values in `recent`. When a diagnostics-enabled presence reply advertises `path_info: true`, `route.measured` and `route.selected` may include `path_kind` (direct, relay or unknown). Only `route.measured` can add `rtt_samples` (2 or 3) and `rtt_spread_ms` (an integer from 0 to 60,000). The reporter omits ICE candidates, endpoint addresses and helper output.

### Paired view renewal

A Hub supporting renewal advertises `lease_renewal: true` in the enrollment response. A paired host echoes that capability at registration. A viewer requests `renew=1` on open. When both devices are enrolled, the Hub marks the lease `renewable: true` for both peers.

The viewer posts `{lease_id, expires_at}` to `/api/v1/web/relay/renew` with its device bearer. The supplied expiry identifies the last confirmed term. During the final half of that term, the Hub checks the owning viewer, Google bindings, keys and live host control generation. It proposes `{type: "paired_renew", lease_id, expires_at}` to the target. The target verifies its peer, active browser session and bounded future expiry and replies with `paired_renew_ack` carrying the proposed expiry and an `accepted` boolean. On approval the Hub returns the new expiry. Repeating the last successful request returns the same expiry. Closed or expired leases cannot be renewed. TLS admission continues to bind the original opening fields, including the original expiry, when a renewed view changes carriers. The browser session cookie is scoped to the unique view origin and the target enforces the confirmed deadline.

### Plugin updates in a paired view

The target serves `GET /plugins/dsh-cross-device/view-context.json` inside the authenticated browser session. Starting in plugin 0.4.3, a mutually authenticated paired Mac view can receive a `plugin_update` snapshot. Its `current` field identifies the running target plugin. `latest` identifies the version in the last successfully checked official release manifest, or is null when the target cannot establish a release version. `available` indicates an installable newer version and `installed` reports a successful installation pending a DSH restart. Older targets may omit the snapshot.

Two target-relative POST routes accept same-origin JSON requests with the active lease cookie. `/plugins/dsh-cross-device/update/check` takes `{}` and returns the target snapshot. `/plugins/dsh-cross-device/update/install` takes a single `version` matching the advertised update. The target verifies the official package size and SHA-256 and installs it into its own DSH profile. A successful response contains `ok: true` and the installed version. Installation leaves the running DSH process available until the owner restarts it.

### Read-only presence and session catch-up

Both `GET /api/v1/web/relay/devices` and `GET /api/v1/sidebar` accept an optional `since` query. Each retains its original credential and device visibility rules. With `since=start` the server returns a full `devices` list, `mode:"snapshot"` and an opaque `cursor`. A recognized cursor returns `mode:"delta"`, `base`, the next `cursor`, updated device rows and ordered `members` with current presence. For the sidebar an updated row includes its complete session list. Remove devices absent from `members`. A Hub restart, unknown cursor or gap beyond the last 256 invalidations returns a new snapshot. Journals are bounded to 128 scopes. The plugin keeps a cursor per active credential and reads its initial snapshot after process restart. Legacy callers omitting `since` receive the original full response. No state feed accepts mutations. Steady Google presence heartbeats refresh the last-seen time without invalidating device details. Expiry is reflected in `members` on the next read. Session metadata sync acknowledges all accepted IDs and returns `changed` IDs and `empty_message_sessions` for accepted sessions with no stored messages. The latter allows the sender to recover a missing message prefix even if a previous acknowledgement was lost. Only changes invalidate the sidebar or emit session updates.

### Legacy account connection configuration

Authenticated `GET /api/v1/web/relay/devices?config=1` adds `connection_settings` to the same-account device list, including cursor responses. Its fields are `route` (`auto` or `hub`) and an integer `revision`, initially zero. The device rows contain names and enrolled public fingerprints. Each enrolled Mac retains its own private key and bearer credential.

`POST /api/v1/web/relay/settings` accepts those two fields and returns the saved settings. The Hub derives the account from the bearer’s verified Google binding. A change increments the revision. Repeating the current choice is idempotent. A stale revision with a different choice returns HTTP 409 (`settings_conflict`). Older clients use this setting. For a paired `/open?renew=1&routing=local` request, the viewer chooses the route locally. Preview requests also ignore the legacy setting. Neither operation changes the stored revision.

## Optional browser portal (additive)

- The configured HTTPS control host serves /remote. Its POST /remote/auth/start
  uses the existing Google OAuth callback with a separate one-use state and
  initiating-browser proof. Verification does not register a Web device or
  issue a persistent Web token. The portal session is an in-memory host-only
  cookie; it does not confer access to other Hub endpoints.
- The portal lists and opens only live same-subject devices whose current
  authenticated host registration opts in with the exact portal_access:true
  field. Omitted fields preserve the existing desktop behavior. Switching
  portal permission replaces the target generation, revoking active leases.
- Each view uses a fresh HTTPS hostname on the configured data domain. The
  browser exchanges a short-lived one-use fragment proof for a separate
  host-only cookie; the underlying Web relay’s grant and cookie stay on the
  Hub, which relays only to the TLS certificate pinned for the leased target.
  Targets receive normal synthetic loopback Host/Origin and native MUX frames.
  Sign-out, lease expiry, or target generation loss ends relay access.
  If the browser disconnects during entry before the view cookie is sent, the
  Hub cancels target activation and releases the lease. Open a new view to retry.

## Versioning

The string `bridge/1` is sent in `/healthz`, `/v1/meta`, register and sync.
A hub that does not understand a request's `protocol` answers
`400 protocol_mismatch` rather than guessing. Adding optional fields is not a
breaking change; removing or renaming one is.

### Paired plugin LAN port negotiation

A paired lease may carry the additive boolean `hub_only` in the viewer response and the target’s `paired_lease` frame. When true, the viewer uses only the encrypted Hub carrier and the target declines private LAN offers and direct carriers for that lease. An absent flag preserves negotiation with older Hubs.

On eligible leases the viewer can negotiate local endpoints through the encrypted probe, then use the same pinned TLS and lease admission as any other candidate.
