import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

// Two distinct markers so a leak can be attributed to the quiet note or to the published note.
const QUIET='安静陪坐的私密便签7A1';
const PUBLISHED='安静陪坐的公开便签7A1';

async function isolatedApp(t){
  const dir=mkdtempSync(join(tmpdir(),'note-privacy-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function call(path,method,body){
    const headers={'Content-Type':'application/json',Authorization:'Bearer test-only'};
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,
      {method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    const v=await r.json();assert.ok(v.ok,v.code||path);return v;
  }
  return {post:(path,body)=>call(path,'POST',body),get:path=>call(path,'GET')};
}

async function localMock(t){
  const requests=[];
  const mock=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const content=JSON.stringify({narration:'我在听，请继续说。',speaker:'安柏',companion:'安柏'});
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));t.after(()=>mock.close());
  return {requests,url:`http://127.0.0.1:${mock.address().port}`};
}

const traces=studio=>studio.scenes.flatMap(sc=>(sc.traces||[]).map(tr=>String(tr.text)));
const logTexts=(life,actorId)=>{
  const actor=life.actors.find(a=>a.id===actorId);
  return (actor?.lifeLog||[]).map(entry=>String(entry.text));
};

test('a quiet tend_quiet note stays in the life log until publishNote makes it a scene trace',async t=>{
  const {post,get}=await isolatedApp(t);
  await post('life',{op:'interact',actorId:'venti',interactionId:'tend_quiet',note:QUIET});
  assert.ok(logTexts(await get('life'),'venti').some(text=>text.includes(QUIET)),'note kept in life log');
  assert.ok(!traces(await get('studio/state')).some(text=>text.includes(QUIET)),'note not public by default');
  await post('life',{op:'interact',actorId:'venti',interactionId:'tend_quiet',note:PUBLISHED,publishNote:true});
  const published=traces(await get('studio/state'));
  assert.ok(published.some(text=>text.includes(PUBLISHED)),'explicit publish lands on the scene trace');
  assert.ok(!published.some(text=>text.includes(QUIET)),'the quiet note never becomes public');
});

test('amber prompt and save/load keep the quiet note private while the published note stays public',async t=>{
  const mock=await localMock(t);
  const {post,get}=await isolatedApp(t);
  await post('life',{op:'interact',actorId:'venti',interactionId:'tend_quiet',note:QUIET});
  await post('life',{op:'interact',actorId:'venti',interactionId:'tend_quiet',note:PUBLISHED,publishNote:true});
  await post('rp/save-slot',{slot:1});
  await post('rp/load-slot',{slot:1});
  const restored=traces(await get('studio/state'));
  assert.ok(restored.some(text=>text.includes(PUBLISHED)),'published trace survives save/load');
  assert.ok(!restored.some(text=>text.includes(QUIET)),'quiet note stays out of traces after save/load');
  const turn=await post('rp/turn',{action:'找安柏',llmBaseUrl:mock.url});
  assert.equal(turn.mode,'llm_live');
  assert.equal(mock.requests.length,1);
  const prompt=JSON.stringify(mock.requests[0]);
  assert.ok(prompt.includes('角色=安柏'),'amber steering block is in the mock prompt');
  assert.ok(prompt.includes(PUBLISHED),'the published note reaches the amber prompt');
  assert.ok(!prompt.includes(QUIET),'the quiet note never reaches the amber prompt');
});
