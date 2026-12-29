import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('titled beliefs stay out of normal requests until selected, including after save and restore',async t=>{
  const requests=[];
  const mock=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    const content=JSON.stringify({narration:'听听风声吧。',speaker:'温迪',companion:'温迪'});
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));t.after(()=>mock.close());
  const dir=mkdtempSync(join(tmpdir(),'p1-reveal-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json',
      Authorization:'Bearer local-test'},body:JSON.stringify(body)});const v=await r.json();assert.equal(r.status,status,v.code);return v;
  }
  await api('life',{op:'step'});
  const actorId='venti',text='北风带来解散通知',other='下次聚会在水塔';
  const add={op:'add_belief_slot',actorId,bucket:'misreads'};
  await api('studio/action',{...add,text,topicTitle:'来信'});
  await api('studio/action',{...add,text:other,topicTitle:'聚会'});
  const read=()=>api('rp/state');
  const before=await read();assert.doesNotMatch(JSON.stringify(before),/解散通知|水塔/);
  const change=topicTitle=>api('studio/action',{op:'set_topic_title',actorId,text,topicTitle});
  await change('远方来信');
  const pick=v=>api('rp/turn',{action:'聊聊近况',delta:{topicId:v.topics[0].id},offline:true});
  await api('rp/turn',{action:'聊聊近况',delta:{topicId:before.topics[0].id},offline:true},409);
  await api('rp/save-slot',{slot:1});await change('');assert.ok((await read()).topics[0].label.includes(text));
  await api('rp/load-slot',{slot:1});assert.equal((await read()).topics[0].label,'聊聊「远方来信」');
  const question={action:'你怎么看？',llmBaseUrl:`http://127.0.0.1:${mock.address().port}`};
  const normal=await api('rp/turn',{...question,offline:true});assert.doesNotMatch(JSON.stringify(normal.turn),/解散通知|水塔/);
  await api('rp/turn',question);assert.equal(requests.length,1);assert.doesNotMatch(requests[0],/解散通知|水塔/);
  const chosen=await pick(await read());assert.ok(chosen.turn.narration.includes(text));
  const follow=await api('rp/turn',{...chosen.turn.choices[0],offline:true});assert.match(follow.turn.narration,/核实/);
  await api('rp/turn',question);assert.equal(requests.length,2);assert.doesNotMatch(requests[1],/水塔/);
  assert.match(requests[1],/解散通知/);
});
