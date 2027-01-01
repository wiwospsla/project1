import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {callStructuredLlm} from '../src/infrastructure/llm_gateway.mjs';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('CodeKey base with or without v1 uses exactly one version segment',async()=>{
  for(const baseUrl of ['https://api.codekey.ai','https://api.codekey.ai/v1/']) {
    const r=await callStructuredLlm({baseUrl,model:'gemini-helium',apiKey:'fixture',messages:[{role:'user',content:'test'}],
      fetchImpl:async(url,opts)=>{
        assert.equal(url,'https://api.codekey.ai/v1/chat/completions');
        assert.equal(opts.redirect,'error');
        return Response.json({choices:[{message:{content:'ok'}}]});
      }});
    assert.equal(r.content,'ok',r.errorMessage);
  }
});

test('server Helium handles a blank model field and offline turns skip the provider',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-helium-'));
  const calls=[];
  const upstream=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req) raw+=chunk;
    calls.push([req.url,JSON.parse(raw).model,req.headers.authorization==='Bearer local-fixture']);
    const content=JSON.stringify({speaker:'温迪',narration:'风吹过广场。',companion:'温迪'});
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const settings={P1_LLM_BASE_URL:`http://127.0.0.1:${upstream.address().port}/v1`,
    P1_LLM_API_KEY:'local-fixture',P1_LLM_MODEL:'gemini-helium'};
  const prior=Object.fromEntries(Object.keys(settings).map(k=>[k,process.env[k]]));
  Object.assign(process.env,settings);
  t.after(()=>{
    upstream.close();
    for(const [k,v] of Object.entries(prior)) {if(v===undefined) delete process.env[k];else process.env[k]=v;}
    rmSync(dir,{recursive:true,force:true});
  });
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'data/db.sqlite'),dataPath:join(dir,'data/user.json'),assetsDir:join(dir,'assets')});
  try {
    const {port}=await app.start(0,'127.0.0.1');
    const base=`http://127.0.0.1:${port}`;
    const page=await (await fetch(`${base}/workbench`)).text();
    assert.match(page,/id="rp-llm-model"[^>]*value=""/);
    const turn=async offline=>(await fetch(`${base}/api/rp/turn`,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'看看广场',model:'',offline,llmBaseUrl:settings.P1_LLM_BASE_URL+'/ignored'})})).json();
    const online=await turn(false);
    assert.equal(online.mode,'llm_live');
    assert.equal(online.turn.narration,'风吹过广场。');
    assert.equal((await turn(true)).mode,'offline_fallback');
    assert.deepEqual(calls,[['/v1/chat/completions','gemini-helium',true]]);
  } finally {await app.stop();}
});
