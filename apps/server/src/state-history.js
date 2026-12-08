import { randomBytes } from 'node:crypto';

// Keep invalidations only. The authoritative rows and their ordering always come
// from the current authorized DB read, including online status derived from time.
export class StateHistory {
  constructor(capacity = 256) {
    this.capacity = capacity;
    this.scopes = new Map();
  }

  journal(scope) {
    let journal = this.scopes.get(scope);
    if (journal) this.scopes.delete(scope);
    else {
      if (this.scopes.size >= 128) this.scopes.delete(this.scopes.keys().next().value);
      journal = { epoch: randomBytes(12).toString('hex'), seq: 0, ids: [] };
    }
    this.scopes.set(scope, journal);
    return journal;
  }

  touch(scope, id) {
    const journal = this.scopes.get(scope);
    if (!journal) return; // A first reader always gets a full snapshot.
    journal.seq++;
    journal.ids.push(id);
    if (journal.ids.length > this.capacity) journal.ids.shift();
  }

  read(scope, since, rows, expand = row => row, member = row => ({ device_id: row.device_id, status: row.status })) {
    const journal = this.journal(scope);
    const cursor = journal.epoch + '.' + journal.seq;
    const match = /^([a-f0-9]{24})\.(0|[1-9]\d{0,15})$/.exec(since);
    const seq = match && Number(match[2]);
    if (!match || match[1] !== journal.epoch || seq > journal.seq || seq < journal.seq - journal.ids.length) {
      return { cursor, mode: 'snapshot', devices: rows.map(expand) };
    }
    const changed = new Set(journal.ids.slice(journal.ids.length - (journal.seq - seq)));
    return { cursor, base: since, mode: 'delta', devices: rows.filter(row => changed.has(row.device_id)).map(expand),
      members: rows.map(member) };
  }
}
