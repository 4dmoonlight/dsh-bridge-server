import { HttpError, sha256 } from './util.js';

const HOUR = 3_600_000;
const RETENTION_HOURS = 7 * 24;
const routes = new Set(['vpn', 'lan', 'ipv6', 'tailcat', 'xtcp', 'webrtc', 'iroh', 'frp', 'hub']);
const events = new Set([
  'host.ready', 'host.retry', 'frp.host_retry', 'frp.listener_failed', 'paths.failed', 'paths.ready',
  'route.start', 'route.measured', 'route.selected', 'route.traffic', 'route.closed', 'route.failed', 'route.fallback', 'route.skipped',
  'carrier.accept', 'carrier.rejected', 'view.lease_received', 'view.opened', 'view.failed',
  'view.renewed', 'view.renew_failed', 'presence.failed', 'presence.recovered',
  'device.enrolled', 'device.revoked', 'pair.enrolled', 'state.snapshot', 'state.resync', 'state.catchup',
]);
const reasons = new Set([
  'timeout', 'refused', 'dns', 'unreachable', 'authentication', 'unavailable', 'cooldown', 'frp_slow', 'closed',
  'helper_missing', 'no_address', 'negotiation', 'unsupported', 'vpn_route_policy', 'vpn_interface_unavailable',
  'vpn_profile_setup', 'vpn_unavailable',
]);
const validId = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const bytes = value => count(value) && value <= 2 ** 40;
const rtt = value => count(value) && value <= 60_000;
const fields = {
  id: validId, connection_id: validId, event: value => events.has(value),
  ts: value => typeof value === 'string' && value.length === 24 &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
  component: value => value === 'plugin', level: value => value === 'info' || value === 'warn',
  route: value => routes.has(value), reason: value => reasons.has(value),
  http_status: value => Number.isInteger(value) && value >= 100 && value <= 599,
  feed: value => value === 'presence' || value === 'sidebar',
  path_kind: value => value === 'direct' || value === 'relay' || value === 'unknown',
  rtt_ms: rtt, rtt_spread_ms: rtt, rtt_samples: value => value === 2 || value === 3,
  upload_bytes: bytes, download_bytes: bytes,
  elapsed_ms: count, retry_ms: count, cursor_seq: count, changed_rows: count, consecutive_failures: count,
};

function validateBatch(body) {
  if (Object.keys(body).some(key => key !== 'events' && key !== 'version') ||
      (body.version !== undefined && (typeof body.version !== 'string' || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(body.version))) ||
      !Array.isArray(body.events) || body.events.length < 1 || body.events.length > 16) {
    throw new HttpError(400, 'invalid_diagnostics');
  }
  for (const row of body.events) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !row.id || !row.ts || !row.event ||
        Object.entries(row).some(([key, value]) => !Object.hasOwn(fields, key) || !fields[key](value))) {
      throw new HttpError(400, 'invalid_diagnostics');
    }
    if (row.event !== 'route.measured' && (row.rtt_samples !== undefined || row.rtt_spread_ms !== undefined ||
        (row.path_kind !== undefined && row.event !== 'route.selected'))) {
      throw new HttpError(400, 'invalid_diagnostics');
    }
    const { upload_bytes: up, download_bytes: down } = row;
    if (row.event === 'route.traffic') {
      if (!row.route || !row.connection_id || up === undefined || down === undefined || up + down === 0) {
        throw new HttpError(400, 'invalid_diagnostics');
      }
    } else if (up !== undefined || down !== undefined) {
      throw new HttpError(400, 'invalid_diagnostics');
    }
  }
}

export class WebDiagnostics {
  constructor(db, logger) {
    this.db = db;
    this.logger = logger;
    const sql = db.database;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS web_diagnostics (
        device_id TEXT NOT NULL REFERENCES web_devices(device_id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY(device_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_diagnostics_time ON web_diagnostics(received_at);
      CREATE INDEX IF NOT EXISTS idx_diagnostics_device ON web_diagnostics(device_id, received_at);
    `);
    this.add = sql.prepare('INSERT INTO web_diagnostics VALUES (?, ?, ?, ?) ON CONFLICT(device_id, event_id) DO NOTHING');
    this.purge = sql.prepare('DELETE FROM web_diagnostics WHERE received_at < ?');
    this.recentCount = sql.prepare('SELECT COUNT(*) AS count FROM web_diagnostics WHERE device_id = ? AND received_at > ?');
    this.trim = sql.prepare(`
      DELETE FROM web_diagnostics WHERE rowid IN (
        SELECT rowid FROM web_diagnostics WHERE device_id = ?
        ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET 10000
      )
    `);
    this.purge.run(db.now() - RETENTION_HOURS * HOUR);
  }

  report(deviceId, body) {
    validateBatch(body);
    const now = this.db.now();
    const received = new Date(now).toISOString();
    const deviceRef = sha256('bridge-device/1:' + deviceId).slice(0, 16);
    const inserted = [];
    const sql = this.db.database;
    sql.exec('BEGIN IMMEDIATE');
    try {
      this.purge.run(now - RETENTION_HOURS * HOUR);
      for (const row of body.events) {
        const payload = JSON.stringify({ ...row, component: 'plugin', version: body.version,
          device_ref: deviceRef, received_at: received });
        if (this.add.run(deviceId, row.id, now, payload).changes) inserted.push(payload);
      }
      if (inserted.length) {
        if (this.recentCount.get(deviceId, now - 60_000).count > 240) throw new HttpError(429, 'rate_limited');
        this.trim.run(deviceId);
      }
      sql.exec('COMMIT');
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
    for (const line of inserted) {
      try { this.logger?.info?.(line); } catch { /* The SQLite write is already durable. */ }
    }
    return { ok: true, inserted: inserted.length };
  }

  read(subject, query) {
    const hours = query.get('hours') ?? '24';
    if (!/^[1-9]\d{0,2}$/.test(hours) || Number(hours) > RETENTION_HOURS) throw new HttpError(400, 'invalid_hours');
    const since = this.db.now() - Number(hours) * HOUR;
    const args = [subject, since];
    let where = `FROM web_diagnostics WHERE device_id IN
      (SELECT device_id FROM web_google_bindings WHERE subject_hash = ?) AND received_at >= ?`;
    for (const key of query.keys()) {
      if (!['hours', 'device_id', 'connection_id', 'route'].includes(key) || query.getAll(key).length !== 1) {
        throw new HttpError(400, 'invalid_filter');
      }
    }
    for (const [key, valid] of Object.entries({
      device_id: value => /^[a-zA-Z0-9_-]{1,200}$/.test(value), connection_id: validId, route: value => routes.has(value),
    })) {
      if (!query.has(key)) continue;
      const value = query.get(key);
      if (!valid(value)) throw new HttpError(400, 'invalid_filter');
      where += key === 'device_id' ? ' AND device_id = ?' : ` AND json_extract(payload, '$.${key}') = ?`;
      args.push(value);
    }
    const sql = this.db.database;
    const summary = sql.prepare(`
      SELECT json_extract(payload, '$.route') AS route, json_extract(payload, '$.event') AS event,
        json_extract(payload, '$.reason') AS reason, COUNT(*) AS count,
        ROUND(AVG(json_extract(payload, '$.elapsed_ms'))) AS avg_elapsed_ms
      ${where} GROUP BY route, event, reason ORDER BY count DESC
    `).all(...args);
    // TOTAL handles empty sets and cannot overflow SQLite's integer accumulator.
    // Saturate each direction at the largest exact integer the JSON client accepts.
    const traffic = sql.prepare(`
      SELECT MIN(TOTAL(json_extract(payload, '$.upload_bytes')), ${Number.MAX_SAFE_INTEGER}) AS upload_bytes,
        MIN(TOTAL(json_extract(payload, '$.download_bytes')), ${Number.MAX_SAFE_INTEGER}) AS download_bytes
      ${where} AND json_extract(payload, '$.event') = 'route.traffic'
    `).get(...args);
    const recent = sql.prepare(`SELECT payload ${where} ORDER BY received_at DESC, rowid DESC LIMIT 100`).all(...args);
    return { since: new Date(since).toISOString(), summary, traffic, recent: recent.map(row => JSON.parse(row.payload)) };
  }
}
