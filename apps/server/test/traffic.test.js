import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { call, INSTANCE_TOKEN, startHub } from './helpers.js';
import { CLIENT_OPCODE, encodeClientFrame, openWebSocket } from './ws-client.js';

async function fixture(t) {
  const journal = [];
  const hub = await startHub({
    logger: { info: line => journal.push(JSON.parse(line)), error: console.error },
    wsPingIntervalMs: 600_000,
  });
  t.after(() => hub.stop());
  return { ...hub, journal };
}

test('shutdown logs one redacted summary matching both sides of a pipelined TCP connection', async t => {
  const { app, journal } = await fixture(t);
  const socket = connect(app.server.address().port, '127.0.0.1');
  t.after(() => socket.destroy());
  const body = JSON.stringify({ name: 'private-device-测试' });
  const input = [
    'POST /v1/devices/register HTTP/1.1', 'Host: private.example.test',
    'Authorization: Bearer ' + INSTANCE_TOKEN, 'Content-Length: ' + Buffer.byteLength(body), '',
    body + 'GET /v1/sessions/private-session?token=private-query HTTP/1.1',
    'Host: private.example.test', 'Connection: close', '', '',
  ].join('\r\n');
  socket.resume();
  socket.write(input);
  await once(socket, 'close');
  await Promise.all([app.close(), app.close()]);
  assert.equal(journal.length, 1);
  const [row] = journal;
  assert.equal(row.event, 'traffic.summary');
  assert.equal(row.component, 'hub');
  assert.equal(row.connections_opened, 1);
  assert.equal(row.active_connections, 0);
  assert.equal(row.bytes_in, Buffer.byteLength(input));
  assert.equal(row.bytes_out, socket.bytesRead);
  assert.equal(row.http_requests, 2);
  assert.equal(row.http_completed, 2);
  assert.equal(row.http_aborted, 0);
  assert.equal(row.http_4xx, 1);
  assert.equal(row.http_5xx, 0);
  assert.ok(Number.isInteger(row.http_avg_ms) && row.http_avg_ms >= 0);
  assert.doesNotMatch(JSON.stringify(row), /private|test-instance-token|127\.0\.0\.1|\/v1\//);
});

test('open WebSockets contribute only new bytes each minute, with no idle summaries', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { url, journal } = await fixture(t);
  const client = await openWebSocket(url, { token: INSTANCE_TOKEN, deviceId: 'private-device' });
  t.after(() => client.socket.destroy());
  await client.nextJson();
  t.mock.timers.tick(60_000);
  assert.equal(journal.length, 1);
  assert.equal(journal[0].active_connections, 1);
  assert.equal(journal[0].upgrade_requests, 1);
  assert.equal(journal[0].http_requests, 0);
  assert.equal(journal[0].bytes_in, client.socket.bytesWritten);
  assert.equal(journal[0].bytes_out, client.socket.bytesRead);
  t.mock.timers.tick(60_000);
  assert.equal(journal.length, 1);

  const ping = encodeClientFrame(CLIENT_OPCODE.ping, 'private-payload');
  client.socket.write(ping);
  const pong = await client.nextFrame();
  assert.equal(pong.opcode, CLIENT_OPCODE.pong);
  t.mock.timers.tick(60_000);
  assert.equal(journal.length, 2);
  assert.equal(journal[1].bytes_in, ping.length);
  assert.equal(journal[1].bytes_out, pong.payload.length + 2);
  assert.equal(journal[1].upgrade_requests, 0);
  assert.equal(journal[1].connections_opened, 0);
  assert.doesNotMatch(JSON.stringify(journal), /private|test-instance-token/);
});

test('an interrupted event stream reports an abort without a completed response', async t => {
  const { app, journal } = await fixture(t);
  const request = once(app.server, 'request');
  const socket = connect(app.server.address().port, '127.0.0.1');
  t.after(() => socket.destroy());
  socket.write('GET /v1/events?token=' + INSTANCE_TOKEN + ' HTTP/1.1\r\nHost: localhost\r\n\r\n');
  const [, res] = await request;
  const closed = once(res, 'close');
  await once(socket, 'data');
  socket.destroy();
  await closed;
  await app.close();
  assert.equal(journal[0].http_aborted, 1);
  assert.equal(journal[0].http_completed, 0);
  assert.equal(journal[0].http_avg_ms, null);
  assert.ok(journal[0].bytes_out > 0);
});

test('a failed journal write does not stop requests or carry totals into the next window', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const rows = [];
  const hub = await startHub({ logger: { info(line) {
    rows.push(JSON.parse(line));
    throw Error('unavailable');
  } } });
  t.after(() => hub.stop());
  await call(hub.url, '/missing');
  t.mock.timers.tick(60_000);
  assert.equal((await call(hub.url, '/healthz')).status, 200);
  await hub.app.close();
  assert.deepEqual(rows.map(row => [row.http_requests, row.http_4xx]), [[1, 1], [1, 0]]);
});
