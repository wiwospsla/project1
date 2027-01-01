// Headless Edge UI e2e over raw CDP (zero deps). Temp dirs + ephemeral ports: never touches live data/.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'];
const edge = EDGES.find((p) => existsSync(p));
if (!edge) {
  const need = process.env.P1_E2E_REQUIRE === '1';
  console.log(`${need ? 'FAIL' : 'SKIP'} E2E_UI: msedge.exe not found`);
  process.exit(need ? 1 : 0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
let base = '';
let ws;
let seq = 0;
const pending = new Map();

function parseViewport() {
  const raw = (process.env.P1_E2E_VIEWPORT || '').trim();
  if (!raw) return null;
  const m = raw.match(/^(\d+)x(\d+)$/i);
  if (!m) throw new Error(`Invalid P1_E2E_VIEWPORT: ${raw} (expected WIDTHxHEIGHT)`);
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!(width > 0 && height > 0)) throw new Error(`Invalid P1_E2E_VIEWPORT dimensions: ${raw}`);
  const mobileEnv = process.env.P1_E2E_MOBILE;
  const mobile = mobileEnv === undefined || mobileEnv === ''
    ? width <= 600
    : mobileEnv === '1' || mobileEnv === 'true';
  const dprEnv = Number(process.env.P1_E2E_DPR);
  const deviceScaleFactor = Number.isFinite(dprEnv) && dprEnv > 0 ? dprEnv : (mobile ? 2 : 1);
  return { width, height, mobile, deviceScaleFactor };
}
const viewportOverride = parseViewport();

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', Connection:'close' }, body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(err=>{ throw Error(`${method} ${path}: ${err.cause?.code || err.message}`); });
  return res.json().catch(() => ({}));
}

function send(method, params = {}) {
  if (method === 'Emulation.clearDeviceMetricsOverride' && viewportOverride) {
    return sendCdp(ws, pending, ++seq, 'Emulation.setDeviceMetricsOverride', viewportOverride);
  }
  return sendCdp(ws, pending, ++seq, method, params);
}

async function ev(expression) {
  const r = await sendCdp(ws, pending, ++seq, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 30000)
    .catch(e => { throw new Error(`${e.message}: ${expression.slice(0, 100)}`); });
  if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}

async function waitFor(expr, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(`Boolean(${expr})`).catch(() => false)) return;
    await sleep(150);
  }
  throw new Error(`timeout: ${label}`);
}

const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.click(); return !!e; })()`);
const cardHas = (text) => `document.querySelector('#ss-card-host').innerText.includes(${JSON.stringify(text)})`;
const clickCard = (text) => ev(`(() => {
  const root = document.querySelector('#ss-card-host');
  const b = root && [...root.querySelectorAll('button')].find((n) => n.textContent.includes(${JSON.stringify(text)}));
  if (b) b.click(); return !!b; })()`);

async function openView(view) {
  const ok = await ev(`(() => {
    const e = document.querySelector('[data-ss-cat="' + ${JSON.stringify(view)} + '"]');
    if (e) e.click(); return !!e; })()`);
  if (!ok) throw new Error(`nav item not found: ${view}`);
  await sleep(300);
}

async function dismissSplash() {
  const end = Date.now() + 15000;
  const vis = '(() => { const s = document.querySelector("#hero-splash");' +
    ' return s && !s.hidden && getComputedStyle(s).display !== "none"; })()';
  while (Date.now() < end && await ev(vis)) { await click('#btn-enter-stage'); await sleep(300); }
}

async function openLifeStage() {
  await ev('window.__leavingLifeProject=true');
  await send('Page.navigate',{url:`${base}/`});
  await waitFor(`!window.__leavingLifeProject && document.querySelector('#btn-enter-stage') &&
    document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`, 'new studio document',30000);
  await dismissSplash();
  await openView('play');
  await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,
    'interactive life entry',15000);
}

async function queueIntervention(text) {
  const ok = await ev(`(() => {
    const root = document.querySelector('#ss-card-host');
    const inp = root && root.querySelector('#ss-wm-text');
    if (!inp) return false;
    inp.value = ${JSON.stringify(text)};
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const b = [...root.querySelectorAll('button')].find((n) => n.textContent.includes('叠加干预'));
    if (b) b.click(); return !!b; })()`);
  if (!ok) throw new Error('wm input/叠加干预 button not found');
  await sleep(200);
}

const VIEWS = {
  async gallery_director() {
    const old = (await api('GET','/api/rp/state')).state;
    await send('Page.navigate',{url:`${base}/start`});
    await waitFor(`document.querySelector('#people a') && document.querySelector('.hero img')?.naturalWidth===1024`, 'first visit',30000);
    await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,mobile:true,deviceScaleFactor:1});
    if (await ev('document.documentElement.scrollWidth>window.innerWidth+1')) throw Error('mobile landing overflow');
    await send('Emulation.clearDeviceMetricsOverride');
    await send('Page.navigate',{url:`${base}/oc-gallery?actorId=venti`});
    await waitFor(`document.querySelector('#oc-gallery [data-oc-tab="looks"]')`, 'independent gallery',30000);
    await click('[data-oc-tab="looks"]');
    await click('#oc-gallery .art-assist summary');
    await click('#oc-gallery .art-generate');
    await waitFor(`document.querySelector('#oc-gallery .art-original')?.naturalWidth===1024`, 'image adapter');
    await waitFor(`document.querySelector('#oc-gallery .art-accept')?.disabled===false`, 'art draft ready');
    await click('#oc-gallery .art-accept');
    await waitFor(`document.querySelector('#oc-gallery .oc-frame img')?.naturalWidth===1024`, 'cutout',30000);
    await click('#oc-save-look');
    await waitFor(`document.querySelector('[data-oc-look]:not([data-oc-look=""])')`,'save sample',30000);
    await click('#oc-wear');
    await waitFor(`document.querySelector('#oc-restore')?.disabled===false`, 'wear sample');
    await click('#oc-restore');
    await waitFor(`document.querySelector('#oc-restore')?.disabled===true && !document.querySelector('#oc-refresh').disabled`,'restore');
    await send('Page.navigate',{url:`${base}/director`});
    await waitFor(`document.querySelector('#status')?.textContent.includes('版本')`, 'director ready',30000);
    await click('#example');await click('#generate');
    await waitFor(`document.querySelectorAll('#cards button').length>=3`, 'script split');
    await ev(`document.querySelectorAll('#cards button')[1].click()`);
    await waitFor(`document.querySelector('#person')?.naturalWidth===1024`, 'director portrait');
    const art='#shot-art .art-assist[data-kind="actor"]:not([hidden])';
    await click('#shot-art [data-launch="actor"]');
    await ev(`document.querySelector('${art} .art-generate').click();document.querySelectorAll('#cards button')[0].click()`);
    await waitFor(`document.querySelector('#shot-art [data-id="shot-2"] .art-original')?.naturalWidth===1024`, 'inactive candidate');
    if (!await ev(`document.querySelector('#person').hidden`)) throw Error('wrong shot changed');
    await ev('window.oldShotPage=true');
    await send('Page.reload',{ignoreCache:true});
    await waitFor(`!window.oldShotPage && document.querySelectorAll('#cards button').length>=3`,'candidate board restored');
    await ev(`document.querySelectorAll('#cards button')[1].click()`);
    await click('#prev');
    await waitFor(`document.querySelector('#shot-art [data-launch="actor"]')?.textContent.includes('找回候选')`,'moved candidate');
    await click('#next');
    await click('#shot-art [data-launch="actor"]');
    await waitFor(`document.querySelector('${art} .art-original')?.naturalWidth===1024`, 'restored original image');
    if (await ev(`document.querySelector('#actorId').value.startsWith('/assets/')`)) throw Error('auto-adopted candidate');
    await ev(`document.querySelectorAll('#cards button')[1].click()`);
    await click(art+' .art-accept');
    await waitFor(`document.querySelector('#actorId').value.startsWith('/assets/')`, 'shot only');
    await click('#lock');await click('[data-style="film"]');await click('#save');
    await waitFor(`document.querySelector('#status').textContent.includes('已保存')`, 'saved shots');
    const board=(await api('GET','/api/board')).board;
    if (!board.shots[1].locked||board.style!=='film') throw Error('lock lost');
    await ev(`window.confirm=()=>true; HTMLAnchorElement.prototype.click=function(){window.movie=this.href};document.querySelector('#share').click()`);
    await waitFor('window.movie || document.querySelector("#notice").textContent.includes("失败")','export HTML',30000);
    if (!await ev('!!window.movie')) throw Error('export failed');
    await ev(`{const f=document.createElement('iframe');f.id='offline-film';f.src=window.movie;document.body.append(f)}`);
    const film = `document.querySelector('#offline-film').contentDocument`;
    await ev(`document.querySelector('#offline-film').scrollIntoView({block:'center'})`);
    await waitFor(`${film}.readyState==='complete' && +${film}.querySelector('#seek')?.max>1 &&
      ${film}.querySelector('#play')?.disabled===false`, 'offline player initialized');
    await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    try {
      await ev(`${film}.querySelector('#replay').click()`);
      try {
        await waitFor(`${film}.querySelector('#resume')?.hidden===false`, 'offline wait',30000);
      } catch (error) {
        const details=await ev(`(d=>({visibility:d.visibilityState,clock:d.querySelector('#clock').textContent,
          play:d.querySelector('#play').textContent,resumeHidden:d.querySelector('#resume').hidden}))(${film})`);
        throw Error(`${error.message} ${JSON.stringify(details)}`);
      }
      await waitFor(`${film}.querySelector('#person')?.naturalWidth===1024`, 'embedded portrait');
      await ev(`${film}.querySelector('#resume').click()`);
      await waitFor(`${film}.querySelector('#resume').hidden`, 'offline resume');
    } finally {
      await send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
    }
    if (JSON.stringify(old)!==JSON.stringify((await api('GET','/api/rp/state')).state)) throw Error('preview mutated world');
  },
  async first_use_mobile() {
    const original = await api('GET','/api/board');
    const draftKey = 'director.draft.v1:'+original.preset;
    const go = path => send('Page.navigate',{url:base+path});
    await go('/director');
    await waitFor(`document.querySelector('#status')?.textContent.includes('版本')`, 'original board');
    await ev(`{const el=document.querySelector('#dialogue');el.value='未保存的尾声';el.dispatchEvent(new Event('input',{bubbles:true}))}`);
    const draft = await ev(`localStorage.getItem(${JSON.stringify(draftKey)})`);
    if (!draft?.includes('未保存的尾声') || !original.board?.shots[1]?.locked) throw Error('missing draft or locked original');
    try {
      await send('Emulation.setDeviceMetricsOverride',{width:360,height:740,deviceScaleFactor:1,mobile:true});
      await go('/start');
      await waitFor(`!!document.querySelector('a.play')`, 'home');
      await click('a.play');
      await waitFor(`document.querySelector('#play')?.textContent==='暂停'`, 'demo started');
      const bounds = await ev(`['#stage','.controls'].map(s=>document.querySelector(s).getBoundingClientRect().bottom)`);
      if (bounds.some(y=>y>740) || await ev('document.documentElement.scrollWidth>360')) throw Error('mobile preview clipped '+bounds);
      await waitFor(`document.querySelector('#resume').hidden===false`, 'story pause',30000);
      await click('#resume');
      await waitFor(`document.querySelector('#seek').value===document.querySelector('#seek').max && document.querySelector('#line').textContent.includes('那一拍')`, 'ending',30000);
      await click('header a');
      await waitFor(`!!document.querySelector('a[href="/director"]')`, 'return home');
      await click('a[href="/director"]');
      await waitFor(`document.querySelector('#dialogue')?.value==='未保存的尾声'`, 'restored local edits');
      if (await ev(`localStorage.getItem(${JSON.stringify(draftKey)})`)!==draft || JSON.stringify(original)!==JSON.stringify(await api('GET','/api/board'))) throw Error('original changed');
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
      await ev(`localStorage.removeItem(${JSON.stringify(draftKey)});sessionStorage.removeItem(${JSON.stringify(draftKey)})`);
    }
  },
  async replace_shots() {
    await send('Page.navigate',{url:`${base}/director?example=awei`});
    await waitFor(`location.search==='?example=awei' && document.querySelectorAll('#cards button').length>=3`, 'demo shots');
    const pick=()=>ev(`document.querySelectorAll('#cards button')[1].click()`);
    await pick();
    const launch='#shot-art [data-launch="actor"]';
    await click(launch);
    await click('#shot-art .art-generate');
    await waitFor(`document.querySelector('#shot-art .art-original')?.naturalWidth===1024`,'demo preview');
    const original=await ev(`document.querySelector('#shot-art .art-original').src`);
    await ev(`window.confirm=m=>{window.warning=m;return false}`);
    await click('#generate');
    if (!await ev(`window.warning.includes('旧分镜候选图') && !!document.querySelector('#shot-art [data-pending-image]')`)) {
      throw Error('cancel lost preview');
    }
    await ev(`window.confirm=()=>true`);
    await click('#generate');
    await pick();
    if (!await ev(`document.querySelector('${launch}')?.textContent.includes('仅此镜头')`)) throw Error('stale preview');
    await ev('window.previousPage=true');
    await send('Page.reload',{ignoreCache:true});
    await waitFor(`!window.previousPage && !!document.querySelector('#previous-images a')`,'old preview list after reload');
    if (await ev(`document.querySelector('#previous-images a').href`)!==original) throw Error('old image changed');
    await pick();
    await click(launch);
    if (!await ev(`document.querySelector('#shot-art .art-accept').disabled && document.querySelector('#shot-art .art-result').hidden &&
      !document.querySelector('#shot-art .art-original').hasAttribute('src')`)) throw Error('new shot preview not empty');
  },
  async work_copy() {
    const original=await api('GET','/api/board');
    const turn=(await api('GET','/api/rp/state')).state.turn;
    await send('Page.navigate',{url:`${base}/director`});
    await waitFor(`!location.search && document.querySelector('#works')?.hidden===false &&
      document.querySelector('main')?.inert===false && document.querySelector('#fields')?.disabled===false &&
      document.querySelectorAll('#cards button').length>=2`, 'work editor ready');
    const type=value=>ev(`{const d=document.querySelector('#dialogue');d.value=${JSON.stringify(value)};
      d.dispatchEvent(new Event('input',{bubbles:true}))}`);
    await type('原稿未保存');
    await click('#copy-work');
    await ev(`document.querySelector('#copy-title').value='雨夜剪辑'`);
    await click('#copy-form [type=submit]');
    await waitFor(`location.search.includes('workId=') && document.querySelector('#dialogue')?.value==='原稿未保存'`, 'copy snapshot');
    const id=await ev(`document.querySelector('#work-list').value`);
    await type('独立结尾');await click('#save');
    await waitFor(`document.querySelector('#status').textContent.includes('已保存')`,'save copy');
    const copy=await api('GET','/api/works?workId='+id);
    if(copy.board.shots[0].text!=='独立结尾'||!copy.board.shots[1].locked) throw Error('copy lost edit or lock');
    await ev(`{const list=document.querySelector('#work-list');list.value='';list.dispatchEvent(new Event('change'))}`);
    await waitFor(`!location.search && document.querySelector('#dialogue')?.value==='原稿未保存'`, 'old draft retained');
    if(JSON.stringify(original)!==JSON.stringify(await api('GET','/api/board')) || turn!==(await api('GET','/api/rp/state')).state.turn){
      throw Error('copy changed original or world');
    }
    const key=JSON.stringify('director.draft.v1:'+original.preset);
    await ev(`localStorage.removeItem(${key});sessionStorage.removeItem(${key})`);
  },
  async cross_window_art() {
    await send('Page.navigate',{url:`${base}/director`});
    await waitFor(`document.querySelector('#status')?.textContent.includes('版本')`, 'editor ready',30000);
    await ev(`for (const [id,path] of [['gallery','/oc-gallery?actorId=venti'],['stageCopy','/']]) {
      const f=document.createElement('iframe');f.id=id;f.width=1024;f.height=800;f.src=path;document.body.append(f);
    }`);
    const gallery=`document.querySelector('#gallery').contentDocument`;
    const stage=`document.querySelector('#stageCopy').contentDocument`;
    await waitFor(`${gallery}.querySelector('[data-oc-tab="looks"]') && ${stage}.querySelector('[data-style="echo"]')`, 'frames',30000);
    await ev(`${stage}.querySelector('#story-compass [data-style="echo"]').click();${gallery}.querySelector('[data-oc-tab="looks"]').click()`);
    await ev(`${gallery}.querySelector('[data-oc-look]:not([data-oc-look=""])').click();${gallery}.querySelector('#oc-wear').click()`);
    await waitFor(`document.querySelector('#actorId option[value="venti"]') && ${stage}.querySelector('#orange-portrait').naturalWidth===1024`, 'wear sync',30000);
    await ev(`{const a=document.querySelector('#actorId');
      a.value=[...a.options].find(o=>o.value.startsWith('venti@')).value;
      a.dispatchEvent(new Event('change',{bubbles:true}));
      document.querySelectorAll('#cards button')[2].click();
      a.value='venti';a.dispatchEvent(new Event('change',{bubbles:true}));
      const d=document.querySelector('#dialogue');d.focus();d.value='暂未提交的台词';d.setSelectionRange(2,4)}`);
    await waitFor(`document.querySelector('#person').naturalWidth===1024`, 'follow portrait');
    await ev(`${gallery}.querySelector('#oc-restore').click()`);
    await waitFor(`document.querySelector('#person').hidden && ${stage}.querySelector('#orange-portrait').naturalWidth!==1024`, 'restore sync');
    if(!await ev(`document.querySelector('#dialogue').value==='暂未提交的台词' && document.querySelector('#dialogue').selectionStart===2
      && document.querySelector('#dialogue').selectionEnd===4 && document.querySelector('#stageCopy').contentWindow.p1StoryStyle()==='echo'`)) {
      throw Error('lost draft or one-turn style');
    }
    await ev(`document.querySelectorAll('#cards button')[0].click()`);
    await waitFor(`document.querySelector('#actorId').value.startsWith('venti@') &&
      document.querySelector('#person').naturalWidth===1024 && !document.querySelector('#person').hidden`, 'pinned look survived');
    await ev(`document.querySelector('#gallery').remove();document.querySelector('#stageCopy').remove()`);
  },
  async tab_drafts() {
    const r=await api('GET','/api/board');
    const key=JSON.stringify('director.draft.v1:'+r.preset);
    const opened=await send('Runtime.evaluate',{userGesture:true,expression:`!!(window.peer=window.open('/director','_blank'))`});
    if (!opened.result?.value) throw Error('second editor window blocked');
    try {
      const ready=`window.peer?.document.querySelector('main')?.inert===false`;
      await waitFor(ready,'second editor',30000);
      const type=(doc,value)=>ev(`{const el=${doc}.querySelector('#dialogue');el.value='${value}';el.dispatchEvent(new Event('input',{bubbles:true}))}`);
      await type('document','第一页保存');
      await type('peer.document','第二页保留');
      await click('#save');
      await waitFor(`document.querySelector('#status').textContent.includes('已保存')`,'first editor saved');
      if (!await ev(`localStorage.getItem(${key})?.includes('第二页保留')`)) throw Error('peer copy cleared');
      await type('document','第一页继续编辑');
      await ev(`peer.location.reload()`);
      await waitFor(`${ready} && peer.document.querySelector('#conflict').hidden===false && peer.document.querySelector('#dialogue').value==='第二页保留'`,'peer conflict restored',30000);
      await type('peer.document','第二页续写');
      await ev(`peer.beforeRefresh=true;peer.location.reload()`);
      await waitFor(`!peer.beforeRefresh && ${ready} && !peer.document.querySelector('#conflict').hidden && peer.document.querySelector('#save').disabled && peer.document.querySelector('#dialogue').value==='第二页续写'`,'peer conflict after further edits',30000);
      for (const [target,line] of [['window','第一页继续编辑'],['peer','第二页续写']]) {
        const text=await ev(`(async w=>{
          const proto=w.HTMLAnchorElement.prototype, click=proto.click;
          let url;
          try {
            proto.click=function(){url=this.href};
            w.document.querySelector('#export').click();
            return await (await w.fetch(url)).text();
          } finally {proto.click=click;}
        })(${target})`);
        if (!JSON.parse(text).board.shots.some(s=>s.text===line)) throw Error('incorrect draft export '+target);
      }
      const saved=await api('GET','/api/board');
      if (saved.rev!==r.rev+1 || !JSON.stringify(saved.board).includes('第一页保存')) throw Error('wrong saved revision');
    } finally { await ev(`window.peer?.close();localStorage.removeItem(${key});sessionStorage.removeItem(${key})`); }
  },
  async draft_recovery() {
    const type = (selector,value) => ev(`{const d=document.querySelector('${selector}');d.focus();d.value=${JSON.stringify(value)};
      d.dispatchEvent(new Event('input',{bubbles:true}))}`);
    const refresh=async()=>{
      await ev('window.oldPage=true');
      await send('Page.reload',{ignoreCache:true});
      await waitFor(`!window.oldPage && document.readyState==='complete'`,'new document',30000);
    };
    await type('#dialogue','未失焦稿');
    await refresh();
    await waitFor(`document.querySelector('#dialogue')?.value==='未失焦稿'`,'restore unblurred dialogue');
    const r=await api('GET','/api/board');
    await api('POST','/api/board',{...r,expectedRev:r.rev,text:'远端更新'});
    for(const value of ['旧稿续写','第二次刷新']) {
      await refresh();
      await waitFor(`document.querySelector('#conflict')?.hidden===false && document.querySelector('#save').disabled`,'stale draft');
      await type('#dialogue',value);
    }
    if ((await api('GET','/api/board')).text!=='远端更新') throw Error('remote overwritten');
    await send('Page.navigate',{url:`${base}/oc-gallery?actorId=venti`});
    const profile=async()=>{
      await waitFor(`document.querySelector('[data-oc-tab="profile"]')`,'profile loaded',30000);
      await click('[data-oc-tab="profile"]');
    };
    await profile();await type('[name=bio]','本地小传');
    await refresh();await profile();
    await waitFor(`document.querySelector('[name=bio]').value==='本地小传'`,'local profile');
    const g=await api('GET','/api/gallery');
    await api('POST','/api/gallery',{op:'profile',actorId:'venti',preset:g.preset,profile:{bio:'新版小传'},
      expectedRev:g.actors.find(a=>a.id==='venti').rev});
    await refresh();await profile();
    await waitFor(`document.querySelector('[name=bio]').value==='新版小传' &&
      document.querySelector('[data-previous=bio]')?.value==='本地小传'`,'show both profiles');
  },
  async life() {
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`, 'stage restored',30000);
    await dismissSplash();
    await waitFor(`document.querySelector('.ss-tree-item')`, 'shell ready',30000);
    await openView('play');
    await waitFor(`document.querySelector('#life-panel')`, 'life module');
    await click('#orange-speaker');
    await waitFor(`document.querySelector('#life-panel[open] .life-profile h3')?.textContent==='温迪'`, 'companion life');
    await click('[data-life-plan="train"]');
    await waitFor(`document.querySelector('#life-panel').innerText.includes('训练已安排 · 下一刻训练')`, 'plan');
    await click('#life-step');
    await waitFor(`document.querySelector('.life-entry')?.innerText.includes('练习')`, 'training');
    await click('[data-life-interact="tend_quiet"]');
    await waitFor(`document.querySelector('#life-panel .life-columns').innerText.includes('与你一起') || document.querySelector('.life-entry')?.parentNode.innerText.includes('安静陪坐')`, 'interaction');
    if (process.env.P1_SHOT_DIR) {
      const shot = await send('Page.captureScreenshot', {format:'png'});
      writeFileSync(join(process.env.P1_SHOT_DIR, 'life.png'), Buffer.from(shot.data,'base64'));
    }
    await click('#life-close');
    await openView('actors');
    await waitFor(`document.querySelector('[data-life-actor="venti"] .life-launch')`, 'actor card life');
    await click('[data-life-actor="venti"] .life-launch');
    await waitFor(`document.querySelector('#life-panel[open] .life-entry')?.parentNode.innerText.includes('安静陪坐')`, 'same person');
    await click('#life-talk');
    await waitFor(`document.querySelector('.life-entry')?.innerText.includes('温迪：我在风花广场')`, 'personal reply');
    await click('#life-request');
    await waitFor(`document.querySelector('.life-profile').innerText.includes('正在打听')`, 'pending request');
    await click('#life-step');
    await waitFor(`document.querySelector('.life-entry')?.innerText.includes('委托回报')`, 'completed request');
    await ev(`{const picker=document.querySelector('#life-panel select[aria-label="切换人物"]');
      picker.value='jean';picker.dispatchEvent(new Event('change'))}`);
    await waitFor(`!!document.querySelector('.life-duty summary')`, 'duty subject');
    const dutyRead=()=>ev(`(()=>{
      const subjectId=document.querySelector('#life-panel select[aria-label="切换人物"]').value;
      const box=document.querySelector('.life-duty');
      const actual=box.open?(box.querySelector('.life-duty-status').innerText || box.querySelector('.life-duty-source').innerText):'收起';
      const state=JSON.stringify([subjectId,actual,document.querySelector('.life-entry')?.innerText]);
      return {subjectId,state,actual};
    })()`);
    const actions={'查看职责来源':'.life-duty summary','安排巡防':'#life-duty-plan','推进人物生活':'#life-step'};
    const dutyPerform=async action=>{
      if(!Object.hasOwn(actions,action))throw Error('unknown duty action');
      await click(actions[action]);
      await waitFor(`!document.querySelector('#life-step').disabled && document.querySelector('.life-duty')?.open`,action);
    };
    if(process.env.P1_DUTY_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_DUTY_JOURNEY);
      const receipt=await runPlayerJourney({read:dutyRead,perform:dutyPerform});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
      console.log('duty journey',receipt);
    }else{
      const expected=['西风骑士团戒律','巡防已安排','已完成巡防'];
      for(const [i,action] of Object.keys(actions).entries()){
        await dutyPerform(action);
        if((await dutyRead()).actual!==expected[i])throw Error(action);
      }
    }
    if(!(await dutyRead()).state.includes('已完成巡防（西风骑士团戒律）'))throw Error('duty journal missing');
    await dutyPerform('安排巡防');
    await waitFor(`!!document.querySelector('#life-duty-cancel')`, 'second patrol queued');
    await click('#life-close');
    await openView('play');
    await click('.ss-topbar [data-ss-subjects]');
    const place='#subject-panel [data-action="select"][data-id="favonius_plaza"]';
    await waitFor(`!!document.querySelector('${place}')`, 'duty scene');
    await click(place);
    const row='#subject-detail [data-policy="patrol"]';
    const readImpact=()=>ev(`(()=>{
      const line=document.querySelector('${row}'),subjectId=document.querySelector('#subject-detail').dataset.id;
      const actual=!line.closest('details').open?'收起':line.querySelector('small').textContent ||
        line.querySelector('[data-action="toggle-policy"]').textContent;
      return {subjectId,actual,state:JSON.stringify([subjectId,actual,line.innerText])};
    })()`);
    const controls={'展开制度':'#subject-detail .sp-policies summary','预览巡防':row+' [data-action="preview-policy"]',
      '启用巡防反馈':row+' [data-action="toggle-policy"]'};
    const performImpact=async action=>{
      if(!Object.hasOwn(controls,action))throw Error('unknown impact action');
      await click(controls[action]);
      if(action==='预览巡防')await waitFor(`!!document.querySelector('${row} small').textContent`,action);
      if(action==='启用巡防反馈')await waitFor(`document.querySelector('${controls[action]}').textContent==='停用'`,action);
    };
    if(process.env.P1_IMPACT_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_IMPACT_JOURNEY);
      const receipt=await runPlayerJourney({read:readImpact,perform:performImpact});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
    }else for(const action of Object.keys(controls))await performImpact(action);
    await click('#subject-panel [data-action="close"]');
    await api('POST','/api/life',{op:'step'});
    const hit=(await api('GET','/api/subjects')).impacts.find(c=>c.activity==='巡防');
    if(hit?.actorId!=='jean'||hit.sceneId!=='favonius_plaza'||hit.delta!==5)throw Error('missing impact');
    await api('POST','/api/studio/action',{op:'reset_empty'});
    await ev(`window.dispatchEvent(new Event('p1:studio-changed'))`);
  },
  async life_media() {
    let step = 'rp turn';
    // 脱敏定位：只报步骤、弹窗开合与像素宽度，不含正文、路径或账号信息。
    const locate = () => ev(`(() => { const w = sel => document.querySelector(sel)?.naturalWidth ?? -1;
      return JSON.stringify({ open: [...document.querySelectorAll('dialog[open]')].map(d => d.id).filter(Boolean),
        portrait: w('#orange-portrait'), bg: w('#orange-bg') }); })()`).catch(() => '{"dialogs":"unreadable"}');
    // 失败后先走产品自身的返回路径收回弹窗（临时放开 confirm），再兜底 close，避免 dialog[open] 挡住下一场景。
    const closeDialogs = () => ev(`(() => {
      const confirmSaved = window.confirm;
      try {
        window.confirm = () => true;
        const media = document.getElementById('life-media');
        if (media?.open) media.querySelector('#life-media-back')?.click();
        for (const id of ['life-media', 'life-panel']) {
          const d = document.getElementById(id);
          if (d?.open) d.close();
        }
        return true;
      } catch { return false; } finally { window.confirm = confirmSaved; }
    })()`).catch(() => false);
    try {
      await api('POST','/api/rp/turn',{offline:true, action:'听一首广场小曲'});
      step = 'play view'; await openView('play');
      step = 'companion panel'; await click('#rm-face-frame');
      step = 'witness history';
      await waitFor(`document.querySelector('#life-panel[open] .life-shared')?.textContent.includes('广场小曲')`,
        'witness history');
      step = 'test image';
      const png = await ev(`(() => { const c = document.createElement('canvas'); c.width=39; c.height=48;
        c.getContext('2d').fillRect(0,0,39,48); return c.toDataURL() })()`);
      const path = join(tmp, 'life-test.png');
      writeFileSync(path, Buffer.from(png.split(',')[1], 'base64'));
      const replace = async (button, image) => {
        step = `replace ${button}`;
        await click(button);
        await waitFor(`document.querySelector('#life-media[open]')`, 'image editor');
        const doc = await send('DOM.getDocument');
        const input = await send('DOM.querySelector',{nodeId:doc.root.nodeId, selector:'#life-media input'});
        await send('DOM.setFileInputFiles',{nodeId:input.nodeId, files:[path]});
        await waitFor(`!document.querySelector('#life-apply').disabled`, 'preview decoded');
        if (await ev(`document.querySelector('${image}').naturalWidth === 39`)) throw Error('preview changed stage');
        await click('#life-apply');
        await waitFor(`document.querySelector('${image}').naturalWidth === 39`, 'stage updated');
      };
      step = 'portrait stage'; await replace('#life-portrait','#orange-portrait');
      step = 'portrait in profile';
      await waitFor(`document.querySelector('#life-panel .life-face')?.naturalWidth === 39`, 'portrait in profile');
      step = 'other actor';
      await ev(`window.dispatchEvent(new CustomEvent('p1:life-open',{detail:{actorId:'amber'}}))`);
      await waitFor(`document.querySelector('#life-panel h3')?.textContent==='安柏'`, 'other actor');
      step = 'other actor isolation';
      if (await ev(`!!document.querySelector('.life-shared') || document.querySelector('.life-face')?.naturalWidth === 39`)) {
        throw Error('other actor inherited image or memory');
      }
      step = 'return portrait';
      await click('#life-close'); await click('#orange-speaker');
      await waitFor(`document.querySelector('#life-panel .life-face')?.naturalWidth === 39`, 'return portrait');
      step = 'restore portrait';
      await click('#life-portrait'); await click('#life-reset');
      await waitFor(`document.querySelector('#orange-portrait').naturalWidth !== 39`, 'restore portrait');
      step = 'close panel';
      await click('#life-close');
      step = 'background stage'; await replace('#stage-change-bg','#orange-bg');
      step = 'restore background';
      await click('#stage-change-bg'); await click('#life-reset');
      await waitFor(`document.querySelector('#orange-bg').naturalWidth !== 39`, 'restore background');
    } catch (e) {
      throw new Error(`life_media@${step}: ${e.message} | ${await locate()}`);
    } finally {
      await closeDialogs();
    }
  },
  async subjects() {
    await api('POST','/api/rp/turn',{offline:true,action:'观察'});
    await openView('play');
    await click('.ss-topbar [data-ss-subjects]');
    const current = `document.querySelector('#subject-detail')?.dataset`;
    await waitFor(`${current}.id === 'windblume_plaza' && ${current}.slot === 'morning'`, 'player scene not editor');
    await click('#subject-detail [data-slot="night"]');
    await click('#subject-detail [data-action="link"][data-id="venti"]');
    await waitFor(`${current}.id === 'venti'`, 'open actor');
    const one = id => waitFor(`document.querySelectorAll('dialog[open]').length===1 && document.querySelector('dialog[open]').id==='${id}'`,id);
    await click('#subject-panel [data-action="life"]');
    await one('life-panel');
    await waitFor(`document.querySelector('#life-portrait')?.offsetWidth`, 'portrait ready');
    await ev(`document.querySelector('#life-panel textarea').value='先留在这里'`);
    await click('#life-portrait');
    await one('life-media');
    for (const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await one('life-panel');
    if (!await ev(`document.querySelector('#life-panel textarea').value==='先留在这里'`)) throw Error('lost draft');
    for (const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,x:2,y:2,button:'left',clickCount:1});
    await one('subject-panel');
    await waitFor(`${current}.id === 'venti'`, 'return to actor');
    await click('#subject-panel [data-action="oc"]');
    await one('oc-gallery');
    await waitFor(`document.querySelector('#oc-gallery [data-oc-tab="looks"]')?.offsetWidth`, 'gallery opened');
    await click('#oc-gallery [data-oc-tab="looks"]');
    await waitFor(`document.querySelector('#oc-file')`, 'gallery art');
    await click('#oc-back');
    await one('subject-panel');
    await click('#subject-panel [data-action="back"]');
    await waitFor(`${current}.slot === 'night'`, 'restore preview');
    const before = (await api('GET','/api/rp/state')).state;
    const wav = join(tmp,'silent.wav');
    writeFileSync(wav,Buffer.from('UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==','base64'));
    for (const [channel,file] of [['image',join(tmp,'life-test.png')],['music',wav]]) {
      const doc = await send('DOM.getDocument');
      const input = await send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:`#subject-${channel}-file`});
      await send('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[file]});
      const save=`#subject-detail [data-channel="${channel}"] [data-action="save"]:enabled`;
      const ready=`(()=>{const b=document.querySelector('${save}');return b?.offsetWidth && !b.closest('[inert]')})()`;
      await waitFor(ready, `ready ${channel}`);
      if(!await click(save))throw Error(`missing save ${channel}`);
      await waitFor(`document.querySelector('#subject-detail [data-channel="${channel}"] .sp-usages')`, `bound ${channel}`);
    }
    const after = (await api('GET','/api/rp/state')).state;
    if (JSON.stringify(before)!==JSON.stringify(after)) throw Error('preview advanced RP');
    if (process.env.P1_SHOT_DIR) writeFileSync(join(process.env.P1_SHOT_DIR,'subjects.png'),
      Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await click('#subject-panel [data-action="close"]');
    for (const slot of ['afternoon','dusk','night','morning']) {
      await ev(`localStorage.setItem('p1_rp_offline_v1','1');document.querySelector('#orange-input').value='观察'`);
      await click('#btn-orange-send');
      await waitFor(`!document.querySelector('#btn-orange-send').disabled`, `finished ${slot}`);
      const r = await api('GET','/api/rp/state');
      if (r.state.slot !== slot || !!r.visuals.music.url !== (slot==='night')) throw Error(`time mismatch ${slot}`);
      await waitFor(`document.querySelector('#orange-bg').naturalWidth ${slot==='night'?'===':'!=='} 39`, 'day/night image');
      if ((await ev(`document.querySelector('#live-orange-stage').dataset.music`)) !== r.visuals.music.url) throw Error('music');
    }
  },
  async workspace_routes() {
    await openView('play');
    await click('.ss-topbar [data-ss-subjects]');
    await waitFor(`document.querySelector('#subject-detail [data-action="link"][data-id="amber"]')`, 'plaza actor');
    await click('#subject-detail [data-action="link"][data-id="amber"]');
    await click('#subject-detail [data-cat="actors"]');
    await waitFor(`document.querySelector('.ss-card.is-selected')?.dataset.lifeActor==='amber'`, 'correct actor in editor');
    const ids = await ev(`Array.from(document.querySelectorAll('#ss-left [data-ss-cat]'),b=>b.dataset.ssCat)`);
    if (new Set(ids).size!==42) throw Error('missing tools');
    for (const id of ids.filter(id=>id!=='play')) {
      const valid = await ev(`(() => {
        const q=document.querySelector('#ss-nav-search'); q.value=${JSON.stringify(id)};
        q.dispatchEvent(new Event('input',{bubbles:true}));
        const b=document.querySelector('[data-ss-cat="${id}"]');
        if (!b.offsetWidth) return 'hidden';
        b.click();
        if (document.querySelector('#ss-app').innerText.includes('渲染出错')) return 'render error';
        return b.getAttribute('aria-current');
      })()`);
      if(valid!=='page') throw Error(`${id} ${valid}`);
    }
    await click('[data-ss-cat="play"]');
    await waitFor(`document.querySelector('#ss-btn-menu')?.offsetWidth`, 'play navigation');
  },
  async monitor() {
    await openView('monitor');
    await waitFor('document.querySelectorAll(".ss-tree-item").length >= 40', 'ss-tree-item >= 40');
    const host = 'document.querySelector("#ss-card-host")';
    await waitFor(`${host} && /OC 24参数|单写者|归属/.test(${host}.innerText)`, 'monitor card');
    if (await ev('document.documentElement.scrollWidth > window.innerWidth + 1')) throw new Error('overflowX');
  },
  async world_model() {
    await openView('world_model');
    await waitFor('document.querySelector("#ss-card-host input")', 'wm input');
    await click('#wm-norms summary');
    await waitFor(`document.querySelector('#wm-norm-agency')?.value`, 'institution rules loaded');
    const selectRule=async (selector,value)=>{
      await ev(`{const field=document.querySelector('${selector}');field.value=${JSON.stringify(value)};
        field.dispatchEvent(new Event('change',{bubbles:true}))}`);
      await waitFor(`!!document.querySelector('#wm-norm-status')`,'institution response');
    };
    await selectRule('#wm-norm-agency','inst_knights');
    const topics={'查询巡防':'巡防','查询夜闹':'夜闹','查询自由交易':'自由交易','返回巡防':'巡防'};
    const performRule=action=>selectRule('#wm-norm-action',topics[action]);
    const readRule=()=>ev(`(()=>{
      const subjectId=document.querySelector('#wm-norm-agency').value;
      const state=JSON.stringify([subjectId,document.querySelector('#wm-norm-action').value,
        document.querySelector('#wm-norm-answer').innerText]);
      return {subjectId,state,actual:document.querySelector('#wm-norm-status')?.innerText || ''};
    })()`);
    if(process.env.P1_NORMS_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_NORMS_JOURNEY);
      const receipt=await runPlayerJourney({read:readRule,perform:performRule});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
      console.log('norms journey',receipt);
    }else{
      const expected=['有履行义务','明确禁止','未找到适用依据','有履行义务'];
      for(const [i,action] of Object.keys(topics).entries()){
        await performRule(action);
        if((await readRule()).actual!==expected[i])throw Error(action);
      }
    }
    const {verifyContinuity}=await import('./institution_journey.mjs');
    await verifyContinuity({api,ev,waitFor,click});
    await performRule('查询自由交易');
    if(!await ev(`document.querySelector('#wm-norm-fidelity')?.innerText.includes('不能据此推定允许')`))throw Error('missing unknown');
    await selectRule('#wm-norm-agency','inst_guild');
    if(!await ev(`document.querySelector('#wm-norm-fidelity')?.innerText.includes('来源与结论一致')`))throw Error('missing norm source');
    if((await readRule()).actual!=='明确许可')throw Error('guild permission missing');
    await click('#wm-norms summary');
    await click('#wm-mandate summary');
    await waitFor(`document.querySelector('#wm-agency')?.value`, 'institution loaded');
    const before=await api('GET','/api/world-model/hierarchy');
    const read=()=>ev(`(()=>{
      const subjectId=document.querySelector('#wm-agency').value;
      const state=JSON.stringify([subjectId,document.querySelector('#wm-authorized').checked,
        document.querySelector('#wm-duty').checked,document.querySelector('#wm-result').innerText]);
      return {subjectId,state,actual:document.querySelector('#wm-decision')?.innerText || ''};
    })()`);
    const steps={'推演调令到期':'#wm-run','撤去地方授权':'#wm-authorized','恢复地方授权':'#wm-authorized','关闭地方承诺':'#wm-duty'};
    const perform=async action=>{
      if(!Object.hasOwn(steps,action))throw Error('unexpected mandate action');
      await click(steps[action]);
      await waitFor(`!!document.querySelector('#wm-decision')`,action);
    };
    if(process.env.P1_MANDATE_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_MANDATE_JOURNEY);
      const receipt=await runPlayerJourney({read,perform});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
      console.log('mandate journey',receipt);
    }else{
      const expected=['地方继续履约','请求授权','地方继续履约','等待新调令'];
      for(const [i,action] of Object.keys(steps).entries()){
        await perform(action);
        if((await read()).actual!==expected[i])throw Error(action);
      }
    }
    const routes={'推演直达':'#wm-run','中断道路':'#wm-blocked','延迟上报':'#wm-late','恢复上报':'#wm-late'};
    const observe=()=>ev(`(()=>{
      const subjectId=document.querySelector('#wm-agency').value;
      const state=JSON.stringify([subjectId,document.querySelector('#wm-blocked').checked,
        document.querySelector('#wm-late').checked,document.querySelector('#wm-result').innerText]);
      return {subjectId,state,actual:document.querySelector('#wm-report')?.innerText || ''};
    })()`);
    const changeRoute=async action=>{
      if(!Object.hasOwn(routes,action))throw Error('unexpected delivery action');
      await click(routes[action]);
      await waitFor(`!!document.querySelector('#wm-report')`,action);
    };
    if(process.env.P1_DELIVERY_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_DELIVERY_JOURNEY);
      const receipt=await runPlayerJourney({read:observe,perform:changeRoute});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
      console.log('delivery journey',receipt);
    }else{
      const expected=['首批已签收','首批在途受阻','等待首批报告','首批在途受阻'];
      for(const [i,action] of Object.keys(routes).entries()){
        await changeRoute(action);
        if((await observe()).actual!==expected[i])throw Error(action);
      }
    }
    await changeRoute('中断道路'); // toggle the road back to open before comparing last-mile access
    const fidelityActions={'核对首批总量':'#wm-run','阻断领取后核对':'#wm-isolated','延迟报告后核对':'#wm-late'};
    const fidelityRead=async()=>({...await observe(),actual:await ev(`document.querySelector('#wm-fidelity')?.innerText`)});
    const fidelityPerform=async action=>{
      if(!Object.hasOwn(fidelityActions,action))throw Error('unexpected fidelity action');
      await click(fidelityActions[action]);
      await waitFor(`!!document.querySelector('#wm-fidelity')`,action);
    };
    if(process.env.P1_FIDELITY_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_FIDELITY_JOURNEY);
      const proof=await runPlayerJourney({read:fidelityRead,perform:fidelityPerform});
      if(!proof.ok)throw Error(JSON.stringify(proof));
    }else{
      const expected=['总量与分区一致','需回查分区缺口','需等待报告'];
      for(const [i,action] of Object.keys(fidelityActions).entries()){
        await fidelityPerform(action);
        if((await fidelityRead()).actual!==expected[i])throw Error(action);
      }
    }
    await changeRoute('恢复上报');
    await fidelityPerform('阻断领取后核对'); // reopen the path to the depot
    const access={'查看首批分配':'#wm-run','阻断高地领取':'#wm-isolated','延迟领取报告':'#wm-late','恢复领取报告':'#wm-late'};
    const readAccess=()=>ev(`(()=>{
      const subjectId=document.querySelector('#wm-agency').value;
      const state=JSON.stringify([subjectId,document.querySelector('#wm-isolated').checked,
        document.querySelector('#wm-late').checked,document.querySelector('#wm-result').innerText]);
      return {subjectId,state,actual:document.querySelector('#wm-access')?.innerText || ''};
    })()`);
    const applyAccess=async action=>{
      if(!Object.hasOwn(access,action))throw Error('unexpected access action');
      await click(access[action]);
      await waitFor(`!!document.querySelector('#wm-access')`,action);
    };
    if(process.env.P1_ACCESS_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_ACCESS_JOURNEY);
      const receipt=await runPlayerJourney({read:readAccess,perform:applyAccess});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
      console.log('access journey',receipt);
    }else{
      const expected=['各区已领足','高地仍有缺口','等待分区核查','高地仍有缺口'];
      for(const [i,action] of Object.keys(access).entries()){
        await applyAccess(action);
        if((await readAccess()).actual!==expected[i])throw Error(action);
      }
    }
    if(!(await readAccess()).state.includes('高地领到 0/2'))throw Error('access counts lost');
    const responseActions={'开启高地补送':'#wm-rescue','延迟核查':'#wm-late','恢复核查':'#wm-late','撤销补送':'#wm-rescue'};
    const readResponse=()=>ev(`(()=>{
      const subjectId=document.querySelector('#wm-agency').value;
      const state=JSON.stringify([subjectId,document.querySelector('#wm-rescue').checked,
        document.querySelector('#wm-late').checked,document.querySelector('#wm-result').innerText]);
      return {subjectId,state,actual:document.querySelector('#wm-response')?.innerText || ''};
    })()`);
    const changeResponse=async action=>{
      if(!Object.hasOwn(responseActions,action))throw Error('unexpected response action');
      await click(responseActions[action]);
      await waitFor(`!!document.querySelector('#wm-response')`,action);
      const received=(await readResponse()).state.includes('高地累计领取 2/2');
      if(received!==['开启高地补送','恢复核查'].includes(action))throw Error('wrong final receipt');
    };
    if(process.env.P1_RESPONSE_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_RESPONSE_JOURNEY);
      const receipt=await runPlayerJourney({read:readResponse,perform:changeResponse});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
      console.log('response journey',receipt);
    }else{
      const expected=['补送 2 箱','等待下一日执行','补送 2 箱','留在领取点 2 箱'];
      for(const [i,action] of Object.keys(responseActions).entries()){
        await changeResponse(action);
        if((await readResponse()).actual!==expected[i])throw Error(action);
      }
    }
    const after=await api('GET','/api/world-model/hierarchy');
    if(JSON.stringify(before.hierarchy)!==JSON.stringify(after.hierarchy))throw Error('mandate mutated world');
    await click('#wm-mandate summary');
    await queueIntervention('全面禁酒令导致地下黑市抬头');
    await queueIntervention('北境粮车断供危机爆发');
    await click('#ss-wm-preview');
    await waitFor(`!document.querySelector('#ss-wm-preview')?.disabled && document.querySelector('#ss-wm-result')`, 'preview done');
    if(!await ev(`!!document.querySelector('#wm-world-comparison summary')`)){
      throw Error('missing real projection: '+await ev(`document.querySelector('#ss-wm-result')?.textContent.slice(0,160)`));
    }
    const panel='#wm-world-comparison';
    const subject=`${panel} [data-world-subject]`;
    const readTrace=()=>ev(`(()=>{
      const p=document.querySelector('${panel}'),d=p.querySelector('[data-world-subject]');
      const actual=!p.open?p.querySelector('summary').innerText:d.querySelector(d.open?'strong':'summary').innerText;
      return {subjectId:d.dataset.worldSubject,state:JSON.stringify([p.open,d.open,p.innerText]),actual};
    })()`);
    const traceSteps={'展开变化依据':panel+' > summary','查看第一处差异':subject+' > summary'};
    const performTrace=async action=>{
      if(!Object.hasOwn(traceSteps,action)||!await click(traceSteps[action]))throw Error(action);
    };
    if(process.env.P1_TRACE_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_TRACE_JOURNEY);
      const receipt=await runPlayerJourney({read:readTrace,perform:performTrace});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
    }else for(const action of Object.keys(traceSteps))await performTrace(action);
    await waitFor(`document.querySelector('${subject}').innerText.includes('首次差异')`, 'changed world nodes');
    if (!(await clickCard('存为对照世界线'))) throw new Error('存为对照世界线 button not found');
    await sleep(600);
    for (const t of ['逐条增量', '不发（基线）', '世界模型分支_']) await waitFor(cardHas(t), `wm text: ${t}`);
    const br = await api('GET', '/api/world-model/branches');
    if (!Array.isArray(br.branches) || br.branches.length < 1) throw new Error('no saved branch');
  },
  async world_commit(){
    const {verifyWorldCommit}=await import('./world_commit_journey.mjs');
    await verifyWorldCommit({api,ev,click,waitFor});
  },
  async rules() {
    await openView('rules');
    await waitFor('document.querySelector("#ss-card-host")', 'card host');
    const d = await ev('(() => { const p = document.getElementById("story-process-panel");' +
      ' return p ? getComputedStyle(p).display : null; })()');
    if (d !== 'none') throw new Error(`#story-process-panel display=${d}`);
    await waitFor(cardHas('规矩体检'), 'rules card 规矩体检');
    if (!(await clickCard('单步调试当前命中'))) throw new Error('单步调试当前命中 button not found');
    await sleep(300);
  },
  async iceberg() {
    const up = await api('POST', '/api/studio/action',
      { op: 'cube_upsert_iceberg', label: '北境粮荒', emergence: 30, ratePerTick: 2 });
    const iceId = Object.keys(up.cube?.icebergNodes ?? {})[0];
    if (!iceId) throw new Error('cube_upsert_iceberg failed: ' + JSON.stringify(up).slice(0, 120));
    await api('POST', '/api/studio/action',
      { op: 'iceberg_record_evidence', id: iceId, source: '粮商账簿', delta: 18, note: '库存见底', tick: 1 });
    await ev('location.reload()'); await sleep(1200);
    await waitFor('document.querySelector("#btn-enter-stage")', 'enter button after reload', 15000);
    await dismissSplash();
    await waitFor('document.querySelector(".ss-tree-item")', 'sidebar tree after reload');
    await openView('iceberg');
    await waitFor(cardHas('因果解释'), 'iceberg 因果解释');
    if (!(await clickCard('因果解释'))) throw new Error('因果解释 button not found');
    await waitFor(cardHas('冒尖征兆'), 'iceberg 冒尖征兆');
    if (await ev(cardHas('还差 0'))) throw new Error('found "还差 0"');
  },
  async assets_audit() {
    await openView('assets_audit');
    await click('#ss-btn-audit'); await sleep(400);
    await waitFor(cardHas('总计'), 'audit 总计');
    await waitFor(cardHas('独立音频多总线混音台'), 'mixer card');
    const ducked = await ev(`(() => {
      const host = document.querySelector('#ss-card-host');
      const button = [...host.querySelectorAll('button')].find(b => b.textContent.includes('测试门声闪避'));
      if (!button) return false;
      button.click();
      return host.textContent.includes('ducking=true');
    })()`);
    if (!ducked) throw new Error('door sound did not trigger ducking');
    await waitFor(cardHas('ducking=false'), 'mixer gain restored');
  },
  async oc_lab() {
    await openView('oc_lab');
    await waitFor('document.querySelector("#ss-legacy-slot #oc-lab-root .oc-node")', 'oc-lab in legacy slot');
    const st = await ev(`(() => {
      const r = document.querySelector('#ss-legacy-slot #oc-lab-root');
      const cs = getComputedStyle(r);
      const btn = r.querySelector('.oc-btn.primary');
      const btnCs = btn ? getComputedStyle(btn) : null;
      const wp = document.querySelector('#ss-wp-workbench');
      return {
        hidden: r.hidden,
        h: r.getBoundingClientRect().height,
        rootBg: cs.backgroundColor,
        btnBg: btnCs?.backgroundColor || '',
        hasWp: Boolean(wp),
        nodes: r.querySelectorAll('.oc-node').length,
        edges: r.querySelectorAll('.oc-edge').length,
      };
    })()`);
    if (st.hidden !== false) throw new Error(`oc-lab hidden=${st.hidden}`);
    if (!(st.h > 400)) throw new Error(`oc-lab height crushed=${st.h}`);
    if (!st.hasWp) throw new Error('missing shared #ss-wp-workbench below oc-lab');
    if (st.rootBg === 'rgb(12, 16, 23)') throw new Error(`oc-lab still dark blue bg=${st.rootBg}`);
    if (st.btnBg === 'rgb(37, 99, 235)') throw new Error(`oc-lab still dark blue button=${st.btnBg}`);
    if (st.nodes < 2 || st.edges < 1) throw new Error(`oc-lab graph incomplete nodes=${st.nodes} edges=${st.edges}`);

    // Keyboard select first node & verify context sync to shared OC workbench
    const nodeIds = await ev(`Array.from(document.querySelectorAll('#oc-lab-root .oc-node')).map(n => n.dataset.nodeId)`);
    const [firstId, secondId] = nodeIds;
    await ev(`(() => {
      const n = document.querySelector('#oc-lab-root .oc-node[data-node-id="${secondId}"]');
      n.focus();
      n.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await waitFor(`document.querySelector('#oc-lab-root .oc-node[data-node-id="${secondId}"]')?.getAttribute('aria-pressed') === 'true'`, 'second node selected');
    await waitFor(`document.querySelector('#ss-wp-oc-node-id')?.value === ${JSON.stringify(secondId)}`, 'workbench synced to selected node');

    // Keyboard select an edge and edit its channel/weight via drawer
    const edgeId = await ev(`document.querySelector('#oc-lab-root .oc-edge')?.dataset.edgeId || ''`);
    if (!edgeId) throw new Error('missing edge');
    await ev(`(() => {
      const e = document.querySelector('#oc-lab-root .oc-edge[data-edge-id="${edgeId}"]');
      e.focus();
      e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await waitFor(`document.querySelector('#oc-edge-channel')`, 'edge drawer');
    await ev(`(() => {
      const ch = document.querySelector('#oc-edge-channel');
      ch.value = '密信核对';
      document.querySelector('#oc-edge-save').click();
    })()`);
    await waitFor(`Array.from(document.querySelectorAll('#oc-lab-root .oc-edge-tag')).some(t => t.textContent.includes('密信核对'))`, 'edge edit persisted');

    // Create a new link between the two nodes using Link Mode (if not already linked)
    const beforeEdges = (await api('GET', '/api/oc-sim/state')).graph.edges.length;
    await click('#oc-btn-link');
    await ev(`(() => {
      const n1 = document.querySelector('#oc-lab-root .oc-node[data-node-id="${firstId}"]');
      n1.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const n2 = document.querySelector('#oc-lab-root .oc-node[data-node-id="${secondId}"]');
      n2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await waitFor(`document.querySelectorAll('#oc-lab-root .oc-edge').length >= ${beforeEdges}`, 'link mode upsert');

    // Dry-run propagation in shared workbench (must NOT mutate ocGraphRev)
    const revBeforePlan = (await api('GET', '/api/oc-sim/state')).ocRev;
    await ev(`(() => {
      document.querySelector('#ss-wp-oc-op').value = 'upsert_edge';
      document.querySelector('#ss-wp-oc-op').dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(`document.querySelector('#ss-wp-oc-preview')`, 'wp preview button');
    await click('#ss-wp-oc-preview');
    await waitFor(`document.querySelector('#ss-wp-oc-plan')`, 'wp dry-run plan');
    const revAfterPlan = (await api('GET', '/api/oc-sim/state')).ocRev;
    if (revAfterPlan !== revBeforePlan) throw new Error(`dry-run mutated ocRev: ${revBeforePlan} -> ${revAfterPlan}`);

    // Commit once and confirm receipt + graph refresh
    await click('#ss-wp-oc-apply');
    await waitFor(`document.querySelector('#ss-wp-oc-receipt')`, 'wp receipt');
    const revAfterApply = (await api('GET', '/api/oc-sim/state')).ocRev;
    if (revAfterApply === revBeforePlan) throw new Error('commit did not advance ocRev');

    // Disable provider -> error shown, pulse blocked; restore provider -> normal
    await click('#ss-wp-oc-disable');
    await waitFor(`document.querySelector('#ss-wp-oc-error')`, 'provider disabled notice');
    const tickBeforeBlocked = (await api('GET', '/api/oc-sim/state')).graph.tick;
    await click('#oc-btn-pulse');
    await waitFor(`document.querySelector('#oc-tick-lbl')?.classList.contains('is-error')`, 'oc-lab blocked status');
    const tickAfterBlocked = (await api('GET', '/api/oc-sim/state')).graph.tick;
    if (tickAfterBlocked !== tickBeforeBlocked) throw new Error('pulse mutated while provider disabled');
    await click('#ss-wp-oc-recover');
    await waitFor(`!document.querySelector('#ss-wp-oc-error')`, 'provider recovered');

    // Reset graph cleanly for subsequent tests in the serial e2e run
    await click('#oc-btn-reset');
    await waitFor(`document.querySelector('#oc-tick-lbl')?.textContent.includes('tick=0')`, 'oc-lab reset');
  },
  async conditional_iceberg() {
    const action = body => api('POST', '/api/studio/action', body);
    await action({ op: 'cube_upsert_iceberg', id: 'ice_sender', emergence: 74, ratePerTick: 2 });
    await action({ op: 'cube_upsert_bundle', id: 'sender', label: '送信人抵达', icebergRef: 'ice_sender' });
    await action({ op: 'cube_upsert_iceberg', id: 'ice_gate', emergence: 74, ratePerTick: 2 });
    await action({ op: 'cube_upsert_bundle', id: 'gate_scene', label: '等证人到场', icebergRef: 'ice_gate',
      effectFacet: { commands: [{ op: 'set_switch', key: 'scene_heard', value: true }] } });
    await ev(`window.dispatchEvent(new Event('p1:studio-changed'))`);
    await openView('bundle');
    await waitFor(cardHas('等证人到场'), 'bundle list');
    await ev(`Array.from(document.querySelectorAll('#ss-card-host .ss-card')).find(n=>n.innerText.includes('送信人抵达')).click()`);
    await waitFor(`document.querySelector('[data-port="out"]')`, 'outgoing port');
    await ev(`(() => {document.querySelector('[data-port="out"]').value = 'gate_scene';
      Array.from(document.querySelectorAll('#ss-right button')).find(b => b.textContent.includes('保存结合体')).click();})()`);
    await waitFor(`document.querySelector('[data-port="out"]')?.defaultValue === 'gate_scene'`, 'sender linked');
    await ev(`Array.from(document.querySelectorAll('#ss-card-host .ss-card')).find(n=>n.innerText.includes('等证人到场')).click()`);
    await waitFor(`document.querySelector('[data-trigger-switch]')`, 'condition editor');
    await ev(`(() => {document.querySelector('[data-trigger-switch]').value = 'witness';
      document.querySelector('[data-port="in"]').value = 'sender';
      Array.from(document.querySelectorAll('#ss-right button')).find(b => b.textContent.includes('保存结合体')).click();})()`);
    await waitFor(`document.querySelector('[data-trigger-switch]')?.defaultValue === 'witness'`, 'switch saved');
    const saved = await api('GET', '/api/studio/state');
    if (saved.cube.facetBundles.gate_scene.triggerFacet.condition?.switchTrue !== 'witness') throw new Error('condition not saved');
    const pending = await action({ op: 'cube_step_iceberg' });
    if (pending.switches.scene_heard || !pending.cube.emergenceProgress.ice_gate) throw new Error('trigger ignored');
    if (!pending.cube.portSignals?.some(s => s.from === 'sender' && s.to === 'gate_scene')) throw new Error('missing signal');
    await action({ op: 'run_vm', commands: [{ op: 'set_switch', key: 'witness', value: true }] });
    const fired = await action({ op: 'cube_step_iceberg' });
    if (!fired.switches.scene_heard || fired.cube.icebergNodes.ice_gate.waterLevel !== 'aftermath') throw new Error('missing effect');
    if (fired.cube.portSignals.some(s => s.to === 'gate_scene')) throw new Error('signal not consumed');
    // The preceding calls wrote through the API, not the browser store. Do not start the next case with stale authority.
    await ev(`window.dispatchEvent(new Event('p1:studio-changed'))`);
    await waitFor(`document.querySelector('#ss-app')?.dataset.studioRev === '${fired.studioRev}'`, 'studio revision after event');
  },
  async gamelet() {
    await openView('gamelet');
    if (!(await clickCard('心理暗出'))) throw new Error('missing wits button');
    await waitFor(`document.querySelector('[data-gamelet-move="追问"]')`, 'wits actions');
    await click('[data-gamelet-move="追问"]');
    await waitFor(cardHas('第1拍'), 'wits exchange');
    await ev(`document.querySelector('[data-wits-review]').closest('details').querySelector('summary').click()`);
    await waitFor(`document.querySelectorAll('[data-wits-review]').length === 4 && ${cardHas('你选择了追问')}`, 'wits review');
    const g = (await api('GET', '/api/studio/state')).activeGamelet;
    if (g?.round !== 1 || !g.actorId) throw new Error('missing bound exchange');
    await waitFor(cardHas('追问 25%'), 'first forecast');
    const paths = `Array.from(document.querySelectorAll('[data-wits-path]'), x => x.innerText)`;
    const firstPaths = await ev(paths);
    await ev(`(() => { const p = document.querySelector('[data-wits-next]');
      p.value = 'guard'; p.dispatchEvent(new Event('change')); })()`);
    if (firstPaths.length !== 4 || JSON.stringify(firstPaths) === JSON.stringify(await ev(paths))) throw new Error('static preview');
    const still = (await api('GET', '/api/studio/state')).activeGamelet;
    if (JSON.stringify(still) !== JSON.stringify(g)) throw new Error('preview changed the live duel');
    await click('[data-gamelet-move="转移话题"]');
    await waitFor(cardHas('第2拍'), 'second exchange');
    await ev(`document.querySelector('[data-wits-review]').closest('details').querySelector('summary').click()`);
    await waitFor(cardHas('追问 40%'), 'updated public forecast');
  },
  async actor_contact() {
    const action = body => api('POST', '/api/studio/action', body);
    const before = await api('GET', '/api/studio/state');
    const scene = before.scenes.find(s => s.id === before.activeSceneId);
    const recipientId = scene.occupants[0];
    const text = '潮水已退，渡口可以通行';
    await action({ op: 'create_actor', id: 'messenger', name: '临时信使' });
    // Enter the evidence through the author panel so its persistence is exercised.
    await ev(`window.dispatchEvent(new Event('p1:studio-changed'))`);
    await openView('actors');
    await waitFor(`document.querySelector('#ss-place-actor')?.offsetWidth`, 'visitor placement');
    await click('#ss-place-actor');
    await waitFor(`document.querySelector('#ss-contact-send')?.offsetWidth`, 'contact controls');
    await ev(`document.querySelector('#ss-known-fact').value = ${JSON.stringify(text)}`);
    await ev(`document.querySelector('#ss-fact-source').value = 'pier-1'`);
    await click('#ss-add-fact');
    await waitFor(`Array.from(document.querySelector('#ss-contact-message').options).some(o=>o.value===${JSON.stringify(text)})`, 'fact');
    await ev(`document.querySelector('#ss-contact-target').value = ${JSON.stringify(recipientId)}`);
    await ev(`document.querySelector('#ss-contact-message').value = ${JSON.stringify(text)}`);
    await click('#ss-contact-send');
    await waitFor(cardHas('听到新消息，尚未证实'), 'contact feedback');
    const verify = async expected => {
      const snap = await api('GET', '/api/studio/state');
      const a = snap.actors.find(actor => actor.id === recipientId);
      if (!a || a.beliefs.knows.includes(text) || a.beliefs.suspects.includes(text) !== expected) throw new Error('belief mismatch');
      const origins = a.heard.filter(r => r.text === text).map(r => r.originId);
      if (JSON.stringify(origins) !== JSON.stringify(expected ? ['doc:pier-1'] : [])) throw new Error('origin mismatch');
    };
    await verify(true);
    await click('#ss-undo');
    await waitFor(`!(${cardHas('听到新消息，尚未证实')})`, 'contact undone');
    await verify(false);
    await click('#ss-redo');
    await waitFor(cardHas('听到新消息，尚未证实'), 'contact restored');
    await verify(true);
    await action({ op: 'cube_upsert_iceberg', id: 'report_ice', emergence: 74, ratePerTick: 2 });
    await action({ op: 'cube_upsert_bundle', id: 'report_event', label: '核实渡口消息', icebergRef: 'report_ice',
      triggerFacet: { condition: { switchTrue: 'witness' } },
      effectFacet: { commands: [{ op: 'set_switch', key: 'investigate_pier', value: true }] } });
    await ev(`window.dispatchEvent(new Event('p1:studio-changed'))`);
    await openView('bundle');
    await waitFor(cardHas('核实渡口消息'), 'report bundle');
    await ev(`Array.from(document.querySelectorAll('#ss-card-host .ss-card')).find(n=>n.innerText.includes('核实渡口消息')).click()`);
    await waitFor(`document.querySelector('[data-report-actor]')`, 'report inspector');
    await ev(`(() => { const actor = document.querySelector('[data-report-actor]');
      actor.value = ${JSON.stringify(recipientId)}; actor.dispatchEvent(new Event('change'));
      document.querySelector('[data-report-text]').value = ${JSON.stringify(text)};
      document.querySelector('[data-report-min]').value = '2';
      Array.from(document.querySelectorAll('#ss-right button')).find(b => b.textContent.includes('保存结合体')).click(); })()`);
    await waitFor(`document.querySelector('[data-report-text]')?.defaultValue === ${JSON.stringify(text)}`, 'report saved');
    const waiting = await action({ op: 'cube_step_iceberg' });
    const gate = waiting.cube.facetBundles.report_event.triggerFacet.condition;
    if (gate.switchTrue !== 'witness' || gate.reportSources?.min !== 2 || waiting.switches.investigate_pier) {
      throw new Error('report gate or original switch lost');
    }
    await action({ op: 'add_belief_slot', actorId: 'messenger', text, evidenceId: 'patrol' });
    await action({ op: 'actor_contact', actorId: 'messenger', sceneId: scene.id, recipientId, message: text });
    const fired = await action({ op: 'cube_step_iceberg' });
    if (!fired.switches.investigate_pier) throw new Error('independent report did not trigger investigation');
  },
  async actor_link() {
    await openView('actors');
    await ev(`Array.from(document.querySelectorAll('#ss-card-host .ss-card')).find(n=>n.innerText.includes('临时信使')).click()`);
    await waitFor(`document.querySelector('#ss-oc-link')?.offsetWidth && !document.querySelector('#ss-right').inert &&
      document.querySelector('.ss-card.is-selected')?.dataset.lifeActor==='messenger'`, 'selected messenger inspector');
    const getLink = async () => (await api('GET', '/api/studio/state')).canonical.actors.find(a => a.actorId === 'messenger').linkedOcId;
    const link = async id => {
      await ev(`document.querySelector('#ss-oc-link').value = ${JSON.stringify(id)}`);
      await click('#ss-oc-bind');
      await waitFor(`document.querySelector('#ss-right').innerText.includes('${id ? 'OC 权威源：' : '当前角色没有明确关联'}')`, 'link');
      if ((await getLink()) !== (id || null)) throw new Error('OC binding disagrees with UI');
    };
    await link('jean');
    await ev(`(() => { const f = document.createElement('iframe'); f.id = 'other-editor'; f.src = '/';
      f.style.position = 'fixed'; f.style.left = '-2000px'; document.body.append(f); })()`);
    const lab = `document.querySelector('#other-editor').contentDocument`;
    await waitFor(`${lab}.querySelector('#oc-drawer textarea')`, 'second editor loaded', 15000);
    await ev(`(() => { const d = ${lab}; d.querySelector('#oc-drawer textarea').value = '来自另一个窗口';
      d.querySelector('#oc-drawer button.primary').click(); })()`);
    await waitFor(`${lab}.querySelector('#oc-tick-lbl').textContent.includes('tick=1 ')`, 'lab committed');
    await ev(`(() => { const input = document.querySelector('#ss-right input[placeholder^="经历事件"]');
      input.closest('details').open = true; input.value = '旧窗口的草稿'; input.closest('details').querySelector('button').click(); })()`);
    await waitFor(`document.querySelector('#ss-oc-conflict')?.hidden === false`, 'stale inspector');
    if (!await ev(`document.querySelector('#ss-right input[placeholder^="经历事件"]').value === '旧窗口的草稿'`)) {
      throw new Error('draft lost on conflict');
    }
    await click('#ss-oc-conflict button');
    await waitFor(`document.querySelector('#ss-oc-conflict')?.hidden === true`, 'refresh inspector');
    await link('');
    await click('#ss-undo');
    await waitFor(`document.querySelector('#ss-oc-link')?.value === 'jean'`, 'undo unlink');
    if (await getLink() !== 'jean') throw new Error('link not restored');
    await ev(`(() => {
      const input = document.querySelector('#ss-right input[placeholder^="经历事件"]');
      const form = input.closest('details');
      form.open = true;
      input.value = '渡口查验记录';
      form.querySelector('button').click();
    })()`);
    await waitFor(`document.querySelector('#ss-right').textContent.includes('渡口查验记录')`, 'bound biography persisted');
    const edited = (await api('GET', '/api/oc-sim/state')).graph.nodes.filter(n =>
      n.biography?.some(row => row.event === '渡口查验记录'));
    if (edited.length !== 1 || edited[0].id !== 'jean') throw new Error('wrong biography owner');
    await ev(`(() => { const d = ${lab}; d.querySelector('#oc-drawer textarea').value = '实验室草稿';
      d.querySelector('#oc-drawer button.primary').click(); })()`);
    await waitFor(`${lab}.querySelector('#oc-reload')?.hidden === false`, 'stale lab');
    if (!await ev(`${lab}.querySelector('#oc-drawer textarea').value === '实验室草稿'`)) throw new Error('lost lab draft');
    await ev(`${lab}.querySelector('#oc-reload').click()`);
    await waitFor(`${lab}.querySelector('#oc-drawer').textContent.includes('渡口查验记录')`, 'refreshed lab');
    await ev(`(() => { const d = ${lab}; d.querySelector('#oc-drawer textarea').value = '复核过的资料';
      d.querySelector('#oc-drawer button.primary').click(); })()`);
    await waitFor(`${lab}.querySelector('#oc-tick-lbl').textContent.includes('tick=2 ')`, 'lab resubmission');
    const updated = (await api('GET', '/api/oc-sim/state')).graph.nodes.find(n => n.id === 'jean');
    if (updated.defense !== '复核过的资料' || !updated.biography.some(b => b.event === '渡口查验记录')) throw new Error('stale save');
    await ev(`document.querySelector('#other-editor').remove()`);
    await link('');
  },
  async play_1024() {
    await send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
    try {
      await sleep(300);
      await click('#btn-enter-stage');
      await waitFor('document.querySelector(".ss-tree-item")', 'studio shell tree');
      const ok = await ev(`(() => { const b = [...document.querySelectorAll('button')]
        .find((n) => n.textContent.trim() === '开演舞台'); if (b) b.click(); return !!b; })()`);
      if (!ok && !await ev(`!!document.querySelector('#ss-btn-play-tools')`)) throw new Error('开演舞台 button not found');
      await waitFor('document.querySelector("#ss-stage-slot #orange-input")', 'stage input in slot');
      await waitFor('document.querySelector("#orange-choices button")', 'stage choice buttons');
      await sleep(500);
      const capture = async name => {
        if (!process.env.P1_SHOT_DIR) return;
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(process.env.P1_SHOT_DIR, name + '.png'), Buffer.from(shot.data, 'base64'));
      };
      await capture('play');
      if (!await ev(`document.querySelector('#ss-play-drawer').hidden && !document.querySelector('#btn-quick-bg').offsetWidth`)) {
        throw new Error('toolbar visible on entry');
      }
      await click('#ss-btn-play-tools');
      await waitFor(`document.querySelector('#ss-play-drawer #btn-quick-bg')?.offsetWidth`, 'drawer opened');
      await ev(`document.querySelector('#btn-quick-bg').scrollIntoView({block:'center'})`);
      await capture('tools');
      const m = await ev(`(() => { const r = (s) => { const e = document.querySelector(s);
        return e ? e.getBoundingClientRect().bottom : 99999; };
        const app = document.querySelector('#ss-app');
        const wide = !!app && app.classList.contains('play-mode-wide');
        const hit = (e) => { const b = e.getBoundingClientRect();
          if (!(b.width > 0 && b.height > 0)) return { ok: false, why: 'zero-size' };
          const x = b.left + b.width * 0.25; const y = b.top + b.height / 2;
          const top = document.elementFromPoint(x, y);
          const by = top ? (top.id || String(top.className || '') || top.tagName) : null;
          return { ok: !!top && (top === e || e.contains(top)), by, x: Math.round(x), y: Math.round(y),
            id: e.id || (e.textContent || '').trim().slice(0, 20) };
        };
        const targets = [['choicesBtn', document.querySelector('#orange-choices button')],
          ['input', document.querySelector('#orange-input')], ['send', document.querySelector('#btn-orange-send')],
          ['quickBg', document.querySelector('#btn-quick-bg')],
          ['quickPortrait', document.querySelector('#btn-quick-portrait')],
          ['transitionSel', document.querySelector('#vn-transition-select')],
          ['faceFrame', document.querySelector('#rm-face-frame')],
          ['speaker', document.querySelector('#orange-speaker')],
          ['dialogueText', document.querySelector('#orange-text')]];
        const occl = targets.map(([k, e]) => [k, e ? hit(e) : { ok: false, why: 'missing' }])
          .filter(([, v]) => !v.ok);
        const clipped = [];
        document.querySelectorAll('.vn-speaker-row').forEach((row) => { const rr = row.getBoundingClientRect();
          if (!(rr.width > 0 && rr.height > 0)) return;
          row.querySelectorAll('button').forEach((b) => { const br = b.getBoundingClientRect();
            if (br.width > 0 && br.right > rr.right + 2) {
              clipped.push({ id: b.id, right: Math.round(br.right), rowRight: Math.round(rr.right) });
            } }); });
        return { vh: window.innerHeight, choices: r('#orange-choices'), input: r('#orange-input'), wide,
          occl, clipped }; })()`);
      if (!(m.choices <= m.vh && m.input <= m.vh)) throw new Error(`clipped: ${JSON.stringify(m)}`);
      if (m.wide !== true) throw new Error(`#ss-app not play-mode-wide: ${JSON.stringify(m)}`);
      if (m.occl.length) throw new Error(`occluded: ${JSON.stringify(m.occl)}`);
      if (m.clipped.length) throw new Error(`speaker-row clipped: ${JSON.stringify(m.clipped)}`);
      await ev(`localStorage.setItem('p1_rp_offline_v1','1')`);
      const at = async (id, label) => {
        await waitFor(`document.querySelector('#vn-event-map .is-here')?.textContent.includes('${label}')`, label);
        const snapshot = await api('GET', '/api/rp/state');
        if (snapshot.state.scene !== id) throw new Error(`scene discrepancy ${id}`);
        return snapshot.state;
      };
      const move = async (id, label) => {
        await ev(`Array.from(document.querySelectorAll('#vn-event-map button')).find(b=>b.textContent.includes('${label}')).click()`);
        return at(id, label);
      };
      await waitFor(`document.querySelector('#ss-play-drawer #rp-lore-origin')?.offsetWidth`, 'lore in drawer');
      await ev(`(() => {
        document.querySelector('#rp-lore-keys').value = '石塔';
        document.querySelector('#rp-lore-text').value = '石塔的钥匙在井底';
        document.querySelector('#rp-lore-fact').value = 'tower-key';
        document.querySelector('#rp-lore-origin').value = 'canon';
        document.querySelector('#btn-rp-lore-add').click();
      })()`);
      await waitFor(`document.querySelector('#rp-lore-feedback').textContent.includes('请填写原作出处')`, 'source required');
      await ev(`document.querySelector('#rp-lore-origin').value = 'hypothesis'`);
      await click('#btn-rp-lore-add');
      await waitFor(`document.querySelector('#rp-lore-feedback').textContent.includes('已写入')`, 'hypothesis saved');
      const lore = (await api('GET', '/api/rp/state')).state.lorebook.filter(l => l.keys.includes('石塔'));
      if (lore.length !== 1 || lore[0].origin !== 'hypothesis' || lore[0].factId !== 'tower-key') throw new Error('lore origin mismatch');
      await ev(`(() => {
        document.querySelector('#rp-lore-keys').value = '石塔';
        document.querySelector('#rp-lore-text').value = '石塔的钥匙在城门';
        document.querySelector('#rp-lore-fact').value = 'tower-key';
        document.querySelector('#rp-lore-origin').value = 'hypothesis';
        document.querySelector('#btn-rp-lore-add').click();
      })()`);
      await waitFor(`document.querySelector('#rp-lore-text').value === ''`, 'second claim saved');
      const conflict = async () => {
        const reply = await api('POST', '/api/rp/turn', { offline: true, action: '检查石塔' });
        const item = reply.activeLore.find(l => l.conflict);
        if (item?.alternatives.length !== 2 || !item.content.includes('井底') || !item.content.includes('城门')) {
          const stored = reply.state.lorebook.filter(l => l.keys.includes('石塔'));
          throw new Error(`missing conflicting reports ${JSON.stringify({ stored, hits: reply.activeLore })}`);
        }
        if (!reply.turn.narration.includes(item.content)) throw new Error('narration missed dispute');
        return item.content;
      };
      const disputed = await conflict();
      const first = await move('floral_whisper', '花语花店');
      const png = await ev(`(() => { const c = document.createElement('canvas'); c.width = c.height = 24;
        const ctx = c.getContext('2d'); ctx.fillStyle='#256375'; ctx.fillRect(0,0,24,24); return c.toDataURL(); })()`);
      const file = join(tmp, 'scene.png');
      writeFileSync(file, Buffer.from(png.split(',')[1], 'base64'));
      await click('#btn-quick-bg');
      const doc = await send('DOM.getDocument');
      const input = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#quick-asset-input' });
      await send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [file] });
      const bg = `document.querySelector('#orange-bg')`;
      await waitFor(`${bg}.naturalWidth === 24 && ${bg}.getAttribute('src').startsWith('/assets/')`, 'image decode');
      const uploaded = await ev(`${bg}.getAttribute('src')`);
      const assertBg = async () => waitFor(`${bg}.naturalWidth === 24 && ${bg}.getAttribute('src') === ${JSON.stringify(uploaded)}`,
        'restored custom background');
      await click('#btn-vn-save');
      await waitFor(`document.querySelector('#vn-toast').textContent.includes('已存至槽位 1')`, 'save 1');
      await move('angels_share', '天使的馈赠');
      await waitFor(`${bg}.getAttribute('src') !== ${JSON.stringify(uploaded)} && ${bg}.naturalWidth > 0`, 'isolated backdrop');
      await click('#btn-vn-undo');
      const restored = await at('floral_whisper', '花语花店');
      await assertBg();
      await move('angels_share', '天使的馈赠');
      await move('floral_whisper', '花语花店');
      await assertBg();
      if (restored.turn !== first.turn || restored.slot !== first.slot) throw new Error('undo time mismatch');
      await move('windblume_plaza', '风花广场');
      await click('#btn-vn-load');
      await at('floral_whisper', '花语花店');
      const reloadPlay = async () => {
        await ev('window.__beforePlayReload = true');
        await send('Page.reload', { ignoreCache: true });
        await waitFor(`!window.__beforePlayReload && document.readyState === 'complete' &&
          document.querySelector('.ss-tree-item') && document.querySelector('#btn-enter-stage')`, 'new play document', 15000);
        await dismissSplash();
        await waitFor(`document.querySelector('#ss-app.play-mode-wide #orange-input')?.offsetWidth`, 'play ready');
      };
      await reloadPlay();
      const reloaded = await at('floral_whisper', '花语花店');
      await assertBg();
      await capture('restored');
      if (reloaded.turn !== first.turn || reloaded.slot !== first.slot) throw new Error('load time mismatch');
      if (await conflict() !== disputed) throw new Error('conflict changed after reload');
      await api('POST', '/api/studio/action', { op: 'cube_upsert_iceberg', id: 'play_ice', emergence: 74, ratePerTick: 2 });
      await api('POST', '/api/studio/action', { op: 'cube_upsert_bundle', id: 'play_event', icebergRef: 'play_ice',
        effectFacet: { commands: [{ op: 'launch_gamelet', gameletType: 'wits_duel', title: '花店疑云' }] } });
      await ev(`document.querySelector('#orange-input').value = '在花店观察'`);
      await click('#btn-orange-send');
      const entry = `document.querySelector('#ss-resume-gamelet')?.textContent.includes('花店疑云')`;
      await waitFor(`document.querySelector('#ss-resume-gamelet')?.textContent.includes('另有 1 局')`, 'queued encounter');
      const queued = await api('GET', '/api/studio/state');
      if (queued.activeGamelet.round !== 2 || queued.pendingGamelets[0].title !== '花店疑云') throw new Error('lost original');
      await click('#ss-resume-gamelet');
      await waitFor(cardHas('花店疑云'), 'pending encounter');
      await click('[data-resume-encounter]');
      await waitFor(cardHas('花店疑云 · 进行中'), 'same encounter');
      await click('[data-gamelet-move="防守"]');
      await waitFor(cardHas('第1拍'), 'encounter progressed');
      await openView('play');
      await waitFor(entry, 'return to stage');
      await reloadPlay();
      const savedGame = (await api('GET', '/api/studio/state')).activeGamelet;
      const landing = await ev(`({play:document.querySelector('#ss-app').classList.contains('play-mode-wide'),
        entry:document.querySelector('#ss-resume-gamelet')?.textContent, splash:document.querySelector('#hero-splash')?.hidden})`);
      console.log('encounter reload', savedGame?.title, savedGame?.round, landing);
      await waitFor(entry, 'rejoin after refresh');
      await click('#ss-resume-gamelet');
      await waitFor(cardHas('第1拍'), 'encounter survived refresh');
      await click('[data-resume-encounter]');
      await waitFor(`document.querySelector('[data-resume-encounter]')?.textContent.includes('花店疑云')`, 'restore original');
      const restoredGames = await api('GET', '/api/studio/state');
      if (restoredGames.activeGamelet.instanceId !== queued.activeGamelet.instanceId || restoredGames.activeGamelet.round !== 2
        || restoredGames.pendingGamelets[0].round !== 1) throw new Error('lost queued progress');
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
    }
  },
  async story_compass() {
    await openView('play');
    if (!await ev(`document.querySelector('#ss-play-drawer').offsetWidth`)) await click('#ss-btn-play-tools');
    const root = `document.querySelector('#ss-play-drawer #story-compass')`;
    await waitFor(`${root}?.offsetWidth`, 'story controls in drawer');
    await click('#story-compass > summary');
    await waitFor(`${root}.querySelector('input').offsetWidth`, 'preference loaded');
    await click('#story-compass input');
    await waitFor(`${root}.querySelector('select').offsetWidth && !${root}.querySelector('select').disabled`, 'opt in');
    await ev(`{const s=${root}.querySelector('select');s.value='direct';s.dispatchEvent(new Event('change'))}`);
    await waitFor(`${root}.innerText.includes('已保存')`, 'saved preference');
    if ((await api('GET','/api/story/style')).preferred !== 'direct') throw Error('style not persisted');
    await click('#story-compass [data-style="subtle"]');
    await ev(`localStorage.setItem('p1_rp_offline_v1','1');document.querySelector('#orange-input').value='我去散步'`);
    await click('#btn-orange-send');
    await waitFor(`${root}.innerText.includes('生活片段') && window.p1StoryStyle()==='auto'`, 'one turn expires');
    await click('#story-compass details summary');
    await ev(`Array.from(${root}.querySelectorAll('button')).find(b=>b.textContent==='撤销最近一次').click()`);
    await waitFor(`${root}.innerText.includes('还没有选择记录')`, 'undo style');
    await click('#story-compass input');
    await waitFor(`!${root}.querySelector('input').disabled`, 'disable');
    await click('#ss-btn-play-tools');
  },
  async branch_restore() {
    const save = label => api('POST', '/api/studio/action', { op: 'save_au_branch', label });
    await api('POST', '/api/rp/turn', { action: '前往花语花店', offline: true });
    await save('花店现场');
    await api('POST', '/api/rp/turn', { action: '前往天使的馈赠', offline: true });
    await save('酒馆现场');
    await ev(`window.dispatchEvent(new Event('p1:studio-changed'))`);
    await openView('solo_au');
    await waitFor(cardHas('酒馆现场'), 'AU snapshots');
    await ev(`Array.from(document.querySelectorAll('#ss-card-host .ss-note')).find(n =>
      n.textContent.includes('花店现场') && n.textContent.includes('含剧情快照')).querySelector('button').click()`);
    const scene = async (label, id) => {
      await waitFor(`document.querySelector('#orange-speaker').textContent.includes('${label}')`, label);
      if ((await api('GET', '/api/rp/state')).state.scene !== id) throw new Error('branch stage out of sync');
    };
    await scene('花语花店', 'floral_whisper');
    await click('#ss-undo');
    await scene('天使的馈赠', 'angels_share');
    await click('#ss-redo');
    await scene('花语花店', 'floral_whisper');
  },
  async work_media_scope() {
    const project=id=>api('POST','/api/projects/import',{id,name:id});
    await project('media_a');
    const {preset,projectId}=await api('GET','/api/works?catalog=1');
    const source=await api('GET','/api/board');
    const copy=await api('POST','/api/works',{preset,projectId,op:'copy',title:'跨窗口',text:source.text,board:source.board});
    await send('Page.navigate',{url:`${base}/director?workId=${copy.workId}`});
    await waitFor(`document.querySelector('#work-list')?.value==='${copy.workId}' && !document.querySelector('main').inert`, 'scope A');
    await ev(`{const d=document.querySelector('#dialogue');d.value='保留当前台词';d.dispatchEvent(new Event('input',{bubbles:true}))}`);
    const signal=()=>ev(`{const c=new BroadcastChannel('p1-art-v1');c.postMessage({preset:'${preset}'});c.close()}`);
    await project('media_b');
    await signal();
    await waitFor(`document.querySelector('#mediaHint').textContent.includes('暂停同步')`, 'reject media B');
    await api('POST','/api/projects/switch',{id:'media_a'});
    await signal();
    await waitFor(`document.querySelector('#mediaHint').textContent.includes('配乐来自')`, 'resume media A');
    if (!await ev(`document.querySelector('#dialogue').value==='保留当前台词'`)) throw Error('lost dialogue after scope change');
  },
  async stale_project() {
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`, 'stage loaded',30000);
    await dismissSplash();
    await waitFor(`document.querySelector('.ss-tree-item')`, 'shell loaded',30000);
    await openView('play');
    await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth &&
      !document.querySelector('dialog[open]')`, 'stage ready for life');
    await click('#orange-speaker');
    const note=`document.querySelector('#life-panel[open] textarea[aria-label="互动备注"]')`;
    await waitFor(`${note} && !${note}.disabled`, 'life note');
    await ev(`{const d=${note};d.value='只在甲工程';d.dispatchEvent(new Event('input',{bubbles:true}))}`);
    const opened=await send('Runtime.evaluate',{userGesture:true,expression:`!!(window.peer=window.open('/oc-gallery?actorId=venti','_blank'))`});
    if (!opened.result?.value) throw Error('gallery blocked');
    try {
      await waitFor(`peer.document.querySelector('[data-oc-tab="looks"]')`,'gallery in original project',30000);
      await ev(`peer.document.querySelector('[data-oc-tab="looks"]').click()`);
      await ev(`peer.document.querySelector('[data-oc-look]:not([data-oc-look=""])').click()`);
      await api('POST','/api/projects/switch',{id:'media_b'});
      const before=await api('GET','/api/life');
      await click('[data-life-plan="train"]');
      await ev(`peer.document.querySelector('#oc-wear').click()`);
      await waitFor(`peer.document.querySelector('#oc-status').textContent.includes('工程已切换')`, 'blocked stale wear');
      await waitFor(`document.querySelector('#life-panel .life-status').textContent.includes('工程已切换')`, 'blocked stale plan');
      if(!await ev(`${note}.value==='只在甲工程'`) || JSON.stringify(before)!==JSON.stringify(await api('GET','/api/life'))) {
        throw Error('state changed or input lost');
      }
      await click('#life-retry');
      await waitFor(`${note}.value===''`, 'other project note empty');
      await api('POST','/api/projects/switch',{id:'media_a'});
      await click('[data-life-plan="train"]');
      await waitFor(`!document.querySelector('#life-retry').hidden`, 'return prompt');
      await click('#life-retry');
      await waitFor(`${note}.value==='只在甲工程'`, 'note recovered');
      await click('#life-close');
      await api('POST','/api/projects/switch',{id:'media_b'});
      const bTurn=(await api('GET','/api/rp/state')).state.turn;
      for(const key of ['button','enter']) {
        await ev(`document.querySelector('#orange-input').value='只推进甲工程';document.querySelector('#orange-text').textContent=''`);
        if(key==='button') await click('#btn-orange-send');
        else await ev(`document.querySelector('#orange-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
        await waitFor(`document.querySelector('#orange-text').textContent.includes('工程已切换') &&
          document.querySelector('#orange-input').value==='只推进甲工程' && !document.querySelector('#btn-orange-send').disabled`,key);
      }
      if((await api('GET','/api/rp/state')).state.turn!==bTurn) throw Error('wrong project advanced');
      await api('POST','/api/projects/switch',{id:'media_a'});
      const aTurn=(await api('GET','/api/rp/state')).state.turn;
      await click('#btn-orange-send');
      await waitFor(`document.querySelector('#orange-input').value===''`,'retry original project',30000);
      if((await api('GET','/api/rp/state')).state.turn!==aTurn+1) throw Error('retry did not advance once');
      await ev(`window.realFetch=window.fetch;window.actions=[];
        window.fetch=async (path,opts)=>{
          if(path!=='/api/rp/turn')return window.realFetch(path,opts);
          const response=await window.realFetch(path,opts);
          window.actions.push(JSON.parse(opts.body).commandId);
          if(window.actions.length===1 && response.ok)throw Error('response lost');
          return response;
        };void 0`);
      try {
        for(const n of [1,2,3]){
          await ev(`document.querySelector('#orange-input').value='等一拍'`);
          await click('#btn-orange-send');
          await waitFor(`actions.length===${n} && !document.querySelector('#btn-orange-send').disabled`, 'response '+n,30000);
          if(!await ev(`document.querySelector('#orange-input').value==='${n===1?'等一拍':''}'`))throw Error('input lost '+n);
          if((await api('GET','/api/rp/state')).state.turn!==aTurn+(n===3?3:2))throw Error('incorrect turn '+n);
        }
        if(!await ev('actions[0] && actions[0]===actions[1] && actions[2]!==actions[1]'))throw Error('retry id');
        await ev(`window.actions=[];document.querySelector('#orange-input').value='刷新前的一句话'`);
        await click('#btn-orange-send');
        await waitFor(`actions.length===1 && !document.querySelector('#btn-orange-send').disabled`, 'lost before refresh');
        const saved=await ev(`JSON.parse(sessionStorage.getItem('p1.pending-turn.v1'))`);
        if(!saved || Object.keys(saved).sort().join(',')!=='commandId,epoch,projectId')throw Error('pending receipt fields');
        await ev('window.peer?.close();window.oldTurn=true');
        await send('Page.reload',{ignoreCache:true});
        await waitFor(`!window.oldTurn && document.querySelector('#vn-toast')?.textContent.includes('已确认上次行动')`, 'confirmed receipt');
        if(await ev(`sessionStorage.getItem('p1.pending-turn.v1')`))throw Error('receipt not cleared');
        if((await api('GET','/api/rp/state')).state.turn!==aTurn+4)throw Error('reloaded twice');
      } finally {await ev('if(window.realFetch)window.fetch=window.realFetch;void 0');}
    } finally {await ev('window.peer?.close()');}
  },
  async agreement_view(){
    const {verifyAgreement}=await import('./agreement_journey.mjs');
    await verifyAgreement({api,ev,send,click,waitFor,base,openView,dismissSplash});
  },
  async note_privacy(){
    const {verifyNotePrivacy}=await import('./note_privacy_journey.mjs');
    await verifyNotePrivacy({api,ev,send,click,waitFor,base,openView,dismissSplash,openLifeStage});
  },
  async shared_plan(){
    const {verifySharedPlan}=await import('./shared_plan_journey.mjs');
    await verifySharedPlan({api,ev,send,click,waitFor,base,openView,dismissSplash,openLifeStage});
  },
  async action_reasons(){
    const {verifyActionReasons}=await import('./action_reasons_journey.mjs');
    await verifyActionReasons({api,ev,click,waitFor,base,send,openView,dismissSplash});
  },
  async invitations(){
    const {verifyInvitations}=await import('./invitations_journey.mjs');
    await verifyInvitations({api,ev,send,click,waitFor,base,openView,dismissSplash,openLifeStage});
  },
  async initiative(){
    const {verifyInitiative}=await import('./initiative_journey.mjs');
    await verifyInitiative({api,ev,send,click,waitFor,base,openView,dismissSplash});
  },
  async local_time(){
    await api('POST','/api/projects/import',{id:'clock_test',name:'局部时间'});
    const st=await api('GET','/api/studio/state');
    await api('POST','/api/studio/action',{op:'launch_gamelet',type:'wits_duel',title:'待决协商',
      projectId:st.projectId,epoch:st.epoch,expectedRev:st.studioRev,commandId:'e2e-local-time-launch-1'});
    const before=await api('GET','/api/studio/state');
    if(!before.activeGamelet)throw Error('missing pending game');
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
    await dismissSplash();
    await waitFor(`document.querySelector('.ss-tree-item')`, 'shell');
    await openView('play');
    await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life ready');
    await click('#orange-speaker');
    await waitFor(`document.querySelector('#life-panel[open] #life-local-step')?.offsetWidth`, 'local step available');
    const read=()=>ev(`(()=>{
      const p=document.querySelector('#life-panel');
      const subjectId=p.querySelector('select[aria-label="切换人物"]').value;
      const actual=p.querySelector('.life-profile p[data-training]')?.innerText.split(' · ')[0] ||
        p.querySelector('.life-profile strong').innerText.split(' · ')[0];
      return {subjectId,state:p.querySelector('.life-profile').innerText,actual};
    })()`);
    const perform=async action=>{
      const button=action==='安排异地训练'?'[data-life-plan="train"]':'#life-local-step';
      await click(button);
      await waitFor(`!document.querySelector('#life-local-step').disabled && document.querySelector('#life-step').disabled`,action);
    };
    if(process.env.P1_LOCAL_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_LOCAL_JOURNEY);
      const proof=await runPlayerJourney({read,perform});
      if(!proof.ok)throw Error(JSON.stringify(proof));
    }else{
      await perform('安排异地训练');await perform('推进其他地点');
    }
    const after=await api('GET','/api/studio/state');
    if(after.tick!==before.tick||JSON.stringify(after.activeGamelet)!==JSON.stringify(before.activeGamelet))throw Error('game advanced');
    if(!(await ev(`document.querySelector('.life-entry')?.innerText.includes('本地第 1 步')`)))throw Error('journal missing');
    const {verifySharedTime}=await import('./shared_time_journey.mjs');
    await verifySharedTime({api,ev,click,waitFor});
  },
  async world_clocks(){
    await api('POST','/api/projects/import',{id:'mixed_clock',name:'独立时钟'});
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
    await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`, 'shell');
    await openView('play');
    const open=async()=>{
      await waitFor(`document.querySelector('#life-panel') && document.querySelector('#orange-speaker')?.offsetWidth`,'life ready');
      await click('#orange-speaker');
      await waitFor(`document.querySelector('#life-panel[open] .life-progress')?.innerText`, 'clock shown');
    };
    await open();
    const read=()=>ev(`(()=>{
      const p=document.querySelector('#life-panel[open]');
      return {subjectId:p.querySelector('select[aria-label="切换人物"]').value,state:p.querySelector('.life-clock').innerText,
        actual:p.querySelector('.life-progress').innerText};
    })()`);
    const perform=async action=>{
      if(action==='推进玩家回合'){
        await click('#life-close');
        await ev(`localStorage.setItem('p1_rp_offline_v1','1');document.querySelector('#orange-input').value='观察广场'`);
        await click('#btn-orange-send');
        await waitFor(`!document.querySelector('#btn-orange-send').disabled`, 'turn sent');
        await open();
      }else if(action==='推进人物生活'){
        await click('#life-step');await waitFor(`!document.querySelector('#life-step').disabled`,action);
      }else throw Error('unknown time action');
    };
    if(process.env.P1_CLOCKS_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_CLOCKS_JOURNEY);
      const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
    }else for(const [action,expected] of [['推进玩家回合','回合 1 · 生活 0'],['推进人物生活','回合 1 · 生活 1']]){
      await perform(action);if((await read()).actual!==expected)throw Error(action);
    }
    if(!await ev(`document.querySelector('.life-entry')?.innerText.includes('练习')`))throw Error('skipped routine');
  },
  async disclosure(){
    await api('POST','/api/projects/import',{id:'opinion',name:'判断与证词'});
    await api('POST','/api/life',{op:'step'});
    for(const [text,bucket,disclosure] of [['红匣里的号码','knows','private'],['旧桥已经修好','misreads','public']]){
      const result=await api('POST','/api/studio/action',{op:'add_belief_slot',actorId:'venti',text,bucket,disclosure});
      if(!result.ok)throw Error(result.code);
    }
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
    await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
    await ev(`localStorage.setItem('p1_rp_offline_v1','1')`);
    const read=()=>ev(`(()=>{
      const subjectId=document.querySelector('#orange-speaker').innerText.trim();
      const text=document.querySelector('#orange-text').innerText;
      const choice=document.querySelector('#orange-choices button span:last-child')?.innerText;
      const actual=text.match(/还得核实/)?.[0]||choice||'';
      return {subjectId,actual,state:JSON.stringify([subjectId,actual,choice])};
    })()`);
    const perform=async action=>{
      if(action==='询问看法'){
        await ev(`document.querySelector('#orange-input').value='你怎么看？'`);await click('#btn-orange-send');
        await waitFor(`document.querySelector('#orange-text').innerText.includes('旧桥已经修好')`,action);
      }else if(action==='追问依据'){
        await click('#orange-choices button');
        await waitFor(`document.querySelector('#orange-text').innerText.includes('还得核实')`,action);
      }else throw Error(action);
      const history=(await api('GET','/api/rp/state')).state.history;
      if(/红匣|误读/.test(JSON.stringify(history)))throw Error('private belief leaked');
    };
    if(process.env.P1_DISCLOSURE_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_DISCLOSURE_JOURNEY);
      const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
    }else for(const action of ['询问看法','追问依据'])await perform(action);
  },
  async testimony(){
    await api('POST','/api/projects/import',{id:'testimony',name:'证词'});
    await api('POST','/api/life',{op:'step'});
    await api('POST','/api/studio/action',{op:'add_belief_slot',actorId:'venti',text:'河水正在上涨',evidenceId:'river'});
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
    await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
    await ev(`localStorage.setItem('p1_rp_offline_v1','1');document.querySelector('#orange-input').value='你怎么看？'`);
    await click('#btn-orange-send');
    const choice=`document.querySelector('#orange-choices button span:last-child')?.innerText`;
    await waitFor(`${choice}==='追问判断依据'`,'statement');
    const read=()=>ev(`(()=>{
      const subjectId=document.querySelector('#orange-text').dataset.statement;
      const actual=document.querySelector('#orange-text').innerText.match(/已转告/)?.[0]||${choice};
      return {subjectId,actual,state:JSON.stringify([subjectId,actual,document.querySelector('#orange-choices').innerText])};
    })()`);
    const perform=async action=>{
      const prev=(await read()).actual;
      await click('#orange-choices button');
      await waitFor(`!document.querySelector('#btn-orange-send').disabled && ${choice}!==${JSON.stringify(prev)}`,action);
      if(action==='转告在场者')await waitFor(`document.querySelector('#orange-text').innerText.includes('已转告')`,action);
    };
    if(process.env.P1_TESTIMONY_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_TESTIMONY_JOURNEY);
      const result=await runPlayerJourney({read,perform});if(!result.ok)throw Error(JSON.stringify(result));
    }else for(const a of ['追问证据','核对来源','转告在场者'])await perform(a);
    const amber=(await api('GET','/api/studio/state')).actors.find(a=>a.id==='amber');
    if(!amber.beliefs.suspects.includes('河水正在上涨'))throw Error('missing report');
    const {verifyAdaptation}=await import('./experience_journey.mjs');
    await verifyAdaptation({api,ev,click,send,waitFor,base},'已转告','旁白');
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'return to stage');
    await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
    const say=async text=>{
      await ev(`document.querySelector('#orange-input').value=${JSON.stringify(text)}`);
      await click('#btn-orange-send');
      await waitFor(`!document.querySelector('#btn-orange-send').disabled`,'reply');
    };
    await say('找安柏');
    await waitFor(`document.querySelector('#orange-speaker').innerText.includes('安柏')`,'receiver');
    const receiver=()=>ev(`(()=>{
      const subjectId=document.querySelector('#orange-speaker').innerText.trim();
      const actual=document.querySelector('#orange-text').innerText.match(/你转告我的/)?.[0]||${choice};
      return {subjectId,actual,state:JSON.stringify([subjectId,actual,document.querySelector('#orange-choices').innerText])};
    })()`);
    const follow=async action=>{
      if(action==='询问听闻'){
        await say('你听说了什么？');
        await waitFor(`document.querySelector('#orange-text').innerText.includes('河水正在上涨')`,'heard claim');
      }else if(action==='核对传话人'){
        await click('#orange-choices button');
        await waitFor(`document.querySelector('#orange-text').innerText.includes('温迪的判断')`,'attribution');
      }else throw Error(action);
    };
    if(process.env.P1_RECEIVER_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_RECEIVER_JOURNEY);
      const result=await runPlayerJourney({read:receiver,perform:follow});if(!result.ok)throw Error(JSON.stringify(result));
    }else for(const a of ['询问听闻','核对传话人'])await follow(a);
    await verifyAdaptation({api,ev,click,send,waitFor,base},'你转告我的','安柏','amber');
  },
  async reveal(){
    const {verifyReveal}=await import('./reveal_journey.mjs');
    await verifyReveal({api,ev,click,send,waitFor,base,dismissSplash,openView});
  },
  async topics(){
    await api('POST','/api/projects/import',{id:'choir',name:'合唱队'});
    await api('POST','/api/life',{op:'step'});
    for(const text of ['旧录音少了一声换气','最后一场排练提前了','保密曲目']){
      const disclosure=text==='保密曲目'?'private':'public';
      await api('POST','/api/studio/action',{op:'add_belief_slot',actorId:'venti',bucket:'misreads',text,disclosure});
    }
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
    await dismissSplash();await waitFor(`document.querySelector('.ss-tree-item')`,'shell');await openView('play');
    await waitFor(`document.querySelector('#stage-topics')?.offsetWidth`,'topic entry');
    await click('#stage-topics');
    await waitFor(`document.querySelector('#stage-topic-list[open]')`,'topics open');
    const labels=await ev(`document.querySelector('#stage-topic-list').innerText`);
    if(!labels.includes('换气')||!labels.includes('排练')||labels.includes('保密曲目'))throw Error('wrong topics');
    const read=()=>ev(`(()=>{
      const subjectId=document.querySelector('#orange-speaker').innerText.trim();
      const options=[...document.querySelectorAll('#orange-choices button span:last-child')].map(e=>e.innerText);
      const actual=document.querySelector('#orange-text').innerText.match(/就说到这里/)?.[0]||options.find(x=>x==='暂不转告')||options[0];
      return {subjectId,actual,state:JSON.stringify([subjectId,actual,options])};
    })()`);
    const perform=async action=>{
      if(action==='选择第一项判断'){
        await click('#stage-topic-list button');
        await waitFor(`document.querySelector('#orange-text').innerText.includes('换气')`,action);
      }else if(action==='询问依据'){
        await click('#orange-choices button');
        await waitFor(`document.querySelector('#orange-choices').innerText.includes('暂不转告')`,action);
      }else if(action==='保留消息'){
        await ev(`[...document.querySelectorAll('#orange-choices button')].find(e=>e.innerText.includes('暂不转告')).click()`);
        await waitFor(`document.querySelector('#orange-text').innerText.includes('就说到这里')`,action);
      }else throw Error(action);
    };
    if(process.env.P1_TOPICS_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_TOPICS_JOURNEY);
      const proof=await runPlayerJourney({read,perform});if(!proof.ok)throw Error(JSON.stringify(proof));
    }else for(const a of ['选择第一项判断','询问依据','保留消息'])await perform(a);
    const {verifyAdaptation}=await import('./experience_journey.mjs');
    await verifyAdaptation({api,ev,click,send,waitFor,base},'就说到这里','温迪');
  },
  async backbone_framework(){
    const {verifyBackboneFramework}=await import('./backbone_framework_journey.mjs');
    await verifyBackboneFramework({api,ev,click,send,waitFor,base,openView,dismissSplash});
  },
  async framework_commands(){
    const {verifyFrameworkCommands}=await import('./framework_commands_journey.mjs');
    await verifyFrameworkCommands({api,ev,click,send,waitFor,base,openView,dismissSplash});
  },
  async framework_composition(){
    const {verifyFrameworkComposition}=await import('./framework_composition_journey.mjs');
    await verifyFrameworkComposition({api,ev,click,send,waitFor,base,openView});
  },
  async story_map(){
    const {verifyStoryMap}=await import('./story_map_journey.mjs');
    await verifyStoryMap({api,ev,send,click,waitFor,base});
  },
  async gallery_live(){
    const {verifyGalleryLive}=await import('./gallery_live_journey.mjs');
    await verifyGalleryLive({api,ev,click,send,waitFor,base});
  },
  async clock_preview(){
    const {verifyClockPreview}=await import('./clock_preview_journey.mjs');
    await verifyClockPreview({api,ev,click,send,waitFor,base,openView,dismissSplash});
  },
  async stage_plans(){
    const {verifyStagePlans}=await import('./stage_plans_journey.mjs');
    await verifyStagePlans({api,ev,click,send,waitFor,base,openView,dismissSplash});
  },
  async backup_scope(){
    const {verifyBackup}=await import('./backup_scope_journey.mjs');
    await verifyBackup({api,ev,send,click,waitFor,base,openView,dismissSplash});
  },
  async experience_topics(){
    const {verifyMenu}=await import('./experience_journey.mjs');
    await verifyMenu({api,ev,click,send,waitFor,base,openView,dismissSplash});
  },
  async world_signals(){
    await api('POST','/api/projects/import',{id:'signals',name:'异地消息'});
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage');
    await dismissSplash();
    await waitFor(`document.querySelector('.ss-tree-item')`, 'shell');
    await openView('play');
    await click('.ss-topbar [data-ss-subjects]');
    const source='#subject-panel [data-action="select"][data-id="floral_whisper"]';
    await waitFor(`!!document.querySelector('${source}')`, 'warning source');await click(source);
    await click('.sp-signals summary');
    await ev(`document.querySelector('.sp-signals select').value='windblume_plaza'`);
    await click('[data-action="send-warning"]');
    await waitFor(`document.querySelector('.sp-pending')?.innerText.includes('还需 2 刻')`, 'in transit');
    await click('#subject-panel [data-action="close"]');await click('#orange-speaker');
    await waitFor(`document.querySelector('#life-panel[open] .life-profile strong')`, 'receiver');
    const read=()=>ev(`(()=>{
      const p=document.querySelector('#life-panel');
      const subjectId=p.querySelector('select[aria-label="切换人物"]').value;
      const actual=p.querySelector('.life-notice')?.innerText || p.querySelector('.life-profile strong').innerText.split(' · ')[0];
      return {subjectId,state:JSON.stringify([p.querySelector('.life-clock').innerText,p.querySelector('.life-profile').innerText]),actual};
    })()`);
    const perform=async action=>{
      await click('#life-step');await waitFor(`!document.querySelector('#life-step').disabled`,action);
      if(action==='等待第二刻' && !await ev(`document.querySelector('.life-entry').innerText.includes('预警来自花语花店') &&
        document.querySelector('.life-profile strong').innerText==='留意周围'`))throw Error('wrong receiver response');
    };
    if(process.env.P1_SIGNALS_JOURNEY){
      const {runPlayerJourney}=await import(process.env.P1_SIGNALS_JOURNEY);
      const receipt=await runPlayerJourney({read,perform});
      if(!receipt.ok)throw Error(JSON.stringify(receipt));
    }else{
      for(const [action,expected] of [['等待第一刻','练习'],['等待第二刻','收到异地预警'],['继续生活','预警已处理']]){
        await perform(action);if((await read()).actual!==expected)throw Error('warning '+action);
      }
    }
    if((await api('GET','/api/subjects')).signalHistory.length!==1)throw Error('duplicate warning');
    await click('#life-close');
    const {verifyExperience}=await import('./experience_journey.mjs');
    await verifyExperience({api,ev,click,send,waitFor,base});
  },
  async gamelet_provenance(){
    const {verifyGameletProvenanceJourney}=await import('./gamelet_provenance_journey.mjs');
    await verifyGameletProvenanceJourney({api,ev,click,send,waitFor,base,openView,dismissSplash});
  },
};

// A focused run has a fresh database and cannot overwrite the full-suite receipt.
const focus=process.argv[2]==='--case' ? process.argv[3] : null;
if(focus!==null && (!focus || !Object.hasOwn(VIEWS,focus)))throw Error(`Unknown case: ${focus}`);
const all=Object.entries(VIEWS);
const split=all.findIndex(([name])=>name==='agreement_view');
if(split<=0)throw Error('missing independent project group');
const groups=[all.slice(0,split),all.slice(split)];
const shard=process.argv[2]==='--group'?Number(process.argv[3]):null;
if(focus===null && shard===null && !process.env.P1_UI_SERIAL){
  const started=Date.now();
  const first=Promise.withResolvers();
  const ok=await Promise.all(groups.map((cases,index)=>(index?first.promise:Promise.resolve()).then(()=>new Promise(resolve=>{
    const child=spawn(process.execPath,[process.argv[1],'--group',String(index)],{
      stdio:index?'inherit':['inherit','inherit','inherit','ipc']});
    if(!index)child.once('message',()=>first.resolve());
    child.once('error',err=>{first.resolve();console.error(err.message);resolve(false);});
    child.once('exit',code=>{
      first.resolve();
      console.log(`UI group ${index} · ${cases.length} cases · ${Date.now()-started}ms · exit ${code}`);
      resolve(code===0);
    });
  }))));
  console.log(`E2E_UI ${ok.every(Boolean)?`${all.length}/${all.length} passed`:'failed'} · ${Date.now()-started}ms`);
  process.exit(ok.every(Boolean)?0:1);
}
const selected=shard===null?all.filter(([name])=>focus===null || name===focus):groups[shard];
if(!selected?.length)throw Error('unknown or empty case group');
const tmp = mkdtempSync(join(tmpdir(), 'p1-e2e-ui-'));
let app; let proc; let passed = 0;
try {
  app = createMondstadtRpgServer({
    port: 0,
    imageGenerator: async ({size,n}) => {
      if (size !== '1024x1408' || n !== 1) throw Error('wrong image intent');
      return {files:[join(process.cwd(),'src/ui/static/awei.png')]};
    },
    configDir: join(tmp, 'config'),
    configPath: join(tmp, 'config', 'app_config.json'),
    dataPath: join(tmp, 'data', 'user_data.json'),
    dbPath: join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: join(tmp, 'assets'),
  });
  base = `http://127.0.0.1:${(await app.start(0, '127.0.0.1')).port}`;

  const cdp = await freePort();
  proc = spawn(edge, ['--headless=new', `--remote-debugging-port=${cdp}`, `--user-data-dir=${join(tmp, 'profile')}`,
    '--no-first-run', '--disable-gpu', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  proc.once('error', e => { errors.push(e.message); });
  const target = await findPage(cdp, proc);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await waitSocket(ws);
  ws.onclose = () => {
    for (const callback of pending.values()) callback.reject(new Error('CDP connection closed'));
  };
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id); pending.delete(d.id);
      d.error ? p.reject(new Error(d.error.message)) : p.resolve(d.result);
    } else if (d.method === 'Runtime.exceptionThrown') {
      errors.push(`exception: ${d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text}`);
    } else if (d.method === 'Network.loadingFailed' && !d.params.canceled) {
      errors.push(`loadingFailed: ${d.params.errorText}`);
    }
  };
  await send('Runtime.enable'); await send('Network.enable'); await send('Page.enable');
  if (viewportOverride) {
    await send('Emulation.setDeviceMetricsOverride', viewportOverride);
    console.log(`UI_VIEWPORT ${viewportOverride.width}x${viewportOverride.height} mobile=${viewportOverride.mobile} dpr=${viewportOverride.deviceScaleFactor}`);
  }
  // A fresh Edge profile can block its first synchronous storage read for tens of seconds.
  // Check isolation on a non-UI document; never seed app state or extend case deadlines.
  const profileStart = performance.now();
  const health = `${base}/api/health`;
  await send('Page.navigate', {url: health});
  await waitFor(`location.href === ${JSON.stringify(health)} && document.readyState === 'complete'`, 'profile origin');
  const storage = await sendCdp(ws, pending, ++seq, 'Runtime.evaluate', {
    expression: 'localStorage.length === 0 && sessionStorage.length === 0', returnByValue: true,
  }, 60000);
  if (storage.result?.value !== true || errors.length) throw Error(`Edge profile not clean: ${errors.join('; ')}`);
  console.log(`UI_PROFILE_READY ${Math.round(performance.now()-profileStart)}ms`);

  if(focus){
    await send('Page.navigate',{url:`${base}/`});
    await waitFor(`document.querySelector('#btn-enter-stage')`,'stage',30000);
    await dismissSplash();
    await waitFor(`document.querySelector('.ss-tree-item')`,'shell',30000);
  }
  for (const [name, fn] of selected) {
    const started=performance.now();
    console.log(`UI_START ${name}`);
    const before = errors.length;
    try {
      await fn();
      const overflow = await ev('document.documentElement.scrollWidth > window.innerWidth + 1');
      if (overflow) throw new Error('overflowX');
      if (errors.length > before) throw new Error(errors.slice(before).join('; '));
      passed++; console.log(`PASS ${name}`);
    } catch (e) { console.log(`FAIL ${name}: ${e.message}`); }
    finally {
      console.log(`UI_END ${name} ${Math.round(performance.now()-started)}`);
      if(shard===0 && name===selected[0][0] && process.connected)process.send('first-case-finished');
      if (name === 'actor_link') await ev(`document.querySelector('#other-editor')?.remove()`);
    }
  }
} catch (e) {
  console.log(`FATAL ${e?.stack ?? e}`);
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try { proc?.kill(); } catch { /* ignore */ }
  try { await app?.stop(); } catch { /* ignore */ }
  await sleep(300);
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* profile may be locked */ }
}
const total = selected.length;
console.log(`${focus ? 'FOCUSED_UI '+focus : shard===null?'E2E_UI':'GROUP_UI '+shard} ${passed}/${total} passed`);
process.exit(passed === total && errors.length === 0 ? 0 : 1);
