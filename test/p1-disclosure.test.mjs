import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {lifeWorld} from '../src/core/life.mjs';
import {createEmptyStudioState,applyStudioAction} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {compileStudioSteeringForRp as steer} from '../src/core/studio_rp_bridge.mjs';
import {spokenBeliefs} from '../src/core/belief_disclosure.mjs';

test('recipient-specific statements are not automatically public or transferable',()=>{
  const rpState=createRpWorldState(),initial=lifeWorld(createEmptyStudioState(),rpState);
  const text='限定证词';
  const cmd={op:'add_belief_slot',actorId:'venti',text,disclosure:'recipient',recipientId:'amber'};
  const s=applyStudioAction(initial,cmd).state;
  assert.ok(steer(s,{rpState,listenerId:'amber'}).includes(text));
  assert.ok(!steer(s,{rpState,listenerId:'jean'}).includes(text));
  assert.ok(!steer(s,{rpState}).includes(text));
  const contact={op:'actor_contact',actorId:'venti',sceneId:'windblume_plaza',recipientId:'amber',message:text};
  const sent=applyStudioAction(s,contact).state;
  assert.ok(sent.actors.amber.beliefs.suspects.includes(text));
  assert.ok(!spokenBeliefs(sent.actors.amber).suspicions.includes(text));
  const moved=applyStudioAction(sent,{op:'place_actor',actorId:'jean',sceneId:contact.sceneId}).state;
  assert.equal(applyStudioAction(moved,{...contact,actorId:'amber',recipientId:'jean'}).code,'DISCLOSURE_DENIED');
  assert.equal(applyStudioAction(moved,{...contact,recipientId:'jean'}).code,'DISCLOSURE_DENIED');
});

test('changing private text does not alter the outgoing request; public opinions retain the speaker perspective',async t=>{
  const requests=[];
  const mock=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const content=JSON.stringify({narration:'我再想想。',speaker:'温迪',companion:'温迪'});
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));t.after(()=>mock.close());
  for(const secret of ['甲方密约','乙方密约']){
    const dir=mkdtempSync(join(tmpdir(),'disclosure-'));
    const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
      dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
    try{
      const {port}=await app.start(0,'127.0.0.1');
      async function post(path,body){
        const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,{method:'POST',body:JSON.stringify(body),
          headers:{'Content-Type':'application/json',Authorization:'Bearer test-only'}});
        const v=await r.json();assert.ok(v.ok,v.code);return v;
      }
      await post('life',{op:'step'});
      const add={op:'add_belief_slot',actorId:'venti'};
      await post('studio/action',{...add,text:secret,disclosure:'private'});
      await post('studio/action',{...add,text:'旧桥已经修好',bucket:'misreads',disclosure:'public'});
      const turn=await post('rp/turn',{action:'你怎么看？',llmBaseUrl:`http://127.0.0.1:${mock.address().port}`});
      assert.equal(turn.mode,'llm_live');
    }finally{await app.stop();rmSync(dir,{recursive:true,force:true});}
  }
  assert.equal(requests.length,2);assert.deepEqual(requests[0],requests[1]);
  assert.match(JSON.stringify(requests),/旧桥已经修好/);assert.doesNotMatch(JSON.stringify(requests),/方密约|误读/);
});
