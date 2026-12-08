// A cold Chrome navigation through the real portal proxy, Hub and host plugin.
// Only the origin page, identities and network delay are fixtures.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer as readBytes } from 'node:stream/consumers';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebDb } from '../apps/server/src/web-db.js';
import { WebRelay } from '../apps/server/src/web-relay.js';
import { createPortalProxy } from '../apps/server/src/web-portal-proxy.js';
import { createRelayController } from '../packages/dsh-cross-device/lib/relay-control.js';

const rtt = Number(process.env.RTT_MS ?? 80);
const samples = Number(process.env.SAMPLES ?? 3);
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
assert.ok(Number.isInteger(samples) && samples > 0 && Number.isFinite(rtt) && rtt >= 0);
const data = createHash('shake256', { outputLength: 1024 * 1024 }).update('bridge benchmark').digest();
const hash = bytes => createHash('sha256').update(bytes).digest('base64url');
const assets = [64, 96, 128, 192].map(kib => 'window.assetsLoaded++;'.padEnd(kib * 1024));
const scripts = assets.map((_, i) => `<script src="/assets/${i}.js"></script>`).join('');
const page = `<!doctype html><html><head><script>window.assetsLoaded = 0</script>${scripts}</head>
<body><main>Ready</main><script>
new PerformanceObserver(async (list, observer) => {
  const paint = list.getEntriesByName('first-contentful-paint')[0];
  if (!paint) return;
  observer.disconnect();
  const start = performance.now();
  const response = await fetch('/assets/body.bin');
  const bytes = await response.arrayBuffer();
  const ms = performance.now() - start;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const uploadStart = performance.now();
  const upload = await fetch('/api/session/uploadFileBinary', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes
  });
  await upload.arrayBuffer();
  const uploadMs = performance.now() - uploadStart;
  await fetch('/measurement', { method: 'POST', body: JSON.stringify({
    fcp: paint.startTime, ms, uploadMs, uploadStatus: upload.status, size: bytes.byteLength, assetsLoaded, digest: Array.from(new Uint8Array(digest))
  }) });
}).observe({ type: 'paint', buffered: true });
</script></body></html>`;
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Hold bytes for a one-way delay. Timers overlap, so delay never serializes TCP chunks.
function delayPipe(source, dest, delay) {
  const timers = new Set();
  function later(run) {
    const timer = setTimeout(() => { timers.delete(timer); if (!dest.destroyed) run(); }, delay);
    timers.add(timer);
  }
  source.on('data', chunk => later(() => { if (!dest.write(chunk)) source.pause(); }));
  dest.on('drain', () => source.resume());
  source.on('end', () => later(() => dest.end()));
  dest.on('close', () => { for (const timer of timers) clearTimeout(timer); source.destroy(); });
  source.on('error', () => dest.destroy());
}

const db = new DatabaseSync(':memory:');
const web = new WebDb(db, Date.now);
const device = web.signInGoogle({ deviceId: null, subject: 'bench', deviceName: 'bench' });
web.publishPresence(device.device_id, 'bench', null);
const relay = new WebRelay({ db: web, bodyLimit: 2048 });
const hub = http.createServer();
hub.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head));
const hubPort = await listen(hub);
let links = 0;
const link = net.createServer(client => {
  links++;
  const upstream = net.connect(hubPort, '127.0.0.1');
  client.setNoDelay(); upstream.setNoDelay();
  delayPipe(client, upstream, rtt / 2);
  delayPipe(upstream, client, rtt / 2);
});
const targetHub = 'http://127.0.0.1:' + await listen(link);
const origin = http.createServer(async (req, res) => {
  if (req.headers.cookie !== 'bench=owner') return res.writeHead(401).end();
  if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  if (req.url === '/api/session/uploadFileBinary' && req.method === 'POST') {
    if (Number(req.headers['content-length']) !== data.length) return res.writeHead(400).end();
    const received = await readBytes(req);
    return res.writeHead(received.equals(data) ? 200 : 422).end();
  }
  if (req.url === '/assets/body.bin') return res.writeHead(200, { 'content-length': data.length }).end(data);
  const id = /^\/assets\/(\d)\.js$/.exec(req.url)?.[1];
  if (assets[id]) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(assets[id]);
  res.writeHead(404).end();
});
const originUrl = 'http://127.0.0.1:' + await listen(origin);
const host = createRelayController({ webServer: { getOrigin: () => originUrl }, connection: {
  authenticatedUrl: url => url + '?bench', authorizeIndex: (_req, res) => res.writeHead(303, { 'set-cookie': 'bench=owner' }),
  requestRejection: () => undefined,
} });
const viewerId = randomBytes(24).toString('base64url');
const subjectHash = createHash('sha256').update('bench').digest('hex');
const identity = { hub: targetHub, token: device.token };
const rows = [];
try {
  host.enable(identity);
  host.setPortalAccess(identity, true);
  for (let i = 0; !host.ready(); i++) {
    if (i === 300) throw Error('Host did not register');
    await sleep(50);
  }
  for (let i = 0; i < samples; i++) {
    const authority = randomBytes(16).toString('hex') + '.dsh-relay.localhost:3080';
    const grant = randomBytes(32).toString('base64url');
    const lease = relay.openPortalLease({ viewerId, subjectHash, deviceId: device.device_id, authority,
      grantHash: hash(Buffer.from(grant, 'base64url')) });
    const externalOrigin = 'https://bench.views.example.test';
    const proxy = createPortalProxy({ authority, externalOrigin, grant, fingerprint: lease.fingerprint, mux: lease.mux,
      connectStream: async signal => {
        const raw = await relay.connectPortalStream(viewerId, lease.lease_id, { signal, mux: lease.mux });
        // Deliver rendezvous and ClientHello in separate TCP reads on both versions.
        // Legacy readers occasionally drop the first bytes if these are coalesced.
        await sleep(5, undefined, { signal });
        return raw;
      } });
    let report, fail;
    const measurement = new Promise((resolve, reject) => { report = resolve; fail = reject; });
    const front = http.createServer(async (req, res) => {
      res.once('finish', () => {
        if (process.env.BENCH_TRACE) console.log(req.method, req.url, res.statusCode);
        if (res.statusCode !== 200 && req.url !== '/favicon.ico') fail(Error(req.url + ' returned ' + res.statusCode));
      });
      if (req.url === '/measurement' && req.method === 'POST') {
        let body = ''; for await (const chunk of req) body += chunk;
        res.end(); report(JSON.parse(body)); return;
      }
      // Same role as a TLS reverse proxy, restricted to this isolated loopback fixture.
      for (let n = 0; n < req.rawHeaders.length; n += 2) {
        const name = req.rawHeaders[n].toLowerCase();
        if (name === 'host') req.rawHeaders[n + 1] = new URL(externalOrigin).host;
        if (name === 'origin' && req.rawHeaders[n + 1] === 'http://127.0.0.1:' + port) req.rawHeaders[n + 1] = externalOrigin;
      }
      try { await proxy.activate(); await proxy.request(req, res); }
      catch (error) { if (process.env.BENCH_TRACE) console.log(error.message); res.writeHead(502).end(); }
    });
    const port = await listen(front);
    const profile = await mkdtemp(join(tmpdir(), 'bridge-bench-'));
    const before = links;
    const browser = spawn(chrome, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
      '--no-proxy-server', '--user-data-dir=' + profile, 'http://127.0.0.1:' + port], { stdio: 'ignore' });
    const exited = once(browser, 'exit');
    const cancel = new AbortController();
    try {
      const row = await Promise.race([measurement, exited.then(() => { throw Error('Chrome exited early'); }),
        sleep(90000, null, { signal: cancel.signal }).then(() => { throw Error('No paint/transfer measurement'); })]);
      assert.equal(row.assetsLoaded, assets.length);
      assert.equal(row.size, data.length);
      assert.equal(row.uploadStatus, 200);
      assert.equal(Buffer.from(row.digest).toString('base64url'), hash(data));
      rows.push({ fcpMs: row.fcp, downloadMiBps: 1000 / row.ms, uploadMiBps: 1000 / row.uploadMs, dataConnections: links - before });
      console.log(JSON.stringify(rows.at(-1)));
    } finally {
      cancel.abort();
      browser.kill(); await exited.catch(() => {});
      proxy.close(); relay.closePortalLease(viewerId, lease.lease_id);
      front.closeAllConnections(); front.close();
      await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }
  const median = key => rows.map(row => row[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
  console.log(JSON.stringify({ samples, rtt, medianFcpMs: median('fcpMs'), downloadMiBps: median('downloadMiBps'), uploadMiBps: median('uploadMiBps') }));
} finally { host.close(); relay.close(); hub.close(); link.close(); origin.close(); db.close(); }
