import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { call, startHub } from './helpers.js';

const endpoint = '/api/v1/web/diagnostics';
const connectionId = '0123456789abcdef01234567';
const ts = '2026-01-01T00:00:00.000Z';
const event = (fields = {}) => ({
  id: randomBytes(12).toString('hex'), ts, event: 'route.selected', route: 'tailcat',
  connection_id: connectionId, elapsed_ms: 52, ...fields,
});

async function fixture(t) {
  const journal = [];
  let now = Date.parse(ts);
  const hub = await startHub({ now: () => now, logger: { info: line => journal.push(line), error() {} } });
  t.after(() => hub.stop());
  const db = hub.app.db.web;
  const signIn = subject => db.signInGoogle({ deviceId: null, subject, deviceName: 'private-device-name' });
  const owner = signIn('fixture-group');
  const upload = (events, extra = {}) => call(hub.url, endpoint, {
    method: 'POST', token: owner.token, body: { version: '1.2.3', events, ...extra },
  });
  const read = (query = '', token = owner.token) => call(hub.url, endpoint + query, { token });
  return { journal, hub, db, signIn, owner, read, upload, advance(ms) { now += ms; } };
}

test('Web diagnostics use device authorization, account-scoped reads and safe journal lines', async t => {
  const { journal, hub, db, signIn, owner, read, upload } = await fixture(t);
  const same = signIn('fixture-group');
  const other = signIn('unrelated-group');
  const legacy = db.createDevice('legacy').token;
  for (const [token, status] of [[null, 401], ['test-instance-token', 401], [legacy, 403]]) {
    assert.equal((await read('', token)).status, status);
    assert.equal((await call(hub.url, endpoint, { method: 'POST', token, body: { events: [event()] } })).status, status);
  }
  const presence = await call(hub.url, '/api/v1/web/presence', {
    token: owner.token, method: 'POST', body: { device_name: 'private-device-name', web_url: null, diagnostics: true },
  });
  assert.deepEqual(presence.json, { ok: true, diagnostics: true });
  const rows = [event(), event({ route: 'xtcp', reason: 'timeout', event: 'route.failed' }), event({ elapsed_ms: 64 })];
  assert.deepEqual((await upload(rows)).json, { ok: true, inserted: 3 });
  assert.deepEqual((await upload(rows)).json, { ok: true, inserted: 0 });
  assert.equal(journal.length, 3);
  const first = JSON.parse(journal[0]);
  assert.equal(first.component, 'plugin');
  assert.match(first.device_ref, /^[a-f0-9]{16}$/);
  assert.equal(first.version, '1.2.3');
  for (const value of [owner.token, owner.device_id, 'private-device-name', 'fixture-group']) {
    assert.ok(!journal.join('').includes(value));
  }
  const query = '?hours=24&device_id=' + owner.device_id + '&connection_id=' + connectionId;
  const report = await read(query, same.token);
  assert.equal(report.headers.get('cache-control'), 'no-store');
  assert.deepEqual(report.json.summary, [
    { route: 'tailcat', event: 'route.selected', reason: null, count: 2, avg_elapsed_ms: 58 },
    { route: 'xtcp', event: 'route.failed', reason: 'timeout', count: 1, avg_elapsed_ms: 52 },
  ]);
  assert.equal(report.json.recent.length, 3);
  assert.equal((await read(query + '&route=xtcp')).json.recent.length, 1);
  assert.deepEqual((await read(query, other.token)).json.recent, []);
  assert.deepEqual((await read('', other.token)).json.summary, []);
  assert.ok(db.revokeDevice(db.findGoogleSubject(same.device_id), owner.device_id));
  assert.equal((await upload(rows)).status, 401);
  assert.equal((await read()).status, 401);
  assert.equal(db.database.prepare('SELECT count(*) AS n FROM web_diagnostics').get().n, 0);
});

test('round trips and connection setup times are distinct measurements', async t => {
  const { upload, read } = await fixture(t);
  const rows = [event({ event: 'route.measured', rtt_ms: 0 }), event({ rtt_ms: 37 })];
  assert.deepEqual((await upload(rows)).json, { ok: true, inserted: 2 });
  const { recent } = (await read('?route=tailcat')).json;
  assert.deepEqual(recent.map(row => [row.event, row.rtt_ms, row.elapsed_ms]),
    [['route.selected', 37, 52], ['route.measured', 0, 52]]);
});

test('diagnostic batches reject malformed or private fields atomically', async t => {
  const { journal, upload, read } = await fixture(t);
  for (const fields of [
    { token: 'private' }, { url: 'https://private.invalid' }, { connection_id: 'raw-lease' }, { elapsed_ms: -1 },
    { rtt_ms: -1 }, { rtt_ms: 1.5 }, { rtt_ms: 60_001 }, { rtt_ms: '42' },
    { ts: 'invalid' }, { device_id: 'other' }, { reason: 'private' }, { route: 'secret' }, { event: 'message.text' },
    { constructor: 'untrusted' }, { component: 'hub' }, { id: ['0123456789abcdef01234567'] },
  ]) assert.equal((await upload([event(), event(fields)])).status, 400);
  for (const bad of [[], [null], Array(17).fill(event())]) assert.equal((await upload(bad)).status, 400);
  assert.equal((await upload([event()], { version: 'secret' })).status, 400);
  assert.equal((await upload([event()], { key: 'x'.repeat(8192) })).status, 413);
  for (const filter of ['hours=0', 'hours=169', 'hours=24&hours=24', 'connection_id=x', 'route=other', 'name=a']) {
    assert.equal((await read('?' + filter)).status, 400);
  }
  assert.deepEqual((await read()).json.recent, []);
  assert.deepEqual(journal, []);
});

test('diagnostics bound request volume and expire by server receive time', async t => {
  const { db, upload, read, advance } = await fixture(t);
  let batch;
  for (let i = 0; i < 15; i++) {
    batch = Array.from({ length: 16 }, () => event());
    assert.equal((await upload(batch)).status, 200);
  }
  assert.equal((await upload([event()])).status, 429);
  assert.equal((await upload(batch)).json.inserted, 0);
  assert.equal((await read()).json.summary[0].count, 240);
  assert.equal((await read()).json.recent.length, 100);
  advance(25 * 3_600_000);
  assert.deepEqual((await read()).json.recent, []);
  assert.equal((await read('?hours=168')).json.summary[0].count, 240);
  advance(7 * 24 * 3_600_000);
  assert.equal((await upload([event()])).status, 200);
  assert.equal(db.database.prepare('SELECT count(*) AS n FROM web_diagnostics').get().n, 1);
});
