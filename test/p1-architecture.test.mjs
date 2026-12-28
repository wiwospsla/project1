// Migration rehearsal only. No live database or service access.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {makeBoard} from '../src/core/direction.mjs';

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE rp_kv(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const put=db.prepare('INSERT INTO rp_kv VALUES(?,?)');
  const text='旧稿。';
  put.run('director_boards',JSON.stringify({shared:{board:makeBoard(text),text,rev:4}}));
  put.run('rp_projects_index',JSON.stringify({activeId:'A',projects:[{id:'A',preset:'shared'},{id:'B',preset:'shared'}]}));
  return db;
}
function rehearse(db,fail=false){
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS work_shadow(
      id TEXT PRIMARY KEY, project TEXT, preset TEXT NOT NULL, rev INTEGER NOT NULL CHECK(rev>=0),
      body TEXT NOT NULL, origin TEXT UNIQUE, original TEXT)`);
    const read=db.prepare('SELECT original FROM work_shadow WHERE origin=?');
    const insert=db.prepare('INSERT INTO work_shadow VALUES(?,NULL,?,?,?,?,?)');
    const row=db.prepare("SELECT value FROM rp_kv WHERE key='director_boards'").get();
    for(const [preset,v] of Object.entries(JSON.parse(row.value))){
      const origin=JSON.stringify(['director_boards',preset]);
      const prior=read.get(origin);
      const body=JSON.stringify(v);
      if(prior){assert.equal(prior.original,body,'legacy changed');continue;}
      insert.run(randomUUID(),preset,v.rev,body,origin,body);
      if(fail)throw Error('interrupted');
    }
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
}
test('ambiguous preset stays unassigned and repeat migration preserves identity',t=>{
  const db=fixture(t);
  rehearse(db);
  const prior=db.prepare('SELECT * FROM work_shadow').all();
  assert.equal(prior.length,1);assert.equal(prior[0].project,null);
  rehearse(db);
  assert.deepEqual(db.prepare('SELECT * FROM work_shadow').all(),prior);
  db.exec(`UPDATE rp_kv SET value=json_set(value,'$.shared.rev',5) WHERE key='director_boards'`);
  assert.throws(()=>rehearse(db),/legacy changed/);
  assert.deepEqual(db.prepare('SELECT * FROM work_shadow').all(),prior);
});
test('same project and preset support distinct works and reject stale edits',t=>{
  const db=fixture(t);rehearse(db);
  const copy=db.prepare(`INSERT INTO work_shadow(id,project,preset,rev,body)
    SELECT ?, 'A',preset,rev,body FROM work_shadow WHERE origin IS NOT NULL`);
  copy.run('one');copy.run('two');
  const edit=db.prepare(`UPDATE work_shadow SET rev=rev+1,body=? WHERE id=? AND project=? AND rev=?`);
  const text='另一稿。';
  const body=JSON.stringify({text,board:makeBoard(text),rev:5});
  assert.equal(edit.run(body,'one','B',4).changes,0);
  assert.equal(edit.run(body,'one','A',4).changes,1);
  assert.equal(edit.run(body,'one','A',4).changes,0);
  const rows=db.prepare('SELECT body FROM work_shadow WHERE project=? ORDER BY id').all('A');
  assert.deepEqual(rows.map(r=>JSON.parse(r.body).text),[text,'旧稿。']);
});
test('interruption rolls back the shadow table and leaves all legacy bytes intact',t=>{
  const db=fixture(t);
  const prior=db.prepare('SELECT * FROM rp_kv ORDER BY key').all();
  assert.throws(()=>rehearse(db,true),/interrupted/);
  assert.deepEqual(db.prepare('SELECT * FROM rp_kv ORDER BY key').all(),prior);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='work_shadow'").get(),undefined);
  rehearse(db);
});
test('developer entry points lead to both architecture and recovery references',()=>{
  for(const file of ['README.md','AGENTS.md']){
    const content=readFileSync(new URL('../'+file,import.meta.url),'utf8');
    for(const doc of ['docs/P1_ARCHITECTURE.md','docs/P1_MIGRATION.md']){
      assert.ok(content.includes(doc));
      assert.match(readFileSync(new URL('../'+doc,import.meta.url),'utf8'),/^# P1 /);
    }
  }
});
