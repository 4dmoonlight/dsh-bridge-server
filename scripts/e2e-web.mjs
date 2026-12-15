#!/usr/bin/env node
/** Start two throwaway DSH Web profiles and a loopback Hub; no real profile or sessions. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createHubApp } from '../apps/server/src/app.js';
import { openDatabase } from '../apps/server/src/db.js';
import { call, INSTANCE_TOKEN } from '../apps/server/test/helpers.js';
import { TestWebSocket } from '../apps/server/test/ws-client.js';

const exec = promisify(execFile);
const dsh = process.env.DSH_BIN || 'dsh';
const currentPlugin = process.env.DSH_PLUGIN_DIR || fileURLToPath(new URL('../packages/dsh-cross-device/', import.meta.url));
const testPath = process.env.DSH_BRIDGE_TEST_PATH;
const localApi = '/api/cross-device/web';
const viewContext = '/plugins/dsh-cross-device/view-context.json';
const portalDataPort = process.argv.includes('--portal-8443') ? 8443 : undefined;
const portalMode = portalDataPort !== undefined || process.argv.includes('--portal');
const mobileMode = process.argv.includes('--mobile');
const portalOrigin = 'https://relay.example.test';
const children = [];
const managedFrp = process.argv.includes('--managed-frp');
const frpMode = managedFrp || process.argv.includes('--frp');
const legacyMode = frpMode || portalMode || mobileMode;
if (legacyMode && !process.env.DSH_LEGACY_PLUGIN_DIR) throw Error('These compatibility checks need DSH_LEGACY_PLUGIN_DIR pointing to an older plugin checkout.');
const pluginDir = legacyMode ? process.env.DSH_LEGACY_PLUGIN_DIR : currentPlugin;
const temp = await mkdtemp(join(tmpdir(), 'bridge-web-e2e-'));
const stcpMode = process.argv.includes('--stcp');
const coldFrpc = stcpMode && process.argv.includes('--cold-frpc');
const stcpFailover = stcpMode && process.argv.includes('--failover');
const renewalTest = process.argv.includes('--renew');
const testLeaseMs = 6000;
let hub, privateFrps;

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

// A private frps/frpc pair forwards TCP only within this test machine.
async function startFrp(localPort) {
  const controlPort = await freePort();
  let remotePort;
  do { remotePort = await freePort(); } while (remotePort === localPort || remotePort === controlPort);
  const token = randomBytes(32).toString('hex');
  const common = 'auth.method = "token"\nauth.token = "' + token + '"\n';
  async function launch(binary, config, contents) {
    const path = join(temp, config + '.toml');
    await writeFile(path, common + contents, { mode: 0o600 });
    const proc = spawn(binary, ['-c', path], { cwd: temp, stdio: 'ignore' });
    children.push(proc);
    await once(proc, 'spawn');
    return proc;
  }
  let tls = '';
  if (managedFrp) {
    const dir = join(temp, 'target', '.config', 'dsh-bridge-frp');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const cert = join(dir, 'frps.crt'), key = join(temp, 'fixture-frps.key');
    await exec('/usr/bin/openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=dsh-mobile-frps',
      '-addext','subjectAltName=DNS:dsh-mobile-frps','-keyout',key,'-out',cert]);
    tls = '\ntransport.tls.force = true\ntransport.tls.certFile = ' + JSON.stringify(cert) + '\ntransport.tls.keyFile = ' + JSON.stringify(key);
    await writeFile(join(dir, 'token'), token, { mode: 0o600 });
    await writeFile(join(dir, 'frpc.toml'), 'serverAddr = "127.0.0.1"\nserverPort = ' + controlPort + '\n[[proxies]]\nremotePort = 6000\n');
  }
  const frps = await launch(process.env.FRPS_BIN || 'frps', 'frps', 'bindAddr = "127.0.0.1"\nproxyBindAddr = "127.0.0.1"\nbindPort = ' + controlPort + tls);
  if (!managedFrp) await launch(process.env.FRPC_BIN || 'frpc', 'frpc', 'serverAddr = "127.0.0.1"\nserverPort = ' + controlPort +
    '\nloginFailExit = false\n[[proxies]]\nname = "fixture"\ntype = "tcp"\nlocalIP = "127.0.0.1"\nlocalPort = ' + localPort + '\nremotePort = ' + remotePort);
  return { endpoint: '127.0.0.1:' + remotePort, frps, remotePort };
}

async function startPrivateFrp() {
  const port = await freePort();
  const hookPort = await freePort();
  const cert = join(temp, 'stcp.crt'), key = join(temp, 'stcp.key');
  await exec('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  const file = join(temp, 'stcp.json');
  await writeFile(file, JSON.stringify({ bindAddr: '127.0.0.1', bindPort: port, proxyBindAddr: '127.0.0.1',
    transport: { tls: { force: true, certFile: cert, keyFile: key } },
    httpPlugins: [{ name: 'devices', addr: '127.0.0.1:' + hookPort, path: '/frp', ops: ['Login', 'NewProxy'] }] }));
  privateFrps = spawn(process.env.FRPS_BIN || 'frps', ['-c', file], { stdio: 'ignore' });
  children.push(privateFrps);
  await once(privateFrps, 'spawn');
  return { host: '127.0.0.1', port, ca: await readFile(cert, 'utf8'), hookPort };
}

async function waitForFrp(remotePort) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const probe = connect(remotePort, '127.0.0.1');
    try {
      await once(probe, 'connect');
      return;
    } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    finally { probe.destroy(); }
  }
  throw Error('Fixture frpc did not register its port');
}

// Synthetic Google issuer for the two-host smoke test: the Hub still validates
// a real RSA signature, state, nonces and PKCE; this cannot contact Google.
async function startGoogleHub() {
  const origin = 'http://127.0.0.1:' + await freePort();
  const redirectUri = (portalMode ? portalOrigin : origin) + '/api/v1/web/google/callback';
  const email = 'bridge-fixture@example.test';
  const clientId = 'bridge-fixture.apps.googleusercontent.com';
  const clientSecret = 'fixture-only-secret';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map();
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' };
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  async function fakeGoogle(url, init) {
    switch (String(url)) {
      case 'https://www.googleapis.com/oauth2/v3/certs':
        return Response.json({ keys: [key] }, { headers: { 'cache-control': 'public, max-age=600' } });
      case 'https://oauth2.googleapis.com/token': {
        const body = new URLSearchParams(init.body);
        assert.equal(body.get('client_secret'), clientSecret);
        assert.equal(body.get('client_id'), clientId);
        assert.equal(body.get('redirect_uri'), redirectUri);
        const code = codes.get(body.get('code'));
        assert.ok(code, 'fixture must authorize the exchanged code once');
        const { state, subject } = code;
        codes.delete(body.get('code'));
        assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), state.get('code_challenge'));
        const now = Math.floor(Date.now() / 1000);
        const jwt = b64({ alg: 'RS256', kid: key.kid, typ: 'JWT' }) + '.' + b64({
          iss: 'https://accounts.google.com', aud: clientId, azp: clientId, sub: subject,
          iat: now, exp: now + 300, nonce: state.get('nonce'), email, email_verified: true,
        });
        return Response.json({ id_token: jwt + '.' + sign('RSA-SHA256', Buffer.from(jwt), privateKey).toString('base64url') });
      }
      default:
        throw new Error('Unexpected issuer request');
    }
  }
  const logs = [];
  const dataDir = join(temp, 'hub');
  const db = openDatabase({ dataDir });
  const fixtureTarget = portalMode ? db.web.signInGoogle({ deviceId: null, subject: 'bridge-test-user', deviceName: 'target' }) : null;
  const app = await createHubApp({
    ...(renewalTest && { relay: { leaseTtlMs: testLeaseMs } }),
    dataDir, db, stcp: stcpMode ? await startPrivateFrp() : undefined, portal: portalMode ? { origin: portalOrigin, dataDomain: 'views.example.test', dataPort: portalDataPort } : undefined,
    instanceToken: INSTANCE_TOKEN, logger: { info(line) { if (typeof line === 'string' && line.startsWith('{')) logs.push(JSON.parse(line)); }, error() {} },
    google: {
      clientId, clientSecret, redirectUri, allowedEmails: [email], fetch: fakeGoogle,
    },
  });
  await app.listen(Number(new URL(origin).port), '127.0.0.1');
  return { url: origin, fixtureTarget, logs, stop: () => app.close(), authorize(state, subject = 'bridge-test-user') {
    const code = randomBytes(16).toString('base64url');
    codes.set(code, { state, subject });
    return redirectUri + '?code=' + code + '&state=' + state.get('state');
  } };
}

async function startDsh(name, fixtureWeb) {
  const home = join(temp, name);
  await mkdir(home);
  const dshHome = join(home, '.dsh');
  const env = { PATH: process.env.PATH, HOME: home, DSH_HOME: dshHome, TMPDIR: home, DSH_BRIDGE_DESKTOP_NOTIFICATIONS: '0' };
  if (testPath) {
    for (const key of ['DSH_BRIDGE_GO_BIN', 'DSH_BRIDGE_IROH_BIN', 'DSH_BRIDGE_ICE_SERVERS',
      'DSH_BRIDGE_IROH_RELAY', 'DSH_BRIDGE_DERP_MAP_URL', 'IN_TS_TEST']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  const frpLocalPort = await freePort();
  env.DSH_BRIDGE_FRP_LOCAL_PORT = String(frpLocalPort);
  if (!coldFrpc && (stcpMode || managedFrp) && process.env.FRPC_BIN) env.DSH_BRIDGE_FRPC_BIN = process.env.FRPC_BIN;
  const profile = join(dshHome, 'profiles', 'web');
  await exec(dsh, ['web', '--dump-default-config'], { env, cwd: home, timeout: 20_000 });
  const installed = join(profile, 'node_modules', 'dsh-cross-device');
  await mkdir(installed, { recursive: true });
  for (const file of ['package.json', 'lib', 'cordis.patch.yml']) {
    await cp(join(pluginDir, file), join(installed, file), { recursive: true });
  }
  if (!legacyMode && !mobileMode && name === 'viewer') {
    // Give the throwaway viewer a distinct version so a misdirected read is observable.
    const manifest = join(installed, 'package.json');
    const pkg = JSON.parse(await readFile(manifest, 'utf8'));
    await writeFile(manifest, JSON.stringify({ ...pkg, version: '0.0.1' }));
  }
  await writeFile(join(installed, 'lib/deployment.json'), JSON.stringify({ hub_url: hub.url }));
  const overlay = join(home, 'bridge-test.patch.yml');
  const mobile = mobileMode && name === 'target';
  await writeFile(overlay, mobile ? await readFile(join(pluginDir, 'cordis.patch.yml')) :
    '- insert:\n    - id: dsh-cross-device\n      name: dsh-cross-device\n');
  if (mobile) {
    await symlink(join(pluginDir, 'node_modules'), join(installed, 'node_modules'), 'dir');
    const lanPort = await freePort();
    await mkdir(join(dshHome, 'cloudflare-run'), { recursive: true });
    await writeFile(join(dshHome, 'cloudflare-run/cloudflare.disabled'), '1');
    await writeFile(join(dshHome, 'relay.json'), JSON.stringify({
      enabled: true, name: 'fixture', pairingPolicy: 'code', pairingTier: 'readonly', lanPort,
      manualLanUrl: 'http://127.0.0.1:' + lanPort, lanDiscoveryEnabled: false,
      // An endpoint already advertised by the phone's FRP provider.
      frpUrl: 'frp.example.test:6000',
      controlReportEnabled: false, tailcatEnabled: false, p2pEnabled: false,
    }), { mode: 0o600 });
    env.DSH_CONTROL_URL = 'http://127.0.0.1:1/fixture';
  }
  const dir = join(dshHome, 'cross-device');
  await mkdir(dir, { mode: 0o700 });
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    device_name: name, device_id: 'sync-' + name, enabled: false, hub_url: '',
    ...(fixtureWeb ? { web: { ...fixtureWeb, hub_url: hub.url, login_provider: 'google' } } : {}),
  }), { mode: 0o600 });

  const port = await freePort();
  return launchDsh({ name, home, env, port, overlay, configPath, frpLocalPort });
}

async function launchDsh(profile) {
  const { name, home, env, port, overlay, configPath, frpLocalPort } = profile;
  const authority = '127.0.0.1:' + port;
  const origin = 'http://' + authority;
  const child = spawn(dsh, ['web', '--patch', overlay, '--no-open', '--host', '127.0.0.1', '--port', String(port)],
    { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-3200); });
  const launchPath = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(name + ': DSH did not become ready')), 25_000);
    timer.unref();
    const fail = () => {
      clearTimeout(timer);
      const redacted = diagnostic.replace(/([?&]token=)[^&\s]+/g, '$1[redacted]');
      reject(new Error(name + ': DSH failed to launch\n' + redacted));
    };
    child.once('error', fail);
    child.once('exit', fail);
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk;
      const match = /^dsh web: (http:\/\/127\.0\.0\.1:[^\s]+)\s*$/m.exec(buffer);
      if (!match || !buffer.endsWith('\n')) return;
      clearTimeout(timer);
      child.stdout.removeAllListeners('data');
      child.stdout.resume();
      const url = new URL(match[1]);
      resolve(url.pathname + url.search);
    });
  });
  async function restart() {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    return launchDsh(profile);
  }
  return { port, authority, origin, launchPath, configPath, frpLocalPort, restart, dshHome: env.DSH_HOME };
}

async function mobilePairingSmoke() {
  const viewer = await startDsh('viewer');
  const target = await startDsh('target');
  const viewerCookie = await login(viewer);
  const cookie = await login(target);
  await googleLogin(viewer, viewerCookie);
  await googleLogin(target, cookie);
  assert.equal((await http(target, '/api/relay/pairing')).status, 401);
  assert.equal((await http(target, '/api/relay/tailcat/pairing')).status, 401);
  const disabled = await http(target, '/api/relay/tailcat/pairing', { cookie });
  assert.equal(disabled.status, 503);
  assert.equal(JSON.parse(disabled.text).error.code, 'mobile_tailcat_unavailable');
  const addresses = await http(target, '/api/relay/addresses', { cookie });
  assert.equal(addresses.status, 200);
  const qr = await http(target, '/api/relay/pairing', { cookie });
  assert.equal(qr.status, 200);
  const { svg, lanPort } = JSON.parse(qr.text);
  const state = JSON.parse(await readFile(join(target.dshHome, 'relay.json'), 'utf8'));
  const plugin = createRequire(join(pluginDir, 'package.json'));
  const runtime = createRequire(plugin.resolve('ai-hub-mobile-runtime/package.json'));
  const { pairingPayload } = runtime('./lib/relay/pairing-payload.cjs');
  const { text, payload } = pairingPayload(state, lanPort);
  assert.equal(JSON.parse(addresses.text).manual, 'http://127.0.0.1:' + lanPort);
  assert.equal(payload.directUrl, JSON.parse(addresses.text).manual);
  assert.ok(payload.routes?.some(route => route.name === 'FRP' && route.transport === 'tcp' && route.url === 'frp.example.test:6000'));
  // Compare without putting the QR ticket into test failure output.
  assert.ok(svg === await runtime('qrcode').toString(text, { type: 'svg', margin: 4, width: 1024, errorCorrectionLevel: 'M' }));
  assert.equal(payload.proto, 2);
  const wire = runtime('./lib/shared/e2ee.js');
  const key = wire.derivePairKey(Buffer.from(payload.ticket, 'base64url'), payload.instanceId);
  const aad = wire.pairAad(payload.instanceId);
  const deviceKey = randomBytes(32);
  const keyId = randomBytes(8).toString('hex');
  const sealed = wire.seal(key, Buffer.from(JSON.stringify({
    deviceKey: deviceKey.toString('base64url'), keyId,
    device: { name: 'Fixture phone', platform: 'ios' },
  })), aad);
  const pair = await fetch(payload.directUrl + '/__lan_pair', { method: 'POST',
    headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ instanceId: payload.instanceId, sealed: sealed.toString('base64') }) });
  assert.equal(pair.status, 200);
  const grant = JSON.parse(wire.open(key, Buffer.from((await pair.json()).sealed, 'base64'), aad));
  assert.ok(grant.ok && grant.deviceCredential && grant.instanceId === payload.instanceId);
  const path = '/api/mobile/v1/sessions';
  const ts = Date.now();
  const nonce = randomBytes(12).toString('base64url');
  const keys = wire.deriveSessionKeys(deviceKey);
  const sessions = await fetch(payload.directUrl + path, { signal: AbortSignal.timeout(10_000), headers: {
    authorization: 'Bearer ' + grant.deviceCredential, 'x-dsh-instance': payload.instanceId,
    'x-dsh-device': grant.deviceId, 'x-dsh-device-credential': grant.deviceCredential,
    'x-dsh-proto': '2', 'x-dsh-key-id': keyId, 'x-dsh-ts': String(ts), 'x-dsh-nonce': nonce,
    'x-dsh-sig': wire.sign(keys.sig, wire.canonicalString({ method: 'GET', path, ts, nonce })),
  } });
  assert.equal(sessions.status, 200);
  const { unwrapper } = runtime('./lib/shared/e2ee-request.js');
  const snapshot = await sessions.json();
  assert.equal(snapshot.env?.v, 2);
  const response = wire.open(keys.down, unwrapper(snapshot.env), wire.downAad('GET', path, ts, nonce));
  assert.ok(Array.isArray(JSON.parse(response).items));
  const mobileLog = await readFile(join(target.dshHome, 'cross-device', 'connections.jsonl'), 'utf8');
  const rows = mobileLog.trim().split('\n').map(line => JSON.parse(line));
  for (const [event, status] of [['mobile.qr', 401], ['mobile.qr', 200], ['mobile.tailcat_qr', 503],
    ['mobile.lookup_ticket', 200], ['mobile.issue_credential', 200]]) {
    assert.ok(rows.some(row => row.event === event && row.http_status === status && row.elapsed_ms >= 0),
      'missing phone diagnostic: ' + event + ' ' + status);
  }
  for (const value of [payload.ticket, payload.instanceId, grant.deviceCredential, payload.directUrl, 'frp.example.test', svg]) {
    assert.ok(!mobileLog.includes(value), 'phone diagnostics must omit endpoint and pairing material');
  }
  // The native helper contacts its rendezvous service to open a window.
  // Keep the normal mobile smoke test runnable on a loopback-only machine.
  if (process.argv.includes('--live-tailcat')) {
    const switched = await http(target, '/api/relay/tailcat/enabled', { method: 'POST', cookie, body: { enabled: true } });
    assert.equal(switched.status, 200);
    const qr = await http(target, '/api/relay/tailcat/pairing', { cookie, timeout: 30_000 });
    assert.equal(qr.status, 200);
    assert.equal(qr.headers['cache-control'], 'no-store');
    assert.ok(JSON.parse(qr.text).svg.startsWith('<svg'));
    const current = JSON.parse(await readFile(join(target.dshHome, 'relay.json'), 'utf8'));
    assert.equal(current.manualLanUrl, state.manualLanUrl);
  }
  const peerStatus = await waitForPeer(viewer, viewerCookie, s => s.devices.some(d => d.device_name === 'target'));
  assert.equal(peerStatus.login_provider, 'google');
  assert.equal(peerStatus.devices.length, 1);
  console.log('Mobile E2E OK: AI-HUB QR and encrypted phone pairing alongside Google Mac discovery');
}

function http(device, path, { method = 'GET', cookie, body, headers = {}, timeout = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      hostname: '127.0.0.1', port: device.port, path, method, headers: {
        host: device.authority, ...(cookie ? { cookie } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('error', cause => reject(new Error('HTTP response aborted at ' + path.split('?')[0] + ': ' +
        Buffer.byteLength(text) + '/' + (res.headers['content-length'] ?? 'unknown') + ' bytes', { cause })));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('DSH request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

async function login(device) {
  const response = await http(device, device.launchPath);
  assert.equal(response.status, 303, 'DSH native launch must redirect');
  return response.headers['set-cookie'][0].split(';', 1)[0];
}

function openMux(device, cookie) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: device.port, path: '/api/remote.mux', headers: {
      host: device.authority, origin: device.origin, cookie,
      connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64'),
    } });
    req.once('upgrade', (res, socket, head) => {
      socket.setTimeout(0);
      const client = new TestWebSocket(socket, head);
      resolve({ status: res.statusCode, socket: client.socket });
    });
    req.once('response', res => { res.resume(); resolve({ status: res.statusCode }); });
    req.setTimeout(10_000, () => req.destroy(new Error('DSH WebSocket handshake timed out')));
    req.once('error', reject);
    req.end();
  });
}

function api(device, cookie, path, body) {
  return http(device, localApi + path, {
    method: body === undefined ? 'GET' : 'POST', cookie, body,
    headers: { 'x-cross-device': '1', origin: device.origin },
  });
}

function ok(reply) {
  assert.equal(reply.status, 200, 'DSH plugin request failed: ' + reply.text);
  return JSON.parse(reply.text);
}

async function googleLogin(device, nativeCookie) {
  const started = await api(device, nativeCookie, '/google/start', {});
  const answer = ok(started);
  assert.deepEqual(Object.keys(answer), ['authorization_url']);
  const state = new URL(answer.authorization_url).searchParams;
  assert.equal(state.get('redirect_uri'), hub.url + '/api/v1/web/google/callback');
  const flowCookie = started.headers['set-cookie'][0].split(';', 1)[0];
  const callback = await fetch(hub.authorize(state), { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  assert.equal(callback.status, 303, 'signed test identity should be accepted');
  const handoff = new URL(callback.headers.get('location'));
  assert.equal(handoff.origin, device.origin);
  assert.equal(handoff.pathname, '/dsh-bridge-google');
  assert.equal(handoff.search, '');
  const html = await http(device, handoff.pathname, { cookie: nativeCookie + '; ' + flowCookie });
  assert.equal(html.status, 200);
  const payload = Object.fromEntries(new URLSearchParams(handoff.hash.slice(1)));
  assert.equal((await api(device, nativeCookie, '/google/complete', payload)).status, 403, 'missing flow cookie');
  const script = /<script>(.+)<\/script>/.exec(html.text)[1];
  const info = { textContent: '' };
  let fragmentCleared = false;
  await runInNewContext(script, {
    document: { getElementById: () => info }, location: handoff, URLSearchParams,
    history: { replaceState: (_state, _unused, path) => { assert.equal(path, '/dsh-bridge-google'); fragmentCleared = true; } },
    window: { close() {} }, setTimeout(fn) { fn(); },
    fetch: async (path, init) => {
      assert.ok(fragmentCleared, 'clear fragment before posting the grant');
      assert.equal(path, '/api/cross-device/web/google/complete');
      const result = await api(device, nativeCookie + '; ' + flowCookie, '/google/complete', JSON.parse(init.body));
      return new Response(result.text, { status: result.status });
    },
  });
  assert.match(info.textContent, /Google 登录完成/);
  const status = ok(await api(device, nativeCookie, '/status'));
  assert.equal(status.joined, true);
  assert.equal(status.login_provider, 'google');
  assert.ok(!Object.hasOwn(status, 'token'));
  assert.equal((await api(device, nativeCookie + '; ' + flowCookie, '/google/complete', payload)).status, 403, 'grant cannot replay');
}

async function waitForPeer(device, cookie, predicate) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const status = ok(await api(device, cookie, '/status'));
    if (predicate(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('Timed out waiting for device state');
}

async function portalLogin(issuer, subject) {
  const page = await http(issuer, '/remote');
  assert.equal(page.status, 200);
  assert.match(page.text, /使用 Google 登录/);
  assert.equal((await http(issuer, '/remote/api/devices')).status, 401);
  const form = await http(issuer, '/remote/auth/start', {
    method: 'POST', headers: { origin: issuer.origin, 'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  assert.equal(form.status, 303, 'Google start');
  const state = new URL(form.headers.location).searchParams;
  const bind = form.headers['set-cookie'][0].split(';', 1)[0];
  const callback = new URL(hub.authorize(state, subject));
  const verified = await http(issuer, callback.pathname + callback.search, {
    cookie: bind, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  assert.equal(verified.status, 303, 'Google callback binding');
  assert.equal(verified.headers.location, '/remote');
  const sess = verified.headers['set-cookie'].find(c => c.startsWith('__Host-dsh-portal='));
  assert.match(sess, /Path=\/; HttpOnly; Secure; SameSite=Lax/);
  return sess.split(';', 1)[0];
}

async function expectMuxClose(socket, action, label) {
  const disconnected = once(socket, 'close');
  let timeout;
  try {
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(label + ' did not close the portal WebSocket')), 5000);
    });
    await Promise.race([Promise.all([action(), disconnected]), deadline]);
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

async function browserPortalSmoke() {
  const target = await startDsh('target', hub.fixtureTarget);
  const targetOwner = await login(target);
  const control = { origin: portalOrigin, authority: new URL(portalOrigin).host, port: Number(new URL(hub.url).port) };
  const owner = await portalLogin(control, 'bridge-test-user');
  const stranger = await portalLogin(control, 'different-test-user');
  const secondOwner = await portalLogin(control, 'bridge-test-user');
  const before = await http(control, '/remote/api/devices', { cookie: owner });
  assert.equal(before.status, 200);
  assert.deepEqual(JSON.parse(before.text).devices, []);
  await waitForPeer(target, targetOwner, value => value.control_ready === true);
  assert.deepEqual(JSON.parse((await http(control, '/remote/api/devices', { cookie: owner })).text).devices, []);
  assert.equal((await api(target, targetOwner, '/portal-control', { enabled: true })).status, 200);
  await waitForPeer(target, targetOwner, value => value.control_ready === true);
  const choices = JSON.parse((await http(control, '/remote/api/devices', { cookie: owner })).text).devices;
  assert.equal(choices.length, 1);
  assert.equal(choices[0].device_name, 'target');
  assert.deepEqual(JSON.parse((await http(control, '/remote/api/devices', { cookie: stranger })).text).devices, []);
  const select = (cookie, device = control, origin = control.origin) => http(device, '/remote/api/open', {
    method: 'POST', cookie, body: { device_id: choices[0].device_id }, headers: { origin, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal((await select(stranger)).status, 404);
  assert.equal((await select(owner, control, 'https://unrelated.example.test')).status, 403);
  const result = await select(owner);
  assert.equal(result.status, 200);
  const entry = new URL(JSON.parse(result.text).entry_url);
  assert.match(entry.hostname, /^[a-f0-9]{32}\.views\.example\.test$/);
  assert.equal(entry.port, portalDataPort ? String(portalDataPort) : '');
  assert.equal(entry.pathname, '/_dsh/enter');
  assert.equal(entry.search, '');
  const view = { origin: entry.origin, authority: entry.host, port: control.port };
  assert.equal((await http(view, '/')).status, 401);
  assert.equal((await http(view, '/remote/api/devices', { cookie: owner })).status, 401);
  for (const authority of ['missing.views.example.test', view.authority.toUpperCase(), entry.hostname + '.' + (entry.port ? ':' + entry.port : ''), entry.hostname + (entry.port ? '' : ':443')]) {
    const alien = { ...view, authority };
    assert.equal((await http(alien, '/healthz')).status, 404, 'data domains must not fall through to the Hub');
  }
  assert.equal((await http(control, '/healthz')).status, 200, 'control host keeps existing Hub routes');
  const landing = await http(view, entry.pathname);
  assert.equal(landing.status, 200);
  const proof = { proof: entry.hash.slice(1) };
  const redeem = (origin) => http(view, entry.pathname, { method: 'POST', body: proof, headers: { origin, 'sec-fetch-site': 'same-origin' } });
  assert.equal((await redeem(control.origin)).status, 403);
  let redeemed, removed = false;
  const program = /<script>([^]*?)<\/script>/.exec(landing.text)?.[1];
  assert.ok(program, 'data origin has an entry script');
  await new Promise((resolve, reject) => {
    runInNewContext(program, {
      history: { replaceState: (_state, _title, uri) => { assert.equal(uri, entry.pathname); removed = true; } },
      location: { hash: entry.hash, replace(uri) { assert.equal(uri, '/'); resolve(); } },
      document: { getElementById: () => ({ set textContent(_) { reject(new Error('portal entry script failed')); } }) },
      fetch: async (route, init) => {
        try {
          assert.ok(removed, 'entry removes proof before making any request');
          assert.equal(route, entry.pathname);
          assert.equal(init.method, 'POST');
          assert.equal(init.referrerPolicy, 'origin');
          assert.deepEqual(JSON.parse(init.body), proof);
          redeemed = await redeem(view.origin);
          assert.equal(redeemed.status, 204);
          return { ok: true };
        } catch (error) { reject(error); throw error; }
      },
    });
  });
  assert.equal((await redeem(view.origin)).status, 401);
  const cookie = redeemed.headers['set-cookie'][0].split(';', 1)[0];
  assert.match(redeemed.headers['set-cookie'][0], /^__Host-dsh-view=.*; Path=\/; HttpOnly; Secure; SameSite=Strict/);
  const native = await http(view, '/', { cookie });
  assert.equal(native.status, 200);
  assert.match(native.text, /__DSH_BOOT__/);
  assert.match(native.text, /dsh-cross-device\/client\.js/);
  const scripts = [...native.text.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => match[1].replaceAll('&amp;', '&'));
  const entryScript = scripts.find(path => path.startsWith('./assets/') || path.startsWith('/assets/'));
  assert.ok(entryScript, 'native Web JS asset must be present');
  const assetPath = new URL(entryScript, view.origin).pathname;
  const localShell = await http(target, assetPath, { cookie: targetOwner });
  assert.equal(localShell.status, 200);
  const shell = await http(view, assetPath, { cookie });
  assert.equal(shell.text, localShell.text, 'relay must serve the full native JavaScript file');
  const combo = scripts.find(path => path.includes('plugins/??'));
  assert.ok(combo, 'native combined Web plugin must be present');
  assert.equal((await http(view, '/' + combo.replace(/^\//, ''), { cookie })).status, 200);
  assert.equal(shell.status, 200, 'can load the actual native Web JS');
  assert.match(shell.headers['content-type'], /javascript/);
  const second = new URL(JSON.parse((await select(owner)).text).entry_url);
  assert.notEqual(second.host, entry.host, 'each browser view has a fresh origin');
  assert.equal((await http({ ...view, authority: second.host }, '/', { cookie })).status, 401,
    'view cookies do not authenticate a different data origin');
  assert.equal((await http(view, localApi + '/status', { cookie, headers: {'sec-fetch-site':'same-origin'} })).status, 404);
  assert.deepEqual(JSON.parse((await http(view, viewContext, { cookie })).text), { view: 'remote', route: 'portal' });
  const active = await openMux(view, cookie);
  assert.equal(active.status, 101);
  const extra = new URL(JSON.parse((await select(secondOwner)).text).entry_url);
  const extraView = { origin: extra.origin, authority: extra.host, port: control.port };
  const another = await http(extraView, extra.pathname, {
    method: 'POST', body: { proof: extra.hash.slice(1) }, headers: { origin: extra.origin, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(another.status, 204);
  const extraCookie = another.headers['set-cookie'][0].split(';', 1)[0];
  const otherStream = await openMux(extraView, extraCookie);
  assert.equal(otherStream.status, 101);
  const logout = origin => http(control, '/remote/api/logout', { method: 'POST', cookie: secondOwner, headers: { origin }, body: {} });
  assert.equal((await logout(extra.origin)).status, 403, 'a data host cannot sign out the control portal');
  await expectMuxClose(otherStream.socket, async () => {
    const signedOut = await logout(control.origin);
    assert.equal(signedOut.status, 204);
    assert.match(signedOut.headers['set-cookie'][0], /Max-Age=0/);
  }, 'portal sign-out');
  assert.equal((await http(extraView, '/', { cookie: extraCookie })).status, 404);
  assert.equal((await http(control, '/remote/api/devices', { cookie: secondOwner })).status, 401);
  assert.equal((await http(view, '/', { cookie })).status, 200, 'another browser sign-out does not revoke this lease');
  assert.equal(active.socket.destroyed, false, 'another browser sign-out does not end this connection');
  await expectMuxClose(active.socket, async () => {
    assert.equal((await api(target, targetOwner, '/portal-control', { enabled: false })).status, 200);
  }, 'target revocation');
  assert.notEqual((await http(view, '/', { cookie })).status, 200);
  assert.deepEqual(JSON.parse((await http(control, '/remote/api/devices', { cookie: owner })).text).devices, []);
  console.log('Browser portal E2E OK: Google identity, explicit host opt-in, original DSH Web and WS, immediate revocation');
}

try {
  hub = await startGoogleHub();
  if (mobileMode) await mobilePairingSmoke();
  else if (portalMode) await browserPortalSmoke();
  else {
  const a = await startDsh('viewer');
  let b = await startDsh('target');
  assert.equal((await api(a, undefined, '/status')).status, 401);
  const aCookie = await login(a);
  let bCookie = await login(b);
  assert.equal((await http(a, localApi + '/status', { cookie: aCookie })).status, 403);
  assert.equal((await http(a, localApi + '/status', {
    cookie: aCookie, headers: { 'x-cross-device': '1', origin: b.origin },
  })).status, 403);
  await googleLogin(a, aCookie);
  await googleLogin(b, bCookie);
  if (!legacyMode) {
    assert.equal(ok(await api(b, bCookie, '/status')).connection_settings, undefined);
    for (const path of ['/settings', '/portal-control', '/pair/frp', '/pair/card']) {
      assert.equal((await api(b, bCookie, path, {})).status, 404);
    }
  }
  assert.equal((await stat(a.configPath)).mode & 0o777, 0o600);
  assert.equal((await api(b, bCookie, '/pairing/code', {})).status, 404);
  const unrelated = await call(hub.url, '/api/v1/devices/heartbeat', {
    method: 'POST', body: { device_id: 'unrelated', device_name: 'Not paired', platform: 'macos' },
  });
  assert.equal(unrelated.status, 200);
  const { devices } = await waitForPeer(a, aCookie, value => value.devices[0]?.status === 'online' && value.devices[0]?.web_enabled);
  assert.equal(devices.length, 1);
  const [peer] = devices;
  assert.equal(peer.device_name, 'target');
  assert.equal(ok(await api(b, bCookie, '/status')).remote_control_enabled, true);
  const target = { device_id: peer.device_id, ...(!legacyMode && testPath !== 'auto' && { preferred: testPath || 'frp' }) };
  assert.equal(peer.paired, true, 'same Google account is connectable before exchanging cards');
  if (coldFrpc) {
    assert.equal(process.platform, 'darwin');
    ok(await api(a, aCookie, '/open', target));
    const binaries = ['viewer', 'target'].map(name => join(temp, name, '.dsh/frpc/0.72.0', 'darwin-' + process.arch, 'frpc'));
    const deadline = Date.now() + 100000;
    while (!(await Promise.all(binaries.map(file => stat(file).then(s => s.isFile(), () => false)))).every(Boolean)) {
      assert.ok(Date.now() < deadline, 'automatic frpc installation must complete');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  const frp = frpMode && await startFrp(b.frpLocalPort);
  const viewer = ok(await api(b, bCookie, '/status')).devices.find(device => device.device_name === 'viewer');
  await waitForPeer(b, bCookie, value => value.control_ready === true);
  // Exercise the legacy TCP override without exchanging a card.
  if (frp) ok(await api(b, bCookie, '/pair/frp', { endpoint: frp.endpoint }));
  // Reuse the paired profile and open it remotely before anyone visits the target UI.
  b = await b.restart();
  await waitForPeer(a, aCookie, value => value.devices[0]?.web_enabled === true);
  if (frp) await waitForFrp(frp.remotePort);
  let expectedRoute = testPath || ((stcpMode || frp) ? 'frp' : 'hub');
  if (testPath === 'auto') {
    const results = await Promise.all([1, 2].map(async () => ok(await api(a, aCookie, '/latency', target))));
    const { routes, retry_ms } = results[0];
    assert.deepEqual(results[1].routes, routes);
    assert.ok(retry_ms > 0 && retry_ms <= 60001);
    assert.ok(routes.some(r => r.route === 'hub'));
    assert.ok(routes.every((r, i) => Number.isSafeInteger(r.rtt_ms) && r.rtt_ms > 0 && (!i || r.rtt_ms >= routes[i - 1].rtt_ms)));
    assert.equal(new Set(routes.map(r => r.route)).size, routes.length);
    assert.equal(hub.logs.filter(row => row.event === 'preview.open').length, 1);
    assert.equal(hub.logs.some(row => row.event === 'lease.open'), false);
    const ready = ok(await api(a, aCookie, '/status')).devices.find(d => d.device_id === target.device_id);
    assert.deepEqual(ready.routes, routes);
    assert.ok(!ready.route);
    assert.ok(routes.every(r => r.rtt_samples === 3 && r.rtt_spread_ms >= 0));
    assert.equal(routes.find(r => r.route === 'hub').path_kind, 'relay');
    const direct = routes.find(r => r.path_kind === 'direct');
    expectedRoute = results[0].recommended_route;
    assert.equal(expectedRoute, (direct || routes.find(r => r.path_kind === 'unknown') || routes[0]).route);
    console.log('Preflight routes', routes);
  }
  const entry = new URL(ok(await api(a, aCookie, '/open', target)).entry_url);
  assert.equal(entry.protocol, 'http:');
  assert.match(entry.hostname, /^[a-f0-9]{32}\.dsh-relay\.localhost$/);
  assert.equal(entry.pathname, '/dsh-relay-enter');
  assert.match(entry.hash, /^#[A-Za-z0-9_-]{43}$/);
  assert.equal(entry.search, '');
  assert.notEqual(entry.origin, b.origin);
  const view = { origin: entry.origin, authority: entry.host, port: Number(entry.port) };
  assert.equal((await http(view, '/')).status, 401, 'unclaimed view is not authenticated');
  const page = await http(view, entry.pathname, { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(ok(await api(a, aCookie, '/status')).devices.find(d => d.device_id === target.device_id).route, expectedRoute);
  assert.equal(page.status, 200, 'one-click handoff is served through the relay');
  const [_, handoffScript] = /<script>([^]*?)<\/script>/.exec(page.text);
  const body = { grant: entry.hash.slice(1) };
  let browserCookie, cleared = false;
  await new Promise((resolve, reject) => {
    runInNewContext(handoffScript, {
      history: { replaceState: (_state, _title, route) => { assert.equal(route, entry.pathname); cleared = true; } },
      location: { hash: entry.hash, replace(route) { assert.equal(route, '/'); resolve(); } },
      document: { getElementById: () => ({ set textContent(_) { reject(new Error('one-click browser handoff failed')); } }) },
      fetch: async (route, init) => {
        try {
          assert.ok(cleared, 'remove the capability from the URL before calling the handoff endpoint');
          assert.equal(route, entry.pathname);
          assert.equal(init.method, 'POST');
          assert.deepEqual(JSON.parse(init.body), body);
          const result = await http(view, route, { method: init.method, body: JSON.parse(init.body),
            headers: { origin: view.origin, 'sec-fetch-site': 'same-origin' } });
          assert.equal(result.status, 204, 'one-click handoff must authenticate');
          if (renewalTest) assert.doesNotMatch(result.headers['set-cookie'][0], /(?:Max-Age|Expires)=/i);
          browserCookie = result.headers['set-cookie'][0].split(';', 1)[0];
          return { ok: true };
        } catch (error) { reject(error); throw error; }
      },
    });
  });
  assert.notEqual(browserCookie, bCookie, 'native session cookie stays on target');
  assert.equal((await http(view, entry.pathname, { method: 'POST', body, headers: { origin: view.origin } })).status, 401, 'entry grant cannot be replayed');
  assert.equal((await http(view, localApi + '/status', { cookie: browserCookie })).status, 404);
  const context = ok(await http(view, viewContext, { cookie: browserCookie }));
  assert.equal(context.view, 'remote');
  assert.equal(context.route, expectedRoute);
  if (testPath === 'auto') {
    assert.ok(['relay', 'unknown', 'direct'].includes(context.path_kind));
    assert.equal(ok(await api(a, aCookie, '/status')).devices.find(d =>
      d.device_id === target.device_id).diagnostics.path_kind, context.path_kind);
  }
  if (!legacyMode) {
    const targetUpdate = ok(await api(b, bCookie, '/status')).plugin_update;
    const viewerUpdate = ok(await api(a, aCookie, '/status')).plugin_update;
    assert.notEqual(targetUpdate.current, viewerUpdate.current);
    assert.equal(context.plugin_update.current, targetUpdate.current);
    assert.equal(context.plugin_update.can_install, true);
    assert.ok(Object.hasOwn(context.plugin_update, 'latest'));
    assert.equal(Object.hasOwn(context.plugin_update, 'profile'), false);
    const stale = await http(view, '/plugins/dsh-cross-device/update/install', {
      method: 'POST', cookie: browserCookie, body: { version: '0.0.0' }, headers: { origin: view.origin },
    });
    assert.equal(stale.status, 409);
    assert.equal(JSON.parse(stale.text).error.code, 'update_changed');
  }
  const original = await http(view, '/', { cookie: browserCookie });
  assert.equal(original.status, 200);
  assert.ok(/__DSH_BOOT__/.test(original.text), 'expected a native DSH boot payload');
  assert.ok(original.text.includes('dsh-cross-device/client.js'), 'expected the target Web plugin bundle');
  if (managedFrp || stcpFailover) {
    const server = privateFrps || frp.frps;
    const disconnected = once(server, 'exit');
    server.kill('SIGTERM');
    await disconnected;
    // One new, idempotent read eventually succeeds over the surviving encrypted lease.
    let recovered = false;
    for (let attempt = 0; attempt < 20 && !recovered; attempt++) {
      const read = await http(view, '/', { cookie: browserCookie }).catch(() => ({}));
      if (read.status === 200) {
        recovered = ok(await api(a, aCookie, '/status')).devices.find(d => d.device_id === target.device_id)?.route === 'hub';
      }
      if (!recovered) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(recovered, 'same view must recover via mutually authenticated Hub after FRP disconnects');
    const afterFailover = ok(await http(view, viewContext, { cookie: browserCookie }));
    assert.equal(afterFailover.view, 'remote');
    assert.equal(afterFailover.route, 'hub');
    if (!legacyMode) {
      assert.equal(afterFailover.plugin_update.current, context.plugin_update.current);
      assert.equal(afterFailover.plugin_update.can_install, true);
    }
  }
  const { diagnostics } = ok(await api(a, aCookie, '/status')).devices.find(d => d.device_id === target.device_id);
  assert.match(diagnostics.connection_id, /^[a-f0-9]{24}$/);
  assert.ok(hub.logs.some(row => row.connection_id === diagnostics.connection_id && row.event === 'lease.open'));
  if (testPath === 'auto') {
    assert.equal(hub.logs.filter(row => row.event === 'preview.close').length, 1);
    const viewerLogs = await readFile(join(temp, 'viewer', '.dsh', 'cross-device', 'connections.jsonl'), 'utf8');
    assert.ok(!viewerLogs.trim().split('\n').map(JSON.parse).some(row =>
      row.connection_id === diagnostics.connection_id && row.event === 'route.measured'), 'reuse the fresh comparison');
  }
  if (testPath) {
    const deadline = Date.now() + 10000;
    for (;;) {
      const report = ok(await api(a, aCookie, '/diagnostics', {}));
      const rows = report.recent.filter(row => row.connection_id === diagnostics.connection_id);
      if (rows.some(row => row.event === 'view.opened' && row.route === expectedRoute) &&
          rows.some(row => row.event === 'carrier.accept' && row.route === expectedRoute)) break;
      assert.ok(Date.now() < deadline, 'both devices should report the same connection ID and carrier');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  for (const [name, event] of [['viewer', 'route.selected'], ['target', 'carrier.accept']]) {
    const lines = await readFile(join(temp, name, '.dsh', 'cross-device', 'connections.jsonl'), 'utf8');
    const connection = lines.trim().split('\n').map(JSON.parse).filter(row => row.connection_id === diagnostics.connection_id);
    assert.ok(connection.some(row => row.event === event));
    if (name === 'viewer' && !legacyMode) assert.ok(connection.some(row => row.event === 'view.lease_received' && row.elapsed_ms >= 0));
  }
  const active = await openMux(view, browserCookie);
  assert.equal(active.status, 101, 'expected the original DSH WebSocket over relay');
  assert.ok(active.socket);
  const closedStream = once(active.socket, 'close');
  if (renewalTest) {
    const unused = new URL(ok(await api(a, aCookie, '/open', target)).entry_url);
    const unusedView = { origin: unused.origin, authority: unused.host, port: Number(unused.port) };
    const unusedClaim = await http(unusedView, unused.pathname, { method: 'POST', body: { grant: unused.hash.slice(1) },
      headers: { origin: unused.origin, connection: 'close' } });
    assert.equal(unusedClaim.status, 204);
    await new Promise(resolve => setTimeout(resolve, testLeaseMs * 2 + 300));
    const events = hub.logs.filter(row => row.connection_id === diagnostics.connection_id);
    assert.equal(active.socket.destroyed, false, 'the original WebSocket survives two initial lease periods: ' +
      events.map(row => [row.event, row.reason, row.elapsed_ms].filter(Boolean).join('/')).join(', '));
    assert.equal((await http(view, '/', { cookie: browserCookie })).status, 200, 'same URL and session cookie still work');
    assert.ok(hub.logs.filter(row => row.connection_id === diagnostics.connection_id && row.event === 'lease.renew').length >= 2);
    assert.notEqual((await http(unusedView, '/', { cookie: unusedClaim.headers['set-cookie'][0].split(';', 1)[0] })
      .catch(() => ({}))).status, 200, 'a closed view expires independently');
  }
  bCookie = await login(b);
  ok(await api(b, bCookie, '/revoke', { device_id: viewer.device_id }));
  let closeTimer;
  try {
    await Promise.race([closedStream, new Promise((_, reject) => {
      closeTimer = setTimeout(() => { active.socket.destroy(); reject(new Error('revoked WS did not close')); }, 5000);
    })]);
  } finally { clearTimeout(closeTimer); }
  await waitForPeer(b, bCookie, value => value.control_ready && value.devices.length === 0);
  await waitForPeer(a, aCookie, value => value.joined === false);
  assert.notEqual((await api(a, aCookie, '/open', target)).status, 200, 'the target rejects a previously paired viewer');
  const staleView = await http(view, '/', { cookie: browserCookie }).catch(() => ({ status: 503 }));
  assert.notEqual(staleView.status, 200, 'old relay view cannot reconnect after revocation');
  console.log('Paired Web E2E OK:', expectedRoute, 'with automatic hosting after restart, native DSH and account-wide revocation');
  }
} finally {
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 3_000);
    try { await once(child, 'exit'); } finally { clearTimeout(kill); }
  }));
  await hub?.stop();
  await rm(temp, { recursive: true, force: true });
}
