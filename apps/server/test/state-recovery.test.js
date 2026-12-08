import test from 'node:test';
import assert from 'node:assert/strict';
import { StateHistory } from '../src/state-history.js';
import { startHub, call } from './helpers.js';

test('read cursors recover after missed changes, isolate Google scopes and reset on eviction or restart', () => {
  const history = new StateHistory(2);
  const rows = [{ device_id: 'a', status: 'online' }, { device_id: 'b', status: 'online' }];
  const page = history.read('one', 'start', rows);
  history.touch('one', 'b');
  const caught = history.read('one', page.cursor, rows);
  assert.deepEqual(caught.devices, [rows[1]]);
  assert.equal(caught.base, page.cursor);
  assert.equal(history.read('two', page.cursor, []).mode, 'snapshot');
  history.touch('one', 'b');
  history.touch('one', 'a');
  assert.equal(history.read('one', page.cursor, rows).mode, 'snapshot');
  assert.equal(new StateHistory().read('one', caught.cursor, rows).mode, 'snapshot');
});

test('sidebar catches up changes made during a disconnect and Google discovery does not mix sync credentials', async t => {
  const hub = await startHub();
  t.after(() => hub.stop());
  const get = path => call(hub.url, path);
  const post = (path, body) => call(hub.url, path, { method: 'POST', body });
  await post('/api/v1/devices/heartbeat', { device_id: 'test', device_name: 'Fixture', platform: 'macos' });
  const page = (await get('/api/v1/sidebar?since=start')).json;
  assert.equal(page.mode, 'snapshot');
  await post('/api/v1/sessions/sync', { device_id: 'test', sessions: [{ session_id: 's', title: 'Fixture session' }] });
  await post('/api/v1/sessions/s/messages', { device_id: 'test', messages: [{ msg_id: 'm', role: 'user', content: 'fixture' }] });
  const delta = (await get('/api/v1/sidebar?since=' + page.cursor)).json;
  assert.equal(delta.mode, 'delta');
  assert.equal(delta.devices[0].sessions[0].latest_seq, 1);
  assert.deepEqual((await get('/api/v1/sidebar?since=' + delta.cursor)).json.devices, []);
  const other = hub.app.db.web.signInGoogle({ deviceId: null, subject: 'other', deviceName: 'other' });
  const isolated = await call(hub.url, '/api/v1/web/relay/devices?since=' + delta.cursor, { token: other.token });
  assert.equal(isolated.json.mode, 'snapshot');
  assert.deepEqual(isolated.json.devices, []);
});

test('steady Google heartbeats keep the cursor valid; renaming sends one detail and expiration only updates membership status', async t => {
  let time = Date.now()
  const hub = await startHub({ now: () => new Date(time) })
  t.after(() => hub.stop())
  const device = name => hub.app.db.web.signInGoogle({ deviceId: null, subject: 'group', deviceName: name })
  const viewer = device('Viewer'), peer = device('Mac')
  const beat = name => call(hub.url, '/api/v1/web/presence', { method: 'POST', token: peer.token, body: { device_name: name, web_url: null } })
  const list = async since => (await call(hub.url, '/api/v1/web/relay/devices?since=' + since, { token: viewer.token })).json
  await beat('Mac')
  const initial = await list('start')
  for (let i = 0; i < 3; i++) await beat('Mac')
  const same = await list(initial.cursor)
  assert.equal(same.cursor, initial.cursor)
  assert.deepEqual(same.devices, [])
  await beat('Changed')
  const renamed = await list(same.cursor)
  assert.deepEqual(renamed.devices.map(d => d.device_name), ['Changed'])
  time += 300_000
  const expired = await list(renamed.cursor)
  assert.deepEqual(expired.devices, [])
  assert.equal(expired.members[0].status, 'offline')
})

test('replayed metadata is acknowledged with zero SQLite changes and no sidebar invalidation', async t => {
  const hub = await startHub()
  t.after(() => hub.stop())
  const post = (route, body) => call(hub.url, '/api/v1/' + route, { method: 'POST', body })
  await post('devices/heartbeat', { device_id: 'mac', device_name: 'Mac', platform: 'macos' })
  const payload = { device_id: 'mac', sessions: [{ session_id: 's', title: 'same' }] }
  assert.deepEqual((await post('sessions/sync', payload)).json.empty_message_sessions, ['s'])
  const page = (await call(hub.url, '/api/v1/sidebar?since=start')).json
  const writes = () => hub.app.db.database.prepare('SELECT total_changes() AS count').get().count
  const before = writes()
  const replay = (await post('sessions/sync', payload)).json
  assert.deepEqual(replay.accepted, ['s'])
  assert.deepEqual(replay.changed, [])
  assert.deepEqual(replay.empty_message_sessions, ['s'])
  assert.equal(writes(), before)
  assert.deepEqual((await call(hub.url, '/api/v1/sidebar?since=' + page.cursor)).json.devices, [])
  await post('devices/heartbeat', { device_id: 'other', device_name: 'Other', platform: 'macos' })
  const mixed = (await post('sessions/sync', { device_id: 'other', sessions: [...payload.sessions, { session_id: 'own' }] })).json
  assert.deepEqual(mixed.accepted, ['own'])
  assert.deepEqual(mixed.rejected, ['s'])
})
