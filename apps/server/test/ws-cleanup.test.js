import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { WebSocketHub } from '../src/ws.js';
import { CLIENT_OPCODE, encodeClientFrame, parseServerFrame } from './ws-client.js';

function acceptSocket(t, final) {
  const hub = new WebSocketHub();
  const writes = [];
  const socket = new Duplex({
    allowHalfOpen: true,
    read() {},
    write(chunk, _encoding, done) { writes.push(chunk); done(); },
    final,
  });
  t.after(() => { hub.close(); socket.destroy(); });
  const req = { headers: {
    upgrade: 'websocket', connection: 'Upgrade',
    'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  } };
  hub.accept(req, socket, Buffer.alloc(0), { deviceId: 'mac' });
  return { hub, socket, writes };
}

test('a sync peer FIN releases its connection and heartbeat immediately', async t => {
  const { hub, socket } = acceptSocket(t);
  socket.push(null);
  await new Promise(resolve => socket.once('end', resolve));
  assert.equal(hub.size, 0);
  assert.equal(hub.byDevice.size, 0);
  assert.equal(hub.timer, null);
  assert.equal(socket.destroyed, true);
});

test('a sync peer Close is echoed and a stalled final write is bounded', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, socket, writes } = acceptSocket(t, () => {});
  const close = Buffer.from([0x03, 0xe9]); // 1001 Going Away
  socket.emit('data', encodeClientFrame(CLIENT_OPCODE.close, close));
  const { frame } = parseServerFrame(writes.at(-1));
  assert.equal(frame.opcode, CLIENT_OPCODE.close);
  assert.deepEqual(frame.payload, close);
  assert.equal(hub.size, 0);
  assert.equal(hub.timer, null);
  assert.equal(socket.destroyed, false);
  t.mock.timers.tick(1000);
  assert.equal(socket.destroyed, true);
});
