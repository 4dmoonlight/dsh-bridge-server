import { isDeepStrictEqual } from 'node:util';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HttpError, isIsoDate, nowIso, randomId, sha256 } from './util.js';
import { normalizeSession, summaryOf } from './model.js';

const EMPTY = () => ({ version: 1, createdAt: nowIso(), devices: {}, sessions: {}, revision: 0 });

function sessionOrder(a, b) {
  const byTime = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (byTime || a.id === b.id) return byTime;
  // Unicode strings can collate equally while remaining distinct session IDs.
  return a.id.localeCompare(b.id) || (a.id < b.id ? -1 : 1);
}

function readListCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor.startsWith('page.')) {
    const revision = Number.parseInt(cursor, 10);
    return { since: Number.isFinite(revision) ? Math.max(0, Math.min(revision, Number.MAX_SAFE_INTEGER)) : 0 };
  }
  let fields;
  try {
    fields = JSON.parse(Buffer.from(cursor.slice(5), 'base64url').toString('utf8'));
  } catch { /* Invalid page token. */ }
  if (!Array.isArray(fields) || fields.length !== 3) throw new HttpError(400, 'invalid_cursor');
  const [since, updatedAt, id] = fields;
  if (!Number.isSafeInteger(since) || since < 0 || !isIsoDate(updatedAt) ||
      typeof id !== 'string' || !id.length || id.length > 200) {
    throw new HttpError(400, 'invalid_cursor');
  }
  return { since, after: { updatedAt, id } };
}

/**
 * Single-process, file-backed store.
 *
 * Durability contract: the JSON file is replaced atomically (tmp + rename) after
 * every mutation, so a crash cannot leave a half-written file. Concurrency is
 * handled by serializing mutations through one promise chain; read paths read
 * the in-memory copy. Multi-process deployments are explicitly unsupported —
 * use one hub process per data directory.
 */
export class Store {
  /** @param {{dataDir: string, fileName?: string}} options */
  constructor(options) {
    this.dataDir = options.dataDir;
    this.file = join(options.dataDir, options.fileName ?? 'hub-store.json');
    this.state = EMPTY();
    this._queue = Promise.resolve();
    this.epoch = randomId('');
  }

  async load() {
    await mkdir(dirname(this.file), { recursive: true });
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.sessions) throw new Error('bad shape');
      this.state = { ...EMPTY(), ...parsed };
    } catch (error) {
      if (error && /** @type {any} */ (error).code !== 'ENOENT') throw error;
      this.state = EMPTY();
      await this.#flush(this.state);
    }
    return this;
  }

  get revision() {
    return this.state.revision;
  }

  checkpoint(deviceId, state = this.state) {
    return this.epoch + '.' + (state.devices[deviceId]?.sessionRevision ?? 0);
  }

  #markSessions(state, deviceId) {
    const device = state.devices[deviceId];
    if (device) state.devices[deviceId] = { ...device, sessionRevision: state.revision };
  }

  #mutate(fn, needsWrite = () => true) {
    const run = this._queue.then(async () => {
      // Mutations replace or delete complete records. Copy the indexes, sharing
      // unchanged records and their message arrays with the committed snapshot.
      const next = { ...this.state, devices: { ...this.state.devices }, sessions: { ...this.state.sessions } };
      const result = fn(next);
      if (!needsWrite(result)) return result;
      await this.#flush(next);
      this.state = next;
      return result;
    });
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #flush(state) {
    const tmp = this.file + '.tmp';
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  /** @param {{name: string, platform?: string, hostname?: string, capabilities?: Record<string, unknown>}} input */
  registerDevice(input) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new HttpError(422, 'device_name_required');
    return this.#mutate((state) => {
      const existing = Object.values(state.devices).find((d) => d.name === name && !d.revokedAt);
      const secret = randomId('dsec_', 24);
      const deviceId = existing?.id ?? randomId('dev_', 9);
      const token = `${deviceId}.${secret}`;
      const record = {
        id: deviceId,
        name,
        platform: input.platform ?? 'unknown',
        hostname: input.hostname ?? null,
        capabilities: input.capabilities ?? {},
        createdAt: existing?.createdAt ?? nowIso(),
        lastSeenAt: nowIso(),
        tokenHash: sha256(token),
        revokedAt: null,
      };
      state.devices[deviceId] = record;
      return { device: publicDevice(record), token, rotated: Boolean(existing) };
    });
  }

  /** @param {string} token */
  findDeviceByToken(token) {
    const [deviceId] = String(token).split('.');
    const device = this.state.devices[deviceId];
    if (!device || device.revokedAt) return null;
    if (device.tokenHash !== sha256(token)) return null;
    return device;
  }

  touchDevice(deviceId) {
    const device = this.state.devices[deviceId];
    if (!device) return;
    device.lastSeenAt = nowIso();
    // Not flushed on every heartbeat on purpose: lastSeenAt is advisory.
  }

  listDevices() {
    return Object.values(this.state.devices).map(publicDevice);
  }

  /** @param {{deviceId: string, sessions: unknown[], deleted?: string[], full?: boolean}} payload */
  syncSessions(payload) {
    const deletedIds = Array.isArray(payload.deleted) ? payload.deleted.filter((x) => typeof x === 'string') : [];
    const incoming = Array.isArray(payload.sessions) ? payload.sessions : [];
    return this.#mutate((state) => {
      const baseCheckpoint = this.checkpoint(payload.deviceId, state);
      const accepted = [];
      const changed = [];
      const skipped = [];
      const removed = [];
      for (const raw of incoming) {
        const candidate = normalizeSession(raw, payload.deviceId, state.revision + 1);
        const existing = state.sessions[candidate.id];
        if (existing && existing.deviceId === candidate.deviceId) {
          const existingTime = Date.parse(existing.updatedAt);
          const candidateTime = Date.parse(candidate.updatedAt);
          if (Number.isFinite(existingTime) && candidateTime < existingTime) {
            skipped.push(candidate.id);
            continue;
          }
          // Compare the normalized snapshot, excluding fields assigned by this store.
          const comparable = { ...candidate, revision: existing.revision, syncedAt: existing.syncedAt };
          if (raw.updatedAt == null) {
            comparable.updatedAt = existing.updatedAt;
            if (raw.createdAt == null) comparable.createdAt = existing.createdAt;
          }
          if (isDeepStrictEqual(existing, comparable)) {
            accepted.push(candidate.id);
            continue;
          }
        }
        state.revision += 1;
        if (existing && existing.deviceId !== payload.deviceId) this.#markSessions(state, existing.deviceId);
        candidate.revision = state.revision;
        state.sessions[candidate.id] = candidate;
        accepted.push(candidate.id);
        changed.push(candidate.id);
      }
      for (const id of deletedIds) {
        const existing = state.sessions[id];
        if (existing && existing.deviceId === payload.deviceId) {
          delete state.sessions[id];
          removed.push(id);
        }
      }
      if (payload.full === true) {
        const keep = new Set([...accepted, ...skipped]);
        for (const [id, session] of Object.entries(state.sessions)) {
          if (session.deviceId === payload.deviceId && !keep.has(id)) {
            delete state.sessions[id];
            removed.push(id);
          }
        }
      }
      if (removed.length) state.revision++;
      if (changed.length || removed.length) this.#markSessions(state, payload.deviceId);
      return { accepted, changed, skipped, removed, cursor: state.revision, baseCheckpoint, checkpoint: this.checkpoint(payload.deviceId, state) };
    }, result => result.changed.length || result.removed.length);
  }

  listSessions({ deviceId, query, limit = 50, cursor = 0 } = {}) {
    let rows = Object.values(this.state.sessions);
    if (deviceId) rows = rows.filter((s) => s.deviceId === deviceId);
    if (query) {
      const needle = String(query).toLowerCase();
      rows = rows.filter(
        (s) =>
          s.title.toLowerCase().includes(needle) ||
          s.workspace.toLowerCase().includes(needle) ||
          s.id.toLowerCase().includes(needle),
      );
    }
    const { since, after } = readListCursor(cursor);
    rows = rows.filter((s) => (!since || s.revision > since) && (!after || sessionOrder(s, after) > 0));
    rows.sort(sessionOrder);
    const page = rows.slice(0, limit);
    let nextCursor = null;
    if (rows.length > page.length) {
      const last = page.at(-1);
      const fields = [since, last.updatedAt, last.id];
      nextCursor = 'page.' + Buffer.from(JSON.stringify(fields)).toString('base64url');
    }
    return {
      sessions: page.map(summaryOf),
      nextCursor,
      total: rows.length,
    };
  }

  getSession(id) {
    return this.state.sessions[id] ?? null;
  }

  deleteSession(id, { deviceId } = {}) {
    return this.#mutate((state) => {
      const existing = state.sessions[id];
      if (!existing) return false;
      if (deviceId && existing.deviceId !== deviceId) return false;
      delete state.sessions[id];
      state.revision++;
      this.#markSessions(state, existing.deviceId);
      return true;
    });
  }
}

export function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    platform: device.platform,
    hostname: device.hostname,
    capabilities: device.capabilities,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    revoked: Boolean(device.revokedAt),
  };
}
