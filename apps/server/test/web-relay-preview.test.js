import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, startHub } from './helpers.js';
import { CLIENT_OPCODE, openWebSocket } from './ws-client.js';

const PATH = '/api/v1/web/relay';
const TARGET_KEY = 'a'.repeat(64);
const VIEWER_KEY = 'b'.repeat(64);
const NOW = Date.parse('2026-01-01T00:00:00Z');

async function fixture(t, options = {}) {
  let now = NOW;
  const logs = [];
  const hub = await startHub({ now: () => now, logger: { info: line => logs.push(JSON.parse(line)), error() {} },
    relay: { stcp: { visitor: (user, target, paths) => ({ user, target, paths }) }, ...options } });
  t.after(() => hub.stop());
  const { web } = hub.app.db;
  const create = (deviceName, subject = 'fixture-account') => web.signInGoogle({ deviceId: null, subject, deviceName });
  const target = create('Target'), viewer = create('Viewer'), sibling = create('Sibling');
  web.publishPresence(target.device_id, 'Target', null);
  web.enrollKey(target.device_id, TARGET_KEY);
  web.enrollKey(viewer.device_id, VIEWER_KEY);
  web.enrollKey(sibling.device_id, 'c'.repeat(64));
  const socket = () => openWebSocket(hub.url, { requestTarget: PATH });
  async function host(flags = { paths: true, latency: true }) {
    const ws = await socket();
    ws.sendText(JSON.stringify({ type: 'host', token: target.token, fingerprint: TARGET_KEY,
      mux: true, paired: true, lease_renewal: true, route_proofs: true, stcp: true, ...flags }));
    assert.deepEqual(await ws.nextJson(), { type: 'ready' });
    return ws;
  }
  const post = (path, body, who = viewer) => call(hub.url, PATH + path, { method: 'POST', token: who?.token ?? null, body });
  const preview = (who = viewer) => post('/preview', { device_id: target.device_id }, who);
  const open = (query = '') => post('/open' + query, {
    paired: true, device_id: target.device_id, authority: '1'.repeat(32) + '.dsh-relay.localhost:3080',
    grant_hash: 'A'.repeat(43),
  });
  async function connect(lease_id, flags = { mux: true }, who = viewer) {
    const ws = await socket();
    ws.sendText(JSON.stringify({ type: 'viewer', token: who.token, lease_id, ...flags }));
    return ws;
  }
  return { ...hub, logs, web, target, viewer, sibling, create, host, post, preview, open, connect, advance(ms) { now += ms; } };
}

function rejected(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.json.error.code, code);
}

async function closed(ws, reason) {
  const frame = await ws.nextFrame();
  assert.equal(frame.opcode, CLIENT_OPCODE.close);
  assert.equal(frame.payload.subarray(2).toString(), reason);
}

test('configured discovery supports preview and local routing without changing legacy preferences', async t => {
  const f = await fixture(t);
  const host = await f.host();
  const saved = (await f.post('/settings', { route: 'hub', revision: 0 })).json;
  const list = async query => (await call(f.url, PATH + '/devices' + query, { token: f.viewer.token })).json;
  assert.equal((await list('')).route_preview, undefined);
  const configured = await list('?config=1&since=start');
  assert.equal(configured.ping, true);
  assert.equal(configured.route_preview, true);
  assert.equal((await list('?config=1&since=' + configured.cursor)).route_preview, true);

  const response = await f.post('/preview?renew=1&route_proof=1', { device_id: f.target.device_id });
  assert.equal(response.status, 200);
  const reply = response.json;
  const grant = await host.nextJson();
  assert.equal(grant.type, 'paired_lease');
  assert.equal(grant.viewer_id, f.viewer.device_id);
  assert.equal(grant.viewer_fingerprint, VIEWER_KEY);
  assert.equal(reply.fingerprint, TARGET_KEY);
  assert.equal(reply.account_fingerprint, TARGET_KEY);
  assert.equal(reply.paired, true);
  assert.equal(reply.mux, true);
  assert.deepEqual(reply.stcp, { user: f.viewer.device_id, target: f.target.device_id, paths: true });
  assert.match(reply.authority, /^[a-f0-9]{32}\.dsh-relay\.localhost:\d{5}$/);
  assert.ok(Number(reply.authority.split(':')[1]) <= 65535);
  const hash = Buffer.from(reply.grant_hash, 'base64url');
  assert.equal(hash.length, 32);
  assert.equal(hash.toString('base64url'), reply.grant_hash);
  for (const key of ['lease_id', 'authority', 'grant_hash']) assert.equal(grant[key], reply[key]);
  for (const frame of [reply, grant]) {
    assert.equal(frame.preview, true);
    assert.equal(frame.paths, true);
    assert.equal(frame.latency, true);
    assert.equal(frame.hub_only, false);
    assert.equal(frame.expires_at, NOW + 20_000);
    for (const key of ['renewable', 'grant', 'route_challenge', 'endpoint_proof', 'portal']) assert.ok(!Object.hasOwn(frame, key));
  }
  rejected(await f.post('/renew', { lease_id: reply.lease_id, expires_at: reply.expires_at }), 404, 'lease_not_found');
  const local = (await f.open('?renew=1&routing=local')).json;
  assert.equal(local.renewable, true);
  assert.equal(local.paths, true);
  assert.equal(local.hub_only, false);
  assert.equal((await host.nextJson()).hub_only, false);
  for (const key of ['preview', 'authority', 'grant_hash']) assert.ok(!Object.hasOwn(local, key));
  const legacy = (await f.open('?renew=1')).json;
  assert.equal(legacy.hub_only, true);
  assert.equal(legacy.paths, undefined);
  assert.equal(legacy.stcp, undefined);
  assert.equal((await host.nextJson()).hub_only, true);
  assert.deepEqual((await list('?config=1')).connection_settings, saved);
});

test('both peers must opt into three echoes on previews and ordinary latency leases', async t => {
  const f = await fixture(t);
  let host = await f.host();
  async function check(request, expected) {
    const response = await request;
    assert.equal(response.status, 200);
    const frame = await host.nextJson();
    assert.equal(frame.type, 'paired_lease');
    assert.equal(frame.lease_id, response.json.lease_id);
    for (const item of [response.json, frame]) {
      assert.equal(item.rtt_samples, expected);
      if (expected) assert.equal(item.latency, true);
    }
  }
  const preview = viewer => f.post('/preview?samples=3', { device_id: f.target.device_id }, viewer);
  await check(preview(f.viewer));
  await check(f.open('?renew=1&routing=local&samples=3'));
  host = await f.host({ paths: true, latency: true, rtt_samples: 3 });
  await check(f.preview(f.sibling));
  const other = f.create('Enrolled viewer');
  f.web.enrollKey(other.device_id, 'd'.repeat(64));
  await check(preview(other), 3);
  await check(f.open('?renew=1&routing=local'));
  await check(f.open('?samples=4'));
  await check(f.open('?samples=3&samples=2'));
  await check(f.open('?renew=1&routing=local&samples=3'), 3);
  await f.post('/settings', { route: 'hub', revision: 0 });
  await check(f.open('?samples=3'));
});

test('preview requires an enrolled, same-account, paired and online host with latency support', async t => {
  const f = await fixture(t);
  rejected(await f.preview(null), 401, 'unauthorized');
  rejected(await f.preview(f.web.createDevice('Manual')), 403, 'google_binding_required');
  rejected(await f.preview(f.create('Other', 'unrelated')), 404, 'device_not_found');
  rejected(await f.preview(f.target), 404, 'device_not_found');
  for (const body of [{}, { device_id: [] }, { device_id: f.target.device_id, grant_hash: 'A'.repeat(43) },
    { device_id: f.target.device_id, authority: 'example.test' }, { device_id: f.target.device_id, paired: true }]) {
    rejected(await f.post('/preview', body), 400, 'invalid_device_id');
  }
  rejected(await f.preview(), 409, 'web_not_enabled');
  await f.host({});
  rejected(await f.preview(), 409, 'preview_unsupported');
  await f.host({ paths: true });
  rejected(await f.preview(), 409, 'preview_unsupported');
  assert.equal((await f.post('/ping', { device_id: f.target.device_id })).status, 200);
  const host = await f.host();
  rejected(await f.preview(f.create('Not enrolled')), 409, 'paired_plugin_required');
  f.web.unpair(f.viewer.device_id, f.target.device_id);
  rejected(await f.preview(), 404, 'device_not_found');
  f.advance(60_001);
  rejected(await f.preview(f.sibling), 409, 'device_offline');
  assert.equal(host.frames.length, 0);
  assert.ok(!f.logs.some(row => row.event === 'preview.open'));
});

test('preview limits multiplexed streams, honors owner close and logs redacted preview events', async t => {
  const f = await fixture(t);
  const host = await f.host();
  const { lease_id, authority, grant_hash } = (await f.preview()).json;
  await host.nextJson();
  await closed(await f.connect(lease_id, { mux: true }, f.sibling), 'lease_not_found');
  await closed(await f.connect(lease_id, {}), 'mux_required');
  await f.post('/close', { lease_id }, f.sibling);
  const probe = await f.connect(lease_id, { mux: true, probe: true });
  assert.equal((await host.nextJson()).probe, true);
  const carrier = await f.connect(lease_id);
  assert.equal((await host.nextJson()).probe, undefined);
  await closed(await f.connect(lease_id), 'mux_unavailable');
  assert.equal((await f.post('/close', { lease_id })).status, 200);
  assert.deepEqual(await host.nextJson(), { type: 'paired_close', lease_id });
  await closed(probe, 'viewer_closed');
  await closed(carrier, 'viewer_closed');
  await closed(await f.connect(lease_id), 'lease_not_found');
  const events = f.logs.filter(row => row.connection_id);
  assert.deepEqual(events.map(row => row.event), ['preview.open', 'hub.carrier_requested', 'hub.carrier_requested', 'preview.close']);
  assert.ok(events.every(row => row.preview && row.connection_id === events[0].connection_id));
  for (const value of [lease_id, authority, grant_hash, f.viewer.token, f.target.token]) {
    assert.ok(!JSON.stringify(f.logs).includes(value));
  }
});

test('preview admission expires and an unpaired viewer loses access before the next handshake', async t => {
  const f = await fixture(t);
  const host = await f.host();
  const lease = (await f.preview()).json;
  await host.nextJson();
  f.advance(20_000);
  await closed(await f.connect(lease.lease_id), 'lease_not_found');
  assert.equal((await host.nextJson()).type, 'paired_close');
  const other = (await f.preview(f.sibling)).json;
  await host.nextJson();
  f.web.unpair(f.sibling.device_id, f.target.device_id);
  await closed(await f.connect(other.lease_id, { mux: true }, f.sibling), 'lease_not_found');
  assert.equal((await host.nextJson()).type, 'paired_close');
});

test('per-pair preview starts are strictly more than one minute apart even after early close', async t => {
  let tick = 1000;
  t.mock.method(performance, 'now', () => tick);
  const f = await fixture(t, { pongTimeoutMs: 120_000 });
  await f.host();
  const first = (await f.preview()).json;
  await f.post('/close', { lease_id: first.lease_id });
  rejected(await f.preview(), 429, 'rate_limited');
  assert.equal((await f.preview(f.sibling)).status, 200);
  tick += 60_000;
  rejected(await f.preview(), 429, 'rate_limited');
  tick++;
  const next = await f.preview();
  assert.equal(next.status, 200);
  for (const key of ['lease_id', 'authority', 'grant_hash']) assert.notEqual(next.json[key], first[key]);
});

test('previews yield to real opens at the lease cap and do not spend the open rate budget', async t => {
  const f = await fixture(t);
  await f.host();
  assert.equal((await f.preview()).status, 200);
  const leases = [];
  for (let i = 0; i < 8; i++) {
    const open = await f.open();
    assert.equal(open.status, 200);
    leases.push(open.json.lease_id);
  }
  assert.ok(f.logs.some(row => row.event === 'preview.close' && row.reason === 'preview_preempted'));
  rejected(await f.open(), 429, 'rate_limited');
  for (const lease_id of leases) await f.post('/close', { lease_id });
  for (let i = 8; i < 30; i++) {
    const open = await f.open();
    assert.equal(open.status, 200);
    await f.post('/close', { lease_id: open.json.lease_id });
  }
  rejected(await f.open(), 429, 'rate_limited');
});
