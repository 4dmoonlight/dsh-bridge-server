import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { rootCertificates } from 'node:tls';
import { test } from 'node:test';
import { call, startHub } from './helpers.js';
import { openWebSocket } from './ws-client.js';

test('frps admits an enrolled credential only for its own private proxy and rejects it after revocation', async t => {
  const port = createServer().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const hookPort = port.address().port;
  await new Promise(resolve => port.close(resolve));
  const hub = await startHub({ stcp: { host: 'frp.example.test', port: 6010, ca: rootCertificates[0], hookPort } });
  t.after(() => hub.stop());
  const enroll = name => hub.app.db.web.signInGoogle({ deviceId: null, subject: 'test-subject', deviceName: name });
  const mac = enroll('Mac');
  const owner = enroll('Owner');
  const web = '/api/v1/web/relay';
  const response = await call(hub.url, web + '/enroll', { method: 'POST', token: mac.token, body: { fingerprint: 'b'.repeat(64) } });
  assert.equal(response.json.paths, true);
  assert.equal(response.json.latency, true);
  const { user, ticket, secret, xtcp_secret } = response.json.stcp;
  assert.notEqual(xtcp_secret, secret);
  const client = { user, metas: { ticket } };
  const proxy = { user: client, proxy_type: 'stcp', proxy_name: user + '.bridge', sk: secret };
  const hook = async (op, content) => (await call('http://127.0.0.1:' + hookPort, '/frp?op=' + op, {
    token: null, method: 'POST', body: { op, content },
  })).json.reject;
  assert.equal(await hook('Login', client), false);
  assert.equal(await hook('Login', { ...client, user: owner.device_id }), true);
  assert.equal(await hook('NewProxy', proxy), false);
  assert.equal(await hook('NewProxy', { ...proxy, proxy_name: owner.device_id + '.bridge' }), true);
  assert.equal(await hook('NewProxy', { ...proxy, proxy_type: 'tcp' }), true);
  const direct = { ...proxy, proxy_type: 'xtcp', proxy_name: user + '.bridge-p2p', sk: xtcp_secret };
  assert.equal(await hook('NewProxy', direct), false);
  assert.equal(await hook('NewProxy', { ...direct, sk: secret }), true);
  assert.equal(await hook('NewProxy', { ...direct, proxy_name: user + '.bridge' }), true);
  assert.equal((await call(hub.url, '/frp?op=Login', { token: null, method: 'POST', body: client })).status, 404);
  const fp = 'b'.repeat(64);
  hub.app.db.web.enrollKey(owner.device_id, 'c'.repeat(64));
  const host = await openWebSocket(hub.url, { requestTarget: web });
  host.sendText(JSON.stringify({ type: 'host', token: mac.token, fingerprint: fp, mux: true, paired: true, stcp: true, paths: true }));
  assert.equal((await host.nextJson()).type, 'ready');
  const open = () => call(hub.url, web + '/open', { method: 'POST', token: owner.token, body: {
    device_id: mac.device_id, paired: true, authority: 'a'.repeat(32) + '.dsh-relay.localhost:3000', grant_hash: 'A'.repeat(43),
  } });
  const automatic = await open();
  assert.equal(automatic.json.stcp.target, mac.device_id);
  assert.equal(automatic.json.stcp.xtcp_secret, xtcp_secret);
  assert.equal(automatic.json.paths, true);
  assert.equal(automatic.json.latency, undefined, 'a paths-only host keeps the original handshake');
  assert.equal(automatic.json.hub_only, false);
  const grant = await host.nextJson();
  assert.equal(grant.hub_only, false);
  assert.equal(grant.latency, undefined);
  await call(hub.url, web + '/settings', { method: 'POST', token: mac.token, body: { route: 'hub', revision: 0 } });
  const hubOnly = await open();
  assert.equal(hubOnly.status, 200);
  assert.equal(hubOnly.json.stcp, undefined);
  assert.equal(hubOnly.json.paths, undefined);
  assert.equal(hubOnly.json.hub_only, true);
  assert.equal((await host.nextJson()).hub_only, true);
  assert.equal((await call(hub.url, web + '/revoke', { token: owner.token, method: 'POST', body: { device_id: user } })).status, 200);
  assert.equal(await hook('Login', client), true);
  assert.equal(await hook('NewProxy', proxy), true);
  assert.equal(await hook('NewProxy', direct), true);
});
