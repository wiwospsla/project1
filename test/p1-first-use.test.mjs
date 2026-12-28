import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {makeBoard} from '../src/core/direction.mjs';

test('home story link and portrait remain available with a saved locked production',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-first-use-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'data/user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  const get=async(path,options)=>{
    const res=await fetch(`http://127.0.0.1:${port}${path}`,options);
    assert.equal(res.status,200,path);return res;
  };
  const {preset,rev}=await (await get('/api/board')).json();
  const text='我的旧作。',board=makeBoard(text);
  board.shots[0].locked=true;
  const saved=await (await get('/api/board',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({preset,board,text,expectedRev:rev})})).json();
  const home=await (await get('/start')).text();
  const link=home.match(/href="(\/director\?example=awei)"/);
  assert.ok(link);
  assert.match(await (await get(link[1])).text(),/id="resume"/);
  assert.equal((await get('/awei.png')).headers.get('content-type').split(';')[0],'image/png');
  assert.deepEqual(await (await get('/api/board')).json(),saved);
});
