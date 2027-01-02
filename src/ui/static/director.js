import {
  makeBoard, editBoard, sampleBoard, playbackManifest, storyLinks, unreachableShots,
  hasEditableTimeline, buildTimelineFromShots, editTimeline, sampleTimeline, snapTime,
  timelineDuration, detectTimelineOverlaps, validateTimeline, timelinePlaybackManifest,
} from '/core/direction.mjs';
import {
  FILM_ASPECT_PRESETS,
  preflightFilmExport,
  buildPublicFilmManifest,
  renderOfflineFilmHtml,
  sanitizeExportFilename,
  VENDOR_OSS_ASSETS,
} from '/core/film_export.mjs';
import {
  buildAudioPlan,
  buildOptionalMediaPackEntries,
  effectiveTimelineDuration,
  sanitizeAudioEntryName,
} from '/core/audio_export.mjs';
import {
  composeSceneData,
  renderOutput,
  renderOutputWithFallback,
} from '/core/renderer_outputs.mjs';
import { renderStylePackPanel } from './style_pack_panel.js';
import { wireInspectorEntries } from './context_inspector.js';

const $ = id => document.getElementById(id);
const cameras = new Map(Object.entries({portrait:'立绘',wide:'全景',medium:'中景',close:'近景',panel:'分格',detail:'特写'}));
const transitions = new Map(Object.entries({fade:'淡入淡出',cut:'硬切',page:'翻页',wipe:'擦除'}));
const motions = new Map(Object.entries({none:'静止',ken_burns:'缓慢推近',zoom_out:'缩小拉远',drift:'轻微漂移'}));
const subtitleModes = new Map(Object.entries({fade:'淡入',instant:'即显'}));
const slots = new Map(Object.entries({default:'默认',morning:'清晨',afternoon:'午后',dusk:'黄昏',night:'夜晚'}));
const assets = {sceneId:new Map(), actorId:new Map([['example:awei',{name:'修钟师 · 示例',url:'/awei.png'}]]), sound:new Map()};
const blank = {sceneId:'无背景',actorId:'无人物',sound:'无配乐'};
const demo = new URLSearchParams(location.search).get('example') === 'awei';
if (demo) document.body.classList.add('story-demo');
const workId = demo ? null : new URLSearchParams(location.search).get('workId');
const rawReturnTo = new URLSearchParams(location.search).get('returnTo') || '';
const isSafeLocalPath = (v) => typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') && !/[\r\n]/.test(v);
const safeReturnTo = isSafeLocalPath(rawReturnTo) ? rawReturnTo : '';
const currentDirectorHref = () => {
  const q = new URLSearchParams();
  if (demo) q.set('example', 'awei');
  else if (workId) q.set('workId', workId);
  if (safeReturnTo) q.set('returnTo', safeReturnTo);
  const qs = q.toString();
  return qs ? `/director?${qs}` : '/director';
};
const storyGraphHref = () => {
  const q = new URLSearchParams({ returnTo: currentDirectorHref() });
  if (workId) q.set('workId', workId);
  return `/story-map?${q.toString()}`;
};
const draftKey = demo ? 'director.example.awei.v1' : workId === null ? 'director.draft.v1' : `director.work.v1:${workId}`;
let projectId, workTitle = '', draftUnsafe = false, sourceRef = null, sourceSnapshot = null, storyDraftProvenance = null;
const boardEndpoint = workId === null ? '/api/board' : '/api/works';
const scope = () => workId === null ? {} : {projectId,workId};
const workPath = id => {
  if (!id) return '/director';
  const q = new URLSearchParams({ workId: id });
  if (safeReturnTo) q.set('returnTo', safeReturnTo);
  return `/director?${q.toString()}`;
};
function renderReturnLink() {
  const link = $('return-studio');
  if (link) {
    if (safeReturnTo) {
      link.href = safeReturnTo;
      link.hidden = false;
    } else {
      link.hidden = true;
    }
  }
  const graphLink = $('story-graph-link');
  if (graphLink) {
    graphLink.href = storyGraphHref();
  }
}
const SYUZHET_LABELS = new Map(Object.entries({
  dramatic_irony: '戏剧反讽',
  mystery: '悬疑推理',
  chronological: '编年顺叙',
  rashomon: '罗生门',
}));
const syuzhetLabel = mode => SYUZHET_LABELS.get(mode) || (mode ? '自定义编排' : '默认');
let ctaDismissedForWork = null;

function renderSourceBanner() {
  const banner = $('source-banner');
  if (!banner) return;
  banner.replaceChildren();
  if (!sourceRef && !sourceSnapshot && !storyDraftProvenance) {
    banner.classList.add('is-unbound');
    const title = node('strong', '来源：未绑定来源');
    const summary = node('small', demo
      ? '当前为独立示例（修钟师），不会覆盖已有作品；你也可以前往「可编辑故事图」关联世界事实。'
      : '当前为独立分镜草稿（未关联工作台事件或故事草稿）；仍可自由创作或前往「可编辑故事图」。');
    banner.append(title, summary);
    banner.hidden = false;
    return;
  }
  banner.classList.remove('is-unbound');
  if (storyDraftProvenance && !sourceRef && !sourceSnapshot) {
    const p = storyDraftProvenance;
    const factCount = Array.isArray(p.factIds) ? p.factIds.filter(Boolean).length : 0;
    const factSources = Array.isArray(p.factSources) ? p.factSources.filter(Boolean) : [];
    const modeLabel = p.standaloneMode ? '独立手写模式' : '联动模式';
    const arrangeLabel = syuzhetLabel(p.syuzhetMode);
    const title = node('strong', '来源：故事工作台草稿（作者可继续自由编辑，出处保留）');
    const sourceRefSummary = factSources.length > 0 ? ` · 含来源引用 ${factSources.length} 条` : '';
    const summary = node('small', `叙事编排：${arrangeLabel} · ${modeLabel} · 关联事实 ${factCount ? `${factCount} 条` : '无（手写草稿）'}${sourceRefSummary} · 来源修订 #${p.rev || '—'}`);
    const tech = document.createElement('details');
    tech.className = 'source-tech';
    const techSum = node('summary', '技术细节（原始出处标识）');
    const techList = document.createElement('div');
    techList.className = 'source-tech-body';
    const rawFacts = Array.isArray(p.factIds) && p.factIds.length ? p.factIds.join('、') : '无';
    techList.append(
      node('div', `来源版本标识：${p.storyRev || '—'}`),
      node('div', `原始编排键：${p.syuzhetMode || '—'}`),
      node('div', `故事修订号：${p.rev ?? '—'}`),
      node('div', `关联事实 ID：${rawFacts}`),
    );
    for (const fs of factSources) {
      const sourceLabel = fs.sourceType === 'life_event'
        ? '公开生活事件'
        : (fs.sourceType === 'activity_event' ? '公开活动事件' : (fs.sourceType || '来源'));
      techList.append(
        node(
          'div',
          `${sourceLabel}：${fs.actorId || ''} · ${fs.eventId || fs.sourceId || ''}${fs.sourceRev ? `@${fs.sourceRev}` : ''}${fs.branch ? ` · 分支:${fs.branch}` : ''}（拍${fs.tick ?? 0}）`,
        ),
      );
    }
    tech.append(techSum, techList);
    banner.append(title, summary, tech);
    banner.hidden = false;
    return;
  }
  const ref = sourceRef || {};
  const snap = sourceSnapshot || {};
  const title = node('strong', '获准来源 · 只读快照（编辑不得重绑来源）');
  const meta = node('small', `事件版本 v${snap.version || ref.version || '—'} · 可见性 ${(snap.visibility || ref.visibility || 'public') === 'public' ? '公开' : '受限'} · 剧本 ${snap.preset || ref.preset || preset}`);
  const body = node('div', snap.publicText || '');
  const tech = document.createElement('details');
  tech.className = 'source-tech';
  const techSum = node('summary', '技术细节（原始快照标识）');
  const techList = document.createElement('div');
  techList.className = 'source-tech-body';
  techList.append(
    node('div', `事件 ID：${snap.eventId || ref.eventId || '—'}`),
    node('div', `版本：${snap.version || ref.version || '—'}`),
    node('div', `可见性：${snap.visibility || ref.visibility || 'public'}`),
  );
  tech.append(techSum, techList);
  banner.append(title, body, meta, tech);
  banner.hidden = false;
  if (sourceSnapshot) {
    $('text').readOnly = true;
    $('generate').disabled = true;
    $('apply').disabled = true;
    $('dialogue').readOnly = true;
  }
}

function shouldOfferMultitrackCta() {
  return Boolean(
    workId !== null
    && !demo
    && !sourceSnapshot
    && board.shots.length > 0
    && !hasEditableTimeline(board)
    && ctaDismissedForWork !== workId
  );
}

function updateTimelineEntryHint() {
  const cta = $('timeline-cta');
  const desc = $('timeline-cta-desc');
  const createBtn = $('timeline-cta-create');
  const note = $('script-source-note');
  const hasShots = board.shots.length > 0;
  const hasTl = hasEditableTimeline(board);
  if (note) {
    if (hasShots && !hasTl && !$('text').value.trim()) {
      note.textContent = `当前作品已载入 ${board.shots.length} 个镜头，暂无剧本文本。可直接点击上方「从这些镜头生成可编辑多轨」继续制作；不要在未确认的情况下用空白剧本重新生成。`;
      note.hidden = false;
    } else if (hasShots && !hasTl && storyDraftProvenance) {
      note.textContent = `已从故事草稿载入 ${board.shots.length} 个镜头。原镜头顺序与出处已保留，下一步建议生成可编辑多轨。`;
      note.hidden = false;
    } else {
      note.textContent = '';
      note.hidden = true;
    }
  }
  if (!cta) return;
  const show = shouldOfferMultitrackCta();
  cta.hidden = !show;
  if (show) {
    if (desc) {
      desc.textContent = `当前已保存作品包含 ${board.shots.length} 个镜头，但尚未创建可编辑多轨。点击后将按原镜头顺序与内容生成独立多轨草稿（保留出处），可随时撤销/重做；只有点击「保存作品」才会写入服务器。`;
    }
    if (createBtn) createBtn.disabled = false;
  }
}

function runCreateTimelineFromShots({ requireConfirm = true, fromCta = false } = {}) {
  if (sourceSnapshot) {
    tlMsg('只读获准快照禁止修改多轨时间轴。');
    notice('只读获准快照禁止创建或修改多轨时间轴。');
    return false;
  }
  if (!board.shots.length) {
    tlMsg('请先生成镜头卡。');
    return false;
  }
  const replacing = hasEditableTimeline(board);
  if (requireConfirm) {
    const msg = replacing
      ? '用当前镜头重新生成多轨？已有独立摆放将被替换。'
      : `将当前 ${board.shots.length} 个镜头生成可编辑多轨草稿？\n\n这不会修改原镜头顺序、内容或来源出处，且支持撤销/重做；点击「保存作品」后才会写入服务器。`;
    if (!confirm(msg)) {
      if (fromCta) tlMsg('已取消创建多轨，原作品未修改。');
      return false;
    }
  }
  pushTlHistory(board);
  const nextTl = buildTimelineFromShots(board);
  board = { ...board, timeline: nextTl };
  selectedClipId = nextTl.clips[0]?.id || '';
  ctaDismissedForWork = null;
  dirty();
  setTlMode('multi');
  updateTimelineEntryHint();
  tlMsg(`已从 ${board.shots.length} 个镜头生成 ${nextTl.clips.length} 个独立片段（草稿未保存，点击「保存作品」后持久化）。`);
  return true;
}

function openCreateTimelineDialog() {
  if (sourceSnapshot) {
    notice('只读获准快照禁止创建或修改多轨时间轴。');
    return;
  }
  if (!board.shots.length) {
    notice('请先生成镜头卡。');
    return;
  }
  const dlg = $('timeline-cta-dialog');
  const body = $('timeline-cta-dialog-body');
  if (body) {
    body.textContent = `当前作品共有 ${board.shots.length} 个镜头（总时长 ${+sampleBoard(board, 0).duration.toFixed(2)} 秒）。将按原有顺序与内容生成背景、立绘、字幕、配乐 4 条独立轨道，并切换至「独立多轨」模式。`;
  }
  if (dlg?.showModal) {
    dlg.showModal();
    $('timeline-cta-cancel')?.focus();
  } else {
    runCreateTimelineFromShots({ requireConfirm: true, fromCta: true });
  }
}
let board = makeBoard(''), selected = -1, rev = null, preset = '', generation = 0;
let tlMode = 'shots', selectedClipId = '', tlUndo = [], tlRedo = [];
const TL_PX_PER_SEC = 56;
let tlCurrentPxPerSec = TL_PX_PER_SEC;
const tlKindToAssetField = { background: 'sceneId', portrait: 'actorId', audio: 'sound' };
const tlResolveUrl = (kind, ref) => {
  const field = tlKindToAssetField[kind];
  if (!field || !ref) return '';
  return assets[field].get(ref)?.url || (field !== 'sound' && shotFile(ref) ? ref : '');
};
const current = () => board.shots[selected];
const shotFile = value => typeof value === 'string' && /^\/assets\/asset_[a-f0-9]+\.(png|webp|gif|jpg)$/.test(value);
const assetName = (field,ref) => assets[field].get(ref)?.name || (shotFile(ref) ? '仅此镜头' : ref ? '缺失' : '—');
const media = s => Object.keys(assets).map(k => assets[k].get(s[k])?.url || (k!=='sound' && shotFile(s[k]) ? s[k] : ''));
function notice(text = '') {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

// 编辑器与离线播放器共用舞台、时钟和控制逻辑。离线文件只收到公开镜头和内嵌素材。
function player(getBoard, sample, update, resolve, changed, warn, multi = null) {
  const el = id => document.getElementById(id);
  const audio = new Audio();
  audio.loop = true;
  let at, frame, last, playing = false, visible, music = '', offset = 0;
  function normM(v) { return (v === 'ken_burns' || v === 'zoom_out' || v === 'drift' || v === 'none') ? v : 'none'; }
  function normT(v) { return (v === 'cut' || v === 'page' || v === 'wipe' || v === 'fade') ? v : 'fade'; }
  function normS(v) { return (v === 'instant' || v === 'fade') ? v : 'fade'; }
  function evalMotion(localSec, durSec, motion, isPortrait) {
    const p = durSec > 0 ? Math.max(0, Math.min(1, localSec / durSec)) : 0;
    if (motion === 'ken_burns') return { scale: 1 + 0.07 * p, x: 0, y: 0 };
    if (motion === 'zoom_out') return { scale: 1.07 - 0.07 * p, x: 0, y: 0 };
    if (motion === 'drift') {
      const e = 0.5 - 0.5 * Math.cos(Math.PI * p);
      return isPortrait ? { scale: 1, x: 0, y: 6 - 10 * e } : { scale: 1, x: -8 + 16 * e, y: 0 };
    }
    return { scale: 1, x: 0, y: 0 };
  }
  function evalTransition(localSec, durSec, transition) {
    if (transition === 'cut') return { opacity: 1, tx: 0, clipPath: '' };
    if (transition === 'page') {
      const tr = Math.max(0.04, Math.min(0.38, durSec * 0.25));
      const p = Math.max(0, Math.min(1, localSec / tr));
      const e = 1 - Math.pow(1 - p, 3);
      return { opacity: 0.25 + 0.75 * e, tx: 26 * (1 - e), clipPath: '' };
    }
    if (transition === 'wipe') {
      const tr = Math.max(0.04, Math.min(0.45, durSec * 0.3));
      const p = Math.max(0, Math.min(1, localSec / tr));
      const e = 1 - Math.pow(1 - p, 3);
      const rightPct = Number((100 * (1 - e)).toFixed(2));
      return { opacity: 1, tx: 0, clipPath: rightPct > 0 ? `inset(0 ${rightPct}% 0 0)` : '' };
    }
    const tr = Math.max(0.04, Math.min(0.45, durSec * 0.3));
    const p = Math.max(0, Math.min(1, localSec / tr));
    const e = 1 - (1 - p) * (1 - p);
    return { opacity: e, tx: 0, clipPath: '' };
  }
  function evalSubOpacity(localSec, durSec, mode) {
    if (mode === 'instant') return 1;
    const tr = Math.max(0.04, Math.min(0.25, durSec * 0.25));
    const p = Math.max(0, Math.min(1, localSec / tr));
    const e = 1 - (1 - p) * (1 - p);
    return 0.2 + 0.8 * e;
  }
  function formatTransform(state, motion, isPortrait, camera) {
    const camScale = camera === 'close' ? 1.42 : (camera === 'detail' ? 1.75 : (isPortrait ? (camera === 'wide' ? 0.69 : (camera === 'medium' ? 1.18 : 1)) : 1));
    const s = Number((state.scale || 1).toFixed(4));
    const x = Number((state.x || 0).toFixed(2));
    const y = Number((state.y || 0).toFixed(2));
    if (motion === 'none' && x === 0 && y === 0 && Math.abs(s - 1) < 1e-4) {
      return camScale === 1 ? 'none' : `scale(${camScale})`;
    }
    const totalScale = Number((camScale * s).toFixed(4));
    const parts = [];
    if (x !== 0 || y !== 0) parts.push(`translate(${x}px, ${y}px)`);
    if (Math.abs(totalScale - 1) >= 1e-4) parts.push(`scale(${totalScale})`);
    return parts.length ? parts.join(' ') : 'none';
  }
  function applyPreviewPresentation(elem, localSec, durSec, motion, transition, subtitleMode, camera, bgOnly = null, acOnly = null) {
    const m = normM(motion), tr = normT(transition), sm = normS(subtitleMode);
    const bgM = bgOnly ? normM(bgOnly.motion) : m;
    const bgTr = bgOnly ? normT(bgOnly.transition) : tr;
    const acM = acOnly ? normM(acOnly.motion) : m;
    const acTr = acOnly ? normT(acOnly.transition) : tr;
    const bgDur = bgOnly ? Math.max(0.1, Number(bgOnly.duration) || durSec) : Math.max(0.1, durSec);
    const acDur = acOnly ? Math.max(0.1, Number(acOnly.duration) || durSec) : Math.max(0.1, durSec);
    const bgLocal = bgOnly ? Math.max(0, bgOnly.localSec) : Math.max(0, localSec);
    const acLocal = acOnly ? Math.max(0, acOnly.localSec) : Math.max(0, localSec);
    const bgMv = evalMotion(bgLocal, bgDur, bgM, false);
    const bgTv = evalTransition(bgLocal, bgDur, bgTr);
    const acMv = evalMotion(acLocal, acDur, acM, true);
    const acTv = evalTransition(acLocal, acDur, acTr);
    const bgState = { scale: bgMv.scale, x: bgMv.x + bgTv.tx, y: bgMv.y };
    const acState = { scale: acMv.scale, x: acMv.x + acTv.tx, y: acMv.y };
    const backEl = elem('back');
    const personEl = elem('person');
    const subEl = elem('subtitle');
    const stageEl = elem('stage');
    if (backEl) {
      if (backEl.style) {
        backEl.style.transform = formatTransform(bgState, bgM, false, camera);
        backEl.style.opacity = String(Number(bgTv.opacity.toFixed(3)));
        backEl.style.clipPath = bgTv.clipPath || '';
      }
    }
    if (personEl) {
      if (personEl.style) {
        personEl.style.transform = formatTransform(acState, acM, true, camera);
        personEl.style.opacity = String(Number(acTv.opacity.toFixed(3)));
        personEl.style.clipPath = acTv.clipPath || '';
      }
    }
    if (subEl && subEl.style) {
      subEl.style.opacity = String(Number(evalSubOpacity(localSec, Math.max(0.1, durSec), sm).toFixed(3)));
    }
    if (stageEl && stageEl.dataset) {
      stageEl.dataset.motion = m;
      stageEl.dataset.transition = tr;
      stageEl.dataset.subtitleMode = sm;
      stageEl.dataset.bgScale = String(Number(bgState.scale.toFixed(4)));
    }
  }
  function animateVendor(target, props) {
    try {
      const lib = typeof window !== 'undefined' ? window.anime : null;
      if (!target || !lib || typeof lib.animate !== 'function') return false;
      lib.animate(target, props);
      return true;
    } catch {
      return false;
    }
  }
  function formatCueTimestamp(sec) {
    const safe = Math.max(0, Number(sec) || 0);
    const ms = Math.round(safe * 1000);
    const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
    const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
    const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
    const frac = String(ms % 1000).padStart(3, '0');
    return `${h}:${m}:${s}.${frac}`;
  }
  function parseSubtitleWithVtt(speaker, text, durationSec = 1) {
    const fallback = { speaker: speaker || '', text: text || '', engine: 'fallback' };
    if (!speaker && !text) return fallback;
    try {
      const vtt = typeof window !== 'undefined' ? window.WebVTT : null;
      if (!vtt || typeof vtt.Parser !== 'function' || typeof vtt.StringDecoder !== 'function') {
        return fallback;
      }
      const safeSpeaker = String(speaker || '').replace(/[<>]/g, '');
      const safeText = String(text || '').replace(/-->/g, '--\\>').replace(/\n{2,}/g, '\n');
      const body = safeSpeaker ? `<v ${safeSpeaker}>${safeText}` : safeText;
      const end = Math.max(0.1, Number(durationSec) || 1);
      const source = `WEBVTT\n\n1\n00:00:00.000 --> ${formatCueTimestamp(end)}\n${body}\n`;
      const cues = [];
      const parser = new vtt.Parser(window, vtt.StringDecoder());
      parser.oncue = cue => cues.push(cue);
      parser.onparsingerror = () => {};
      parser.parse(source);
      parser.flush();
      if (!cues.length) return fallback;
      const raw = String(cues[0].text || '');
      const match = /^<v\s+([^>]+)>([\s\S]*)$/.exec(raw);
      return {
        speaker: match ? match[1].trim() : '',
        text: match ? match[2] : raw,
        engine: 'vtt.js',
      };
    } catch {
      return fallback;
    }
  }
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
    const useMulti = Boolean(multi && multi.isActive(b));
    if (useMulti) {
      const m = multi.sample(b.timeline, time);
      at = { shot: m.layers.subtitle?.clip || m.active[0]?.clip || null, index: -1, seconds: m.seconds, duration: m.duration, waiting: false, done: m.done, progress: 0, multi: m };
      if (m.done) pause();
      el('resume').hidden = true;
      el('play').hidden = false;
      const hasAny = m.duration > 0;
      for (const id of ['play','seek','replay']) el(id).disabled = !hasAny;
      el('seek').max = m.duration || 1;
      el('seek').value = m.seconds;
      el('clock').textContent = `${m.seconds.toFixed(1)} / ${m.duration.toFixed(1)} 秒`;
      const bgClip = m.layers.background?.clip || null;
      const actorClip = m.layers.portrait?.clip || null;
      const subClip = m.layers.subtitle?.clip || null;
      const audioItem = m.layers.audio || null;
      const bgUrl = bgClip ? multi.resolveUrl('background', bgClip.assetRef) : '';
      const actorUrl = actorClip ? multi.resolveUrl('portrait', actorClip.assetRef) : '';
      const songUrl = audioItem?.clip ? multi.resolveUrl('audio', audioItem.clip.assetRef) : '';
      image('back', bgUrl);
      image('person', actorUrl);
      el('stage').dataset.style = b.style;
      const multiCam = bgClip?.camera || actorClip?.camera || '';
      el('stage').dataset.camera = multiCam;
      const subItem = m.layers.subtitle || null;
      applyPreviewPresentation(
        el,
        subItem ? subItem.localTime : 0,
        subItem ? subItem.clip.duration : 1,
        bgClip?.motion || actorClip?.motion || 'none',
        bgClip?.transition || actorClip?.transition || 'fade',
        subClip?.subtitleMode || 'fade',
        multiCam,
        m.layers.background ? { motion: bgClip.motion, transition: bgClip.transition, duration: bgClip.duration, localSec: m.layers.background.localTime } : null,
        m.layers.portrait ? { motion: actorClip.motion, transition: actorClip.transition, duration: actorClip.duration, localSec: m.layers.portrait.localTime } : null,
      );
      const missingCount = [
        bgClip?.assetRef && !bgUrl,
        actorClip?.assetRef && !actorUrl,
        audioItem?.clip?.assetRef && !songUrl,
      ].filter(Boolean).length;
      el('slate').textContent = `独立多轨${missingCount ? ' · 缺素材' : ''}`;
      const subCue = subClip ? parseSubtitleWithVtt(subClip.speaker, subClip.text, subClip.duration) : null;
      el('name').textContent = subCue ? subCue.speaker : '';
      el('line').textContent = subCue ? subCue.text : (hasAny ? '' : '请先从镜头生成多轨或添加片段');
      el('subtitle').scrollTop = 0;
      offset = audioItem ? audioItem.sourceTime : 0;
      if (songUrl !== music) {
        audio.pause();
        music = songUrl;
        if (songUrl) audio.src = songUrl;
        else audio.removeAttribute('src');
        listen();
      } else if (force) sync();
      visible = null;
      changed(at);
      return;
    }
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
      const shotCue = s ? parseSubtitleWithVtt(s.speaker, s.caption ?? s.text, s.duration) : null;
      el('name').textContent = shotCue ? shotCue.speaker : '';
      el('line').textContent = shotCue ? shotCue.text : '输入剧本，生成第一组镜头';
      if (s && el('subtitle')) animateVendor(el('subtitle'), { opacity: [0.35, 1], duration: 240, ease: 'outQuad' });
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
    if (s) {
      applyPreviewPresentation(
        el,
        Math.max(0, (at.progress || 0) * (s.duration || 0)),
        s.duration || 1,
        s.motion || 'none',
        s.transition || 'fade',
        s.subtitleMode || 'fade',
        s.camera || '',
      );
    } else if (el('stage')) {
      el('stage').dataset.motion = 'none';
      el('stage').dataset.transition = 'fade';
      el('stage').dataset.subtitleMode = 'fade';
      el('stage').dataset.bgScale = '1';
      if (el('back')) { el('back').style.transform = ''; el('back').style.opacity = ''; el('back').style.clipPath = ''; }
      if (el('person')) { el('person').style.transform = ''; el('person').style.opacity = ''; el('person').style.clipPath = ''; }
      if (el('subtitle')) el('subtitle').style.opacity = '';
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
  return {pause,seek,refresh:() => show(at.seconds,true),time:() => at?.seconds ?? 0};
}

function optionList(id, items, fallback = '') {
  const select = $(id);
  select.replaceChildren();
  if (fallback) select.add(new Option(fallback,''));
  for (const [value,item] of items) select.add(new Option(item.name || item,value));
}
optionList('camera',cameras);
$('camera').value = 'medium';
optionList('transition',transitions);
$('transition').value = 'fade';
optionList('motion',motions);
$('motion').value = 'none';
optionList('subtitleMode',subtitleModes);
$('subtitleMode').value = 'fade';
if ($('tl-clip-transition')) optionList('tl-clip-transition',transitions);
if ($('tl-clip-motion')) optionList('tl-clip-motion',motions);
if ($('tl-clip-subtitle-mode')) optionList('tl-clip-subtitle-mode',subtitleModes);
function inspect() {
  const s = current();
  $('selected').textContent = s ? `第 ${selected+1} 镜` : '镜头设置';
  $('lock').disabled = !s;
  $('lock').textContent = s?.locked ? '解锁' : '锁定';
  $('fields').disabled = !s || !!s.locked;
  const inspectorReason = $('inspector-reason');
  if (inspectorReason) {
    if (!s) {
      inspectorReason.textContent = '尚无选中镜头：先在左侧输入剧本并点击「生成镜头卡」。';
      inspectorReason.hidden = false;
    } else if (s.locked) {
      inspectorReason.textContent = '当前镜头已锁定：点击右上角「解锁」后可修改台词、景别与素材。';
      inspectorReason.hidden = false;
    } else {
      inspectorReason.textContent = '';
      inspectorReason.hidden = true;
    }
  }
  $('prev').disabled = selected <= 0 || !!board.shots[selected-1]?.locked;
  $('next').disabled = selected >= board.shots.length-1 || !!board.shots[selected+1]?.locked;
  $('line-options').replaceChildren();
  $('dialogue').value = s?.text ?? '';
  $('speaker').value = s?.speaker ?? '';
  $('duration').value = s?.duration ?? '';
  $('wait').checked = !!s?.wait;
  $('transition').value = transitions.has(s?.transition) ? s.transition : 'fade';
  $('motion').value = motions.has(s?.motion) ? s.motion : 'none';
  $('subtitleMode').value = subtitleModes.has(s?.subtitleMode) ? s.subtitleMode : 'fade';
  syncMediaChoices(s);
  showShotArt(s);
}
function openDirectorAssets(tab = 'library', fieldOverride = null) {
  if (!window.p1ProductionAssistant) return;
  window.p1ProductionAssistant.open({
    tab,
    getContext: () => {
      const s = current();
      const clip = typeof tlCurrentClip === 'function' ? tlCurrentClip() : null;
      const field = fieldOverride || (clip ? 'sceneId' : 'sceneId');
      return {
        targetType: clip ? 'clip' : (s ? 'shot' : 'library'),
        workId: workId || null,
        workRev: rev,
        label: workTitle || '当前分镜',
        shotId: s?.id || null,
        shotLabel: s?.speaker || s?.text?.slice(0, 20) || '',
        shotLocked: Boolean(s?.locked || clip?.locked),
        clipId: clip?.id || null,
        field,
      };
    },
    onAdopted: async () => {
      if (workId) await load(true);
    },
  });
}
if ($('open-assets')) {
  $('open-assets').onclick = () => openDirectorAssets('library');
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
  if (window.p1ProductionAssistant) {
    const assistBtn = node('button', '生产助手 · 生成/选图（此镜头）');
    assistBtn.dataset.launch = 'assistant';
    assistBtn.id = 'shot-open-assistant';
    assistBtn.onclick = () => openDirectorAssets('assistant', 'sceneId');
    host.append(assistBtn);
  }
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
    const rawValue = s?.[id] || '';
    const value = id === 'camera' && !rawValue ? 'medium' : rawValue;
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
function animateVendor(target, props) {
  try {
    const lib = typeof window !== 'undefined' ? window.anime : null;
    if (!target || !lib || typeof lib.animate !== 'function') return false;
    lib.animate(target, props);
    return true;
  } catch {
    return false;
  }
}
function highlight(at) {
  if (at.multi) {
    const ph = $('tl-playhead');
    if (ph) {
      ph.hidden = at.duration <= 0;
      ph.style.left = `${Math.max(0, at.seconds * tlCurrentPxPerSec)}px`;
    }
    return;
  }
  if (selected !== at.index) {
    $('cards').children[selected]?.setAttribute('aria-pressed','false');
    $('tracks').children[selected]?.classList.remove('active');
    selected = at.index;
    const card = $('cards').children[selected], strip = $('tracks').children[selected];
    card?.setAttribute('aria-pressed','true');
    strip?.classList.add('active');
    animateVendor(card, { scale: [0.97, 1], duration: 220, ease: 'outQuad' });
    animateVendor(strip, { opacity: [0.7, 1], duration: 200, ease: 'outQuad' });
    reveal(card,$('cards'));
    reveal(strip,$('scroll'));
    inspect();
  }
  if ($('head')) $('head').style.left = `${100*(at.seconds/at.duration || 0)}%`;
}
const transport = player(() => board,sampleBoard,b => {board=b;},media,highlight,notice,{
  isActive: b => tlMode === 'multi' && hasEditableTimeline(b),
  sample: sampleTimeline,
  resolveUrl: tlResolveUrl,
});
function node(tag,text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
function draw(index = 0, keepTime = false) {
  const total = sampleBoard(board,0).duration;
  $('count').textContent = `${board.shots.length} 镜 · ${+total.toFixed(2)} 秒`;
  for (const btn of document.querySelectorAll('[data-style]')) btn.setAttribute('aria-pressed',btn.dataset.style===board.style);
  const canShare = total > 0 || (hasEditableTimeline(board) && timelineDuration(board.timeline) > 0);
  $('apply').disabled = !total;
  $('share').disabled = false;
  $('share').dataset.preflightEmpty = String(!canShare);
  $('share').title = canShare ? '' : '当前尚无镜头卡：点击可查看发布预检条件（生成镜头后即可导出离线 HTML 影像包）';
  const shareReason = $('share-reason');
  if (shareReason) {
    shareReason.textContent = canShare ? '' : '尚无镜头卡（点击「发布离线作品」查看预检条件）';
    shareReason.hidden = canShare;
  }
  $('cards').replaceChildren();
  $('tracks').replaceChildren();
  const scrollWidth = $('scroll')?.clientWidth || 0;
  const tracksWidth = scrollWidth > 0 ? Math.max(scrollWidth, Math.min(1e6, total * 46)) : Math.min(1e6, total * 46);
  $('tracks').style.width = `${tracksWidth}px`;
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
  renderMultiTimeline();
}

const TL_KIND_LABELS = { background: '背景', portrait: '立绘', subtitle: '字幕', audio: '配乐' };
function tlMsg(text = '') {
  const el = $('tl-status');
  if (el) el.textContent = text;
}
function tlCurrentClip() {
  if (!hasEditableTimeline(board) || !selectedClipId) return null;
  return board.timeline.clips.find(c => c.id === selectedClipId) || null;
}
function setTlMode(mode) {
  tlMode = mode === 'multi' ? 'multi' : 'shots';
  $('tl-mode-shots')?.setAttribute('aria-selected', String(tlMode === 'shots'));
  $('tl-mode-multi')?.setAttribute('aria-selected', String(tlMode === 'multi'));
  if ($('tl-shots-view')) $('tl-shots-view').hidden = tlMode !== 'shots';
  if ($('tl-multi-view')) $('tl-multi-view').hidden = tlMode !== 'multi';
  renderMultiTimeline();
  transport.refresh();
}
function pushTlHistory(prevBoard) {
  tlUndo.push(JSON.parse(JSON.stringify(prevBoard)));
  if (tlUndo.length > 50) tlUndo.shift();
  tlRedo = [];
}
function applyTlOp(op, statusNote = '') {
  if (sourceSnapshot) { tlMsg('只读获准快照禁止修改多轨时间轴。'); return false; }
  if (!hasEditableTimeline(board)) { tlMsg('请先点击「从镜头生成多轨」。'); return false; }
  const res = editTimeline(board.timeline, op, board.shots);
  if (!res.ok) {
    tlMsg(res.reason || `操作失败：${res.code}`);
    return false;
  }
  pushTlHistory(board);
  board = { ...board, timeline: res.timeline };
  if (op.type === 'removeClip' && selectedClipId === op.clipId) selectedClipId = '';
  if (res.clipId) selectedClipId = res.clipId;
  dirty();
  renderMultiTimeline();
  transport.refresh();
  const snapNote = res.snapped ? `（已吸附至 ${res.snapTarget} 秒）` : '';
  tlMsg(`${statusNote || '已更新'}${snapNote}`);
  return true;
}
function renderTlSelectors() {
  const shotSel = $('tl-add-shot');
  const trackSel = $('tl-add-track');
  if (!shotSel || !trackSel) return;
  const prevShot = shotSel.value;
  const prevTrack = trackSel.value;
  shotSel.replaceChildren();
  if (!board.shots.length) {
    shotSel.add(new Option('暂无镜头', ''));
  } else {
    board.shots.forEach((s, i) => {
      const label = `${i + 1} · ${(s.speaker || '旁白')}：${String(s.text || '').slice(0, 14)}`;
      shotSel.add(new Option(label, s.id));
    });
    if (prevShot && board.shots.some(s => s.id === prevShot)) shotSel.value = prevShot;
  }
  trackSel.replaceChildren();
  const tracks = hasEditableTimeline(board) ? board.timeline.tracks : [];
  if (!tracks.length) {
    trackSel.add(new Option('请先生成多轨', ''));
  } else {
    tracks.forEach(t => trackSel.add(new Option(`${t.label}${t.locked ? '（锁）' : ''}`, t.id)));
    if (prevTrack && tracks.some(t => t.id === prevTrack)) trackSel.value = prevTrack;
  }
}
function renderTlInspector() {
  const box = $('tl-clip-inspector');
  if (!box) return;
  const clip = tlCurrentClip();
  if (!clip || !hasEditableTimeline(board)) {
    box.hidden = true;
    return;
  }
  const trk = board.timeline.tracks.find(t => t.id === clip.trackId);
  const kind = trk?.kind || 'subtitle';
  const locked = Boolean(clip.locked || trk?.locked);
  box.hidden = false;
  $('tl-clip-title').textContent = `${trk?.label || '轨道'} · ${clip.label || clip.id}${trk?.locked ? '（轨道已锁）' : clip.locked ? '（片段已锁）' : ''}`;
  $('tl-clip-lock').textContent = clip.locked ? '解锁片段' : '锁定片段';
  $('tl-clip-lock').disabled = Boolean(sourceSnapshot || trk?.locked);
  $('tl-clip-front').disabled = Boolean(sourceSnapshot || locked);
  $('tl-clip-remove').disabled = Boolean(sourceSnapshot || locked);
  $('tl-clip-fields').disabled = Boolean(sourceSnapshot || locked);
  for (const id of ['tl-move-left','tl-move-right','tl-trim-left-in','tl-trim-left-out','tl-trim-right-in','tl-trim-right-out']) {
    if ($(id)) $(id).disabled = Boolean(sourceSnapshot || locked);
  }
  $('tl-clip-start').value = clip.start;
  $('tl-clip-offset').value = clip.sourceOffset;
  $('tl-clip-duration').value = clip.duration;
  const assetSel = $('tl-clip-asset');
  assetSel.replaceChildren();
  const field = tlKindToAssetField[kind];
  if (!field) {
    assetSel.add(new Option('字幕轨无需素材', ''));
    assetSel.disabled = true;
  } else {
    assetSel.disabled = false;
    assetSel.add(new Option(blank[field], ''));
    for (const [id, item] of assets[field]) assetSel.add(new Option(item.name || id, id));
    if (clip.assetRef && !assets[field].has(clip.assetRef)) {
      const missOpt = new Option(shotFile(clip.assetRef) ? '仅此镜头' : `素材缺失（${clip.assetRef}）`, clip.assetRef);
      missOpt.dataset.missing = '';
      assetSel.add(missOpt);
    }
    assetSel.value = clip.assetRef || '';
  }
  const isSub = kind === 'subtitle';
  const isVisual = kind === 'background' || kind === 'portrait';
  const isAudio = kind === 'audio';
  if ($('tl-clip-fade-in-wrap')) $('tl-clip-fade-in-wrap').hidden = !isAudio;
  if ($('tl-clip-fade-out-wrap')) $('tl-clip-fade-out-wrap').hidden = !isAudio;
  if (isAudio) {
    if ($('tl-clip-fade-in')) $('tl-clip-fade-in').value = Number.isFinite(Number(clip.fadeIn)) ? clip.fadeIn : 0;
    if ($('tl-clip-fade-out')) $('tl-clip-fade-out').value = Number.isFinite(Number(clip.fadeOut)) ? clip.fadeOut : 0;
  }
  if ($('tl-clip-transition-wrap')) $('tl-clip-transition-wrap').hidden = !isVisual;
  if ($('tl-clip-motion-wrap')) $('tl-clip-motion-wrap').hidden = !isVisual;
  if ($('tl-clip-subtitle-mode-wrap')) $('tl-clip-subtitle-mode-wrap').hidden = !isSub;
  if (isVisual) {
    if ($('tl-clip-transition')) $('tl-clip-transition').value = transitions.has(clip.transition) ? clip.transition : 'fade';
    if ($('tl-clip-motion')) $('tl-clip-motion').value = motions.has(clip.motion) ? clip.motion : 'none';
  }
  $('tl-clip-speaker-wrap').hidden = !isSub;
  $('tl-clip-text-wrap').hidden = !isSub;
  if (isSub) {
    $('tl-clip-speaker').value = clip.speaker || '';
    $('tl-clip-text').value = clip.text || '';
    if ($('tl-clip-subtitle-mode')) $('tl-clip-subtitle-mode').value = subtitleModes.has(clip.subtitleMode) ? clip.subtitleMode : 'fade';
  }
}
function renderMultiTimeline() {
  const wrap = $('tl-multi-view');
  if (!wrap) return;
  const hasTl = hasEditableTimeline(board);
  renderTlSelectors();
  $('tl-undo').disabled = !tlUndo.length || Boolean(sourceSnapshot);
  $('tl-redo').disabled = !tlRedo.length || Boolean(sourceSnapshot);
  $('tl-build').disabled = !board.shots.length || Boolean(sourceSnapshot);
  $('tl-add-clip').disabled = !hasTl || !board.shots.length || Boolean(sourceSnapshot);
  $('tl-snap').checked = hasTl ? (board.timeline.snap?.enabled !== false) : true;
  $('tl-snap').disabled = !hasTl || Boolean(sourceSnapshot);
  const shareBtn = $('share');
  const canShare = sampleBoard(board, 0).duration > 0 || (hasTl && timelineDuration(board.timeline) > 0);
  if (shareBtn) {
    shareBtn.disabled = false;
    shareBtn.dataset.preflightEmpty = String(!canShare);
    shareBtn.title = !canShare
      ? '当前尚无镜头卡：点击可查看发布预检条件（生成镜头后即可导出离线 HTML 影像包）'
      : (hasTl ? '当前作品含独立多轨时间轴：成品导出可完整保留 timing 与自有素材。' : '');
  }
  const shareReason = $('share-reason');
  if (shareReason) {
    shareReason.textContent = canShare ? '' : '尚无镜头卡（点击「发布离线作品」查看预检条件）';
    shareReason.hidden = canShare;
  }
  const hdrs = $('tl-track-headers');
  const ruler = $('tl-ruler');
  const lanes = $('tl-lanes');
  const badge = $('tl-overlap-badge');
  syncTlLanesSubject();
  hdrs.replaceChildren();
  ruler.replaceChildren();
  lanes.replaceChildren();
  if (!hasTl) {
    badge.hidden = true;
    const emptyWrap = node('div', '');
    emptyWrap.className = 'tl-empty-state';
    const emptyMsg = node('p', sourceSnapshot
      ? '此作品为只读获准快照，禁止创建或修改独立多轨。'
      : '尚未创建独立多轨。点击下方按钮即可按原镜头顺序与内容生成背景、立绘、字幕和配乐轨道（非破坏性，支持撤销/重做，保存后生效）。');
    emptyWrap.append(emptyMsg);
    if (!sourceSnapshot && board.shots.length > 0) {
      const quickBtn = node('button', '从这些镜头生成可编辑多轨');
      quickBtn.type = 'button';
      quickBtn.className = 'primary';
      quickBtn.id = 'tl-empty-create';
      quickBtn.onclick = () => openCreateTimelineDialog();
      emptyWrap.append(quickBtn);
    }
    lanes.append(emptyWrap);
    $('tl-clip-inspector').hidden = true;
    updateTimelineEntryHint();
    return;
  }
  updateTimelineEntryHint();
  const tl = board.timeline;
  const overlaps = detectTimelineOverlaps(tl);
  const overlapIds = new Set();
  overlaps.forEach(o => { overlapIds.add(o.a); overlapIds.add(o.b); });
  badge.hidden = !overlaps.length;
  if (overlaps.length) badge.textContent = `重叠 ${overlaps.length} 处（按层级决定显示）`;
  const dur = Math.max(8, timelineDuration(tl) + 2);
  const availMultiW = $('tl-multi-scroll')?.clientWidth || 0;
  const pxPerSec = availMultiW > 0 && dur > 0 ? Math.min(TL_PX_PER_SEC, Math.max(24, Math.floor((availMultiW - 4) / dur))) : TL_PX_PER_SEC;
  tlCurrentPxPerSec = pxPerSec;
  const widthPx = Math.min(1e5, Math.ceil(dur * pxPerSec));
  ruler.style.width = `${widthPx}px`;
  lanes.style.width = `${widthPx}px`;
  for (let s = 0; s <= Math.ceil(dur); s += 1) {
    const tick = node('span', `${s}s`);
    tick.className = 'tl-tick';
    tick.style.left = `${s * pxPerSec}px`;
    ruler.append(tick);
  }
  ruler.onclick = e => {
    const rect = ruler.getBoundingClientRect();
    const sec = Math.max(0, (e.clientX - rect.left) / pxPerSec);
    transport.seek(Math.min(timelineDuration(tl), sec));
  };
  for (const trk of tl.tracks) {
    const hdr = node('div', '');
    hdr.className = `tl-track-hdr${trk.locked ? ' is-locked' : ''}`;
    const name = node('span', trk.label);
    name.title = trk.label;
    const lockBtn = node('button', trk.locked ? '解锁' : '锁');
    lockBtn.type = 'button';
    lockBtn.dataset.trackLock = trk.id;
    lockBtn.setAttribute('aria-label', `${trk.locked ? '解锁' : '锁定'}${trk.label}`);
    lockBtn.disabled = Boolean(sourceSnapshot);
    lockBtn.onclick = () => applyTlOp({ type: 'lockTrack', trackId: trk.id, locked: !trk.locked }, trk.locked ? `已解锁${trk.label}` : `已锁定${trk.label}`);
    hdr.append(name, lockBtn);
    hdrs.append(hdr);

    const lane = node('div', '');
    lane.className = `tl-lane${trk.locked ? ' is-locked' : ''}`;
    lane.dataset.trackLane = trk.id;
    const trkClips = tl.clips.filter(c => c.trackId === trk.id);
    for (const clip of trkClips) {
      const btn = node('button', clip.label || TL_KIND_LABELS[trk.kind] || clip.id);
      btn.type = 'button';
      btn.className = `tl-clip${clip.locked ? ' is-locked' : ''}${overlapIds.has(clip.id) ? ' is-overlap' : ''}`;
      const missing = Boolean(clip.assetRef && !tlResolveUrl(trk.kind, clip.assetRef));
      if (missing) btn.classList.add('is-missing');
      btn.dataset.clipId = clip.id;
      btn.dataset.kind = trk.kind;
      btn.style.left = `${clip.start * pxPerSec}px`;
      btn.style.width = `${Math.max(22, clip.duration * pxPerSec)}px`;
      btn.style.zIndex = String(clip.zIndex || 1);
      btn.setAttribute('aria-pressed', String(clip.id === selectedClipId));
      btn.title = `${clip.label || clip.id} · ${clip.start}s–${+(clip.start + clip.duration).toFixed(2)}s · 入点${clip.sourceOffset}s${missing ? ' · 素材缺失' : ''}`;
      btn.onclick = () => {
        selectedClipId = clip.id;
        renderMultiTimeline();
        transport.seek(clip.start);
      };
      btn.onkeydown = e => {
        if (e.key === 'ArrowLeft') { e.preventDefault(); applyTlOp({ type: 'moveClip', clipId: clip.id, start: Math.max(0, clip.start - 0.5), playhead: transport.time() }, '左移'); }
        if (e.key === 'ArrowRight') { e.preventDefault(); applyTlOp({ type: 'moveClip', clipId: clip.id, start: clip.start + 0.5, playhead: transport.time() }, '右移'); }
      };
      lane.append(btn);
    }
    lanes.append(lane);
  }
  const ph = $('tl-playhead');
  if (ph) {
    const tDur = timelineDuration(tl);
    ph.hidden = tDur <= 0;
    ph.style.left = `${Math.max(0, transport.time() * pxPerSec)}px`;
  }
  renderTlInspector();
}

$('tl-mode-shots')?.addEventListener('click', () => setTlMode('shots'));
$('tl-mode-multi')?.addEventListener('click', () => setTlMode('multi'));
$('timeline-cta-create')?.addEventListener('click', () => openCreateTimelineDialog());
$('timeline-cta-later')?.addEventListener('click', () => {
  ctaDismissedForWork = workId;
  updateTimelineEntryHint();
  tlMsg('已收起提示，原作品未修改；需要时仍可在「独立多轨」页签创建。');
});
$('timeline-cta-cancel')?.addEventListener('click', () => {
  $('timeline-cta-dialog')?.close();
  tlMsg('已取消生成多轨，原作品未修改。');
});
$('timeline-cta-form')?.addEventListener('submit', e => {
  e.preventDefault();
  $('timeline-cta-dialog')?.close();
  runCreateTimelineFromShots({ requireConfirm: false, fromCta: true });
});
$('tl-build')?.addEventListener('click', () => {
  if (!hasEditableTimeline(board) && board.shots.length > 0 && !sourceSnapshot) {
    openCreateTimelineDialog();
    return;
  }
  runCreateTimelineFromShots({ requireConfirm: true, fromCta: false });
});
$('tl-add-clip')?.addEventListener('click', () => {
  const shotId = $('tl-add-shot').value;
  const trackId = $('tl-add-track').value;
  if (!shotId || !trackId) return tlMsg('请选择镜头和目标轨道。');
  applyTlOp({ type: 'addClipFromShot', shotId, trackId, start: transport.time(), playhead: transport.time() }, '已添加片段');
});
$('tl-snap')?.addEventListener('change', e => {
  applyTlOp({ type: 'setSnap', enabled: e.target.checked }, e.target.checked ? '已开启吸附' : '已关闭吸附');
});
$('tl-undo')?.addEventListener('click', () => {
  if (!tlUndo.length) return;
  tlRedo.push(JSON.parse(JSON.stringify(board)));
  board = tlUndo.pop();
  if (!board.timeline?.clips?.some(c => c.id === selectedClipId)) selectedClipId = board.timeline?.clips?.[0]?.id || '';
  dirty();
  renderMultiTimeline();
  transport.refresh();
  tlMsg('已撤销上一步时间轴操作。');
});
$('tl-redo')?.addEventListener('click', () => {
  if (!tlRedo.length) return;
  tlUndo.push(JSON.parse(JSON.stringify(board)));
  board = tlRedo.pop();
  if (!board.timeline?.clips?.some(c => c.id === selectedClipId)) selectedClipId = board.timeline?.clips?.[0]?.id || '';
  dirty();
  renderMultiTimeline();
  transport.refresh();
  tlMsg('已重做时间轴操作。');
});
$('tl-clip-lock')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'lockClip', clipId: clip.id, locked: !clip.locked }, clip.locked ? '已解锁片段' : '已锁定片段');
});
$('tl-clip-front')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'bringToFront', clipId: clip.id }, '已置于顶层');
});
$('tl-clip-remove')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'removeClip', clipId: clip.id }, '已移除片段');
});
$('tl-clip-fields')?.addEventListener('change', ({ target: t }) => {
  const clip = tlCurrentClip();
  if (!clip) return;
  if (t.id === 'tl-clip-start') applyTlOp({ type: 'moveClip', clipId: clip.id, start: t.valueAsNumber, playhead: transport.time() }, '已调整起点');
  else if (t.id === 'tl-clip-offset') applyTlOp({ type: 'trimClip', clipId: clip.id, sourceOffset: t.valueAsNumber }, '已调整入点偏移');
  else if (t.id === 'tl-clip-duration') {
    const nextDur = t.valueAsNumber;
    const nextOut = Number.isFinite(nextDur) ? Number(((Number(clip.inPoint ?? clip.sourceOffset) || 0) + nextDur).toFixed(3)) : undefined;
    applyTlOp({ type: 'trimClip', clipId: clip.id, edge: 'right', newDuration: nextDur, outPoint: nextOut, playhead: transport.time() }, '已调整时长');
  }
  else if (t.id === 'tl-clip-fade-in') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { fadeIn: Math.max(0, t.valueAsNumber || 0) } }, '已更新淡入时长');
  else if (t.id === 'tl-clip-fade-out') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { fadeOut: Math.max(0, t.valueAsNumber || 0) } }, '已更新淡出时长');
  else if (t.id === 'tl-clip-asset') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { assetRef: t.value } }, '已绑定素材');
  else if (t.id === 'tl-clip-transition') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { transition: t.value } }, '已更新转场');
  else if (t.id === 'tl-clip-motion') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { motion: t.value } }, '已更新画面运动');
  else if (t.id === 'tl-clip-subtitle-mode') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { subtitleMode: t.value } }, '已更新字幕入场');
  else if (t.id === 'tl-clip-speaker') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { speaker: t.value } }, '已更新说话人');
  else if (t.id === 'tl-clip-text') applyTlOp({ type: 'patchClip', clipId: clip.id, patch: { text: t.value } }, '已更新字幕');
});
$('tl-move-left')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'moveClip', clipId: clip.id, start: Math.max(0, clip.start - 0.5), playhead: transport.time() }, '已左移');
});
$('tl-move-right')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'moveClip', clipId: clip.id, start: clip.start + 0.5, playhead: transport.time() }, '已右移');
});
$('tl-trim-left-in')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'trimClip', clipId: clip.id, edge: 'left', delta: 0.5, playhead: transport.time() }, '已左裁入');
});
$('tl-trim-left-out')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'trimClip', clipId: clip.id, edge: 'left', delta: -0.5, playhead: transport.time() }, '已左延出');
});
$('tl-trim-right-in')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'trimClip', clipId: clip.id, edge: 'right', delta: -0.5, playhead: transport.time() }, '已右裁短');
});
$('tl-trim-right-out')?.addEventListener('click', () => {
  const clip = tlCurrentClip();
  if (!clip) return;
  applyTlOp({ type: 'trimClip', clipId: clip.id, edge: 'right', delta: 0.5, playhead: transport.time() }, '已右延长');
});
const mapDialog=$('story-map');
let mapIndex=0,mapUndo=[],trail=[];
function mapEdit(from,to,remove=false){
  const r=editBoard(board,{type:'story-link',from,to,remove});
  if(!r.ok){$('map-msg').textContent=({locked:'请先解锁连线两端的镜头。',duplicate:'这条连接已经存在。'})[r.code]||'请选择不同的镜头。';return;}
  mapUndo.push(board);if(mapUndo.length>50)mapUndo.shift();
  board=r.board;dirty();trail=[mapIndex];paintMap();
}
function paintMap(){
  const shots=board.shots;
  if (!shots.length) {
    const space=$('map-space'),info=$('map-info'),picker=$('map-target');
    picker.replaceChildren();
    const emptyBox = node('div', '');
    emptyBox.style.cssText = 'padding:24px;display:flex;flex-direction:column;gap:12px;align-items:flex-start';
    emptyBox.append(node('strong', '当前作品还没有镜头卡，仍可直接打开可编辑故事图。'));
    emptyBox.append(node('small', '你可以在「故事过程与动机」中查看和编辑角色因果关系图，之后返回此分镜台继续排演。'));
    const goGraph = node('a', '前往可编辑故事图 ↗');
    goGraph.href = storyGraphHref();
    goGraph.className = 'btn-link';
    emptyBox.append(goGraph);
    space.replaceChildren(emptyBox);
    info.replaceChildren(node('small', '提示：生成镜头卡后，也可在此弹窗内查看和连接镜头上下游。'));
    $('map-msg').textContent = '0 镜 · 可直接编辑故事关系图';
    $('map-undo').disabled = true;
    $('map-add').disabled = true;
    $('map-in').disabled = true;
    $('map-jump').disabled = true;
    return;
  }
  $('map-jump').disabled = false;
  const links=storyLinks(board),at=shots[mapIndex];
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
    renderMultiTimeline();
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
  const rawBoard = data.board ?? data;
  if (rawBoard && typeof rawBoard === 'object' && rawBoard.timeline !== undefined) {
    const check = validateTimeline(rawBoard.timeline, Array.isArray(rawBoard.shots) ? rawBoard.shots : []);
    if (!check.ok) throw Error(check.code || 'invalid_timeline');
  }
  const result = editBoard(rawBoard,{type:'replay'});
  if (!result.ok || result.board.shots.length>2000 || typeof (data.text ?? '') !== 'string' || (data.text?.length || 0)>100000) throw Error('invalid');
  for (const s of result.board.shots) {
    for (const key of ['camera','transition','motion','subtitleMode','speaker','caption','sceneId','actorId','sound']) if (key in s && typeof s[key]!=='string') throw Error('invalid');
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
  tlUndo = [];
  tlRedo = [];
  selectedClipId = hasEditableTimeline(board) ? (board.timeline.clips[0]?.id || '') : '';
  $('text').value = data.text;
  draw(Number.isInteger(data.selected) && board.shots[data.selected] ? data.selected : 0);
  if (hasEditableTimeline(board)) setTlMode('multi');
  updateTimelineEntryHint();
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
    sourceRef = remote.sourceRef || null;
    sourceSnapshot = remote.sourceSnapshot || null;
    storyDraftProvenance = remote.storyDraftProvenance || null;
    if (workTitle) document.title = `${workTitle} · 演出制作`;
    showCatalog(catalog);
    renderReturnLink();
    renderSourceBanner();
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
    if (saved.sourceRef) sourceRef = saved.sourceRef;
    if (saved.sourceSnapshot) sourceSnapshot = saved.sourceSnapshot;
    if (saved.storyDraftProvenance) storyDraftProvenance = saved.storyDraftProvenance;
    renderSourceBanner();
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
async function embed(url, signal) {
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok) {
    const err = new Error('MISSING_ASSET');
    err.code = 'MISSING_ASSET';
    err.assetUrl = url;
    throw err;
  }
  const blob = await response.blob();
  if (!/^(image\/(png|jpeg|webp|gif|avif)|audio\/[\w.+-]+)$/i.test(blob.type)) {
    const err = new Error('UNSUPPORTED_MEDIA');
    err.code = 'UNSUPPORTED_MEDIA';
    err.assetUrl = url;
    throw err;
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const onAbort = () => { reader.abort(); reject(new DOMException('Aborted', 'AbortError')); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    reader.onload = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(reader.result);
    };
    reader.onerror = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(reader.error || new Error('READ_FAILED'));
    };
    reader.readAsDataURL(blob);
  });
}

// Publishable offline film export state (isolated from authoritative work store).
let publishAbortController = null;
let publishLastBlobUrl = '';
let publishLastFilename = '';
let publishLastHtml = '';
let publishSeq = 0;

function clearPublishBlobUrl() {
  if (publishLastBlobUrl) {
    try { URL.revokeObjectURL(publishLastBlobUrl); } catch {}
    publishLastBlobUrl = '';
  }
}

function getPublishOptions() {
  const fallbackTitle = workTitle || (demo ? '修钟师 · 独立示例' : '未命名影像作品');
  return {
    title: $('publish-title')?.value?.trim() || fallbackTitle,
    format: $('publish-format')?.value || 'interactive',
    credit: $('publish-credit')?.value?.trim() || '',
    endText: $('publish-end-text')?.value?.trim() || '完',
    aspectPresetId: $('publish-aspect')?.value || FILM_ASPECT_PRESETS[0].id,
    includeTitleCard: Boolean($('publish-title-card')?.checked ?? true),
    includeEndCard: Boolean($('publish-end-card')?.checked ?? true),
    resolveShotMedia: media,
    resolveTimelineAsset: (clip, kind) => tlResolveUrl(kind, clip.assetRef),
  };
}

function locateMissingAsset(item) {
  const dlg = $('publish-dialog');
  if (dlg?.open) dlg.close();
  if (item.scope === 'timeline' && item.clipId) {
    setTlMode('multi');
    selectedClipId = item.clipId;
    renderMultiTimeline();
    const clip = board.timeline?.clips?.find(c => c.id === item.clipId);
    if (clip) transport.seek(clip.start);
    $('tl-clip-asset')?.focus();
    tlMsg(`已定位缺失片段「${item.label}」：请重新绑定本地素材或清空引用。`);
    notice(`已定位缺失素材片段「${item.label}」，修复后可重新点击「发布离线作品」。`);
    return;
  }
  if (item.scope === 'shot' && Number.isInteger(item.shotIndex)) {
    setTlMode('shots');
    let start = 0;
    for (let i = 0; i < item.shotIndex; i++) start += board.shots[i]?.duration || 0;
    transport.seek(start);
    selected = item.shotIndex;
    inspect();
    const fieldId = item.field || 'sceneId';
    $(fieldId)?.focus();
    notice(`已定位到第 ${item.shotIndex + 1} 镜缺失素材，请重新选择本地素材或设为「无」后再次导出。`);
  }
}

function renderPublishPreflight() {
  const box = $('publish-preflight');
  const stats = $('publish-stats');
  const audioEl = $('publish-audio-policy');
  const privacyEl = $('publish-privacy-policy');
  const issuesEl = $('publish-issues');
  const submitBtn = $('publish-submit');
  if (!box || !stats || !audioEl || !privacyEl || !issuesEl || !submitBtn) return null;

  const opts = getPublishOptions();
  const pf = preflightFilmExport(board, opts);

  box.classList.toggle('has-error', !pf.ok);
  stats.replaceChildren(
    node('span', `模式：${pf.mode === 'timeline' ? '独立多轨' : '顺序镜头'}`),
    node('span', `画幅：${pf.preset.width}×${pf.preset.height}`),
    node('span', `总时长：${pf.duration.toFixed(1)} 秒（正片 ${pf.contentDuration.toFixed(1)}s）`),
    node('span', `内嵌图片：${pf.imageCount} 张`),
    node('span', `配乐：${pf.hasAudio ? `${pf.audioCount} 段（仅授权本地素材）` : '0 段（静音导出）'}`),
  );

  audioEl.classList.toggle('is-silent', !pf.hasAudio);
  audioEl.textContent = pf.hasAudio
    ? `配乐策略：将内嵌 ${pf.audioCount} 段已选本地配乐（仅限自有或获授权素材，不联网获取）。`
    : '配乐策略：未绑定授权本地配乐，本成品将按静音版本导出，不会自动生成、下载或加入任何音乐。';
  privacyEl.textContent = `隐私白名单：${pf.privacySummary}`;

  issuesEl.replaceChildren();
  const hasBlocking = !pf.ok || pf.missingAssets.length > 0;
  issuesEl.hidden = !hasBlocking;
  if (hasBlocking) {
    for (const iss of pf.issues) {
      const row = node('div', '');
      row.className = 'publish-issue-item';
      row.append(node('span', iss.message));
      if (iss.code === 'EMPTY_CONTENT' || iss.code === 'EMPTY_WORK' || /尚无|空|没有/.test(iss.message)) {
        const jumpExample = node('button', '去填入示例');
        jumpExample.type = 'button';
        jumpExample.onclick = () => {
          const dlg = $('publish-dialog');
          if (dlg?.open) dlg.close();
          const ex = $('example');
          if (ex) { ex.focus(); ex.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
          notice('已定位到「填入示例」：点击后再点「生成镜头卡」，即可发布离线 HTML 作品（不会自动保存或覆盖）。');
        };
        row.append(jumpExample);
      }
      issuesEl.append(row);
    }
    for (const miss of pf.missingAssets) {
      const row = node('div', '');
      row.className = 'publish-issue-item';
      const copy = node('span', `${miss.trackLabel}（${miss.label}）：${miss.actionHint}`);
      const fixBtn = node('button', '定位并修复');
      fixBtn.type = 'button';
      fixBtn.onclick = () => locateMissingAsset(miss);
      row.append(copy, fixBtn);
      issuesEl.append(row);
    }
  }

  const confirmed = Boolean($('publish-confirm-rights')?.checked);
  const busy = Boolean(publishAbortController);
  submitBtn.disabled = !pf.ok || !confirmed || busy;
  return pf;
}

function initPublishDialogOptions() {
  const aspectSel = $('publish-aspect');
  if (aspectSel && !aspectSel.options.length) {
    for (const p of FILM_ASPECT_PRESETS) {
      aspectSel.add(new Option(p.label, p.id));
    }
  }
}

function openPublishDialog() {
  transport.pause();
  initPublishDialogOptions();
  const titleInput = $('publish-title');
  if (titleInput && !titleInput.dataset.edited) {
    titleInput.value = workTitle || (demo ? '修钟师 · 独立示例' : '未命名影像作品');
  }
  const prog = $('publish-progress');
  const resBox = $('publish-result');
  if (prog) prog.hidden = true;
  if (resBox && !publishLastHtml) resBox.hidden = true;
  renderPublishPreflight();
  const dlg = $('publish-dialog');
  if (dlg?.showModal) {
    if (!dlg.open) dlg.showModal();
  }
}

function triggerPublishDownload(filename, htmlText) {
  const blob = new Blob([htmlText], { type: 'text/html;charset=utf-8' });
  clearPublishBlobUrl();
  publishLastBlobUrl = URL.createObjectURL(blob);
  publishLastFilename = filename;
  publishLastHtml = htmlText;
  const a = node('a', '');
  a.href = publishLastBlobUrl;
  a.download = filename;
  a.click();
}

let vendorBundleCache = null;
async function loadVendorBundlesBrowser(signal) {
  if (vendorBundleCache) return vendorBundleCache;
  const fetchText = async url => {
    const r = await fetch(url, { signal, cache: 'force-cache' });
    if (!r.ok) {
      const err = new Error(`VENDOR_LOAD_FAILED:${url}:${r.status}`);
      err.code = 'VENDOR_LOAD_FAILED';
      err.url = url;
      err.status = r.status;
      throw err;
    }
    const text = await r.text();
    if (!text.trim()) {
      const err = new Error(`VENDOR_EMPTY:${url}`);
      err.code = 'VENDOR_LOAD_FAILED';
      err.url = url;
      throw err;
    }
    return text;
  };
  const [animeJs, animeLicense, vttJs, vttLicense] = await Promise.all([
    fetchText(VENDOR_OSS_ASSETS.animejs.url),
    fetchText(VENDOR_OSS_ASSETS.animejs.licenseUrl),
    fetchText(VENDOR_OSS_ASSETS.vttjs.url),
    fetchText(VENDOR_OSS_ASSETS.vttjs.licenseUrl),
  ]);
  vendorBundleCache = { animeJs, animeLicense, vttJs, vttLicense };
  return vendorBundleCache;
}

async function runPublishExport() {
  if (publishAbortController) return;
  const opts = getPublishOptions();
  const pfCheck = renderPublishPreflight();
  if (!pfCheck?.ok) return;
  if (!$('publish-confirm-rights')?.checked) {
    notice('请先勾选确认素材均为自有或获授权资源。');
    return;
  }

  const token = ++publishSeq;
  const controller = new AbortController();
  publishAbortController = controller;
  const prog = $('publish-progress');
  const stageLabel = $('publish-stage-label');
  const bar = $('publish-bar');
  const resBox = $('publish-result');
  const resText = $('publish-result-text');
  const submitBtn = $('publish-submit');
  if (resBox) resBox.hidden = true;
  if (prog) prog.hidden = false;
  if (submitBtn) submitBtn.disabled = true;
  if (bar) bar.value = 10;
  if (stageLabel) stageLabel.textContent = '1/4 正在校验公开白名单与隐私边界…';

  // Hard bounded timeout (30s) so export can never hang indefinitely.
  const timer = setTimeout(() => controller.abort(new Error('EXPORT_TIMEOUT')), 30000);
  try {
    const { manifest, urls, preflight } = buildPublicFilmManifest(board, opts);
    if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');

    if (bar) bar.value = 25;
    if (stageLabel) stageLabel.textContent = `2/4 正在内嵌本地素材（0 / ${urls.length}）…`;

    const files = [];
    for (let i = 0; i < urls.length; i++) {
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      files.push(await embed(urls[i], controller.signal));
      const pct = urls.length ? Math.round(25 + ((i + 1) / urls.length) * 55) : 80;
      if (bar) bar.value = pct;
      if (stageLabel) stageLabel.textContent = `2/4 正在内嵌本地素材（${i + 1} / ${urls.length}）…`;
    }

    if (bar) bar.value = 88;
    const format = opts.format || 'interactive';
    const formatLabels = {
      interactive: '互动影像',
      storyboard: '手书 · 自动分镜',
      comic: '漫剧 · 静态面板',
      theatre: '关键帧手书（Theatre）',
    };
    let html;
    let filename;
    let formatNote = formatLabels[format] || '互动影像';
    if (format === 'interactive') {
      if (stageLabel) stageLabel.textContent = '3/4 正在内嵌开源引擎并封装离线独立 HTML 影像包…';
      const vendorBundles = await loadVendorBundlesBrowser(controller.signal);
      html = renderOfflineFilmHtml(manifest, files, vendorBundles);
      filename = sanitizeExportFilename(manifest.title, 'html');
    } else if (format === 'storyboard' || format === 'comic') {
      if (stageLabel) stageLabel.textContent = `3/4 正在生成${formatNote}离线 HTML…`;
      const sceneData = composeSceneData({ manifest, puppet: null, studioRev: 0 });
      const primary = renderOutput(sceneData, { rendererId: format, embedded: files });
      let out;
      if (primary.ok) {
        out = { ...primary, fellBack: false };
      } else {
        const vendorBundles = await loadVendorBundlesBrowser(controller.signal);
        out = renderOutputWithFallback(sceneData, { rendererId: format, embedded: files, vendorBundles });
      }
      if (!out.ok) throw Object.assign(new Error(out.reason || out.code || 'RENDER_FAILED'), { code: out.code });
      html = out.html;
      filename = out.artifact?.filename || sanitizeExportFilename(manifest.title, 'html');
      if (out.fellBack) formatNote = `${formatNote}（已回退为互动影像）`;
    } else if (format === 'theatre') {
      if (stageLabel) stageLabel.textContent = '3/4 正在请求服务端 Theatre 关键帧渲染…';
      const resp = await fetch('/api/director/render-output', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rendererId: 'theatre', manifest, embedded: files }),
        signal: controller.signal,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok || !data.html) {
        const msg = data?.reason || data?.code || `HTTP_${resp.status}`;
        throw Object.assign(new Error(msg), { code: data?.code || 'THEATRE_RENDER_FAILED' });
      }
      html = data.html;
      filename = data.artifact?.filename || sanitizeExportFilename(manifest.title, 'html');
      if (data.fellBack) formatNote = `${formatNote}（已回退为互动影像）`;
    } else {
      if (stageLabel) stageLabel.textContent = '3/4 正在内嵌开源引擎并封装离线独立 HTML 影像包…';
      const vendorBundles = await loadVendorBundlesBrowser(controller.signal);
      html = renderOfflineFilmHtml(manifest, files, vendorBundles);
      filename = sanitizeExportFilename(manifest.title, 'html');
      formatNote = '互动影像';
    }
    const sizeKb = Math.max(1, Math.round(new Blob([html]).size / 1024));

    if (bar) bar.value = 100;
    if (stageLabel) stageLabel.textContent = '4/4 成品已生成，正在触发下载…';
    triggerPublishDownload(filename, html);

    if (token === publishSeq) {
      if (resText) {
        const audioNote = preflight.hasAudio ? `含 ${preflight.audioCount} 段已授权本地配乐` : '静音版本（无配乐）';
        const dims = `${manifest.width}×${manifest.height}`;
        const dur = `${manifest.duration.toFixed(1)} 秒`;
        resText.textContent =
          `已导出「${filename}」（形态：${formatNote} · 约 ${sizeKb} KB · ${dims} · ` +
          `总时长 ${dur} · ${audioNote}）。原作品与修订号未改变，可离线双击打开或发给他人播放。`;
      }
      if (resBox) resBox.hidden = false;
      notice(`离线影像成品已生成（${formatNote}）：${filename}（原作品未改动）。`);
    }
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      const isTimeout = String(controller.signal.reason?.message || '') === 'EXPORT_TIMEOUT';
      notice(isTimeout ? '导出超时已自动取消，原作品未修改。' : '已取消导出，临时数据已清理，原作品未修改。');
      if (stageLabel) stageLabel.textContent = isTimeout ? '导出超时已取消' : '已取消导出';
    } else if (err?.code === 'MISSING_ASSET' || err?.code === 'UNSUPPORTED_MEDIA') {
      renderPublishPreflight();
      notice('成品生成失败：部分引用素材缺失或格式不受支持，请在预检列表中定位修复。');
    } else if (err?.code === 'PRIVACY_GUARD_BLOCKED') {
      notice('成品生成已阻止：检测到不应进入公开成品的内部字段或路径。');
    } else if (err?.code === 'TIMELINE_EXPORT_UNSUPPORTED') {
      notice('当前作品含独立多轨时间轴，已阻止静默丢轨导出。');
    } else if (err?.code === 'VENDOR_LOAD_FAILED') {
      notice(`成品生成失败：无法加载内置离线播放组件或开源许可（${err.url || 'vendor'}），原作品未修改。`);
    } else {
      notice('成品生成失败，请检查所选素材是否缺失或格式不受支持。原作品未修改。');
    }
  } finally {
    clearTimeout(timer);
    if (publishAbortController === controller) publishAbortController = null;
    if (prog && publishLastHtml && !resBox?.hidden) prog.hidden = true;
    renderPublishPreflight();
    const canShare = sampleBoard(board, 0).duration > 0 || (hasEditableTimeline(board) && timelineDuration(board.timeline) > 0);
    $('share').disabled = false;
    $('share').dataset.preflightEmpty = String(!canShare);
  }
}

$('share').onclick = () => openPublishDialog();
$('publish-title')?.addEventListener('input', e => {
  e.target.dataset.edited = '1';
  renderPublishPreflight();
});
for (const id of [
  'publish-credit', 'publish-end-text', 'publish-aspect', 'publish-format',
  'publish-title-card', 'publish-end-card', 'publish-confirm-rights',
]) {
  $(id)?.addEventListener('change', () => renderPublishPreflight());
}
$('publish-form')?.addEventListener('submit', e => {
  e.preventDefault();
  runPublishExport();
});
$('publish-abort')?.addEventListener('click', () => {
  if (publishAbortController) publishAbortController.abort();
});
$('publish-cancel')?.addEventListener('click', () => {
  if (publishAbortController) publishAbortController.abort();
  $('publish-dialog')?.close();
});
$('publish-return-edit')?.addEventListener('click', () => {
  $('publish-dialog')?.close();
});
$('publish-download-again')?.addEventListener('click', () => {
  if (publishLastHtml && publishLastFilename) {
    triggerPublishDownload(publishLastFilename, publishLastHtml);
    notice(`已再次下载「${publishLastFilename}」。`);
  }
});
$('publish-preview-open')?.addEventListener('click', () => {
  if (!publishLastBlobUrl) return;
  const win = window.open(publishLastBlobUrl, '_blank', 'noopener,noreferrer');
  if (!win) notice('浏览器拦截了新窗口预览，请直接使用「再次下载成品」后在本地打开。');
});
$('publish-dialog')?.addEventListener('close', () => {
  if (publishAbortController) publishAbortController.abort();
});
load();

// G4: Lazy drawer overlay mount for style pack panel (#style-pack-drawer).
// Visual domain produces suggestions only; applying reuses existing change()
// paths so existing lock enforcement always rejects locked shots.
function mapVisualSuggestions(draft, catalog) {
  const packs = Array.isArray(draft?.packs) ? draft.packs : [];
  const enabledVisual = packs.find((entry) => {
    if (!entry?.enabled) return false;
    const def = catalog.find((p) => p.id === entry.packId);
    return def?.domain === 'visual';
  });
  const params = enabledVisual?.params || {};
  const styleMap = { vn: 'vn', film: 'film', comic: 'comic', slow: 'vn', quick: 'comic', cinema: 'film' };
  const rawTempo = String(params.shot_tempo ?? '');
  const style = styleMap[rawTempo] || null;
  const patch = {};
  if (rawTempo === 'slow') patch.duration = 5;
  else if (rawTempo === 'quick') patch.duration = 2;
  if (params.soft_transition === true) patch.transition = 'fade';
  else if (params.soft_transition === false) patch.transition = 'cut';
  const motionMap = { none: 'none', subtle: 'drift', ken_burns: 'ken_burns', zoom_out: 'zoom_out', drift: 'drift' };
  if (motionMap[params.motion_level]) patch.motion = motionMap[params.motion_level];
  if (params.subtitle_mode === 'fade' || params.subtitle_mode === 'instant') {
    patch.subtitleMode = params.subtitle_mode;
  }
  return { style, patch, hasPatch: Object.keys(patch).length > 0 };
}

function mountDirectorStylePackPanel() {
  const trigger = $('style-pack-open');
  const backdrop = $('style-pack-backdrop');
  const drawer = $('style-pack-drawer');
  const closeBtn = $('style-pack-close');
  const mount = $('style-pack-mount');
  if (!trigger || !backdrop || !drawer || !mount) return;
  mount.style.width = '100%';
  mount.style.minWidth = '0';
  mount.style.maxWidth = '100%';
  let loaded = false;
  let loading = false;
  let isOpen = false;
  let lastActive = null;

  const ensurePanelCss = () => {
    if (document.querySelector('link[href="/style_pack_panel.css"]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/style_pack_panel.css';
    document.head?.append(link);
  };

  const renderFromState = (catalog, selection, routesReady, noteText = '') => {
    const scopeId = workId ? `work:${workId}` : `project:${projectId || 'default'}`;
    const panelApi = renderStylePackPanel(mount, {
      catalog,
      selection,
      scope: { scopeType: workId ? 'work' : 'project', scopeId },
      capabilities: { routesReady, canPreview: routesReady, canApply: false },
      callbacks: {
        onPreview: async (draft) => {
          if (!routesReady) return;
          try {
            const res = await fetch('/api/style/plan', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                projectId: projectId || 'default',
                scopeId,
                packs: draft.packs,
                expectedRev: Number.isInteger(selection?.rev) ? selection.rev : 0,
              }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) {
              notice(`风格建议预览失败：${data?.code || res.status}`);
              return;
            }
            notice('已生成风格建议预览（未写回作品与存档）。');
          } catch {
            notice('风格建议预览请求失败，请稍后重试。');
          }
        },
      },
    });
    const hostRoot = panelApi?.root;
    if (!hostRoot) return;
    const bar = document.createElement('div');
    bar.className = 'spp-actions';
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'spp-btn spp-btn-primary';
    applyBtn.textContent = '按风格建议重排当前作品（跳过锁定镜头）';
    applyBtn.addEventListener('click', () => {
      const { style, patch, hasPatch } = mapVisualSuggestions(panelApi.getDraft(), catalog);
      if (style) {
        change({ type: 'reflow', style });
      }
      if (hasPatch) {
        change({ type: 'template', template: { patch } });
      }
      if (!style && !hasPatch) {
        notice('当前未启用带视觉建议参数的风格包，未修改任何镜头。');
      }
    });
    bar.append(applyBtn);
    if (noteText) {
      const note = document.createElement('small');
      note.textContent = noteText;
      bar.append(note);
    }
    hostRoot.append(bar);
  };

  const loadAndRender = async () => {
    if (loaded || loading) return;
    loading = true;
    ensurePanelCss();
    const scopeId = workId ? `work:${workId}` : `project:${projectId || 'default'}`;
    const q = new URLSearchParams({ scopeId });
    if (projectId) q.set('projectId', projectId);
    try {
      const [packsRes, selRes] = await Promise.all([
        fetch('/api/style/packs', { cache: 'no-store' }),
        fetch(`/api/style/selection?${q.toString()}`, { cache: 'no-store' }),
      ]);
      if (!packsRes.ok || !selRes.ok) {
        renderFromState([], null, false, '风格服务暂不可用（仅显示说明）。');
        return;
      }
      const packsData = await packsRes.json();
      const selData = await selRes.json();
      const catalog = Array.isArray(packsData?.packs) ? packsData.packs : [];
      const selection = selData?.selection || null;
      loaded = true;
      renderFromState(catalog, selection, true, '视觉域仅提供建议值；执行仍跳过锁定镜头。');
    } catch {
      renderFromState([], null, false, '风格服务连接失败（仅显示说明）。');
    } finally {
      loading = false;
    }
  };

  const openDrawer = () => {
    if (isOpen) return;
    isOpen = true;
    lastActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    backdrop.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', onKeyDown);
    if (closeBtn) closeBtn.focus();
    else drawer.focus();
    loadAndRender();
  };

  const closeDrawer = () => {
    if (!isOpen) return;
    isOpen = false;
    backdrop.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('keydown', onKeyDown);
    if (lastActive && typeof lastActive.focus === 'function') {
      lastActive.focus();
    } else {
      trigger.focus();
    }
    lastActive = null;
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      closeDrawer();
    }
  };

  trigger.addEventListener('click', openDrawer);
  closeBtn?.addEventListener('click', closeDrawer);
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) closeDrawer();
  });
}

mountDirectorStylePackPanel();

// R6-Batch1 T4: wavesurfer.js waveform + regions plugin for audio clips.
// Falls back silently to the existing new Audio() path when unavailable or failing.
const audioWaveState = { ws: null, regions: null, url: '', clipId: '' };

function getWaveSurferCtor() {
  const ws = typeof window !== 'undefined' ? window.WaveSurfer : null;
  return ws && typeof ws.create === 'function' ? ws : null;
}

function getWaveSurferRegionsPlugin() {
  const ws = typeof window !== 'undefined' ? window.WaveSurfer : null;
  const reg = ws && ws.Regions ? ws.Regions : null;
  return reg && typeof reg.create === 'function' ? reg : null;
}

function computeSnappedAudioRegionTrim(timeline, clipId, rawStart, rawEnd, options = {}) {
  if (!timeline || !Array.isArray(timeline.clips)) return null;
  const clip = timeline.clips.find(c => c.id === clipId);
  if (!clip) return null;
  const playhead = Number.isFinite(options.playhead) ? options.playhead : null;
  const snappedStart = snapTime(timeline, rawStart, { excludeClipId: clipId, playhead });
  const snappedEnd = snapTime(timeline, rawEnd, { excludeClipId: clipId, playhead });
  const start = snappedStart.time;
  const end = Math.max(start + 0.1, snappedEnd.time);
  return {
    clipId,
    start,
    end,
    duration: Number((end - start).toFixed(3)),
    startSnapped: snappedStart.snapped,
    endSnapped: snappedEnd.snapped,
    startTarget: snappedStart.target,
    endTarget: snappedEnd.target,
  };
}

function commitAudioRegionTrim(clipId, rawStart, rawEnd, playhead = null) {
  if (!hasEditableTimeline(board) || sourceSnapshot) return false;
  const clip = board.timeline.clips.find(c => c.id === clipId);
  if (!clip) return false;
  const range = computeSnappedAudioRegionTrim(board.timeline, clipId, rawStart, rawEnd, { playhead });
  if (!range) return false;
  let ok = false;
  const leftChanged = Math.abs(range.start - clip.start) > 1e-3;
  if (leftChanged) {
    const leftRes = editTimeline(
      board.timeline,
      { type: 'trimClip', clipId, edge: 'left', newStart: range.start, playhead },
      board.shots,
    );
    if (leftRes.ok) {
      pushTlHistory(board);
      board = { ...board, timeline: leftRes.timeline };
      ok = true;
    }
  }
  const latestClip = board.timeline.clips.find(c => c.id === clipId);
  if (latestClip) {
    const nextIn = Number.isFinite(Number(latestClip.inPoint)) ? latestClip.inPoint : (Number(latestClip.sourceOffset) || 0);
    const nextOut = Number((nextIn + Math.max(0.1, range.end - latestClip.start)).toFixed(3));
    const rightRes = editTimeline(
      board.timeline,
      {
        type: 'trimClip',
        clipId,
        edge: 'right',
        newEnd: range.end,
        ...(latestClip.inPoint !== undefined ? { inPoint: nextIn } : {}),
        ...(latestClip.outPoint !== undefined ? { outPoint: nextOut } : {}),
        playhead,
      },
      board.shots,
    );
    if (rightRes.ok) {
      if (!ok) pushTlHistory(board);
      board = { ...board, timeline: rightRes.timeline };
      ok = true;
    }
  }
  if (ok) {
    dirty();
    renderMultiTimeline();
    transport.refresh();
    tlMsg(`已按波形裁剪音频：${range.start}s – ${range.end}s`);
  }
  return ok;
}

function destroyAudioWaveform() {
  if (audioWaveState.ws) {
    try { audioWaveState.ws.destroy(); } catch {}
  }
  audioWaveState.ws = null;
  audioWaveState.regions = null;
  audioWaveState.url = '';
  audioWaveState.clipId = '';
}

function ensureAudioWaveformHost() {
  let host = $('tl-audio-waveform');
  if (host) return host;
  const parent = $('tl-multi-view');
  if (!parent) return null;
  host = document.createElement('div');
  host.id = 'tl-audio-waveform';
  host.className = 'tl-audio-waveform';
  host.setAttribute('aria-label', '音频波形与剪辑区');
  parent.append(host);
  return host;
}

function renderAudioWaveformForClip(clip) {
  const host = ensureAudioWaveformHost();
  if (!host) return { engine: 'fallback', reason: 'no-host' };
  const WS = getWaveSurferCtor();
  const Regions = getWaveSurferRegionsPlugin();
  const url = clip?.assetRef ? tlResolveUrl('audio', clip.assetRef) : '';
  if (!WS || !url) {
    destroyAudioWaveform();
    host.hidden = true;
    return { engine: 'fallback', reason: !WS ? 'missing-wavesurfer' : 'missing-url' };
  }
  host.hidden = false;
  if (audioWaveState.ws && audioWaveState.url === url && audioWaveState.clipId === clip.id) {
    return { engine: 'wavesurfer', reused: true };
  }
  destroyAudioWaveform();
  try {
    const plugins = [];
    let regions = null;
    if (Regions) {
      regions = Regions.create();
      plugins.push(regions);
    }
    const ws = WS.create({
      container: host,
      url,
      height: 56,
      waveColor: '#7397b9',
      progressColor: '#9bf1ca',
      cursorColor: '#ffca77',
      interact: true,
      plugins,
    });
    audioWaveState.ws = ws;
    audioWaveState.regions = regions;
    audioWaveState.url = url;
    audioWaveState.clipId = clip.id;
    ws.on?.('error', () => {
      destroyAudioWaveform();
      host.hidden = true;
    });
    if (regions && typeof regions.addRegion === 'function') {
      const addInitial = () => {
        if (typeof regions.clearRegions === 'function') regions.clearRegions();
        const region = regions.addRegion({
          id: `audio-trim:${clip.id}`,
          start: clip.start,
          end: Number((clip.start + clip.duration).toFixed(3)),
          color: 'rgba(155, 241, 202, 0.22)',
          drag: !clip.locked,
          resize: !clip.locked,
        });
        if (typeof regions.on === 'function') {
          regions.on('region-updated', (r) => {
            if (!r || r.id !== `audio-trim:${clip.id}`) return;
            const playhead = typeof transport?.time === 'function' ? transport.time() : null;
            commitAudioRegionTrim(clip.id, r.start, r.end, playhead);
          });
        }
        return region;
      };
      if (typeof ws.on === 'function') ws.on('ready', addInitial);
      else addInitial();
    }
    return { engine: 'wavesurfer', reused: false };
  } catch {
    destroyAudioWaveform();
    host.hidden = true;
    return { engine: 'fallback', reason: 'init-error' };
  }
}

function syncAudioWaveformFromSelection() {
  if (!hasEditableTimeline(board)) {
    destroyAudioWaveform();
    const host = $('tl-audio-waveform');
    if (host) host.hidden = true;
    return { engine: 'fallback', reason: 'no-timeline' };
  }
  const clip = tlCurrentClip();
  const trk = clip ? board.timeline.tracks.find(t => t.id === clip.trackId) : null;
  if (!clip || trk?.kind !== 'audio') {
    destroyAudioWaveform();
    const host = $('tl-audio-waveform');
    if (host) host.hidden = true;
    return { engine: 'fallback', reason: 'not-audio' };
  }
  return renderAudioWaveformForClip(clip);
}

$('tl-clip-inspector')?.addEventListener('click', () => syncAudioWaveformFromSelection());
$('tl-mode-multi')?.addEventListener('click', () => syncAudioWaveformFromSelection());
$('tl-lanes')?.addEventListener('click', () => syncAudioWaveformFromSelection());

// R14 Phase 2: Export .p1pack with optional WebVTT subtitles and audio track bytes.
let lastAudioSubPackUrl = '';
function bytesToBase64Browser(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function fetchAudioBytesForClip(clip) {
  const ref = clip.assetId || '';
  const url = clip.url || (ref ? tlResolveUrl('audio', ref) : '');
  if (!url) return null;
  const resp = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`音频读取失败：${url} (HTTP ${resp.status})`);
  const buf = new Uint8Array(await resp.arrayBuffer());
  const rawName = url.split('?')[0].split('/').pop() || `${clip.id || 'track'}.wav`;
  return { name: sanitizeAudioEntryName(rawName), dataBase64: bytesToBase64Browser(buf) };
}

function setAudioSubPackResult(message, isError = false, downloadUrl = '', filename = '') {
  const el = $('audio-sub-pack-result');
  if (!el) return;
  el.hidden = false;
  el.dataset.error = isError ? '1' : '0';
  el.replaceChildren(node('span', message));
  if (downloadUrl && filename) {
    const a = node('a', `下载 ${filename}`);
    a.href = downloadUrl;
    a.download = filename;
    a.style.marginLeft = '8px';
    el.append(a);
  }
}

async function exportAudioSubtitlePack() {
  const btn = $('export-audio-sub-pack');
  const hasTl = hasEditableTimeline(board);
  const totalSec = hasTl ? effectiveTimelineDuration(board.timeline) : sampleBoard(board, 0).duration;
  if (totalSec <= 0) {
    const msg = '当前尚无镜头或时间轴片段：请先点击「填入示例」并「生成镜头卡」，再导出含字幕与音轨的包。';
    notice(msg);
    setAudioSubPackResult(msg, true);
    const ex = $('example');
    if (ex) { ex.focus(); ex.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    return;
  }
  const prevLabel = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '导出中…'; }
  try {
    const source = hasTl ? board.timeline : board;
    const plan = buildAudioPlan(source, { offsetByTitleCard: false });
    const audioFiles = [];
    const seenUrls = new Set();
    for (const c of plan.clips) {
      const url = c.url || (c.assetId ? tlResolveUrl('audio', c.assetId) : '');
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      const fetched = await fetchAudioBytesForClip(c);
      if (fetched) audioFiles.push(fetched);
    }
    const optionalEntries = buildOptionalMediaPackEntries({ vttText: plan.vttText, audioFiles })
      .map((e) => (e.dataBase64 ? { path: e.path, dataBase64: e.dataBase64 } : { path: e.path, content: e.content }));
    const title = (workTitle || (demo ? 'awei-demo' : 'director-work')).trim();
    const payload = {
      name: title.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'director-work',
      title,
      work: {
        title,
        mode: hasTl ? 'timeline' : 'shots',
        totalDurationMs: plan.totalDurationMs,
        durationSec: Math.round(plan.totalDurationMs) / 1000,
        audioClips: plan.clips,
        hasSubtitles: Boolean(plan.vttText && plan.vttText.includes('-->')),
        audioEntryCount: audioFiles.length,
      },
      assets: optionalEntries,
    };
    const resp = await fetch('/api/ops/public-pack/export-zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) {
      const errJson = await resp.json().catch(() => null);
      throw new Error(errJson?.error || errJson?.code || `导出失败 (HTTP ${resp.status})`);
    }
    const blob = await resp.blob();
    if (lastAudioSubPackUrl) URL.revokeObjectURL(lastAudioSubPackUrl);
    lastAudioSubPackUrl = URL.createObjectURL(blob);
    const filename = `${payload.name}.p1pack`;
    const a = node('a', '');
    a.href = lastAudioSubPackUrl;
    a.download = filename;
    a.click();
    const msg = `已导出含字幕与音轨的包：${filename}（时长 ${plan.totalDurationMs} ms · 音轨 ${audioFiles.length} 段 · 字幕 ${plan.vttText.includes('-->') ? '已包含' : '空'}）。`;
    notice(msg);
    setAudioSubPackResult(msg, false, lastAudioSubPackUrl, filename);
  } catch (err) {
    const msg = `导出失败：${err?.message || String(err)}`;
    notice(msg);
    setAudioSubPackResult(msg, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = prevLabel || '导出含字幕与音轨的包'; }
  }
}

$('export-audio-sub-pack')?.addEventListener('click', () => exportAudioSubtitlePack());
if (typeof window !== 'undefined') {
  window.__P1_AUDIO_EXPORT__ = Object.freeze({
    getPlan: () => buildAudioPlan(hasEditableTimeline(board) ? board.timeline : board, { offsetByTitleCard: false }),
    getBoard: () => board,
    effectiveDurationMs: () => Math.round(
      (hasEditableTimeline(board) ? effectiveTimelineDuration(board.timeline) : sampleBoard(board, 0).duration) * 1000,
    ),
    commitAudioTrim: (clipId, start, end) => commitAudioRegionTrim(clipId, start, end),
    setAudioClipFade: (clipId, fadeIn, fadeOut) => {
      if (!hasEditableTimeline(board)) return false;
      const res = editTimeline(
        board.timeline,
        { type: 'patchClip', clipId, patch: { fadeIn, fadeOut } },
        board.shots,
      );
      if (!res.ok) return false;
      board = { ...board, timeline: res.timeline };
      dirty();
      renderMultiTimeline();
      return true;
    },
    bindAudioClipUrlForTest: (clipId, assetId, name, url) => {
      if (!hasEditableTimeline(board)) return false;
      assets.sound.set(assetId, { name, url });
      const res = editTimeline(
        board.timeline,
        { type: 'patchClip', clipId, patch: { assetRef: assetId } },
        board.shots,
      );
      if (!res.ok) return false;
      board = { ...board, timeline: res.timeline };
      renderMultiTimeline();
      return true;
    },
  });
}

// R6-Batch1 T5: Pointer drag and edge-trim for multi-track timeline clips.
// Reuses existing editTimeline op shapes, applyTlOp commit path, and save flow.
const TL_DRAG_EDGE_PX = 8;
const TL_DRAG_THRESHOLD_PX = 3;
let tlPointerDrag = null;
let tlSuppressClickClipId = '';

function buildTlPointerDragOp(state, deltaPx, pxPerSec, playhead) {
  if (!state || !Number.isFinite(deltaPx) || !Number.isFinite(pxPerSec) || pxPerSec <= 0) return null;
  const deltaSec = Number((deltaPx / pxPerSec).toFixed(3));
  if (state.mode === 'move') {
    const start = Math.max(0, Number((state.origStart + deltaSec).toFixed(3)));
    return { type: 'moveClip', clipId: state.clipId, start, playhead };
  }
  if (state.mode === 'trim-left') {
    return { type: 'trimClip', clipId: state.clipId, edge: 'left', delta: deltaSec, playhead };
  }
  if (state.mode === 'trim-right') {
    return { type: 'trimClip', clipId: state.clipId, edge: 'right', delta: deltaSec, playhead };
  }
  return null;
}

function triggerExistingDirectorSave() {
  if (demo || sourceSnapshot) return false;
  const saveBtn = $('save');
  if (!saveBtn || saveBtn.hidden || saveBtn.disabled) return false;
  if (typeof saveBtn.onclick === 'function') {
    saveBtn.onclick();
    return true;
  }
  if (typeof saveBtn.click === 'function') {
    saveBtn.click();
    return true;
  }
  return false;
}

function detectTlClipDragMode(btn, clientX) {
  const rect = typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
  if (!rect || !Number.isFinite(clientX)) return 'move';
  const offsetX = clientX - rect.left;
  const width = Number(rect.width) || 0;
  const edge = Math.min(TL_DRAG_EDGE_PX, Math.max(4, width * 0.25));
  if (offsetX <= edge) return 'trim-left';
  if (offsetX >= width - edge) return 'trim-right';
  return 'move';
}

function syncTlLanesSubject() {
  const lanes = $('tl-lanes');
  if (!lanes) return;
  const subId = workId ? String(workId) : '';
  lanes.setAttribute('data-subject-id', subId);
}

function bindMultiTimelinePointerDrag() {
  const lanes = $('tl-lanes');
  if (!lanes || lanes.dataset?.dragBound === '1') return;
  if (lanes.dataset) lanes.dataset.dragBound = '1';

  lanes.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    const btn = e.target?.closest?.('.tl-clip[data-clip-id]');
    if (!btn || !hasEditableTimeline(board) || sourceSnapshot) return;
    const clipId = btn.dataset.clipId;
    const clip = board.timeline.clips.find(c => c.id === clipId);
    if (!clip) return;
    const trk = board.timeline.tracks.find(t => t.id === clip.trackId);
    if (clip.locked || trk?.locked) {
      tlMsg(trk?.locked ? '所属轨道已锁定，请先解锁轨道' : '片段已锁定，请先解锁片段');
      return;
    }
    const mode = detectTlClipDragMode(btn, e.clientX);
    tlPointerDrag = {
      pointerId: e.pointerId,
      clipId,
      btn,
      mode,
      startX: e.clientX,
      lastX: e.clientX,
      origStart: clip.start,
      origDuration: clip.duration,
      origLeftPx: parseFloat(btn.style?.left) || clip.start * tlCurrentPxPerSec,
      origWidthPx: parseFloat(btn.style?.width) || Math.max(22, clip.duration * tlCurrentPxPerSec),
      moved: false,
    };
    if (typeof btn.setPointerCapture === 'function' && e.pointerId !== undefined) {
      try { btn.setPointerCapture(e.pointerId); } catch {}
    }
  });

  lanes.addEventListener('pointermove', e => {
    const state = tlPointerDrag;
    if (!state || e.pointerId !== state.pointerId) return;
    const deltaPx = e.clientX - state.startX;
    state.lastX = e.clientX;
    if (!state.moved && Math.abs(deltaPx) < TL_DRAG_THRESHOLD_PX) return;
    state.moved = true;
    const minW = 22;
    if (state.mode === 'move') {
      const nextLeft = Math.max(0, state.origLeftPx + deltaPx);
      state.btn.style.left = `${nextLeft}px`;
    } else if (state.mode === 'trim-left') {
      const clampedDelta = Math.min(state.origWidthPx - minW, deltaPx);
      const nextLeft = Math.max(0, state.origLeftPx + clampedDelta);
      const actualDelta = nextLeft - state.origLeftPx;
      state.btn.style.left = `${nextLeft}px`;
      state.btn.style.width = `${Math.max(minW, state.origWidthPx - actualDelta)}px`;
    } else if (state.mode === 'trim-right') {
      state.btn.style.width = `${Math.max(minW, state.origWidthPx + deltaPx)}px`;
    }
  });

  const finishDrag = e => {
    const state = tlPointerDrag;
    if (!state || e.pointerId !== state.pointerId) return;
    tlPointerDrag = null;
    if (typeof state.btn.releasePointerCapture === 'function' && e.pointerId !== undefined) {
      try { state.btn.releasePointerCapture(e.pointerId); } catch {}
    }
    if (!state.moved) return;
    tlSuppressClickClipId = state.clipId;
    const deltaPx = state.lastX - state.startX;
    const playhead = typeof transport?.time === 'function' ? transport.time() : 0;
    const op = buildTlPointerDragOp(state, deltaPx, tlCurrentPxPerSec, playhead);
    const label = state.mode === 'move' ? '已拖动' : (state.mode === 'trim-left' ? '已左裁边' : '已右裁边');
    const committed = op ? applyTlOp(op, label) : false;
    if (committed) {
      triggerExistingDirectorSave();
    } else {
      renderMultiTimeline();
    }
  };

  lanes.addEventListener('pointerup', finishDrag);
  lanes.addEventListener('pointercancel', finishDrag);
  lanes.addEventListener('click', e => {
    if (!tlSuppressClickClipId) return;
    const btn = e.target?.closest?.('.tl-clip[data-clip-id]');
    if (btn && btn.dataset.clipId === tlSuppressClickClipId) {
      e.preventDefault();
      e.stopPropagation();
    }
    tlSuppressClickClipId = '';
  }, true);
}

bindMultiTimelinePointerDrag();
wireInspectorEntries(document);
