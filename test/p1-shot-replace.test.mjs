import test from 'node:test';
import assert from 'node:assert/strict';
import {shotCache} from '../src/ui/static/art_assist.js';

test('replaced board leaves a removable original without attaching it to a matching shot',()=>{
  const m=new Map();
  const store={get length(){return m.size},key:i=>[...m.keys()][i],getItem:k=>m.get(k)??null,
    setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)};
  const cache=(batch,preset='a',space='director')=>shotCache(store,space,preset,batch);
  const image={dataUrl:'data:image/png;base64,AA==',label:'旧稿'};
  const old=cache('old'),next=cache('next');
  old.entry('shot-2','actorId').write(image);
  assert.ok(old.hasPending());
  assert.deepEqual(old.previous(),[]);
  assert.deepEqual(cache('next','b').previous(),[]);
  assert.deepEqual(cache('next','a','demo').previous(),[]);
  assert.equal(next.entry('shot-2','actorId').read(),null);
  const [item]=next.previous();
  assert.equal(item.dataUrl,image.dataUrl);
  next.entry('shot-2','actorId').write(image);
  item.remove();
  assert.equal(old.hasPending(),false);
  assert.deepEqual(next.entry('shot-2','actorId').read(),image);
});
