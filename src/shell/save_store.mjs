import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ok, err, sha256, canonicalStringify, isPlainObject, isNat } from '../core/adt.mjs';
import { logicMinutes, TOTAL_DECISIONS } from '../scenarios/relief_30m.mjs';

export const SCHEMA_VERSION = 1;

const DDL = `
CREATE TABLE IF NOT EXISTS scenario_saves(
  save_id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, scenario_name TEXT NOT NULL, decisions INTEGER NOT NULL,
  state_json TEXT NOT NULL, state_hash TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scenario_cold_pages(
  page_id INTEGER PRIMARY KEY AUTOINCREMENT, save_id TEXT NOT NULL, seq INTEGER NOT NULL, summary_json TEXT NOT NULL,
  payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, UNIQUE(save_id, seq));
`;
const SAVE_COLUMNS = ['save_id', 'schema_version', 'scenario_name', 'decisions', 'state_json', 'state_hash', 'updated_at'];
const NAT_FIELDS = ['decisions', 'stock', 'linTrust', 'councilTrust', 'debt', 'resentment'];
const BOOL_FIELDS = ['legitimized', 'grantFrozen', 'auditTriggered'];

export const checkDbPath = (dbPath, forWrite = false) => {
  if (typeof dbPath !== 'string' || dbPath === '') return err('BAD_DB_PATH', forWrite ? 'write' : 'read');
  try {
    if (existsSync(dbPath) && statSync(dbPath).isDirectory()) return err('DB_PATH_IS_DIRECTORY', dbPath);
  } catch (e) {
    return err('BAD_DB_PATH', String(e && e.message));
  }
  return ok(dbPath);
};

export const validateScenarioFields = (s) => {
  const bad = (why) => err('MISSING_OR_INVALID_FIELDS', why);
  if (!isPlainObject(s)) return bad('state');
  if (!isPlainObject(s.worldState) || !isNat(s.worldState.worldTick)) return bad('worldState');
  for (const k of NAT_FIELDS) if (!isNat(s[k])) return bad(k);
  for (const k of BOOL_FIELDS) if (typeof s[k] !== 'boolean') return bad(k);
  if (s.jointBurst !== 0 && s.jointBurst !== 1) return bad('jointBurst');
  return ok(s);
};

const historyOf = (s) => (Array.isArray(s.history) ? s.history : Array.isArray(s.observations) ? s.observations : []);

export const buildColdPages = (s, hotLimit) => {
  const hist = historyOf(s);
  const cold = hist.slice(0, Math.max(0, hist.length - hotLimit));
  const pages = [];
  for (let i = 0; i < cold.length; i += hotLimit) {
    const payload = cold.slice(i, i + hotLimit);
    const summary = { from: i, to: i + payload.length - 1, count: payload.length };
    pages.push({
      seq: pages.length,
      summary_json: canonicalStringify(summary),
      payload_json: canonicalStringify(payload),
      payload_hash: sha256(payload),
    });
  }
  return pages;
};

export const ensureSaveSchema = (db) => {
  db.exec(DDL);
};

// Runs inside a caller-owned transaction (BEGIN IMMEDIATE): never BEGIN/COMMIT here, errors propagate so the caller can ROLLBACK.
// Cold pages are internally rebuilt on every save; external references to page_id are not guaranteed stable.
export const writeScenarioInTx = (db, { saveId, scenarioName, scenarioState, hotLimit, clock }) => {
  const pages = buildColdPages(scenarioState, hotLimit);
  db.prepare(
    'INSERT OR REPLACE INTO scenario_saves(save_id, schema_version, scenario_name, decisions, state_json, state_hash, updated_at)' +
      ' VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(saveId, SCHEMA_VERSION, scenarioName, scenarioState.decisions, canonicalStringify(scenarioState), sha256(scenarioState), clock());
  db.prepare('DELETE FROM scenario_cold_pages WHERE save_id = ?').run(saveId);
  const ins = db.prepare(
    'INSERT INTO scenario_cold_pages(save_id, seq, summary_json, payload_json, payload_hash) VALUES (?, ?, ?, ?, ?)',
  );
  for (const p of pages) ins.run(saveId, p.seq, p.summary_json, p.payload_json, p.payload_hash);
  return ok({ saveId, stateHash: sha256(scenarioState), coldPageCount: pages.length });
};

export const saveScenario = (dbPath, opts = {}) => {
  const { saveId = 'default', scenarioName = 'relief30m', scenarioState, hotLimit = 3, clock = () => Date.now() } = opts;
  const pc = checkDbPath(dbPath, true);
  if (pc.tag !== 'OK') return pc;
  if (typeof saveId !== 'string' || saveId === '') return err('BAD_SAVE_ARGS', 'id');
  if (typeof scenarioName !== 'string' || scenarioName.trim().length === 0) return err('INVALID_SCENARIO_NAME', 'scenarioName');
  if (!Number.isSafeInteger(hotLimit) || hotLimit < 1) return err('BAD_SAVE_ARGS', 'hotLimit');
  const v = validateScenarioFields(scenarioState);
  if (v.tag !== 'OK') return v;
  const at = clock();
  if (!Number.isSafeInteger(at) || at < 0) return err('INVALID_CLOCK', String(at));
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('BEGIN IMMEDIATE');
    let res;
    try {
      ensureSaveSchema(db);
      res = writeScenarioInTx(db, { saveId, scenarioName, scenarioState, hotLimit, clock: () => at });
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return res;
  } catch (e) {
    return err('SAVE_FAILED', String(e && e.message));
  } finally {
    if (db) {
      try {
        db.close();
      } catch (e) {
        // already closed
      }
    }
  }
};

const tableColumns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);

const readColdPages = (db, saveId) => {
  if (tableColumns(db, 'scenario_cold_pages').length === 0) return err('MISSING_SCHEMA', 'scenario_cold_pages');
  const rows = db
    .prepare('SELECT page_id, seq, summary_json, payload_json, payload_hash FROM scenario_cold_pages WHERE save_id = ? ORDER BY seq ASC')
    .all(saveId);
  const pages = [];
  for (const [i, r] of rows.entries()) {
    if (r.seq !== i) return err('CORRUPT_COLD_PAGE', 'seq ' + r.seq);
    let payload;
    let summary;
    try {
      payload = JSON.parse(r.payload_json);
      summary = JSON.parse(r.summary_json);
    } catch (e) {
      return err('CORRUPT_COLD_PAGE', 'json ' + r.seq);
    }
    if (sha256(payload) !== r.payload_hash) return err('CORRUPT_COLD_PAGE', 'hash ' + r.seq);
    pages.push({ pageId: r.page_id, seq: r.seq, summary, payload });
  }
  return ok(pages);
};

const buildResume = (s) => {
  const act = Math.min(6, Math.floor(s.decisions / 2) + 1);
  const minutes = logicMinutes(s);
  const summaryText =
    `第 ${act}/6 幕，逻辑时间 ${minutes}/30 分钟，决策 ${s.decisions}/${TOTAL_DECISIONS}，库存 ${s.stock}，` +
    `妹妹信任 ${s.linTrust}，议会信任 ${s.councilTrust}，情绪债务 ${s.debt}，关系张力(怨恨) ${s.resentment}`;
  return {
    act, logicMinutes: minutes, decisions: s.decisions, stock: s.stock, linTrust: s.linTrust,
    councilTrust: s.councilTrust, debt: s.debt, resentment: s.resentment, summaryText,
  };
};

const loadFrom = (db, saveId) => {
  const cols = tableColumns(db, 'scenario_saves');
  if (!SAVE_COLUMNS.every((c) => cols.includes(c))) return err('MISSING_SCHEMA', 'scenario_saves');
  const row = db.prepare('SELECT * FROM scenario_saves WHERE save_id = ?').get(saveId);
  if (!row) return err('NOT_FOUND', 'save ' + saveId);
  if (row.schema_version !== SCHEMA_VERSION) return err('UNSUPPORTED_SCHEMA_VERSION', String(row.schema_version));
  let parsed;
  try {
    parsed = JSON.parse(row.state_json);
  } catch (e) {
    return err('CORRUPT_JSON', 'state_json');
  }
  if (sha256(parsed) !== row.state_hash) return err('HASH_MISMATCH', saveId);
  const v = validateScenarioFields(parsed);
  if (v.tag !== 'OK') return v;
  const pages = readColdPages(db, saveId);
  if (pages.tag !== 'OK') return pages;
  const meta = { saveId, scenarioName: row.scenario_name, decisions: row.decisions, stateHash: row.state_hash, updatedAt: row.updated_at };
  return ok({ scenarioState: parsed, meta, coldPageCount: pages.value.length, coldPages: pages.value, resumeSummary: buildResume(parsed) });
};

export const loadScenario = (dbPath, saveId = 'default') => {
  const pc = checkDbPath(dbPath, false);
  if (pc.tag !== 'OK') return pc;
  if (!existsSync(dbPath)) return err('NOT_FOUND', dbPath);
  if (statSync(dbPath).size === 0) return err('CORRUPT_DB', 'EMPTY_FILE');
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return loadFrom(db, saveId);
  } catch (e) {
    return err('CORRUPT_DB', String(e && e.message));
  } finally {
    if (db) {
      try {
        db.close();
      } catch (e) {
        // already closed
      }
    }
  }
};
