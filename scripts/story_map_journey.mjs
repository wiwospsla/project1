import {makeBoard} from '../src/core/direction.mjs';
export async function verifyStoryMap({api,ev,click,send,waitFor,base}){
  await api('POST','/api/projects/import',{id:'map_edit',name:'故事星图'});
  const before=await api('GET','/api/board');
  const {projectId,preset}=await api('GET','/api/works?catalog=1');
  const text='停在渡口。\n留在岸边。\n登上夜船。';
  const board=makeBoard(text);board.shots[1].locked=true;
  const copy=await api('POST','/api/works',{op:'copy',projectId,preset,title:'夜航',text,board});
  if(!copy.workId)throw Error(copy.code);
  const open=async()=>{
    await send('Page.navigate',{url:`${base}/director?workId=${encodeURIComponent(copy.workId)}`});
    await waitFor(`document.querySelectorAll('#cards button').length===3 && !document.querySelector('main').inert`,'loaded');
    await click('#map-open');await waitFor(`document.querySelector('#story-map[open] #map-count')`,'map');
    await click('#map-home');
  };
  await open();
  const read=()=>ev(`(()=>{
    const subjectId=document.querySelector('[data-star][aria-pressed=true]').dataset.star;
    const actual=document.querySelector('#map-count').innerText;
    return {subjectId,actual,state:JSON.stringify([subjectId,actual,document.querySelector('#map-info').innerText])};
  })()`);
  const perform=async action=>{
    if(action==='撤销分支')await click('#map-undo');
    else {await ev(`document.querySelector('#map-target').value='shot-3'`);await click('#map-add');}
    const expected=action==='撤销分支'?'1 条去向':'2 条去向';
    if((await read()).actual!==expected)throw Error(action);
  };
  if(process.env.P1_MAP_JOURNEY){
    const {runPlayerJourney}=await import(process.env.P1_MAP_JOURNEY);
    const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
  }else for(const a of ['添加分支','撤销分支','重新添加'])await perform(a);
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,mobile:true,deviceScaleFactor:1});
  try{
    await waitFor(`window.innerWidth===375`,'mobile');
    if(await ev(`document.querySelector('#story-map').scrollWidth>document.querySelector('#story-map').clientWidth+1`))throw Error('map overflow');
    if(!await ev(`document.querySelectorAll('#map-space path[marker-end]').length===3`))throw Error('directions');
  }finally{await send('Emulation.clearDeviceMetricsOverride');}
  await click('#map-close');await click('#save');
  await waitFor(`document.querySelector('#status').textContent.includes('已保存')`,'saved');
  const saved=await api('GET','/api/works?workId='+encodeURIComponent(copy.workId));
  if(saved.board.storyLinks.length!==3||JSON.stringify(saved.board.shots)!==JSON.stringify(board.shots))throw Error('changed shots');
  await open();
  if((await read()).actual!=='2 条去向')throw Error('links lost');
  await click('[data-route="shot-3"]');
  if((await read()).subjectId!=='shot-3')throw Error('wrong destination');
  await click('#map-jump');await waitFor(`document.querySelector('#dialogue').value==='登上夜船。'`,'jump');
  if(JSON.stringify(await api('GET','/api/board'))!==JSON.stringify(before))throw Error('original changed');
}
