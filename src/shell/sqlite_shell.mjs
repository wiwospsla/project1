import { DatabaseSync } from 'node:sqlite';
import { ok, err, skip, canonicalStringify } from '../core/adt.mjs';
import { createInitialState, step, stateHash } from '../core/kernel.mjs';
import { projectFourViews } from '../core/views.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE, event_json TEXT, state_hash TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS snapshots(seq INTEGER PRIMARY KEY, state_json TEXT, state_hash TEXT);
`;

const adtOf = (effects, advanced, seq) => {
  if (advanced) return ok({ seq });
  const first = effects[0];
  if (first.type === 'SKIPPED') return skip(first.reason);
  return err(first.code, first.eventId);
};

export const createShell = ({ dbPath, clock = () => Date.now(), rand = () => Math.random(), worldId = 'world', ruleVersion = 1 } = {}) => {
  const writeDb = new DatabaseSync(dbPath);
  const readers = [];
  let closed = false;
  writeDb.exec('PRAGMA journal_mode = WAL;');
  writeDb.exec(SCHEMA);

  const replay = () => {
    let s = createInitialState({ worldId, ruleVersion });
    for (const row of writeDb.prepare('SELECT event_json FROM events ORDER BY seq').all()) {
      s = step(s, JSON.parse(row.event_json))[0];
    }
    return s;
  };

  let state = replay();
  const insertEvent = writeDb.prepare('INSERT INTO events(seq, event_id, event_json, state_hash, created_at) VALUES (?, ?, ?, ?, ?)');
  const insertSnap = writeDb.prepare('INSERT INTO snapshots(seq, state_json, state_hash) VALUES (?, ?, ?)');

  const withId = (event) => {
    const plain = event !== null && typeof event === 'object' && !Array.isArray(event);
    if (!plain || typeof event.eventId === 'string') return event;
    return { ...event, eventId: 'auto-' + clock() + '-' + Math.floor(rand() * 1e9) };
  };

  const dispatch = (rawEvent) => {
    if (closed) return { adt: err('SHELL_CLOSED', null), seq: state.seq, stateHash: stateHash(state), effects: [] };
    const event = withId(rawEvent);
    const [next, effects] = step(state, event);
    const advanced = next.seq > state.seq;
    if (!advanced) return { adt: adtOf(effects, false, state.seq), seq: state.seq, stateHash: stateHash(state), effects };
    const hash = stateHash(next);
    const at = clock();
    writeDb.exec('BEGIN IMMEDIATE');
    try {
      insertEvent.run(next.seq, event.eventId, canonicalStringify(event), hash, Number.isSafeInteger(at) ? at : 0);
      insertSnap.run(next.seq, canonicalStringify(next), hash);
      writeDb.exec('COMMIT');
    } catch (e) {
      writeDb.exec('ROLLBACK');
      return { adt: err('PERSIST_FAILED', String(e && e.message)), seq: state.seq, stateHash: stateHash(state), effects: [] };
    }
    state = next;
    return { adt: adtOf(effects, true, next.seq), seq: next.seq, stateHash: hash, effects };
  };

  const failBatch = (adt) => ({ adt, seq: state.seq, stateHash: stateHash(state), effects: [] });

  // Atomic batch: dry-run in memory, then events + snapshots + afterEventsInTx writes share ONE transaction on writeDb.
  const dispatchBatchWithTx = (rawEvents, afterEventsInTx) => {
    if (closed) return failBatch(err('SHELL_CLOSED', null));
    if (!Array.isArray(rawEvents) || typeof afterEventsInTx !== 'function') return failBatch(err('BAD_BATCH_ARGS', 'args'));
    const planned = [];
    const effects = [];
    let cur = state;
    for (const raw of rawEvents) {
      const event = withId(raw);
      const [next, fx] = step(cur, event);
      if (next.seq <= cur.seq) return { ...failBatch(adtOf(fx, false, cur.seq)), effects: fx };
      planned.push({ event, next, hash: stateHash(next) });
      effects.push(...fx);
      cur = next;
    }
    writeDb.exec('BEGIN IMMEDIATE');
    try {
      for (const p of planned) {
        const at = clock();
        insertEvent.run(p.next.seq, p.event.eventId, canonicalStringify(p.event), p.hash, Number.isSafeInteger(at) ? at : 0);
        insertSnap.run(p.next.seq, canonicalStringify(p.next), p.hash);
      }
      const after = afterEventsInTx(writeDb, cur);
      if (!after || after.tag !== 'OK') {
        writeDb.exec('ROLLBACK');
        return failBatch(after && after.tag ? after : err('AFTER_TX_REJECTED', null));
      }
      writeDb.exec('COMMIT');
    } catch (e) {
      try {
        writeDb.exec('ROLLBACK');
      } catch (e2) {
        // no active transaction
      }
      return failBatch(err('PERSIST_FAILED', String(e && e.message)));
    }
    state = cur;
    return { adt: ok({ seq: cur.seq }), seq: cur.seq, stateHash: stateHash(cur), effects };
  };

  const openReadOnlyDb = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    readers.push(db);
    return db;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    for (const r of readers) {
      try {
        r.close();
      } catch (e) {
        // already closed by the caller
      }
    }
    writeDb.close();
  };

  return {
    dispatch,
    dispatchBatchWithTx,
    getReadOnlyViews: (opts) => projectFourViews(state, opts),
    openReadOnlyDb,
    rebuildFromLog: () => stateHash(replay()),
    getStateHash: () => stateHash(state),
    getSeq: () => state.seq,
    close,
  };
};
