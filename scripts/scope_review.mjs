import {spawnSync} from 'node:child_process';

// Compare changed production files and verification paths, independent of commit messages.
export function inspectScope(batches) {
  const recent=batches.slice(0,4);
  const pairs=new Map();
  for(const {id,files} of recent){
    const domains=files.filter(f=>f.startsWith('src/core/'));
    const topics=new Set(files.filter(f=>/^test\/p1-.*\.test\.mjs$/.test(f))
      .flatMap(f=>f.slice(8,-9).split('-')).filter(s=>s.length>2 && !['world','test','p1'].includes(s)));
    for(const topic of topics)for(const domain of [...domains,'跨模块同主题']){
      const key=topic+' '+domain;
      if(!pairs.has(key))pairs.set(key,{topic,domain,commits:new Set()});
      pairs.get(key).commits.add(id);
    }
  }
  const signals=[...pairs.values()].filter(x=>x.commits.size>=2).map(x=>({...x,commits:[...x.commits]}));
  const repeated=[...new Set(recent.flatMap(b=>b.files.filter(f=>f.startsWith('src/core/'))))]
    .filter(f=>recent.filter(b=>b.files.includes(f)).length>=3);
  return {signals,repeated,review:!!(signals.length||repeated.length)};
}
export function readScope(root,ref='HEAD') {
  const result=spawnSync('git',['log','-4','--format=@@%h','--name-only',ref,'--','src/core','test'],{cwd:root,encoding:'utf8'});
  if(result.status!==0)return {review:null,reason:'无法读取提交历史'};
  const batches=result.stdout.split('@@').slice(1).map(entry=>{
    const [id,...files]=entry.trim().split(/\r?\n/);return {id,files:files.filter(Boolean)};
  });
  return {...inspectScope(batches),batches:batches.map(b=>b.id)};
}
export function scopeBrief(report) {
  if(report.review===null)return report.reason;
  if(!report.review)return '近期提交未发现集中信号。仍需核对主线。';
  const details=report.signals.map(s=>`${s.topic} / ${s.domain} (${s.commits.join(', ')})`);
  return `【跨批复核】${[...details,...report.repeated].join('、')}。继续拆任务前，指出缺失的主干连接，换题材验证同一接口。`;
}
