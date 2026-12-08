import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.js';
import { call, startHub } from './helpers.js';

async function openStore(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'session-store-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return new Store({ dataDir }).load();
}

test('full sync keeps the newer stored copy of a session present in an older snapshot', async (t) => {
  const store = await openStore(t);
  const updatedAt = '2026-11-20T10:00:00Z';
  await store.syncSessions({ deviceId: 'mac', sessions: [
    { id: 'keep', title: 'new title', updatedAt }, { id: 'gone', updatedAt },
  ] });
  const result = await store.syncSessions({ deviceId: 'mac', full: true, sessions: [
    { id: 'keep', title: 'old title', updatedAt: '2026-11-19T10:00:00Z' },
  ] });
  assert.deepEqual(result.skipped, ['keep']);
  assert.deepEqual(result.removed, ['gone']);
  const restarted = await new Store({ dataDir: store.dataDir }).load();
  assert.equal(restarted.getSession('keep').title, 'new title');
  assert.equal(restarted.getSession('gone'), null);
});

test('a rejected batch leaves the previous revision intact through the next write and restart', async (t) => {
  const store = await openStore(t);
  await store.syncSessions({ deviceId: 'mac', sessions: [{ id: 'notes', title: 'original' }] });
  const previousRevision = store.revision;
  await assert.rejects(store.syncSessions({ deviceId: 'mac', sessions: [
    { id: 'notes', title: 'uncommitted' }, { title: 'missing id' },
  ] }), { code: 'invalid_session_id' });
  assert.equal(store.getSession('notes').title, 'original');
  assert.equal(store.revision, previousRevision);
  await store.syncSessions({ deviceId: 'mac', sessions: [{ id: 'unrelated' }] });
  const restarted = await new Store({ dataDir: store.dataDir }).load();
  assert.equal(restarted.getSession('notes').title, 'original');
  assert.equal(restarted.revision, previousRevision + 1);
});

test('failed persistence leaves deletion and device token rotation uncommitted', async (t) => {
  const store = await openStore(t);
  const registered = await store.registerDevice({ name: 'mac' });
  await store.syncSessions({ deviceId: registered.device.id, sessions: [{ id: 'notes' }] });
  const temporaryPath = store.file + '.tmp';
  await mkdir(temporaryPath);
  await assert.rejects(store.deleteSession('notes'), { code: 'EISDIR' });
  await assert.rejects(store.registerDevice({ name: 'mac' }), { code: 'EISDIR' });
  assert.equal(store.getSession('notes').id, 'notes');
  assert.equal(store.findDeviceByToken(registered.token).id, registered.device.id);
  await rm(temporaryPath, { recursive: true });
  await store.registerDevice({ name: 'second device' });
  const restarted = await new Store({ dataDir: store.dataDir }).load();
  assert.equal(restarted.getSession('notes').id, 'notes');
  assert.equal(restarted.findDeviceByToken(registered.token).id, registered.device.id);
});

test('readers see the committed snapshot while a write is pending', async (t) => {
  const store = await openStore(t);
  const writing = store.syncSessions({ deviceId: 'mac', sessions: [{ id: 'notes' }] });
  // The queued mutation has run by the next microtask, before its async file I/O completes.
  await Promise.resolve();
  const during = store.getSession('notes');
  await writing;
  assert.equal(during, null);
  assert.equal(store.getSession('notes').id, 'notes');
});

test('concurrent registrations of the same name rotate one device token', async (t) => {
  const store = await openStore(t);
  const [first, second] = await Promise.all([
    store.registerDevice({ name: 'mac' }), store.registerDevice({ name: 'mac' }),
  ]);
  assert.equal(first.rotated, false);
  assert.equal(second.rotated, true);
  assert.equal(first.device.id, second.device.id);
  assert.equal(store.listDevices().length, 1);
  assert.equal(store.findDeviceByToken(first.token), null);
  assert.equal(store.findDeviceByToken(second.token).id, first.device.id);
});

test('session list pages follow display order, including ties, after a numeric revision filter', async (t) => {
  const hub = await startHub();
  t.after(() => hub.stop());
  const { store } = hub.app;
  const older = '2026-11-19T12:00:00Z';
  const newer = '2026-11-20T12:00:00Z';
  const sync = (deviceId, sessions) => store.syncSessions({ deviceId, sessions });
  await sync('mac', [{ id: 'archived', title: 'Notes', updatedAt: older }]);
  const since = store.revision;
  await sync('mac', [
    { id: 'old', title: 'Notes', updatedAt: older },
    { id: 'b', title: 'Notes', updatedAt: newer },
    { id: 'a', title: 'Notes', updatedAt: newer },
    { id: 'unrelated', title: 'Other', updatedAt: newer },
  ]);
  await sync('second', [{ id: 'elsewhere', title: 'Notes', updatedAt: newer }]);

  const readPage = async (cursor) => {
    const params = new URLSearchParams({ limit: '1', device: 'mac', q: 'notes' });
    if (cursor != null) params.set('cursor', cursor);
    const result = await call(hub.url, '/v1/sessions?' + params);
    assert.equal(result.status, 200);
    return result.json;
  };
  for (const [cursor, expected] of [[null, ['a', 'b', 'archived', 'old']], [since, ['a', 'b', 'old']]]) {
    let next = cursor;
    for (const id of expected) {
      const page = await readPage(next);
      assert.deepEqual(page.sessions.map(s => s.id), [id]);
      next = page.nextCursor;
      if (id !== expected.at(-1)) assert.ok(next);
    }
    assert.equal(next, null);
  }
  assert.deepEqual((await readPage(store.revision)).sessions, []);
});

test('identical snapshots preserve the file, revision and device checkpoint; deletion invalidates only its owner', async t => {
  const store = await openStore(t);
  const mac = (await store.registerDevice({ name: 'Mac' })).device.id;
  const other = (await store.registerDevice({ name: 'Other' })).device.id;
  const otherCheckpoint = store.checkpoint(other);
  const session = { id: 's', updatedAt: '2026-11-01T10:00:00Z', messages: [{ role: 'user', text: 'Hi' }] };
  const first = await store.syncSessions({ deviceId: mac, sessions: [session] });
  // Any attempted atomic write now fails.
  await mkdir(store.file + '.tmp');
  const replay = await store.syncSessions({ deviceId: mac, full: true, sessions: [session] });
  assert.deepEqual(replay.accepted, ['s']);
  assert.deepEqual(replay.changed, []);
  assert.equal(replay.cursor, first.cursor);
  assert.equal(replay.checkpoint, first.checkpoint);
  await rm(store.file + '.tmp', { recursive: true });
  const changed = await store.syncSessions({ deviceId: mac, sessions: [{ ...session, messages: [{ role: 'user', text: 'Edited' }] }] });
  assert.deepEqual(changed.changed, ['s']);
  assert.equal(changed.baseCheckpoint, first.checkpoint);
  await store.deleteSession('s');
  assert.notEqual(store.checkpoint(mac), changed.checkpoint);
  assert.equal(store.checkpoint(other), otherCheckpoint);
})
