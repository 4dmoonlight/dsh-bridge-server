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
const traffic = (fields = {}) => event({ event: 'route.traffic', upload_bytes: 5, download_bytes: 7, ...fields });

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
  const presence = (token, diagnostics) => call(hub.url, '/api/v1/web/presence', {
    token, method: 'POST', body: { device_name: 'private-device-name', web_url: null, diagnostics },
  });
  assert.deepEqual((await presence(owner.token, true)).json, { ok: true, diagnostics: true, traffic: true, path_info: true });
  assert.deepEqual((await presence(owner.token)).json, { ok: true });
  assert.deepEqual((await presence(legacy, true)).json, { ok: true });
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

test('path kind and sample statistics remain optional and scoped to route events', async t => {
  const { upload, read, journal } = await fixture(t);
  const rows = [
    event({ event: 'route.measured', path_kind: 'direct', rtt_ms: 42, rtt_samples: 3, rtt_spread_ms: 7 }),
    event({ event: 'route.measured', path_kind: 'relay', rtt_ms: 91, rtt_samples: 2, rtt_spread_ms: 0 }),
    event({ path_kind: 'unknown' }), event({ path_kind: 'direct' }), event({ event: 'route.measured', rtt_ms: 11 }),
  ];
  assert.deepEqual((await upload(rows)).json, { ok: true, inserted: rows.length });
  const { recent } = (await read()).json;
  assert.deepEqual(recent, journal.map(JSON.parse).reverse());
  assert.deepEqual(recent.map(row => [row.path_kind, row.rtt_samples, row.rtt_spread_ms]), [
    [undefined, undefined, undefined], ['direct', undefined, undefined], ['unknown', undefined, undefined],
    ['relay', 2, 0], ['direct', 3, 7],
  ]);
});

test('diagnostics reject ICE details, non-enum path kinds and invalid RTT statistics atomically', async t => {
  const { upload, read, journal } = await fixture(t);
  const measured = fields => event({ event: 'route.measured', route: 'webrtc', rtt_ms: 40, ...fields });
  for (const bad of [
    ...['p2p', '192.0.2.1', null, ['relay']].map(path_kind => measured({ path_kind })),
    ...['3', 0, 1, 4, 2.5, null].map(rtt_samples => measured({ rtt_samples })),
    ...[-1, 60_001, '9', 1.5, null].map(rtt_spread_ms => measured({ rtt_spread_ms })),
    ...['ip', 'key', 'sdp', 'local_type', 'remote_type', 'ice'].map(k => measured({ [k]: 'fixture' })),
    event({ rtt_samples: 3 }), event({ rtt_spread_ms: 0 }), event({ event: 'route.start', path_kind: 'unknown' }),
    traffic({ path_kind: 'relay' }), event({ event: 'route.failed', rtt_samples: 2 }),
  ]) {
    const response = await upload([measured({ path_kind: 'direct' }), bad]);
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, 'invalid_diagnostics');
  }
  assert.deepEqual((await read()).json.recent, []);
  assert.deepEqual(journal, []);
});

test('traffic sums the full filtered history once per event, including rows outside the recent list', async t => {
  const { hub, owner, upload, read, signIn, advance } = await fixture(t);
  const same = signIn('fixture-group');
  const other = signIn('another-group');
  const totals = async (query = '', token) => (await read(query, token)).json.traffic;
  const none = { upload_bytes: 0, download_bytes: 0 };
  assert.deepEqual(await totals(), none);
  const first = [traffic({ upload_bytes: 0, download_bytes: 300 })];
  assert.equal((await upload(first)).json.inserted, 1);
  assert.equal((await upload(first)).json.inserted, 0);
  advance(2 * 3_600_000);
  for (let i = 0; i < 7; i++) {
    assert.equal((await upload(Array.from({ length: 16 }, () => traffic()))).json.inserted, 16);
  }
  const second = traffic({ route: 'iroh', connection_id: 'f'.repeat(24), upload_bytes: 100, download_bytes: 0 });
  assert.equal((await call(hub.url, endpoint, {
    token: same.token, method: 'POST', body: { events: [second, event()] },
  })).json.inserted, 2);
  const report = (await read()).json;
  assert.equal(report.recent.length, 100);
  assert.deepEqual(report.traffic, { upload_bytes: 660, download_bytes: 1084 });
  assert.deepEqual(await totals('', same.token), report.traffic);
  assert.deepEqual(await totals('', other.token), none);
  assert.deepEqual(await totals('?device_id=' + owner.device_id), { upload_bytes: 560, download_bytes: 1084 });
  assert.deepEqual(await totals('?hours=1&route=tailcat'), { upload_bytes: 560, download_bytes: 784 });
  assert.deepEqual(await totals('?connection_id=' + second.connection_id), { upload_bytes: 100, download_bytes: 0 });
  assert.deepEqual(await totals('?route=iroh&connection_id=' + connectionId), none);
});

test('traffic totals stay within the safe integer range in each direction', async t => {
  const { db, upload, read } = await fixture(t);
  assert.equal((await upload([traffic({ upload_bytes: 2 ** 40, download_bytes: 1 })])).status, 200);
  // Build a large retained fixture without sending thousands of HTTP requests.
  db.database.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<8191)
    INSERT INTO web_diagnostics (device_id, event_id, received_at, payload)
    SELECT device_id, printf('%024x', n), received_at, json_set(payload, '$.id', printf('%024x', n))
      FROM web_diagnostics, seq
  `);
  assert.deepEqual((await read()).json.traffic, { upload_bytes: Number.MAX_SAFE_INTEGER, download_bytes: 8192 });
});

test('only complete, positive traffic deltas on a named connection and route are accepted', async t => {
  const { journal, read, upload } = await fixture(t);
  for (const bad of [
    event({ upload_bytes: 3 }), event({ download_bytes: 0 }),
    traffic({ connection_id: undefined }), traffic({ route: undefined }),
    traffic({ upload_bytes: undefined }), traffic({ download_bytes: undefined }),
    traffic({ upload_bytes: 0, download_bytes: 0 }), traffic({ upload_bytes: -1 }),
    traffic({ download_bytes: 1.25 }), traffic({ upload_bytes: '7' }), traffic({ download_bytes: null }),
    traffic({ upload_bytes: 2 ** 40 + 1 }), traffic({ download_bytes: 2 ** 40 + 1 }),
  ]) {
    const response = await upload([traffic(), bad]);
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, 'invalid_diagnostics');
  }
  assert.deepEqual((await read()).json.recent, []);
  assert.deepEqual(journal, []);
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
