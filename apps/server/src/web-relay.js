import { binaryCarrier, receiveBinary } from './relay-mux.js';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { Duplex } from 'node:stream';
import { HttpError, randomId, readJson, sendJson } from './util.js';
import { bearerOf } from './web-api.js';
import { acceptHandshake, PING_INTERVAL_MS, PONG_TIMEOUT_MS, rejectUpgrade } from './ws.js';
import { MAX_CHUNK_BYTES, RateLimit, RelaySocket, RELAY_BYTE_BURST, RELAY_BYTES_PER_SECOND } from './web-relay-socket.js';

export const RELAY_PATH = '/api/v1/web/relay';
const MAX_LEASE_TTL = 30 * 60_000;
// Leave room for small clock differences at the target without exceeding its cap.
const DEFAULT_LEASE_TTL = MAX_LEASE_TTL - 60_000;
const PREVIEW_TTL_MS = 20_000;
const MAX_LEASES = 1024;
const HOST_LEASE_LIMIT = 16;
const VIEWER_LEASE_LIMIT = 8;
const HOST_STREAM_LIMIT = 32;
const LEASE_STREAM_LIMIT = 8;
const MAX_SOCKETS = 1024;
const MAX_UNAUTHENTICATED = 64;
const OPEN_WINDOW = 60_000;
const OPEN_LIMIT = 30;
const GLOBAL_OPEN_LIMIT = 512;
const PING_WINDOW_MS = 60_000;
const PING_TIMEOUT_MS = 2500;
const VIEWER_PING_LIMIT = 128;
const GLOBAL_PING_LIMIT = 2048;
const MAX_B64_CHUNK = 4 * Math.ceil(MAX_CHUNK_BYTES / 3);
const BASE64_CHUNK = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;

function after(ms, fn) {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return timer;
}

function hasKeys(value, ...keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validAuthority(value) {
  if (typeof value !== 'string') return false;
  const match = /^[a-f0-9]{32}\.dsh-relay\.localhost:([1-9][0-9]{0,4})$/.exec(value);
  return match !== null && match[0] === value && Number(match[1]) <= 65535 && Number(match[1]) !== 80;
}

function validGrantHash(value) {
  // A SHA-256 digest has 32 bytes, including the final canonical base64url character.
  return typeof value === 'string' && value.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

function newId() {
  return randomId('', 24);
}

function validId(value) {
  return typeof value === 'string' && value.length === 32 && /^[A-Za-z0-9_-]+$/.test(value);
}

function validateSubjectHash(subjectHash) {
  if (typeof subjectHash !== 'string' || subjectHash.length !== 64 || !/^[a-f0-9]+$/.test(subjectHash)) {
    throw new HttpError(400, 'invalid_subject_hash');
  }
}

function validateLeaseFields(deviceId, authority, grantHash) {
  if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 200) {
    throw new HttpError(400, 'invalid_device_id');
  }
  if (!validAuthority(authority)) throw new HttpError(400, 'invalid_authority');
  if (!validGrantHash(grantHash)) throw new HttpError(400, 'invalid_grant_hash');
}

// Adapt the existing relay messages to a local ciphertext-only Duplex. Neither
// this endpoint nor its virtual viewer identity can authenticate over public WS.
function createPortalViewer({ signal, resolve, reject, onMessage, onClose }) {
  let detached = false;
  let receivePending = false;
  let writeState = null;
  const frames = new RateLimit(512, 1024);
  const bytes = new RateLimit(RELAY_BYTE_BURST, RELAY_BYTES_PER_SECOND);
  const endpoint = {
    role: 'viewer',
    send(frame) {
      if (detached || transport.destroyed) return false;
      switch (frame.type) {
        case 'connected': resolve(transport); break;
        case 'data':
          if (transport.push(Buffer.from(frame.data, 'base64'))) send({ type: 'ack' });
          else receivePending = true;
          break;
        case 'ack': {
          const state = writeState;
          if (state.offset === state.bytes.length) {
            writeState = null;
            state.complete();
          } else sendChunk();
          break;
        }
        case 'end': transport.push(null); break;
        default: return false;
      }
      return !transport.destroyed;
    },
    close(code, reason) {
      // Both ends sent EOF. Leave already-buffered ciphertext readable.
      if (code === 1000) return detach();
      const status = { lease_not_found: 404, rate_limited: 429, join_timeout: 504 }[reason] ?? 502;
      transport.destroy(new HttpError(status, reason));
    },
  };

  function detach() {
    if (detached) return;
    detached = true;
    onClose(endpoint);
    endpoint.stream = null;
  }

  function send(frame) {
    if (detached || transport.destroyed) return;
    // Charge the encoded chunk and a small allowance for the framing envelope.
    if (!frames.take() || !bytes.take(32 + (frame.data?.length ?? 0))) {
      return endpoint.close(1008, 'rate_limited');
    }
    try {
      onMessage(endpoint, frame);
    } catch {
      endpoint.close(1011, 'relay_error');
    }
  }

  function sendChunk() {
    const state = writeState;
    const part = state.bytes.subarray(state.offset, state.offset + MAX_CHUNK_BYTES);
    state.offset += part.length;
    send({ type: 'data', data: part.toString('base64') });
  }

  const transport = new Duplex({
    signal, highWaterMark: 2 * MAX_CHUNK_BYTES, allowHalfOpen: true,
    read() {
      if (!receivePending) return;
      receivePending = false;
      send({ type: 'ack' });
    },
    write(chunk, _encoding, complete) {
      if (!chunk.length) return complete();
      writeState = { bytes: chunk, offset: 0, complete };
      sendChunk();
    },
    final(complete) {
      send({ type: 'end' });
      complete(transport.errored);
    },
    destroy(error, complete) {
      detach();
      const failure = error ?? new HttpError(502, 'relay_closed');
      reject(failure);
      const state = writeState;
      writeState = null;
      state?.complete(failure);
      complete(error);
    },
  });
  transport.on('error', () => {}); // Revocation may race the consumer attaching its listener.
  return endpoint;
}

// A virtual viewer for the already-authorized portal. The shared HTTP/2
// session inside pinned TLS owns the logical streams and their byte windows.
function binaryPortalViewer({ signal, resolve, reject, onMessage, onClose }) {
  const endpoint = {
    role: 'viewer', mux: true,
    send(frame) {
      if (raw.destroyed) return false;
      if (Buffer.isBuffer(frame)) receiveBinary(raw, frame);
      else if (frame.type === 'connected') resolve(raw);
      else return false;
      return !raw.destroyed;
    },
    close(_code, reason) { raw.destroy(new HttpError(502, reason)); },
  };
  const frames = new RateLimit(512, 1024);
  const bytes = new RateLimit(RELAY_BYTE_BURST, RELAY_BYTES_PER_SECOND);
  const raw = binaryCarrier(chunk => {
    if (!frames.take() || !bytes.take(chunk.length)) throw new HttpError(429, 'rate_limited');
    onMessage(endpoint, chunk);
  }, () => {
    signal?.removeEventListener('abort', abort);
    reject(raw.errored ?? new HttpError(502, 'relay_closed'));
    onClose(endpoint);
  });
  const abort = () => raw.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  return endpoint;
}

/** In-memory rendezvous: the relay never dials a target or handles plaintext application data. */
export class WebRelay {
  #portalViewers = new Set();

  constructor({ db, bodyLimit, logger, stateHistory, stcp, leaseTtlMs = DEFAULT_LEASE_TTL, authTimeoutMs = 5000, joinTimeoutMs = 10_000,
    ackTimeoutMs = 30_000, pingIntervalMs = PING_INTERVAL_MS, pongTimeoutMs = PONG_TIMEOUT_MS }) {
    this.db = db;
    this.stcp = stcp;
    this.logger = logger;
    this.stateHistory = stateHistory;
    this.bodyLimit = Math.min(2048, bodyLimit);
    this.leaseTtlMs = Math.min(leaseTtlMs, MAX_LEASE_TTL);
    this.authTimeoutMs = authTimeoutMs;
    this.joinTimeoutMs = joinTimeoutMs;
    this.ackTimeoutMs = ackTimeoutMs;
    this.pingIntervalMs = pingIntervalMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.sockets = new Set();
    this.unauthenticated = new Set();
    this.hosts = new Map();
    this.leases = new Map();
    this.pending = new Map();
    this.openAttempts = [];
    this.pingAttempts = [];
    this.closed = false;
  }

  #log(event, host, lease, reason) {
    try {
      this.logger?.info?.(JSON.stringify({ ts: new Date().toISOString(), component: 'hub', level: 'info', event,
        device_ref: createHash('sha256').update('bridge-device/1:' + host.identity.device_id).digest('hex').slice(0, 16),
        ...(lease && { connection_id: createHash('sha256').update('bridge-log/1:' + lease.id).digest('hex').slice(0, 24),
          elapsed_ms: Math.round(performance.now() - lease.started) }), ...(reason && { reason }),
        ...(lease?.preview && { preview: true }),
        ...((event === 'lease.close' || event === 'preview.close') && {
          viewer_to_host_bytes: lease.viewerToHostBytes, host_to_viewer_bytes: lease.hostToViewerBytes,
        }) }));
    } catch { /* Logging is best effort. */ }
  }

  #authorize(token) {
    const identity = typeof token === 'string' && token.length <= 256 && this.db.lookupRelayIdentity(token);
    if (!identity) throw new HttpError(401, 'unauthorized');
    if (!identity.subject_hash) throw new HttpError(403, 'google_binding_required');
    return identity;
  }

  #probeHost(viewer, deviceId) {
    if (viewer.device_id === deviceId || this.db.findGoogleSubject(deviceId) !== viewer.subject_hash) {
      throw new HttpError(404, 'device_not_found');
    }
    const peer = this.db.findPeer(viewer.device_id, deviceId);
    if (!peer) throw new HttpError(404, 'device_not_found');
    if (peer.status !== 'online') throw new HttpError(409, 'device_offline');
    const host = this.#activeHost(deviceId, viewer.subject_hash);
    if (!host) throw new HttpError(409, 'web_not_enabled');
    if (!host.conn.paired || !this.db.deviceKey(viewer.device_id) ||
        this.db.deviceKey(deviceId)?.fingerprint !== host.fingerprint) {
      throw new HttpError(409, 'paired_plugin_required');
    }
    return host;
  }

  // The viewer times the complete HTTP → target WS → HTTP round trip.
  // This never creates a lease, forwards a command or uses a browser grant.
  async #ping(viewer, token, target, res) {
    const host = this.#probeHost(viewer, target);
    const now = performance.now();
    this.pingAttempts = this.pingAttempts.filter(a => now - a.at <= PING_WINDOW_MS);
    const recent = this.pingAttempts.filter(a => a.viewer === viewer.device_id);
    if (host.ping || this.pingAttempts.length >= GLOBAL_PING_LIMIT || recent.length >= VIEWER_PING_LIMIT ||
        recent.some(a => a.target === target)) throw new HttpError(429, 'rate_limited');

    const nonce = randomBytes(16);
    if (res.destroyed) return;
    if (!host.conn.tryPing(nonce)) throw new HttpError(503, 'relay_unavailable');
    this.pingAttempts.push({ viewer: viewer.device_id, target, at: now });
    await new Promise((resolve, reject) => {
      function finish(error) {
        clearTimeout(timer);
        res.off('close', cancel);
        host.ping = null;
        if (error) reject(error);
        else resolve();
      }
      const cancel = () => finish();
      const timeout = () => finish(new HttpError(504, 'ping_timeout'));
      const timer = after(PING_TIMEOUT_MS, timeout);
      host.ping = { viewer: viewer.device_id, finish, pong(payload) {
        if (nonce.equals(payload)) {
          if (performance.now() - now >= PING_TIMEOUT_MS) timeout();
          else finish();
        }
      } };
      res.once('close', cancel);
    });
    if (res.destroyed) return;
    if (this.closed || this.#probeHost(this.#authorize(token), target) !== host) throw new HttpError(409, 'host_closed');
    return sendJson(res, 200, { ok: true });
  }

  async handleHttp(req, res, url) {
    const list = req.method === 'GET' && url.pathname === RELAY_PATH + '/devices';
    const ping = req.method === 'POST' && url.pathname === RELAY_PATH + '/ping';
    const preview = req.method === 'POST' && url.pathname === RELAY_PATH + '/preview';
    const open = req.method === 'POST' && url.pathname === RELAY_PATH + '/open';
    const renew = req.method === 'POST' && url.pathname === RELAY_PATH + '/renew';
    const close = req.method === 'POST' && url.pathname === RELAY_PATH + '/close';
    const enroll = req.method === 'POST' && url.pathname === RELAY_PATH + '/enroll';
    const revoke = req.method === 'POST' && url.pathname === RELAY_PATH + '/revoke';
    const settings = req.method === 'POST' && url.pathname === RELAY_PATH + '/settings';
    if (!settings && !list && !ping && !preview && !open && !renew && !close && !enroll && !revoke) throw new HttpError(404, 'not_found');
    if (url.searchParams.has('token') || url.searchParams.has('access_token')) throw new HttpError(401, 'unauthorized');
    if (this.closed) throw new HttpError(503, 'server_closed');
    const token = bearerOf(req);
    let identity = this.#authorize(token);
    if (list) {
      const devices = this.db.listGoogleDevices(identity.subject_hash, identity.device_id, true).map((row) => ({
        ...row, web_enabled: Boolean(this.#activeHost(row.device_id, identity.subject_hash)),
      }));
      return sendJson(res, 200, {
        ...(url.searchParams.has('since') && this.stateHistory ?
          this.stateHistory.read(identity.subject_hash, url.searchParams.get('since'), devices) : { devices }),
        ...(url.searchParams.get('config') === '1' && {
          ping: true, route_preview: true, connection_settings: this.db.connectionSettings(identity.subject_hash),
        }),
        control_ready: Boolean(this.#activeHost(identity.device_id, identity.subject_hash)),
      });
    }
    const body = await readJson(req, this.bodyLimit);
    if (this.closed) throw new HttpError(503, 'server_closed');
    identity = this.#authorize(token);
    const samples = url.searchParams.getAll('samples');
    const requestThree = samples.length === 1 && samples[0] === '3';
    if (ping || preview) {
      if (!hasKeys(body, 'device_id') || typeof body.device_id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(body.device_id)) {
        throw new HttpError(400, 'invalid_device_id');
      }
      if (ping) return this.#ping(identity, token, body.device_id, res);
      // Older paired hosts expect a valid authority and grant digest in the TLS
      // binding. No listener or browser grant exists for this random digest.
      const authority = randomBytes(16).toString('hex') + '.dsh-relay.localhost:' + randomInt(49152, 65536);
      const grantHash = randomBytes(32).toString('base64url');
      return sendJson(res, 200, this.#openLease(identity, body.device_id, authority, grantHash, {
        paired: true, preview: true, requestThree,
      }));
    }
    if (settings) {
      if (!hasKeys(body, 'route', 'revision') || !['auto', 'hub'].includes(body.route) ||
          !Number.isSafeInteger(body.revision) || body.revision < 0) throw new HttpError(400, 'invalid_settings');
      return sendJson(res, 200, this.db.saveConnectionSettings(identity.subject_hash, body.route, body.revision));
    }
    if (enroll) {
      if (!hasKeys(body, 'fingerprint') || typeof body.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(body.fingerprint)) throw new HttpError(400, 'invalid_fingerprint');
      if (this.db.enrollKey(identity.device_id, body.fingerprint)) {
        this.stateHistory?.touch(identity.subject_hash, identity.device_id);
        for (const host of this.hosts.values()) {
          if (host.conn.accountEvents && host.identity.subject_hash === identity.subject_hash && host.identity.device_id !== identity.device_id) {
            host.conn.send({ type: 'device_enrolled' });
          }
        }
      }
      return sendJson(res, 200, {
        enrolled: true, lease_renewal: true, paths: true, latency: true, rtt_samples: 3, stcp: this.stcp?.host(identity.device_id),
      });
    }
    if (revoke) {
      if (!hasKeys(body, 'device_id') || typeof body.device_id !== 'string' || body.device_id === identity.device_id) throw new HttpError(400, 'invalid_device_id');
      if (!this.db.revokeDevice(identity.subject_hash, body.device_id)) throw new HttpError(404, 'device_not_found');
      this.hosts.get(body.device_id)?.conn.close(1008, 'device_revoked');
      for (const host of this.hosts.values()) {
        if (host.ping?.viewer === body.device_id) host.ping.finish(new HttpError(401, 'unauthorized'));
      }
      for (const lease of this.leases.values()) {
        if (lease.viewer.device_id === body.device_id || lease.host.identity.device_id === body.device_id) this.#closeLease(lease, 'device_revoked');
      }
      this.stateHistory?.touch(identity.subject_hash, body.device_id);
      return sendJson(res, 200, { ok: true });
    }
    if (close) {
      if (!hasKeys(body, 'lease_id') || !validId(body.lease_id)) throw new HttpError(400, 'invalid_body');
      const lease = this.leases.get(body.lease_id);
      if (lease && !lease.viewer.portal && lease.viewer.device_id === identity.device_id &&
          lease.viewer.subject_hash === identity.subject_hash) {
        this.#closeLease(lease, 'viewer_closed');
      }
      return sendJson(res, 200, { closed: true });
    }
    if (renew) {
      if (!hasKeys(body, 'lease_id', 'expires_at') || !validId(body.lease_id) || !Number.isSafeInteger(body.expires_at)) {
        throw new HttpError(400, 'invalid_body');
      }
      const lease = this.leases.get(body.lease_id);
      if (!lease?.renewable || lease.viewer.device_id !== identity.device_id ||
          lease.viewer.subject_hash !== identity.subject_hash || !this.#liveLease(lease)) throw new HttpError(404, 'lease_not_found');
      const expires = await this.#renew(lease, body.expires_at);
      return sendJson(res, 200, { lease_id: lease.id, expires_at: expires });
    }
    const paired = body?.paired === true;
    if (!hasKeys(body, 'device_id', 'authority', 'grant_hash', ...(paired ? ['paired'] : []))) throw new HttpError(400, 'invalid_body');
    validateLeaseFields(body.device_id, body.authority, body.grant_hash);
    return sendJson(res, 200, await this.#openLease(identity, body.device_id, body.authority, body.grant_hash, {
      paired, requestProof: url.searchParams.get('route_proof') === '1', requestRenewal: url.searchParams.get('renew') === '1',
      localRouting: paired && url.searchParams.get('routing') === 'local', requestThree,
    }));
  }

  // Internal only: the portal authenticates the subject and owns the ephemeral
  // viewer ID. No Web device, bearer token, or WS auth mode is minted for it.
  portalDevices(subjectHash) {
    if (this.closed) throw new HttpError(503, 'server_closed');
    validateSubjectHash(subjectHash);
    return this.db.listGoogleDevices(subjectHash, '').filter((row) =>
      row.status === 'online' && this.#activeHost(row.device_id, subjectHash, true));
  }

  openPortalLease(options) {
    if (this.closed) throw new HttpError(503, 'server_closed');
    const { subjectHash, viewerId, deviceId, authority, grantHash } = options ?? {};
    validateSubjectHash(subjectHash);
    if (!validId(viewerId)) throw new HttpError(400, 'invalid_viewer_id');
    validateLeaseFields(deviceId, authority, grantHash);
    return this.#openLease({ device_id: viewerId, subject_hash: subjectHash, portal: true }, deviceId, authority, grantHash);
  }

  closePortalLease(viewerId, leaseId) {
    const lease = this.#portalLease(viewerId, leaseId);
    if (lease) this.#closeLease(lease, 'viewer_closed');
    return { closed: true };
  }

  async connectPortalStream(viewerId, leaseId, { signal, mux = false } = {}) {
    if (this.closed) throw new HttpError(503, 'server_closed');
    const lease = this.#portalLease(viewerId, leaseId);
    if (!lease || !this.#liveLease(lease)) throw new HttpError(404, 'lease_not_found');
    signal?.throwIfAborted();
    if (this.#atSocketCapacity()) throw new HttpError(429, 'rate_limited');
    return new Promise((resolve, reject) => {
      const createViewer = mux && lease.host.conn.mux ? binaryPortalViewer : createPortalViewer;
      const viewer = createViewer({
        signal, resolve, reject,
        onMessage: (endpoint, frame) => this.#streamMessage(endpoint, frame),
        onClose: (endpoint) => {
          this.#portalViewers.delete(endpoint);
          this.#socketClosed(endpoint);
        },
      });
      this.#portalViewers.add(viewer);
      this.#startStream(viewer, lease);
    });
  }

  #portalLease(viewerId, leaseId) {
    if (!validId(viewerId)) throw new HttpError(400, 'invalid_viewer_id');
    if (!validId(leaseId)) throw new HttpError(400, 'invalid_lease_id');
    const lease = this.leases.get(leaseId);
    if (lease?.viewer.portal && lease.viewer.device_id === viewerId) return lease;
    return null;
  }

  #atSocketCapacity() {
    return this.sockets.size + this.#portalViewers.size >= MAX_SOCKETS;
  }

  #reserveLease(viewer, host, preview) {
    const owned = new Set();
    for (const lease of this.leases.values()) {
      if (this.#liveLease(lease) && lease.viewer.portal === viewer.portal && lease.viewer.device_id === viewer.device_id) {
        owned.add(lease);
      }
    }
    const now = performance.now();
    const deviceId = host.identity.device_id;
    const viewerKey = (viewer.portal ? 'portal:' : 'desktop:') + viewer.device_id;
    // Separate rate budgets: a panel refresh must not spend the viewer's opens.
    this.openAttempts = this.openAttempts.filter(a => a.preview ? now - a.at <= OPEN_WINDOW : now - a.at < OPEN_WINDOW);
    const attempts = this.openAttempts.filter(a => a.preview === preview);
    const viewerOpens = attempts.filter(a => a.viewer === viewerKey);
    if (viewerOpens.length >= OPEN_LIMIT || attempts.length >= GLOBAL_OPEN_LIMIT ||
        (preview && viewerOpens.some(a => a.target === deviceId))) {
      throw new HttpError(429, 'rate_limited');
    }
    // Keep the existing concurrent lease caps. A real open can reclaim a
    // preview at capacity, but never revoke an established application lease.
    const reclaim = new Set();
    for (const [group, limit] of [[owned, VIEWER_LEASE_LIMIT], [host.leases, HOST_LEASE_LIMIT], [this.leases, MAX_LEASES]]) {
      if (group.size < limit) continue;
      const leases = [...group.values()];
      if (leases.some(lease => reclaim.has(lease))) continue;
      const spare = !preview && leases.find(lease => lease.preview);
      if (!spare) throw new HttpError(429, 'rate_limited');
      reclaim.add(spare);
    }
    for (const lease of reclaim) this.#closeLease(lease, 'preview_preempted');
    if (this.#activeHost(deviceId, viewer.subject_hash, viewer.portal) !== host) throw new HttpError(409, 'web_not_enabled');
    this.openAttempts.push({ viewer: viewerKey, target: deviceId, preview, at: now });
    return now;
  }

  #openLease(viewer, deviceId, authority, grantHash, {
    paired = false, requestProof = false, requestRenewal = false, localRouting = false, preview = false, requestThree = false,
  } = {}) {
    if (!preview && ((!viewer.portal && deviceId === viewer.device_id) || this.db.findGoogleSubject(deviceId) !== viewer.subject_hash)) {
      throw new HttpError(404, 'device_not_found');
    }
    const host = preview ? this.#probeHost(viewer, deviceId) : this.#activeHost(deviceId, viewer.subject_hash, viewer.portal);
    if (!host || (viewer.portal && !this.db.listGoogleDevices(viewer.subject_hash, '').some((row) =>
      row.device_id === deviceId && row.status === 'online'))) throw new HttpError(409, 'web_not_enabled');
    if (!viewer.portal && Boolean(host.conn.paired) !== paired) throw new HttpError(409, 'paired_plugin_required');
    if (preview && (!host.conn.paths || !host.conn.latency)) throw new HttpError(409, 'preview_unsupported');
    const now = this.#reserveLease(viewer, host, preview);
    const ttl = preview ? Math.min(PREVIEW_TTL_MS, this.leaseTtlMs) : this.leaseTtlMs;
    const lease = {
      id: newId(), host, viewer, authority, grantHash, preview, started: now,
      viewerToHostBytes: 0, hostToViewerBytes: 0,
      expiresAt: this.db.now() + ttl,
      deadline: now + ttl,
      streams: new Set(), starts: new RateLimit(16, 16), closed: false,
    };
    lease.timer = after(ttl, () => this.#closeLease(lease, 'lease_expired'));
    this.leases.set(lease.id, lease);
    host.leases.add(lease);
    this.#log(preview ? 'preview.open' : 'lease.open', host, lease);
    const proof = !preview && paired && requestProof && host.conn.routeProofs && new Promise(resolve => {
      const timer = after(1500, () => lease.finishProof(null));
      lease.finishProof = value => {
        clearTimeout(timer);
        lease.finishProof = null;
        resolve(value);
      };
    });
    const viewerKeyInfo = paired && this.db.deviceKey(viewer.device_id);
    const targetKey = paired && this.db.deviceKey(deviceId);
    const hubOnly = Boolean(!preview && !localRouting && viewerKeyInfo && targetKey &&
      this.db.connectionSettings(viewer.subject_hash).route === 'hub');
    lease.paths = Boolean(host.conn.paths && viewerKeyInfo && targetKey && !hubOnly);
    lease.latency = lease.paths && host.conn.latency;
    // Both ends must agree on the exact number of echoes before the TLS admission proof.
    // Omission preserves the original two-echo handshake with either legacy peer.
    const sampling = lease.latency && requestThree && host.conn.threeSamples ? { rtt_samples: 3 } : {};
    lease.renewable = Boolean(!preview && requestRenewal && paired && host.conn.leaseRenewal && viewerKeyInfo && targetKey);
    if (lease.renewable) lease.viewerFingerprint = viewerKeyInfo.fingerprint;
    if (paired && !host.conn.send({ type: 'paired_lease', ...(proof && { route_challenge: true }), lease_id: lease.id, viewer_id: viewer.device_id,
      ...(preview && { preview: true }),
      ...(lease.paths && { paths: true }),
      ...(lease.latency && { latency: true }), ...sampling,
      ...(lease.renewable && { renewable: true }),
      ...(viewerKeyInfo && targetKey && { viewer_fingerprint: viewerKeyInfo.fingerprint, hub_only: hubOnly }),
      authority, grant_hash: grantHash, expires_at: lease.expiresAt })) {
      this.#closeLease(lease, 'host_closed');
      throw new HttpError(503, 'host_closed');
    }
    const reply = { ...(paired && { paired: true }), lease_id: lease.id, fingerprint: host.fingerprint,
      expires_at: lease.expiresAt, ...(host.conn.mux && { mux: true }), ...sampling };
    if (preview) Object.assign(reply, { preview: true, authority, grant_hash: grantHash });
    if (lease.renewable) reply.renewable = true;
    if (viewerKeyInfo && targetKey) {
      reply.account_fingerprint = targetKey.fingerprint;
      reply.hub_only = hubOnly;
      if (lease.paths) reply.paths = true;
      if (lease.latency) reply.latency = true;
      if (host.conn.stcp && this.stcp && !hubOnly) reply.stcp = this.stcp.visitor(viewer.device_id, deviceId, lease.paths);
    }
    if (!proof) return reply;
    return proof.then(value => {
      if (lease.closed) throw new HttpError(409, 'host_closed');
      if (value) reply.endpoint_proof = value;
      return reply;
    });
  }

  async #renew(lease, previous) {
    const authorized = () => this.#liveLease(lease) &&
      [lease.viewer, lease.host.identity].every(device => this.db.findGoogleSubject(device.device_id) === lease.viewer.subject_hash) &&
      this.db.deviceKey(lease.viewer.device_id)?.fingerprint === lease.viewerFingerprint &&
      this.db.deviceKey(lease.host.identity.device_id)?.fingerprint === lease.host.fingerprint;
    if (!authorized()) throw new HttpError(403, 'device_not_paired');
    // An HTTP response can be lost after both peers have committed the extension.
    if (previous === lease.previousExpiry) return lease.expiresAt;
    if (previous !== lease.expiresAt) throw new HttpError(409, 'lease_changed');
    if (lease.renewal) return lease.renewal.promise;
    const now = this.db.now();
    if (lease.expiresAt - now > this.leaseTtlMs / 2) throw new HttpError(429, 'renew_too_early');
    const expires = now + this.leaseTtlMs;
    const deadline = performance.now() + this.leaseTtlMs;
    const { promise, resolve } = Promise.withResolvers();
    const timeout = after(5000, () => finish(false, 'renew_timeout'));
    const finish = (accepted, error = 'lease_renewal_denied') => {
      clearTimeout(timeout);
      lease.renewal = null;
      if (accepted && authorized()) {
        clearTimeout(lease.timer);
        lease.previousExpiry = previous;
        lease.expiresAt = expires;
        lease.deadline = deadline;
        lease.timer = after(Math.max(0, deadline - performance.now()), () => this.#closeLease(lease, 'lease_expired'));
        this.#log('lease.renew', lease.host, lease);
        resolve(null);
      } else resolve(error);
    };
    // Concurrent callers share one host decision. Only its control connection can ACK.
    const result = promise.then(error => {
      if (error) throw new HttpError(error === 'renew_timeout' ? 503 : 409, error);
      return expires;
    });
    lease.renewal = { expires, finish, promise: result };
    if (!lease.host.conn.send({ type: 'paired_renew', lease_id: lease.id, expires_at: expires })) finish(false);
    return result;
  }

  handleUpgrade(req, socket, head) {
    // Match the raw request target, not a URL that can normalize slashes/dot segments.
    if (req.url?.split('?', 1)[0] !== RELAY_PATH) return false;
    if (req.url !== RELAY_PATH) {
      rejectUpgrade(socket, 400, 'invalid_request');
      return true;
    }
    if (req.headers.origin !== undefined) {
      rejectUpgrade(socket, 403, 'origin_forbidden');
      return true;
    }
    if (this.closed) {
      rejectUpgrade(socket, 503, 'server_closed');
      return true;
    }
    if (this.#atSocketCapacity() || this.unauthenticated.size >= MAX_UNAUTHENTICATED) {
      rejectUpgrade(socket, 429, 'rate_limited');
      return true;
    }
    if (!acceptHandshake(req, socket, { strictKey: true })) return true;
    const conn = new RelaySocket(socket, {
      onMessage: (c, m) => this.#message(c, m),
      onPong: (c, payload) => c.host?.ping?.pong(payload),
      onClose: (c) => this.#socketClosed(c),
      onDispose: (c) => this.#socketDisposed(c),
    });
    this.sockets.add(conn);
    this.unauthenticated.add(conn);
    conn.authDeadline = performance.now() + this.authTimeoutMs;
    conn.authTimer = after(this.authTimeoutMs, () => conn.close(1008, 'auth_timeout'));
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => this.#heartbeat(), this.pingIntervalMs);
      this.pingTimer.unref();
    }
    if (head?.length) conn.feedData(head);
    return true;
  }

  #message(conn, message) {
    if (conn.role !== 'auth') {
      if (conn.role === 'host') {
        if (conn.leaseRenewal && message?.type === 'paired_renew_ack' && hasKeys(message, 'type', 'lease_id', 'expires_at', 'accepted') &&
            validId(message.lease_id) && Number.isSafeInteger(message.expires_at) && typeof message.accepted === 'boolean') {
          const lease = this.leases.get(message.lease_id);
          if (lease?.host === conn.host && lease.renewal?.expires === message.expires_at) lease.renewal.finish(message.accepted);
          return;
        }
        if (!conn.routeProofs || message?.type !== 'endpoint_proof' ||
            !hasKeys(message, 'type', 'lease_id', 'proof') || !validId(message.lease_id)) return conn.close(1008, 'invalid_message');
        const lease = this.leases.get(message.lease_id);
        if (lease?.host !== conn.host || !lease.finishProof) return;
        const p = message.proof;
        if (!hasKeys(p, 'cert', 'signature', 'endpoint', 'revision') || !Number.isSafeInteger(p.revision) || p.revision < 0 || typeof p.cert !== 'string' || p.cert.length > 1600 ||
            typeof p.signature !== 'string' || p.signature.length > 512 || typeof p.endpoint !== 'string' ||
            p.endpoint.length > 260) return conn.close(1008, 'invalid_message');
        lease.finishProof(p);
        return;
      }
      return this.#streamMessage(conn, message);
    }
    if (performance.now() >= conn.authDeadline) return conn.close(1008, 'auth_timeout');
    const fields = { host: 'fingerprint', viewer: 'lease_id', join: 'connection_id' };
    const mode = message?.type;
    const portalAccess = mode === 'host' && message.portal_access === true;
    const mux = message?.mux === true;
    const paired = mode === 'host' && mux && message.paired === true;
    conn.accountEvents = paired && message.account_events === true;
    conn.stcp = paired && message.stcp === true;
    conn.paths = paired && message.paths === true;
    conn.latency = conn.paths && message.latency === true;
    conn.threeSamples = conn.latency && message.rtt_samples === 3;
    conn.probe = mode === 'viewer' && mux && message.probe === true;
    conn.leaseRenewal = paired && message.lease_renewal === true;
    const routeProofs = paired && message.route_proofs === true;
    if (typeof mode !== 'string' || !Object.hasOwn(fields, mode) || !hasKeys(message, 'type', 'token', fields[mode],
      ...(portalAccess ? ['portal_access'] : []), ...(mux ? ['mux'] : []), ...(paired ? ['paired'] : []), ...(routeProofs ? ['route_proofs'] : []), ...(conn.stcp ? ['stcp'] : []),
      ...(conn.accountEvents ? ['account_events'] : []), ...(conn.leaseRenewal ? ['lease_renewal'] : []),
      ...(conn.paths ? ['paths'] : []), ...(conn.latency ? ['latency'] : []),
      ...(conn.threeSamples ? ['rtt_samples'] : []), ...(conn.probe ? ['probe'] : []))) {
      return conn.close(1008, 'invalid_auth');
    }
    conn.mux = mux;
    conn.paired = paired;
    conn.routeProofs = routeProofs;
    let identity;
    try {
      identity = this.#authorize(message.token);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return conn.close(1008, error.code);
    }
    clearTimeout(conn.authTimer);
    this.unauthenticated.delete(conn);
    conn.role = mode;
    if (mode === 'host') return this.#registerHost(conn, identity, message.fingerprint, portalAccess);
    if (mode === 'viewer') return this.#startViewer(conn, identity, message.lease_id);
    return this.#join(conn, identity, message.connection_id);
  }

  #registerHost(conn, identity, fingerprint, portalAccess) {
    if (typeof fingerprint !== 'string' || fingerprint.length !== 64 || !/^[0-9a-f]+$/.test(fingerprint)) {
      return conn.close(1008, 'invalid_fingerprint');
    }
    const saved = this.db.deviceKey(identity.device_id);
    if (saved && saved.fingerprint !== fingerprint) return conn.close(1008, 'peer_key_changed');
    // The object itself is the control generation; replacements revoke rather than migrate leases.
    this.hosts.get(identity.device_id)?.conn.close(1001, 'host_replaced');
    const host = {
      conn, identity, fingerprint, portalAccess, leases: new Set(), streams: 0, starts: new RateLimit(64, 64),
    };
    conn.host = host;
    this.hosts.set(identity.device_id, host);
    this.#log('host.registered', host);
    this.stateHistory?.touch(identity.subject_hash, identity.device_id);
    if (!conn.send({ type: 'ready' })) conn.close(1008, 'backpressure');
  }

  #activeHost(deviceId, subjectHash, requirePortal = false) {
    const host = this.hosts.get(deviceId);
    if (!host || host.conn.closed || host.identity.subject_hash !== subjectHash ||
        (requirePortal && !host.portalAccess)) return null;
    if (performance.now() - host.conn.lastPongAt >= this.pongTimeoutMs) {
      host.conn.close(1001, 'pong_timeout');
      return null;
    }
    return host;
  }

  #liveLease(lease) {
    if (lease.closed) return false;
    if (performance.now() >= lease.deadline || this.db.now() >= lease.expiresAt) {
      this.#closeLease(lease, 'lease_expired');
      return false;
    }
    const { identity } = lease.host;
    if (this.#activeHost(identity.device_id, identity.subject_hash, lease.viewer.portal) !== lease.host) {
      this.#closeLease(lease, 'host_closed');
      return false;
    }
    if (lease.preview && this.db.findPeer(lease.viewer.device_id, identity.device_id)?.status !== 'online') {
      this.#closeLease(lease, 'peer_unavailable');
      return false;
    }
    if (lease.viewer.portal && this.db.findGoogleSubject(identity.device_id) !== lease.viewer.subject_hash) {
      lease.host.conn.close(1008, 'google_binding_required');
      return false;
    }
    return true;
  }

  #startViewer(conn, viewer, id) {
    const lease = validId(id) && this.leases.get(id);
    if (!lease || lease.viewer.portal || viewer.device_id !== lease.viewer.device_id ||
        viewer.subject_hash !== lease.viewer.subject_hash || !this.#liveLease(lease)) {
      return conn.close(1008, 'lease_not_found');
    }
    const host = lease.host;
    if (this.db.findGoogleSubject(host.identity.device_id) !== viewer.subject_hash) {
      host.conn.close(1008, 'google_binding_required');
      return conn.close(1008, 'lease_not_found');
    }
    return this.#startStream(conn, lease);
  }

  #startStream(conn, lease) {
    const host = lease.host;
    if (lease.preview && !conn.mux) return conn.close(1008, 'mux_required');
    if (conn.mux) {
      // A switched-away carrier can still be draining a long-lived WebSocket.
      // Count pending joins as well as connected streams against each limit.
      const limit = !lease.preview && !conn.probe && lease.latency ? 2 : 1;
      const matching = [...lease.streams].filter(({ viewer }) =>
        viewer.mux && Boolean(viewer.probe) === Boolean(conn.probe));
      if (!host.conn.mux || (conn.probe && !lease.paths) || matching.length >= limit) {
        return conn.close(1008, 'mux_unavailable');
      }
    }
    if (lease.streams.size >= LEASE_STREAM_LIMIT || host.streams >= HOST_STREAM_LIMIT ||
        !lease.starts.take() || !host.starts.take()) return conn.close(1008, 'rate_limited');
    const stream = {
      id: newId(), lease, viewer: conn, join: null, closed: false,
      deadline: performance.now() + this.joinTimeoutMs,
    };
    stream.joinTimer = after(this.joinTimeoutMs, () => this.#closeStream(stream, 1008, 'join_timeout'));
    conn.stream = stream;
    lease.streams.add(stream);
    host.streams += 1;
    this.pending.set(stream.id, stream);
    this.#log('hub.carrier_requested', host, lease);
    if (!host.conn.send({ type: 'incoming', ...(host.conn.paired && lease.viewer.portal && { portal: true }), connection_id: stream.id, lease_id: lease.id,
      ...(conn.probe && { probe: true }),
      authority: lease.authority, ...(conn.mux && { mux: true }), grant_hash: lease.grantHash, expires_at: lease.expiresAt })) {
      host.conn.close(1008, 'backpressure');
    }
  }

  #join(conn, identity, id) {
    const stream = validId(id) && this.pending.get(id);
    if (!stream || Boolean(conn.mux) !== Boolean(stream.viewer.mux) || identity.device_id !== stream.lease.host.identity.device_id ||
        identity.subject_hash !== stream.lease.host.identity.subject_hash) return conn.close(1008, 'connection_not_found');
    if (performance.now() >= stream.deadline) this.#closeStream(stream, 1008, 'join_timeout');
    if (stream.closed || !this.#liveLease(stream.lease)) return conn.close(1008, 'connection_not_found');
    // A portal viewer is vouched for by the owner of its internal lease; it
    // has no vault row. The joining host and its control generation are still checked.
    if (!stream.lease.viewer.portal && this.db.findGoogleSubject(stream.lease.viewer.device_id) !== identity.subject_hash) {
      this.#closeLease(stream.lease, 'google_binding_required');
      return conn.close(1008, 'connection_not_found');
    }
    this.pending.delete(stream.id); // Consume before either endpoint can send frames.
    clearTimeout(stream.joinTimer);
    stream.join = conn;
    conn.stream = stream;
    if (!conn.send({ type: 'connected' }) || !stream.viewer.send({ type: 'connected' })) {
      this.#closeStream(stream, 1008, 'backpressure');
    }
  }

  #streamMessage(conn, message) {
    const stream = conn.stream;
    if (!stream?.join || stream.closed) return conn.close(1008, 'stream_not_connected');
    if (!this.#liveLease(stream.lease)) return;
    const peer = conn.role === 'viewer' ? stream.join : stream.viewer;
    const fail = (reason, code = 1008) => this.#closeStream(stream, code, reason);
    // Count ciphertext once across all carriers, excluding WebSocket and relay framing.
    const forwardData = (frame, bytes) => {
      if (!peer.send(frame)) return fail('backpressure');
      if (conn.role === 'viewer') stream.lease.viewerToHostBytes += bytes;
      else stream.lease.hostToViewerBytes += bytes;
    };
    if (conn.mux) {
      if (!Buffer.isBuffer(message) || !message.length) return fail('binary_required');
      return forwardData(message, message.length);
    }
    if ((conn.ackTimer && performance.now() >= conn.ackDeadline) ||
        (peer.ackTimer && performance.now() >= peer.ackDeadline)) return fail('ack_timeout');
    if (message?.type === 'data' && hasKeys(message, 'type', 'data')) {
      if (conn.ended) return fail('stream_ended');
      if (conn.ackTimer) return fail('backpressure');
      const data = message.data;
      if (typeof data !== 'string' || !data.length || data.length % 4 !== 0) return fail('invalid_data', 1007);
      const bytes = data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
      if (data.length > MAX_B64_CHUNK || bytes > MAX_CHUNK_BYTES) return fail('chunk_too_large', 1009);
      if (/\s/.test(data) || !BASE64_CHUNK.test(data)) return fail('invalid_data', 1007);
      conn.ackDeadline = performance.now() + this.ackTimeoutMs;
      conn.ackTimer = after(this.ackTimeoutMs, () => fail('ack_timeout'));
      return forwardData({ type: 'data', data }, bytes);
    }
    if (message?.type === 'ack' && hasKeys(message, 'type')) {
      if (!peer.ackTimer) return fail('unexpected_ack');
      clearTimeout(peer.ackTimer);
      peer.ackTimer = null;
      if (!peer.send({ type: 'ack' })) return fail('backpressure');
      return;
    }
    if (message?.type === 'end' && hasKeys(message, 'type')) {
      if (conn.ended) return fail('stream_ended');
      if (conn.ackTimer) return fail('backpressure');
      conn.ended = true;
      if (!peer.send({ type: 'end' })) return fail('backpressure');
      if (peer.ended) this.#closeStream(stream, 1000, '');
      return;
    }
    return fail('invalid_message');
  }

  #closeStream(stream, code, reason) {
    if (stream.closed) return;
    stream.closed = true;
    clearTimeout(stream.joinTimer);
    this.pending.delete(stream.id);
    stream.lease.streams.delete(stream);
    stream.lease.host.streams -= 1;
    for (const conn of [stream.viewer, stream.join]) {
      if (!conn) continue;
      clearTimeout(conn.ackTimer);
      conn.close(code, reason);
    }
  }

  #closeLease(lease, reason) {
    if (lease.closed) return;
    lease.closed = true;
    lease.renewal?.finish(false);
    lease.finishProof?.(null);
    this.#log(lease.preview ? 'preview.close' : 'lease.close', lease.host, lease, reason);
    if (lease.host.conn.paired && !lease.viewer.portal && !lease.host.conn.closed) {
      if (!lease.host.conn.send({ type: 'paired_close', lease_id: lease.id })) lease.host.conn.close(1008, 'backpressure');
    }
    clearTimeout(lease.timer);
    this.leases.delete(lease.id);
    lease.host.leases.delete(lease);
    for (const stream of lease.streams) this.#closeStream(stream, 1001, reason);
  }

  #socketClosed(conn) {
    clearTimeout(conn.authTimer);
    this.unauthenticated.delete(conn);
    if (conn.host) {
      const { host } = conn;
      host.ping?.finish(new HttpError(409, 'host_closed'));
      this.#log('host.disconnected', host);
      this.stateHistory?.touch(host.identity.subject_hash, host.identity.device_id);
      if (this.hosts.get(host.identity.device_id) === host) this.hosts.delete(host.identity.device_id);
      for (const lease of host.leases) this.#closeLease(lease, 'host_closed');
    }
    if (conn.stream) this.#closeStream(conn.stream, 1001, 'peer_closed');
  }

  #socketDisposed(conn) {
    this.sockets.delete(conn);
    if (!this.sockets.size) this.#stopHeartbeat();
  }

  #heartbeat() {
    const now = performance.now();
    for (const conn of this.sockets) {
      if (conn.closed || conn.role === 'auth') continue;
      if (now - conn.lastPongAt >= this.pongTimeoutMs) conn.close(1001, 'pong_timeout');
      else if (conn.host && this.db.findGoogleSubject(conn.host.identity.device_id) !== conn.host.identity.subject_hash) {
        conn.close(1008, 'google_binding_required');
      } else conn.ping();
    }
    for (const lease of this.leases.values()) {
      if (this.#liveLease(lease) && !lease.viewer.portal &&
          this.db.findGoogleSubject(lease.viewer.device_id) !== lease.viewer.subject_hash) {
        this.#closeLease(lease, 'google_binding_required');
      }
    }
  }

  #stopHeartbeat() {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.#stopHeartbeat();
    for (const conn of this.sockets) conn.terminate();
    this.openAttempts = [];
    this.pingAttempts = [];
  }
}
