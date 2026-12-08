import assert from 'node:assert/strict';
import test from 'node:test';
import { HubHub } from '../src/hub.js';

test('cancelling one viewer leaves the next command for the same host live', async t => {
  const hub = new HubHub();
  t.after(() => hub.close());
  const firstViewer = new AbortController();

  const firstPoll = hub.park('host', 5000);
  const first = hub.dispatch('host', 'session.fetch', { sessionId: 'first' }, 5000, firstViewer.signal);
  const { command: firstCommand } = await firstPoll;
  const secondPoll = hub.park('host', 5000);
  const second = hub.dispatch('host', 'session.fetch', { sessionId: 'second' });
  const { command: secondCommand } = await secondPoll;

  firstViewer.abort();
  assert.throws(() => hub.complete(firstCommand.id, 'host', { ok: true }), { code: 'unknown_command' });
  await assert.rejects(first, { name: 'AbortError' });
  const reply = { ok: true, result: { sessionId: 'second' } };
  hub.complete(secondCommand.id, 'host', reply);
  assert.deepEqual(await second, reply);
  assert.equal(hub.pending.size, 0);
});
