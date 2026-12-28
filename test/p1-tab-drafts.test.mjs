import test from 'node:test';
import assert from 'node:assert/strict';
import {handleBoard} from '../src/ui/routes/board_routes.mjs';
import {makeBoard} from '../src/core/direction.mjs';

test('two editors starting from the same revision can commit only one production',async()=>{
  const data=new Map();
  const ctx={getKv:k=>data.get(k),setKv:(k,v)=>data.set(k,v),readBody:async request=>request,
    sendJson:(_,status,value)=>({status,value})};
  const get=async()=> (await handleBoard({method:'GET',ctx})).value;
  const {preset,rev}=await get();
  const submit=text=>handleBoard({method:'POST',ctx,request:{preset,expectedRev:rev,text,board:makeBoard(text)}});
  const results=await Promise.all(['甲的结尾','乙的结尾'].map(submit));
  assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);
  assert.equal(results.find(x=>x.status===409).value.code,'STALE_BOARD');
  const stored=await get();
  assert.equal(stored.rev,rev+1);
  assert.deepEqual(stored,results.find(x=>x.status===200).value);
});
