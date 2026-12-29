import { makeBoard, editBoard, sampleBoard, playbackManifest, storyLinks, unreachableShots } from '/core/direction.mjs';

const $ = id => document.getElementById(id);
const cameras = new Map(Object.entries({portrait:'立绘',wide:'全景',medium:'中景',close:'近景',panel:'分格',detail:'特写'}));
const slots = new Map(Object.entries({default:'默认',morning:'清晨',afternoon:'午后',dusk:'黄昏',night:'夜晚'}));
const assets = {sceneId:new Map(), actorId:new Map([['example:awei',{name:'修钟师 · 示例',url:'/awei.png'}]]), sound:new Map()};
const blank = {sceneId:'无背景',actorId:'无人物',sound:'无配乐'};
const demo = new URLSearchParams(location.search).get('example') === 'awei';
if (demo) document.body.classList.add('story-demo');
const workId = demo ? null : new URLSearchParams(location.search).get('workId');
const draftKey = demo ? 'director.example.awei.v1' : workId === null ? 'director.draft.v1' : `director.work.v1:${workId}`;
let projectId, workTitle = '', draftUnsafe = false;
const boardEndpoint = workId === null ? '/api/board' : '/api/works';
const scope = () => workId === null ? {} : {projectId,workId};
const workPath = id => id ? `/director?workId=${encodeURIComponent(id)}` : '/director';
let board = makeBoard(''), selected = -1, rev = null, preset = '', generation = 0;
const current = () => board.shots[selected];
const shotFile = value => typeof value === 'string' && /^\/assets\/asset_[a-f0-9]+\.(png|webp|gif|jpg)$/.test(value);
const assetName = (field,ref) => assets[field].get(ref)?.name || (shotFile(ref) ? '仅此镜头' : ref ? '缺失' : '—');
const media = s => Object.keys(assets).map(k => assets[k].get(s[k])?.url || (k!=='sound' && shotFile(s[k]) ? s[k] : ''));
function notice(text = '') {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

// 编辑器与离线播放器共用舞台、时钟和控制逻辑。离线文件只收到公开镜头和内嵌素材。
function player(getBoard, sample, update, resolve, changed, warn) {
  const el = id => document.getElementById(id);
  const audio = new Audio();
  audio.loop = true;
  let at, frame, last, playing = false, visible, music = '', offset = 0;
  function pause() {
    cancelAnimationFrame(frame);
    audio.pause();
    playing = false;
    el('play').textContent = '播放';
  }
  function sync() {
    if (!music || !audio.duration) return;
    audio.currentTime = offset % audio.duration;
  }
  audio.onloadedmetadata = sync;
  function listen() {
    if (playing && music) audio.play().catch(e => {
      if (e.name !== 'AbortError') warn('配乐无法播放，请检查格式或浏览器声音权限。');
    });
  }
  function image(id,url) {
    const img = el(id);
    img.hidden = !url;
    img.onerror = () => { img.hidden = true; warn('图片读取失败，请重新选择。'); };
    if (!url) img.removeAttribute('src');
    else if (img.getAttribute('src') !== url) img.src = url;
  }
  function show(time, force = false) {
    const b = getBoard();
    at = sample(b,time);
    const {shot:s,index,seconds,duration,waiting,done} = at;
    if (waiting || done) pause();
    el('resume').hidden = !waiting;
    el('play').hidden = waiting;
    for (const id of ['play','seek','replay']) el(id).disabled = !s;
    el('seek').max = duration || 1;
    el('seek').value = seconds;
    el('clock').textContent = `${seconds.toFixed(1)} / ${duration.toFixed(1)} 秒`;
    if (force || visible !== s) {
      visible = s;
      const [bg,person,song] = s ? resolve(s) : ['','',''];
      image('back',bg);
      image('person',person);
      el('stage').dataset.style = b.style;
      el('stage').dataset.camera = s?.camera || '';
      el('slate').textContent = s ? `第 ${index+1} 镜` : '';
      el('name').textContent = s?.speaker || '';
      el('line').textContent = s ? s.caption ?? s.text : '输入剧本，生成第一组镜头';
      el('subtitle').scrollTop = 0;
      offset = at.progress * (s?.duration || 0);
      for (let i=index-1; song && i>=0 && b.shots[i].sound===s.sound; i--) offset += b.shots[i].duration;
      if (song !== music) {
        audio.pause();
        music = song;
        if (song) audio.src = song;
        else audio.removeAttribute('src');
        listen();
      } else if (force) sync();
    }
    changed(at);
  }
  function seek(time) {
    pause();
    const b = getBoard();
    let end = 0;
    const total = sample(b,0).duration;
    // 定位只跨过起点之前的等待，往回拖时重新启用后面的等待。
    const resumed = b.shots.filter(s => {
      end += s.duration;
      return s.wait && end <= time && end < total;
    }).map(s => s.id);
    update({...b,resumed});
    show(time,true);
  }
  function tick(now) {
    if (!playing) return;
    show(at.seconds + Math.max(0,now-last)/1000);
    last = now;
    if (playing) frame = requestAnimationFrame(tick);
  }
  function start() {
    if (at.done || at.waiting || playing) return;
    playing = true;
    el('play').textContent = '暂停';
    last = performance.now();
    listen();
    frame = requestAnimationFrame(tick);
  }
  function replay() {
    pause();
    update({...getBoard(),resumed:[]});
    show(0,true);
    start();
  }
  el('seek').oninput = e => seek(+e.target.value);
  el('play').onclick = () => playing ? pause() : at.done ? replay() : start();
  el('resume').onclick = () => {
    const b = getBoard();
    update({...b,resumed:[...b.resumed,at.shot.id]});
    show(at.seconds);
    start();
  };
  el('replay').onclick = replay;
  document.addEventListener('visibilitychange',() => { if (document.hidden) pause(); });
  show(0,true);
  return {pause,seek,refresh:() => show(at.seconds,true)};
}

function optionList(id, items, fallback = '') {
  const select = $(id);
  select.replaceChildren();
  if (fallback) select.add(new Option(fallback,''));
  for (const [value,item] of items) select.add(new Option(item.name || item,value));
}
optionList('camera',cameras);
function inspect() {
  const s = current();
  $('selected').textContent = s ? `第 ${selected+1} 镜` : '镜头设置';
  $('lock').disabled = !s;
  $('lock').textContent = s?.locked ? '解锁' : '锁定';
  $('fields').disabled = !s || !!s.locked;
  $('prev').disabled = selected <= 0 || !!board.shots[selected-1]?.locked;
  $('next').disabled = selected >= board.shots.length-1 || !!board.shots[selected+1]?.locked;
  $('line-options').replaceChildren();
  $('dialogue').value = s?.text ?? '';
  $('speaker').value = s?.speaker ?? '';
  $('duration').value = s?.duration ?? '';
  $('wait').checked = !!s?.wait;
  syncMediaChoices(s);
  showShotArt(s);
}
const candidates = new Map();
function showShotArt(s) {
  const host = $('shot-art');
  if (!host || !window.p1ArtAssist) return;
  for (const child of host.querySelectorAll(':scope > :not([hidden])')) {
    if (child.dataset.launch) child.remove();
    else child.hidden = true;
  }
  if (!s || s.locked) return;
  for (const field of ['actorId','sceneId']) {
    const kind = field === 'actorId' ? 'actor' : 'scene';
    const key = JSON.stringify([s.id,field]);
    if (!candidates.has(key)) {
      const cache=shotCache?.entry(s.id,field);
      const launch = node('button',`${cache?.read()?'找回候选':'仅此镜头'} · ${kind==='actor'?'人物图':'背景图'}`);
      launch.dataset.launch = kind;
      launch.onclick = () => {
      if (current() !== s || s.locked) return;
      const widget = window.p1ArtAssist({kind,cache,id:s.id,label:s.speaker || '分镜',slot:`${s.id} · 仅此镜头`,
        onAccept:async file=>{
          const target = current();
          const valid = () => current()===target && target?.id===s.id && !target.locked && widget.isConnected;
          if (!valid()) throw Error('请返回原镜头并解锁后再采用');
          const dataUrl=await new Promise((resolve,reject)=>{
            const reader=new FileReader(); reader.onload=()=>resolve(reader.result); reader.onerror=reject;reader.readAsDataURL(file);
          });
          if (!valid()) throw Error('镜头已切换');
          const asset = await request(boardEndpoint,{op:'shotImage',field,preset,...scope(),expectedRev:rev,dataUrl,filename:file.name});
          if (!valid()) throw Error('镜头已变化，图片未应用');
          change({type:'patch',patch:{[field]:asset.url}});
        }});
      widget.dataset.shot = 'true';
      widget.querySelector('summary').textContent = `仅此镜头 · ${kind==='actor'?'人物图':'背景图'}`;
      launch.replaceWith(widget);
      widget.open = true;
      candidates.set(key,widget);
      };
      host.append(launch);
    } else candidates.get(key).hidden=false;
  }
}
function syncMediaChoices(s) {
  for (const id of ['camera',...Object.keys(assets)]) {
    const value = s?.[id] || '';
    $(id).querySelector('[data-missing]')?.remove();
    if (value && !(assets[id] || cameras).has(value)) {
      const option = new Option(id === 'camera' ? value : shotFile(value) ? '仅此镜头' : '素材不可用',value);
      option.dataset.missing = '';
      $(id).add(option);
    }
    $(id).value = value;
  }
}
function reveal(el, box) {
  if (!el) return;
  const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
  if (r.left < b.left || r.right > b.right) box.scrollLeft += r.left - b.left;
}
function highlight(at) {
  if (selected !== at.index) {
    $('cards').children[selected]?.setAttribute('aria-pressed','false');
    $('tracks').children[selected]?.classList.remove('active');
    selected = at.index;
    const card = $('cards').children[selected], strip = $('tracks').children[selected];
    card?.setAttribute('aria-pressed','true');
    strip?.classList.add('active');
    reveal(card,$('cards'));
    reveal(strip,$('scroll'));
    inspect();
  }
  if ($('head')) $('head').style.left = `${100*(at.seconds/at.duration || 0)}%`;
}
const transport = player(() => board,sampleBoard,b => {board=b;},media,highlight,notice);
function node(tag,text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
function draw(index = 0, keepTime = false) {
  const total = sampleBoard(board,0).duration;
  $('count').textContent = `${board.shots.length} 镜 · ${+total.toFixed(2)} 秒`;
  for (const btn of document.querySelectorAll('[data-style]')) btn.setAttribute('aria-pressed',btn.dataset.style===board.style);
  for (const id of ['apply','share']) $(id).disabled = !total;
  $('cards').replaceChildren();
  $('tracks').replaceChildren();
  $('tracks').style.width = `${Math.min(1e6,total*46)}px`;
  let time = 0, target = 0;
  board.shots.forEach((s,i) => {
    const start = time, jump = () => transport.seek(start);
    if (i === index) target = start;
    time += s.duration;
    const cam = cameras.get(s.camera) || s.camera;
    const card = node('button','');
    card.dataset.shot = s.id;
    card.onclick = jump;
    card.append(node('small',`${i+1} · ${cam} · ${s.duration} 秒`),node('span',s.text || '等待'),
      node('small',`${s.locked?'已锁 · ':''}${s.wait?'等待 · ':''}${s.speaker || '旁白'}`));
    $('cards').append(card);
    const strip = node('div','');
    strip.className = 'strip';
    strip.style.width = `${100*s.duration/total}%`;
    const title = key => assetName(key,s[key]);
    const labels = [`${i+1} ${cam}${s.wait?' · 等待':''}`,title('sceneId'),title('actorId'),s.text,title('sound')];
    labels.forEach((text,j) => {
      const btn = node('button',text);
      btn.dataset.track = ['camera','sceneId','actorId','text','sound'][j];
      btn.title = `${+start.toFixed(2)} 秒 · ${text}`;
      btn.onclick = jump;
      strip.append(btn);
    });
    $('tracks').append(strip);
  });
  const head = node('i','');
  head.id = 'head';
  $('tracks').append(head);
  selected = -1;
  if (!total) inspect();
  if (keepTime) transport.refresh();
  else transport.seek(target);
}
const mapDialog=$('story-map');
let mapIndex=0,mapUndo=[],trail=[];
function mapEdit(from,to,remove=false){
  const r=editBoard(board,{type:'story-link',from,to,remove});
  if(!r.ok){$('map-msg').textContent=({locked:'请先解锁连线两端的镜头。',duplicate:'这条连接已经存在。'})[r.code]||'请选择不同的镜头。';return;}
  mapUndo.push(board);if(mapUndo.length>50)mapUndo.shift();
  board=r.board;dirty();trail=[mapIndex];paintMap();
}
function paintMap(){
  const shots=board.shots,links=storyLinks(board),at=shots[mapIndex];
  const ids=new Map(shots.map((s,i)=>[s.id,i]));
  const outs=links.filter(e=>e.from===at.id),ins=links.filter(e=>e.to===at.id);
  const space=$('map-space'),info=$('map-info'),picker=$('map-target');
  const last=picker.value;
  const isolated=new Set(unreachableShots(board));
  const positions=shots.map((s,i)=>[24+i*210,50+(i%3===1?104:0)]);
  const layer=node('div','');layer.style.cssText=`width:${shots.length*210+24}px;height:290px`;
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('width','100%');svg.setAttribute('height','100%');layer.append(svg);
  for(const [key,color] of [['out','#9bf1ca'],['in','#ffca77'],['other','#7397b9']]){
    const arrow=document.createElementNS(svg.namespaceURI,'marker');
    for(const [name,value] of Object.entries({id:`story-${key}`,orient:'auto',refX:9,refY:5,markerWidth:10,markerHeight:10,markerUnits:'userSpaceOnUse'}))arrow.setAttribute(name,value);
    const tip=document.createElementNS(svg.namespaceURI,'path');
    tip.setAttribute('d','M0 0 L10 5 L0 10 Z');tip.setAttribute('fill',color);arrow.append(tip);svg.append(arrow);
  }
  for(const edge of links){
    const i=ids.get(edge.from),j=ids.get(edge.to),[x,y]=positions[i],[u,v]=positions[j];
    const line=document.createElementNS(svg.namespaceURI,'path');
    const tint=i===mapIndex?'#9bf1ca':j===mapIndex?'#ffca77':'#52718a';
    const a=x+76,b=u+76,mid=i<j?8:278;
    const start=i<j?y:y+74,end=i<j?v-2:v+76;
    line.setAttribute('d',`M${a} ${start} C${a} ${mid} ${b} ${mid} ${b} ${end}`);
    line.setAttribute('marker-end',`url(#story-${i===mapIndex?'out':j===mapIndex?'in':'other'})`);
    line.setAttribute('stroke',tint);line.setAttribute('fill','none');line.setAttribute('stroke-width',i===mapIndex||j===mapIndex?'3':'1.5');
    svg.append(line);
  }
  const go=i=>{mapIndex=i;trail.push(i);paintMap();};
  const title=i=>`${i+1} · ${shots[i].speaker||'旁白'} · ${shots[i].text.slice(0,16)}`;
  picker.replaceChildren();
  shots.forEach((s,i)=>{
    const b=node('button','');b.type='button';b.dataset.star=s.id;
    b.style.left=positions[i][0]+'px';b.style.top=positions[i][1]+'px';
    b.setAttribute('aria-pressed',String(i===mapIndex));b.title=title(i);
    if(isolated.has(s.id))b.dataset.isolated='true';
    b.append(node('small',`${isolated.has(s.id)?'断线 · ':''}${s.locked?'锁定 · ':''}${i+1}  ${s.speaker||'旁白'}`),node('span',s.text.slice(0,10)));
    b.onclick=()=>{trail=[i];mapIndex=i;paintMap();};layer.append(b);
    if(i!==mapIndex)picker.add(new Option(title(i),s.id));
  });
  space.replaceChildren(layer);space.scrollLeft=Math.max(0,positions[mapIndex][0]-space.clientWidth/2+76);
  if(ids.has(last)&&last!==at.id)picker.value=last;
  const count=node('strong',`${outs.length} 条去向`);count.id='map-count';
  info.replaceChildren(count,node('p',`${mapIndex+1} · ${at.speaker||'旁白'}　${at.text}`));
  for(const [label,edges,out] of [['来路',ins,false],['试走',outs,true]]){
    const row=node('div','');row.className='row';row.append(node('small',label));
    for(const {from,to} of edges){
      const i=ids.get(out?to:from),b=node('button',title(i)),cut=node('button','断开');
      b.dataset.route=out?to:from;b.onclick=()=>go(i);cut.onclick=()=>mapEdit(from,to,true);
      cut.disabled=at.locked||shots[i].locked;cut.setAttribute('aria-label',`断开 ${ids.get(from)+1} 到 ${ids.get(to)+1}`);
      const group=node('div','');group.append(b,cut);row.append(group);
    }
    if(!edges.length)row.append(node('small',out?'这里是终点':'没有上游'));
    info.append(row);
  }
  const missing=[...isolated].map(id=>ids.get(id)+1);
  $('map-msg').textContent='路径　'+trail.slice(-24).map(i=>i+1).join(' → ')+
    (missing.length?`　从起点不可达 ${missing.length} 镜 · ${missing.slice(0,12).join('、')}${missing.length>12?'…':''}`:'　全部可达');
  $('map-undo').disabled=!mapUndo.length;
  $('map-add').disabled=$('map-in').disabled=!!at.locked||shots.length<2;
  $('map-add').onclick=()=>mapEdit(at.id,picker.value);
  $('map-in').onclick=()=>mapEdit(picker.value,at.id);
}
$('map-open').onclick=()=>{
  if(!board.shots.length)return notice('请先生成镜头卡。');
  transport.pause();mapIndex=Math.max(0,selected);trail=[mapIndex];mapUndo=[];
  mapDialog.showModal();paintMap();
};
$('map-home').onclick=()=>{mapIndex=0;trail=[0];paintMap();};
$('map-undo').onclick=()=>{if(mapUndo.length){board=mapUndo.pop();dirty();trail=[mapIndex];paintMap();}};
$('map-close').onclick=()=>mapDialog.close();
$('map-jump').onclick=()=>{mapDialog.close();draw(mapIndex);$('dialogue').focus();};
mapDialog.onclose=()=>{mapUndo=[];};
function change(op) {
  const id = current()?.id;
  const result = editBoard(board,{id,...op});
  if (!result.ok) {
    notice(result.code === 'locked' ? '无法修改或跨过锁定镜头。' : '请检查台词、镜头与时长。');
    inspect();
    return;
  }
  board = result.board;
  draw(board.shots.findIndex(s => s.id === id),op.type==='lock');
  dirty();
}
$('read-lines').onclick=async()=>{
  const shot=current(), project=projectId, host=$('line-options');
  if(!shot || shot.locked || !project)return;
  const matches=()=>projectId===project && current()===shot && !shot.locked;
  host.replaceChildren();
  try{
    const r=await request('/api/rp/state');
    if(!matches())return;
    if(r.projectId!==project || r.preset!==preset)throw Error('scope');
    const lines=r.state.history.filter(h=>h.role==='narrator' && h.content && !h.obsolete).slice(-8).reverse();
    if(!lines.length)host.textContent='此工程还没有舞台对话。';
    for(const line of lines){
      const b=document.createElement('button');b.type='button';
      b.textContent=`第 ${line.turn} 回合 · ${line.speaker||'旁白'}：${line.content.slice(0,70)}`;
      b.title=line.content;
      b.onclick=()=>{
        if(!matches())return;
        if(shot.text && !confirm('将这段舞台记录复制到当前镜头，替换台词和说话人？'))return;
        change({type:'patch',patch:{text:line.content,caption:line.content,speaker:line.speaker||''}});
      };
      host.append(b);
    }
  }catch{if(matches())notice('无法读取同一工程的记录，请刷新后重试。');}
};
$('fields').onfocusin = () => transport.pause();
$('fields').oninput = ({target:t}) => {
  if (!['dialogue','speaker'].includes(t.id) || !current() || current().locked) return;
  const patch = t.id==='dialogue' ? {text:t.value,caption:t.value} : {speaker:t.value};
  const result = editBoard(board,{type:'patch',id:current().id,patch});
  if (result.ok) { board=result.board; dirty(); }
};
$('fields').onchange = ({target:t}) => {
  const patch = t.id === 'dialogue' ? {text:t.value,caption:t.value} :
    {[t.id]:t.type==='checkbox' ? t.checked : t.type==='number' ? t.valueAsNumber : t.value};
  change({type:'patch',patch});
};
$('lock').onclick = () => change({type:'lock',locked:!current().locked});
$('prev').onclick = () => change({type:'move',to:selected-1});
$('next').onclick = () => change({type:'move',to:selected+1});
for (const button of document.querySelectorAll('[data-style]')) button.onclick = () => change({type:'reflow',style:button.dataset.style});
$('apply').onclick = () => {
  const patches = {slow:{duration:5,transition:'fade'},quick:{duration:2,transition:'cut'},step:{wait:true}};
  change({type:'template',template:{patch:patches[$('template').value]}});
};
$('example').onclick = () => {
  if ($('text').value && !confirm('用示例替换剧本文本？已有镜头会保留。')) return;
  $('text').value = '拆钟前，广场上架起了一支话筒。\n修钟师（低头）：你听，第十一下之后。[等待]\n街上的人齐齐吸了口气。\n修钟师：小时候，我以为只有我会等那一拍。';
  dirty();
};
$('text').oninput = dirty;
$('generate').onclick = () => {
  const next = makeBoard($('text').value,{style:board.style});
  for (const shot of next.shots) {
    if (shot.speaker === '修钟师' && !shot.actorId && $('text').value.includes('拆钟前，广场上架起了一支话筒。')) {
      shot.actorId = 'example:awei';
    }
  }
  if (!next.shots.length) return notice('请先输入剧本。');
  if (board.shots.length && !confirmReplacement('替换全部镜头，包括锁定镜头和素材选择？')) return;
  if (next.shots.length > 2000) return notice('最多支持 2000 镜，请拆分剧本。');
  resetCandidates();
  board = next;
  draw();
  dirty();
};

async function request(path,body) {
  const response = await fetch(path,{cache:'no-store',signal:AbortSignal.timeout(15000),...(body ? {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  } : {})});
  if (response.status === 409) throw new Error('conflict');
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error('request');
  return data;
}
const localAsset = url => typeof url === 'string' && /^\/assets\/[\w.-]+\.[a-z0-9]+$/i.test(url);
let assetRequest = 0;
async function loadAssets(refresh = false) {
  const seq = ++assetRequest;
  const [subjects,gallery] = await Promise.allSettled(['/api/subjects','/api/gallery'].map(path => request(path)));
  if (seq !== assetRequest) return;
  const mixed = [subjects,gallery].some(({value}) => value && (
    (value.projectId && projectId && value.projectId !== projectId) || (value.preset && value.preset !== preset) ||
    (workId && (!value.projectId || !value.preset))));
  if (mixed || (refresh && (subjects.status !== 'fulfilled' || gallery.value?.preset !== preset))) {
    $('mediaHint').textContent = '素材暂停同步，已保留原画面。请切回作品所在工程后刷新。';
    return;
  }
  for (const map of Object.values(assets)) for (const id of map.keys()) if (id !== 'example:awei') map.delete(id);
  const add = (map,id,name,url) => {
    if (id && localAsset(url) && !map.has(id)) map.set(id,{name,url});
  };
  for (const row of subjects.value?.subjects || []) {
    if (row.kind === 'actor') add(assets.actorId,row.id,row.name,row.portrait);
    if (row.kind !== 'scene') continue;
    for (const v of row.variants || []) {
      const label = `${row.name} · ${slots.get(v.slot) || v.slot}`;
      add(assets.sceneId,v.slot === 'default' ? row.id : `${row.id}@${v.slot}`,label,v.image);
      add(assets.sound,v.music,label,v.music);
    }
  }
  for (const actor of gallery.value?.actors || []) {
    add(assets.actorId,actor.id,actor.name,actor.portrait);
    for (const look of actor.looks || []) add(assets.actorId,`${actor.id}@${look.id}`,`${actor.name} · ${look.label}`,look.url);
  }
  for (const key of Object.keys(assets)) optionList(key,assets[key],blank[key]);
  $('mediaHint').textContent = [subjects,gallery].some(r => r.status==='rejected') ? '部分素材读取失败，请刷新重试。' : '配乐来自地点已绑定的音乐，仅使用你自己的素材。';
  if (refresh) {
    syncMediaChoices(current());
    transport.refresh();
    for (const [i,strip] of [...$('tracks').querySelectorAll('.strip')].entries()) {
      for (const field of Object.keys(assets)) {
        const ref = board.shots[i]?.[field];
        strip.querySelector(`[data-track="${field}"]`).textContent = assetName(field,ref);
      }
    }
  }
}
if (window.BroadcastChannel) {
  const channel = new BroadcastChannel('p1-art-v1');
  channel.onmessage = ({data}) => {
    if (preset && (!data?.preset || data.preset === preset)) loadAssets(true).catch(()=>notice('请重新读取素材'));
  };
}
function snapshot() {
  return {preset,board:{...board,resumed:[]},text:$('text').value};
}
function decode(data) {
  const result = editBoard(data.board ?? data,{type:'replay'});
  if (!result.ok || result.board.shots.length>2000 || typeof (data.text ?? '') !== 'string' || (data.text?.length || 0)>100000) throw Error('invalid');
  for (const s of result.board.shots) {
    for (const key of ['camera','speaker','caption','sceneId','actorId','sound']) if (key in s && typeof s[key]!=='string') throw Error('invalid');
    for (const key of ['wait','locked']) if (key in s && typeof s[key]!=='boolean') throw Error('invalid');
  }
  return {board:result.board,text:data.text ?? result.board.shots.map(s => s.text).join('\n')};
}
let batch, shotCache;
function confirmReplacement(message) {
  let pending = !!$('shot-art').querySelector('[data-pending-image]');
  try { pending ||= shotCache?.hasPending(); } catch { pending = true; }
  if ($('shot-art').querySelector('[data-pending-image][data-uncached]') || (pending && !shotCache)) {
    return confirm(`${message}\n有候选图未能暂存，替换后会丢失。建议取消并先下载原图。`);
  }
  return confirm(pending ? `${message}\n已暂存的图片可在本标签页的「旧分镜候选图」中找回。` : message);
}
function savedBatchKey(version) { return JSON.stringify(['shot-batch',draftKey,preset,version]); }
function resetCandidates(nextBatch) {
  $('previous-images')?.remove();
  batch = nextBatch || crypto.randomUUID();
  shotCache = null;
  try { shotCache = window.p1ShotCache(sessionStorage,draftKey,preset,batch); } catch {}
  candidates.clear();
  $('shot-art')?.replaceChildren();
  showPreviousImages();
}
function showPreviousImages() {
  $('previous-images')?.remove();
  let previous;
  try { previous=shotCache?.previous(); } catch { return; }
  if (!previous?.length) return;
  const panel=node('details','');
  panel.id='previous-images';
  panel.append(node('summary',`旧分镜候选图（${previous.length}）`),node('p','仅本标签页暂存。下载原图后可在指定镜头重新导入。'));
  for (const item of previous) {
    const row=node('div','');
    row.className='row';
    const image=node('img','');
    image.loading='lazy';
    image.width=64;
    image.alt=item.label || '旧分镜';
    image.src=item.dataUrl;
    const link=node('a',`${item.label || '分镜'} · ${item.id} · ${item.field==='actorId'?'人物':'背景'} · 下载原图`);
    link.style.color='inherit';
    link.href=item.dataUrl;
    link.download=`${item.id}-${item.field}.${item.dataUrl.split(';')[0].slice(11)}`;
    const remove=node('button','移除');
    remove.onclick=()=>{
      if (!confirm('移除这张旧候选图？如需保留，请先下载。')) return;
      item.remove();
      showPreviousImages();
      if ($('previous-images')) $('previous-images').open=true;
    };
    row.append(image,link,remove);
    panel.append(row);
  }
  $('shot-art').after(panel);
}
function install(data) {
  resetCandidates(data.batch);
  board = data.board;
  $('text').value = data.text;
  draw(Number.isInteger(data.selected) && board.shots[data.selected] ? data.selected : 0);
}
// sessionStorage belongs to this tab. Keep the legacy shared copy for reopening a closed tab.
let sharedDraft = null;
function readDraft(key, discard = false) {
  if (discard) { clearDraft(key); return null; }
  sharedDraft = null;
  try { sharedDraft = sessionStorage.getItem(key); } catch {}
  if (sharedDraft === null) sharedDraft = localStorage.getItem(key);
  return JSON.parse(sharedDraft);
}
function clearDraft(key, saved = sharedDraft) {
  try { sessionStorage.removeItem(key); } catch { notice('此标签页的草稿清理失败。'); }
  try { if (saved !== null && localStorage.getItem(key) === saved) localStorage.removeItem(key); }
  catch { notice('本地草稿清理失败。'); }
}
function dirty() {
  generation++;
  $('status').textContent = $('conflict').hidden ? '本地草稿' : '版本冲突 · 本地草稿已保留';
  const key = draftKey+':'+preset;
  const value = JSON.stringify({...snapshot(),rev,selected,batch});
  let tabSaved = false;
  try { sessionStorage.setItem(key,value); tabSaved = true; }
  catch { try { sessionStorage.removeItem(key); } catch {} }
  draftUnsafe = !tabSaved;
  try {
    localStorage.setItem(key,value);
    sharedDraft = value;
    if (!tabSaved) notice('草稿仅保留共享副本，多页编辑可能覆盖，请导出 JSON。');
  } catch { notice(tabSaved ? '草稿仅保留在本标签页，关闭前请导出 JSON。' : '无法保存本地草稿，请导出 JSON 备份。'); }
}
function conflict() {
  $('conflict').hidden = false;
  $('save').disabled = true;
  $('status').textContent = '版本冲突';
}
function showCatalog(catalog) {
  $('works').hidden = true;
  if (!Array.isArray(catalog?.works) || catalog.preset !== preset || !catalog.projectId) return;
  projectId = catalog.projectId;
  const list = $('work-list');
  list.replaceChildren(new Option(demo ? '修钟师 · 独立示例' : '原分镜 · 按预设保存',''));
  if (demo) list.add(new Option('原分镜 · 按预设保存','legacy'));
  for (const w of catalog.works) {
    list.add(new Option(`${w.title} · ${w.workId.slice(-6)}`,w.workId));
  }
  list.value = workId || '';
  $('works').hidden = false;
}
$('work-list').onchange = e => {
  const id = e.target.value;
  e.target.value = workId || '';
  if (draftUnsafe && !confirm('草稿未能在本页独立保存，建议先导出 JSON。仍要切换？')) return;
  location.assign(workPath(id==='legacy' ? '' : id));
};
$('copy-work').onclick = () => {
  transport.pause();
  $('copy-title').value = (workTitle ? `${workTitle} · 副本` : demo ? '第十一响之后' : '').slice(0,48);
  $('copy-dialog').showModal();
  $('copy-title').select();
};
$('copy-cancel').onclick = () => $('copy-dialog').close();
$('copy-form').onsubmit = async e => {
  e.preventDefault();
  const title = $('copy-title').value.trim();
  if (!title) return $('copy-title').focus();
  const submit = $('copy-form').querySelector('[type=submit]');
  if (submit.disabled) return;
  submit.disabled = true;
  const token = generation;
  try {
    const saved = await request('/api/works',{...snapshot(),op:'copy',projectId,title});
    if (!saved.workId || saved.projectId !== projectId || saved.preset !== preset) throw Error('invalid copy');
    if (generation === token && $('copy-dialog').open) location.assign(workPath(saved.workId));
    else {
      showCatalog(await request('/api/works?catalog=1'));
      notice('已另存提交时的内容，可在作品列表中打开。');
    }
  } catch (error) {
    $('copy-dialog').close();
    notice(error.message==='conflict' ? '工程或预设已切换。请导出当前稿，再重新打开原工程。' : '未确认副本是否保存。请先检查作品列表，原稿仍保留。');
  } finally { submit.disabled = false; }
};
async function load(discard = false) {
  const main = document.querySelector('main');
  main.inert = true;
  document.querySelector('nav').inert = true;
  transport.pause();
  try {
    const path = workId === null ? '/api/board' : `/api/works?workId=${encodeURIComponent(workId)}`;
    const [remote,catalog] = await Promise.all([request(path),request('/api/works?catalog=1').catch(()=>null)]);
    if (workId !== null && (!workId || remote.workId !== workId || remote.projectId !== catalog?.projectId ||
        remote.preset !== catalog?.preset || !catalog?.works?.some(w=>w.workId===workId))) throw Error('scope');
    const data = decode({...remote,board:remote.board ?? makeBoard('')});
    rev = remote.rev;
    preset = remote.preset;
    workTitle = remote.title || '';
    if (workTitle) document.title = `${workTitle} · 演出制作`;
    showCatalog(catalog);
    await loadAssets();
    $('save').disabled = false;
    $('conflict').hidden = true;
    $('status').textContent = `版本 ${rev}`;
    notice();
    let draft;
    try {
      const key = draftKey+':'+preset;
      const stored = readDraft(key,discard);
      if (stored) {
        draft = {...decode(stored),selected:stored.selected,batch:stored.batch};
        $('status').textContent = '已恢复本地草稿';
        if (stored.rev !== rev && !demo) { rev = stored.rev; conflict(); }
      }
    } catch { notice('本地草稿不可用。'); }
    if (demo) {
      $('conflict').hidden = true;
      $('save').hidden = true;
      install(draft || {board:makeBoard('',{style:'film'}),text:''});
      if (!draft) { $('example').click(); $('generate').click(); }
      notice('独立示例 · 修改保留在本机，可导出 JSON。不会写入正式作品。');
      if (board.shots.length) $('replay').click();
    } else {
      if (!draft) {
        try {
          data.batch = sessionStorage.getItem(savedBatchKey(rev)) || crypto.randomUUID();
          sessionStorage.setItem(savedBatchKey(rev),data.batch);
        } catch {}
      }
      install(draft || data);
    }
  } catch {
    if (workId !== null) {
      $('status').textContent = '作品未载入';
      $('save').disabled = true;
      notice('请检查连接及当前工程。可刷新重试，或回到原分镜查看作品列表。');
      const back=node('a','返回原分镜');
      back.href='/director'; back.style.color='inherit'; $('notice').append(back);
      return;
    }
    $('status').textContent = '离线编辑';
    notice('无法读取服务器版本，可编辑和导出 JSON。请备份后刷新。');
    if (rev === null) {
      try {
        const draft = JSON.parse(localStorage.getItem(draftKey+':'));
        if (draft) install(decode(draft)); else draw();
      } catch { draw(); }
    }
  } finally {
    main.inert = workId !== null && rev === null;
    document.querySelector('nav').inert = main.inert;
  }
}
$('reload').onclick = () => { if (confirmReplacement('丢弃本地草稿并读取服务器新版？')) load(true); };
$('save').onclick = async () => {
  const token = generation, savedBatch = batch;
  $('save').disabled = true;
  try {
    const saved = await request(boardEndpoint,{...snapshot(),...scope(),expectedRev:rev});
    if (workId && (saved.workId !== workId || saved.projectId !== projectId)) throw Error('scope');
    rev = saved.rev;
    try { sessionStorage.setItem(savedBatchKey(rev),savedBatch); } catch {}
    if (token !== generation) dirty();
    else {
      $('status').textContent = `已保存 · 版本 ${rev}`;
      notice();
      clearDraft(draftKey+':'+preset);
    }
  } catch (e) {
    if (e.message==='conflict') conflict();
    else notice('未保存，请检查网络和作品大小，或导出 JSON。');
  } finally { $('save').disabled = !$('conflict').hidden; }
};
function download(name,type,text) {
  const a = node('a','');
  a.href = URL.createObjectURL(new Blob([text],{type}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href),60000);
}
$('export').onclick = () => download('演出工程.json','application/json',JSON.stringify(snapshot(),null,2));
$('import').onclick = () => $('file').click();
$('file').onchange = async () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (!file) return;
  try {
    const data = decode(JSON.parse(await file.text()));
    if (($('text').value || board.shots.length) && !confirmReplacement('导入工程并替换当前草稿？')) return;
    install(data);
    dirty();
  } catch { notice('无法导入，请检查 JSON 内容和镜头格式。'); }
};

// 离线文件不依赖模块服务器。镜头边界及等待逻辑与核心采样约定一致。
function offlineSample(b,t) {
  const duration = b.shots.at(-1).end;
  const index = b.shots.findIndex(s => t<s.end || (s.wait && !b.resumed.includes(s.id)) || s.end===duration);
  const shot = b.shots[index];
  const seconds = Math.min(t,shot.end);
  const waiting = seconds===shot.end && shot.wait && !b.resumed.includes(shot.id);
  return {shot,index,seconds,duration,waiting,done:!waiting && seconds===duration,progress:1-(shot.end-seconds)/shot.duration};
}
async function embed(url) {
  const response = await fetch(url,{redirect:'error'});
  const blob = await response.blob();
  if (!response.ok || !/^(image\/(png|jpeg|webp|gif|avif)|audio\/[\w.+-]+)$/i.test(blob.type)) throw Error('media');
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}
$('share').onclick = async () => {
  if (!confirm('确认台词、图片和配乐均为自有资源？成品会将所选素材嵌入可离线播放的 HTML 文件。')) return;
  transport.pause();
  $('share').disabled = true;
  try {
    const {work,urls}=playbackManifest(board,media);
    const files = [];
    for (const url of urls) files.push(await embed(url));
    const css = Array.from(document.styleSheets[0].cssRules,r => r.cssText).join('\n');
    const screen=`<div id="stage"><img id="back" hidden alt=""><img id="person" hidden alt=""><span id="slate"></span>
      <div id="subtitle"><b id="name"></b><div id="line"></div></div></div>
      <div class="row controls"><button id="replay">回放</button><button id="play" class="primary">播放</button>
      <button id="resume" hidden class="primary">继续</button><output id="clock"></output></div>
      <input id="seek" aria-label="定位播放时间" type="range" min="0" step="any" value="0">`;
    const json = JSON.stringify({work,files}).replaceAll('<','\\u003c');
    download('演出成品.html','text/html',`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>演出回放</title><style>${css}</style><body class="player">${screen}<script>
    let {work,files}=${json};
    (${player})(()=>work,${offlineSample},b=>work=b,s=>s.refs.map(i=>files[i]||''),()=>{},alert);
    </script></body></html>`);
    notice('成品已生成。下载后可用浏览器离线打开。');
  } catch { notice('成品生成失败，请检查所选素材是否缺失或格式不受支持。'); }
  finally { $('share').disabled = !board.shots.length; }
};
load();
