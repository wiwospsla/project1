import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('checking, withholding, relaying and undoing a statement have distinct effects',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-report-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const v=await r.json();assert.equal(r.status,status,v.code);return v;
  }
  const text='城外有晚市';
  await api('life',{op:'step'});
  await api('studio/action',{op:'add_belief_slot',actorId:'venti',text,evidenceId:'one'});
  const view=async id=>(await api('studio/state')).actors.find(a=>a.id===id);
  const pick=(v,label)=>v.turn.choices.find(c=>c.label===label);
  await api('rp/save-slot',{slot:2});
  const ask=await api('rp/turn',{action:'你怎么看？',offline:true});
  const menu=await api('rp/turn',pick(ask,'追问判断依据'));
  await api('rp/save-slot',{slot:1});
  await api('rp/turn',{action:pick(menu,'转告在场者').action,offline:true});
  assert.ok(!(await view('amber')).beliefs.suspects.includes(text));
  await api('rp/load-slot',{slot:1});
  await api('rp/turn',pick(menu,'暂不转告'));
  assert.ok(!(await view('amber')).beliefs.suspects.includes(text));
  await api('rp/load-slot',{slot:1});
  const checked=await api('rp/turn',pick(menu,'核对来源'));
  assert.match(checked.turn.narration,/1 个不同出处/);
  assert.ok(!(await view('amber')).beliefs.suspects.includes(text));
  await api('rp/turn',pick(menu,'转告在场者'),409);
  const share={...pick(checked,'转告在场者'),commandId:'relay1'};
  const sent=await api('rp/turn',share);
  assert.equal(sent.state.variables.statementTurn,undefined);
  assert.equal(sent.state.history.at(-1).speaker,'旁白');
  assert.equal(sent.state.companion,'温迪');
  assert.ok((await api('rp/turn',share)).replayed);
  const target=await view('amber');
  assert.deepEqual(target.heard.filter(r=>r.text===text).map(r=>r.originId),['doc:one']);
  assert.ok(!target.beliefs.knows.includes(text));assert.ok(!(await view('jean')).beliefs.suspects.includes(text));
  await api('rp/undo',{});
  assert.ok(!(await view('amber')).beliefs.suspects.includes(text));
  await api('rp/load-slot',{slot:2});
  const other='河岸要封闭';
  await api('studio/action',{op:'add_belief_slot',actorId:'venti',text:other});
  const second=await api('rp/turn',{action:'你怎么看？',offline:true});
  const next=await api('rp/turn',pick(second,'追问判断依据'));
  assert.equal(next.state.turn,menu.state.turn);
  assert.notEqual(next.turn.statementId,menu.turn.statementId);
  await api('rp/turn',pick(menu,'转告在场者'),409);
  assert.equal((await api('rp/state')).state.turn,next.state.turn);
  assert.ok(!(await view('amber')).beliefs.suspects.includes(other));
});
