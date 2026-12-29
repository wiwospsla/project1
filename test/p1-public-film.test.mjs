import test from 'node:test';
import assert from 'node:assert/strict';
import {makeBoard,playbackManifest} from '../src/core/direction.mjs';

test('publish only rendered captions and media indices, preserving order and waits',()=>{
  const board=structuredClone(makeBoard('甲：私有原文[等待]\n乙：结尾',{actorId:'私有人物'}));
  board.privateNote='私有备注';
  Object.assign(board.shots[0],{id:'私有编号',caption:'改编后',statementId:'私有来源',locked:true});
  const before=structuredClone(board);
  const {work,urls}=playbackManifest(board,()=>['','/assets/私有路径','']);
  assert.deepEqual(board,before);
  assert.deepEqual(urls,['/assets/私有路径']);
  assert.doesNotMatch(JSON.stringify(work),/私有|locked|statementId/);
  assert.deepEqual(work.shots.map(s=>s.caption),['改编后','结尾']);
  assert.deepEqual(work.shots.map(s=>s.refs),[[-1,0,-1],[-1,0,-1]]);
  assert.equal(work.shots[0].wait,true);
  assert.equal(work.shots[1].end,board.shots.reduce((n,s)=>n+s.duration,0));
});

test('a missing selected asset blocks publication, empty caption stays empty',()=>{
  const board=structuredClone(makeBoard('不可见原文',{sceneId:'scene'}));
  assert.throws(()=>playbackManifest(board,()=>['','','']),/missing/);
  board.shots[0].caption='';
  assert.equal(playbackManifest(board,()=>['bg','','']).work.shots[0].caption,'');
});
