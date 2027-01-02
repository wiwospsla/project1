import { shardKeyPrefix } from '../core/kv_shard.mjs';
import { KV_PARTS_TABLE, ensureKvPartsSchema } from './kv_parts_store.mjs';

// Keep the existing active KV layout. Move inactive rows inside the same SQLite transaction as project selection.
export function createProjectRuntime(db, domains) {
  const keys = [...domains].filter(k=>k!=='rp_projects_index');
  keys.push('rp_run_epoch','rp_undo_stack','rp_undo_revision','unified_studio_history',
    'life_revision_range','life_clock','rm_database_meta');
  const shardPatterns = keys.map(k => `${shardKeyPrefix(k)}*`);
  const shardFilter = shardPatterns.map(() => 'key GLOB ?').join(' OR ');
  const filter = `key IN (${keys.map(()=>'?').join(',')}) OR key GLOB 'rp_frame_[0-9]*'`
    + ` OR key GLOB 'rp_quicksave_[0-9]*'${shardFilter ? ` OR ${shardFilter}` : ''}`;
  const filterParams = [...keys, ...shardPatterns];
  const partsFilter = `key IN (${keys.map(()=>'?').join(',')}) OR key GLOB 'rp_frame_[0-9]*'`
    + " OR key GLOB 'rp_quicksave_[0-9]*'";
  const partsFilterParams = [...keys];
  ensureKvPartsSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS project_runtime_v1(
    project TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(project,key))`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_runtime_parts_v1(
    project TEXT NOT NULL, key TEXT NOT NULL, part TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(project,key,part))`);
  const park=db.prepare(`INSERT INTO project_runtime_v1 SELECT ?,key,value FROM rp_kv WHERE ${filter}`);
  const clear=db.prepare(`DELETE FROM rp_kv WHERE ${filter}`);
  const restore=db.prepare('INSERT INTO rp_kv SELECT key,value FROM project_runtime_v1 WHERE project=?');
  const consume=db.prepare('DELETE FROM project_runtime_v1 WHERE project=?');
  const parkParts=db.prepare(
    `INSERT INTO project_runtime_parts_v1 SELECT ?,key,part,value FROM ${KV_PARTS_TABLE} WHERE ${partsFilter}`);
  const clearParts=db.prepare(`DELETE FROM ${KV_PARTS_TABLE} WHERE ${partsFilter}`);
  const restoreParts=db.prepare(
    `INSERT INTO ${KV_PARTS_TABLE} SELECT key,part,value FROM project_runtime_parts_v1 WHERE project=?`);
  const consumeParts=db.prepare('DELETE FROM project_runtime_parts_v1 WHERE project=?');
  const media=db.prepare(`SELECT value FROM project_runtime_v1 WHERE instr(value,'/assets/')>0 OR instr(value,'asset_')>0`);
  const mediaParts=db.prepare(
    `SELECT value FROM project_runtime_parts_v1 WHERE instr(value,'/assets/')>0 OR instr(value,'asset_')>0`);
  return {
    select(index) {
      db.prepare("INSERT OR REPLACE INTO rp_kv VALUES('rp_projects_index',?)").run(JSON.stringify(index));
    },
    switchTo(from,to) {
      if(from===to)return;
      park.run(from,...filterParams);
      clear.run(...filterParams);
      restore.run(to);
      consume.run(to);
      parkParts.run(from,...partsFilterParams);
      clearParts.run(...partsFilterParams);
      restoreParts.run(to);
      consumeParts.run(to);
    },
    readRuntime(getKv,defaults) {
      const keys = {emergence:'emergence_state',director:'director_state',trust:'director_trust',gear:'gear_bus_state',
        festival:'festival_state',duel:'duel_state',settlement:'last_settlement',daily:'daily_rhythm_state'};
      return Object.fromEntries(Object.entries(keys).map(([field,key])=>[field,getKv(key,defaults[field])]));
    },
    inactiveReferences() {
      const refs=new Set();
      for(const row of media.iterate()) {
        for(const match of row.value.matchAll(/\/assets\/[\w.-]+|asset_[a-f0-9]+/g))refs.add(match[0]);
      }
      for(const row of mediaParts.iterate()) {
        for(const match of row.value.matchAll(/\/assets\/[\w.-]+|asset_[a-f0-9]+/g))refs.add(match[0]);
      }
      return [...refs];
    },
  };
}
