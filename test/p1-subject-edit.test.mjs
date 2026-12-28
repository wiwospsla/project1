import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { resolveRules, mediaAt, mediaKey, indexSubjects } from '../src/core/subject_index.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';

test('starter alias and mentions lead back to one card without inferring attendance', () => {
  const st = applyStudioAction(createEmptyStudioState(),{op:'load_starter_windblume'}).state;
  const before = JSON.stringify(st);
  const view = indexSubjects(st,createRpWorldState(),{},id=>`actor_${id}`);
  const plaza = view.subjects.find(s=>s.id==='windblume_plaza');
  assert.equal(plaza.cardId,'sc_square');
  assert.equal(view.current.actorId,'oc_wendy');
  assert.equal(view.subjects.find(s=>s.id==='oc_wendy').portraitSlot,'actor_venti');
  assert.ok(plaza.links.some(l=>l.id==='bnd_open' && l.label.startsWith('文字提及')));
  const event = view.subjects.find(s=>s.id==='bnd_tavern');
  assert.ok(event.links.some(l=>l.id==='oc_diluc' && l.label.startsWith('文字提及')));
  assert.ok(!view.subjects.find(s=>s.id==='angels_share').links.some(l=>l.id==='oc_diluc'));
  assert.equal(JSON.stringify(st),before);
});

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// Silent PCM test fixture.
const wav = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
const id = 'windblume_plaza';
test('condition order is irrelevant; unrelated media keys are not read', () => {
  const rows = [{id:'all',when:{},url:'default'}, {id:'night',when:{slot:'night'},url:'moon'},
    {id:'rain',when:{rain:true},url:'wet'}];
  const ctx = {slot:'night',rain:true};
  for (const order of [rows, [...rows].reverse()]) {
    assert.equal(resolveRules(order,ctx).status,'conflict');
    assert.equal(resolveRules([...order,{id:'both',when:ctx,url:'both'}],ctx).url,'both');
  }
  let reads = 0;
  const media = Object.fromEntries(Array.from({length:50000},(_,i)=>[mediaKey('p',i,'image','night'),{url:'x'}]));
  media[mediaKey('p',id,'image','default')] = {url:'base'};
  const indexed = new Proxy(media,{get(m,k){reads++;return m[k];}});
  assert.equal(mediaAt(indexed,'p',id,'image','night').url,'base');
  assert.ok(reads <= 2);
});

test('night media stays discoverable by day; stage, reverse index, stale edits, undo, GC and slot restore', async t => {
  const dir = mkdtempSync(join(tmpdir(),'p1-subject-'));
  const app = createMondstadtRpgServer({configPath:join(dir,'config/app.json'), dataPath:join(dir,'data/user.json'),
    dbPath:join(dir,'data/db.sqlite'),assetsDir:join(dir,'assets')});
  t.after(async()=>{await app.stop(); rmSync(dir,{recursive:true,force:true});});
  const {port} = await app.start(0);
  const api = async (path,body,status=200) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/${path}`,body && {method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data=await r.json(); assert.equal(r.status,status,data.code);return data;
  };
  const turn=()=>api('rp/turn',{offline:true,action:'观察'});
  await turn(); await turn();
  const before=await api('rp/state');
  assert.equal(before.state.slot,'morning');
  let view=await api('subjects');
  const edit=(fields,status)=>api('subjects/media',{
    kind:'scene',id,slot:'night',channel:'image',expectedRev:view.studioRev,...fields
  },status);
  const scene=()=>view.subjects.find(s=>s.kind==='scene'&&s.id===id);
  const variant=slot=>scene().variants.find(v=>v.slot===slot);
  const old=view.studioRev;
  view=await edit({dataUrl:png});
  await edit({dataUrl:png,expectedRev:old},409);
  await edit({dataUrl:wav},400);
  view=await edit({dataUrl:wav,channel:'music'});
  const night=variant('night');
  assert.ok(night.music && night.image);
  assert.equal(variant('morning').music,'');
  assert.equal(view.uses[night.image][0].slot,'night');
  assert.ok(scene().links.some(l=>l.id==='venti'));
  assert.deepEqual((await api('rp/state')).state,before.state);
  await api('studio/action',{op:'studio_undo'});
  view=await api('subjects');assert.equal(variant('night').music,'');
  await api('studio/action',{op:'studio_redo'});
  await turn();await turn();const live=await turn();
  assert.equal(live.state.slot,'night');assert.equal(live.visuals.backdrop,night.image);assert.equal(live.visuals.music.url,night.music);
  await api('rp/save-slot',{slot:1});view=await api('subjects');
  view=await edit({clear:true});
  assert.notEqual((await api('rp/state')).visuals.backdrop,night.image);
  assert.equal((await api('assets/audit')).gcPlan.deletableIds.length,0);
  await api('rp/load-slot',{slot:1});assert.equal((await api('rp/state')).visuals.backdrop,night.image);
  assert.equal((await turn()).visuals.music.url,'');
});
