import test from 'node:test';
import assert from 'node:assert/strict';
import {shotCache} from '../src/ui/static/art_assist.js';

test('same numbered shot is isolated by board generation, preset, space, field and shot',()=>{
  const map=new Map();
  const storage={get length(){return map.size},key:i=>[...map.keys()][i],getItem:k=>map.get(k)??null,
    setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
  const entry=(space='work',preset='a',batch='1',id='shot-2',field='actorId')=>
    shotCache(storage,space,preset,batch).entry(id,field);
  const image={dataUrl:'one',keyed:true};
  assert.ok(entry().write(image));
  assert.deepEqual(entry().read(),image);
  const others=[['demo'],['work','b'],['work','a','2'],['work','a','1','shot-1'],['work','a','1','shot-2','sceneId']];
  for(const args of others) assert.equal(entry(...args).read(),null);
  entry('demo').write(image);
  shotCache(storage,'work','a','1').clear();
  assert.equal(entry().read(),null);
  assert.deepEqual(entry('demo').read(),image);
  storage.setItem=()=>{throw Error('quota')};
  assert.equal(entry('demo').write({dataUrl:'two'}),false);
  assert.equal(entry('demo').read(),null);
});
