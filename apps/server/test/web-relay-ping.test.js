import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, startHub } from './helpers.js';
import { CLIENT_OPCODE, encodeClientFrame, openWebSocket } from './ws-client.js';

const PATH = '/api/v1/web/relay';
const SUBJECT = 'fixture-account';
const TARGET_KEY = 'a'.repeat(64);

async function fixture(t, options = {}) {
  const journal = [];
  const hub = await startHub({ logger: { info: line => journal.push(line), error() {} }, ...options });
  t.after(() => hub.stop());
  const { web } = hub.app.db;
  const create = (deviceName, subject = SUBJECT) => web.signInGoogle({ deviceId: null, subject, deviceName });
  const target = create('Target'), viewer = create('Viewer'), sibling = create('Sibling');
  web.publishPresence(target.device_id, 'Target', null);
  web.enrollKey(target.device_id, TARGET_KEY);
  web.enrollKey(viewer.device_id, 'b'.repeat(64));
  web.enrollKey(sibling.device_id, 'c'.repeat(64));
  async function host({ autoPong = false, paired = true } = {}) {
    const socket = await openWebSocket(hub.url, { requestTarget: PATH, autoPong });
    // Even a paired host from before path negotiation can echo WS control frames.
    socket.sendText(JSON.stringify({ type: 'host', token: target.token, fingerprint: TARGET_KEY,
      ...(paired && { mux: true, paired: true }) }));
    assert.deepEqual(await socket.nextJson(), { type: 'ready' });
    return socket;
  }
  const ping = (owner = viewer, body = { device_id: target.device_id }) =>
    call(hub.url, PATH + '/ping', { method: 'POST', token: owner?.token ?? null, body });
  return { ...hub, web, create, host, journal, target, viewer, sibling, ping };
}

function rejected(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.json.error.code, code);
}

async function challenge(host) {
  const frame = await host.nextFrame();
  assert.equal(frame.opcode, CLIENT_OPCODE.ping);
  assert.equal(frame.payload.length, 16);
  return frame.payload;
}

test('discovery advertises ping on configured pages and only a matching WS pong completes it', async t => {
  const f = await fixture(t);
  const host = await f.host();
  const list = async query => (await call(f.url, PATH + '/devices' + query, { token: f.viewer.token })).json;
  assert.equal((await list('')).ping, undefined);
  const snapshot = await list('?config=1&since=start');
  assert.equal(snapshot.ping, true);
  const delta = await list('?config=1&since=' + snapshot.cursor);
  assert.equal(delta.mode, 'delta');
  assert.equal(delta.ping, true);

  const request = f.ping();
  const nonce = await challenge(host);
  host.sendPong(); // an ordinary heartbeat
  host.sendPong(Buffer.alloc(16));
  host.socket.write(encodeClientFrame(CLIENT_OPCODE.ping));
  assert.equal((await host.nextFrame()).opcode, CLIENT_OPCODE.pong);
  rejected(await f.ping(f.sibling), 429, 'rate_limited');
  host.sendPong(nonce);
  const result = await request;
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { ok: true });
  rejected(await f.ping(), 429, 'rate_limited');

  const another = f.ping(f.sibling);
  const second = await challenge(host);
  assert.notDeepEqual(second, nonce);
  host.sendPong(second);
  assert.equal((await another).status, 200);
  assert.ok(!f.journal.some(line => line.includes('lease.open') || line.includes(f.viewer.token)));
});

test('ping requires a distinct, paired, enrolled and online target in the same Google account', async t => {
  let now = 1700000000000;
  const f = await fixture(t, { now: () => now });
  rejected(await f.ping(null), 401, 'unauthorized');
  rejected(await f.ping(f.web.createDevice('Manual')), 403, 'google_binding_required');
  rejected(await f.ping(f.create('Other', 'other-account')), 404, 'device_not_found');
  rejected(await f.ping(f.viewer, { device_id: f.viewer.device_id }), 404, 'device_not_found');
  rejected(await f.ping(f.viewer, { device_id: f.target.device_id, address: 'unused' }), 400, 'invalid_device_id');
  rejected(await f.ping(), 409, 'web_not_enabled');
  await f.host({ paired: false });
  rejected(await f.ping(), 409, 'paired_plugin_required');
  const host = await f.host({ autoPong: true });
  rejected(await f.ping(f.create('Not enrolled')), 409, 'paired_plugin_required');
  f.web.unpair(f.viewer.device_id, f.target.device_id);
  rejected(await f.ping(), 404, 'device_not_found');
  now += 60_001;
  rejected(await f.ping(f.sibling), 409, 'device_offline');
  assert.equal(host.frames.length, 0);
  f.web.publishPresence(f.target.device_id, 'Target', null);
  assert.deepEqual((await f.ping(f.sibling)).json, { ok: true });
});

test('pending pings stop on replacement or viewer revocation and recheck pairing before success', async t => {
  const f = await fixture(t);
  const original = await f.host();
  const first = f.ping();
  await challenge(original);
  const replacement = await f.host();
  rejected(await first, 409, 'host_closed');

  const second = f.ping(f.sibling);
  await challenge(replacement);
  const revoked = await call(f.url, PATH + '/revoke', {
    method: 'POST', token: f.viewer.token, body: { device_id: f.sibling.device_id },
  });
  assert.equal(revoked.status, 200);
  rejected(await second, 401, 'unauthorized');

  const peer = f.create('Another');
  f.web.enrollKey(peer.device_id, 'd'.repeat(64));
  const third = f.ping(peer);
  const nonce = await challenge(replacement);
  f.web.unpair(peer.device_id, f.target.device_id);
  replacement.sendPong(nonce);
  rejected(await third, 404, 'device_not_found');
});

test('ping timeout frees the slot, leaves the host alive and ignores a late pong', async t => {
  const f = await fixture(t);
  const host = await f.host();
  const pending = f.ping();
  const expired = await challenge(host);
  rejected(await pending, 504, 'ping_timeout');
  const next = f.ping(f.sibling);
  const fresh = await challenge(host);
  host.sendPong(expired);
  host.sendClose();
  rejected(await next, 409, 'host_closed');
  assert.notDeepEqual(expired, fresh);
});
