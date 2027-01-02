/**
 * 约定：输入和返回值按只读 JSON 使用，可共享未修改的镜头。时间单位秒。
 * makeBoard('安（挥手）：你好！[wait]\n风起。', {style:'film', sceneId:'pier', actorId:'a'})
 * 每行可写 说话人（动作）：正文。说话人是显示名，不会把名字猜成资产 ID。
 * editBoard(board, {type:'patch', id, patch:{sound:'bell', environment:'rain', wait:true}})
 * 声音和环境只存引用。move {id,to} 使用零基目标位置，lock {id,locked}，reflow {style}。
 * template {template:{style?,patch?}} 对未锁镜头批量套用演出字段。失败返回原 board 和 code。
 * sampleBoard 的 duration 为全片时长。waiting 时暂停时钟，resume {id} 后从返回的 seconds 继续。
 * replay 清空已通过的等待点。编辑作品也重置播放，单纯锁定不重置。
 * settleTurn 的 settings、run 和返回的 board 分别保存。仅提交成功的新 run 后发布一次演出。
 */
export const DIRECTOR_TRANSITIONS = Object.freeze(['fade', 'cut', 'page', 'wipe']);
export const DIRECTOR_MOTIONS = Object.freeze(['none', 'ken_burns', 'zoom_out', 'drift']);
export const DIRECTOR_SUBTITLE_MODES = Object.freeze(['fade', 'instant']);

export function normalizeTransition(value, fallback = 'fade') {
  return typeof value === 'string' && DIRECTOR_TRANSITIONS.includes(value) ? value : fallback;
}
export function normalizeMotion(value, fallback = 'none') {
  return typeof value === 'string' && DIRECTOR_MOTIONS.includes(value) ? value : fallback;
}
export function normalizeSubtitleMode(value, fallback = 'fade') {
  return typeof value === 'string' && DIRECTOR_SUBTITLE_MODES.includes(value) ? value : fallback;
}

const presets = {
  vn: { cameras: ['portrait'], transition: 'fade', rate: 5 },
  film: { cameras: ['wide', 'medium', 'close'], transition: 'cut', rate: 7 },
  comic: { cameras: ['panel', 'detail'], transition: 'page', rate: 4 },
};

function styleName(value) {
  if (typeof value !== 'string') return null;
  if (Object.hasOwn(presets, value)) return value;
  if (['visual-novel', 'visualNovel', '视觉小说'].includes(value)) return 'vn';
  if (['cinema', 'movie', '电影'].includes(value)) return 'film';
  if (['manga', '漫画'].includes(value)) return 'comic';
  return null;
}

function stage(shot, index, style) {
  const { cameras, transition, rate } = presets[style];
  const duration = Math.max(2, Math.ceil([...shot.text].length / rate) + 1);
  return { ...shot, duration, camera: cameras[index % cameras.length], transition };
}

function emotion(text) {
  if (/笑|开心|高兴/.test(text)) return 'smile';
  if (/泪|哭|难过/.test(text)) return 'sad';
  if (/怒|生气/.test(text)) return 'angry';
  return /[?？]/.test(text) ? 'curious' : 'neutral';
}

const label = /^(?!\d{1,2}[:：]\d{2})([^:：()（）！？。!?]{1,32}?)(?:[（(]([^）)]+)[）)])?\s*[:：](?!\/\/)\s*(?=\S)/u;
const boundary = /((?:[。！？!?]+[”’」』】）"]*|\.+(?=\s|$|\[))(?:\s*\[(?:wait|等待)\])?)/gu;
const waitTag = /\s*\[(?:wait|等待)\]$/u;
const string = value => typeof value === 'string';
const nonempty = value => string(value) && Boolean(value.trim());
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Build a fresh playback manifest, keeping editable fields and asset identifiers out of the film.
export function playbackManifest(board,resolve,options={}){
  const allowTimeline = Boolean(options?.allowTimeline);
  if (hasEditableTimeline(board) && allowTimeline) {
    return timelinePlaybackManifest(board, resolve);
  }
  if (hasEditableTimeline(board) && !allowTimeline) {
    const err = new Error('TIMELINE_EXPORT_UNSUPPORTED');
    err.code = 'TIMELINE_EXPORT_UNSUPPORTED';
    throw err;
  }
  const index=new Map();
  let end=0;
  const shots=board.shots.map((s,id)=>{
    const media=resolve(s);
    const refs=['sceneId','actorId','sound'].map((key,i)=>{
      const url=media[i];
      if(!url && s[key])throw Error('missing');
      if(!url)return -1;
      if(!index.has(url))index.set(url,index.size);
      return index.get(url);
    });
    end+=s.duration;
    return {
      id, end, refs, sound: refs[2], duration: s.duration, wait: !!s.wait,
      speaker: s.speaker, caption: s.caption ?? s.text, camera: s.camera,
      transition: normalizeTransition(s.transition, presets[styleName(board.style) ?? 'vn'].transition),
      motion: normalizeMotion(s.motion, 'none'),
      subtitleMode: normalizeSubtitleMode(s.subtitleMode, 'fade'),
    };
  });
  return {work:{shots,style:board.style,resumed:[]},urls:[...index.keys()]};
}

export function makeBoard(text, { style, sceneId = '', actorId = '' } = {}) {
  style = styleName(style) ?? 'vn';
  const shots = [];
  for (const line of (string(text) ? text : '').split(/\r\n?|\n/)) {
    const source = line.trim();
    const [, speaker = '', action = ''] = source.match(label) ?? [];
    const body = source.replace(label, '').replace(boundary, '$1\n');
    for (const part of body.split(/\r?\n/)) {
      const wait = waitTag.test(part.trim());
      const content = part.trim().replace(waitTag, '').trim();
      if (!content && !wait) continue;
      const shot = {
        id: `shot-${shots.length + 1}`, text: content, caption: content, speaker: speaker.trim(),
        actorId: string(actorId) ? actorId : '', sceneId: string(sceneId) ? sceneId : '',
        action: action || (speaker ? 'speak' : 'idle'), expression: emotion(action + content),
        environment: '', sound: '', wait, locked: false, motion: 'none', subtitleMode: 'fade',
      };
      shots.push(stage(shot, shots.length, style));
    }
  }
  return { style, shots, resumed: [] };
}

const validDuration = value => Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER;

export function sampleBoard(board, seconds) {
  const shots = validBoard(board) ? board.shots : [];
  const duration = shots.reduce((total, shot) => total + shot.duration, 0);
  const time = Math.min(duration, Number.isFinite(seconds) ? Math.max(0, seconds) : 0);
  const resumed = new Set(shots.length ? board.resumed : []);
  let start = 0;
  for (const [index, shot] of shots.entries()) {
    const end = start + shot.duration;
    const waiting = time >= end && shot.wait && !resumed.has(shot.id);
    if (time < end || waiting || index === shots.length - 1) {
      const progress = time >= end ? 1 : (time - start) / shot.duration;
      return { shot, index, progress, duration, seconds: Math.min(time, end), waiting, done: !waiting && time >= duration };
    }
    start = end;
  }
  return { shot: null, index: -1, progress: 0, duration: 0, seconds: 0, waiting: false, done: true };
}

const validTransition = value => typeof value === 'string' && DIRECTOR_TRANSITIONS.includes(value);
const validMotion = value => typeof value === 'string' && DIRECTOR_MOTIONS.includes(value);
const validSubtitleMode = value => typeof value === 'string' && DIRECTOR_SUBTITLE_MODES.includes(value);
const presentation = {
  duration: validDuration, camera: nonempty, transition: validTransition, motion: validMotion,
  subtitleMode: validSubtitleMode, expression: nonempty,
  environment: string, sound: string, action: nonempty, wait: value => typeof value === 'boolean',
};
const fields = { ...presentation, text: nonempty, caption: string, speaker: string, sceneId: string, actorId: string };

function validPatch(patch, schema) {
  return record(patch) && Object.keys(patch).length > 0 &&
    Object.entries(patch).every(([key, value]) => Object.hasOwn(schema, key) && schema[key](value));
}

// Legacy boards follow the cut. Explicit story links survive edits to the cut by shot ID.
export function storyLinks(board){
  return board.storyLinks ?? board.shots.slice(1).map(({id},i)=>({from:board.shots[i].id,to:id}));
}
export function unreachableShots(board){
  const next=new Map(board.shots.map(s=>[s.id,[]]));
  for(const {from,to} of storyLinks(board))next.get(from)?.push(to);
  const seen=new Set(),stack=board.shots.length?[board.shots[0].id]:[];
  while(stack.length){
    const id=stack.pop();
    if(seen.has(id))continue;
    seen.add(id);
    for(const to of next.get(id)||[])stack.push(to);
  }
  return board.shots.filter(s=>!seen.has(s.id)).map(s=>s.id);
}
function validBoard(board) {
  if (!record(board) || !Array.isArray(board.shots) || !styleName(board.style)) return false;
  const ids = new Set();
  let end = 0;
  for (const shot of board.shots) {
    if (!nonempty(shot?.id) || ids.has(shot.id) || !validDuration(shot.duration) || !string(shot.text)) return false;
    if (end + shot.duration <= end || end + shot.duration > Number.MAX_SAFE_INTEGER) return false;
    end += shot.duration;
    ids.add(shot.id);
  }
  if(board.storyLinks!==undefined){
    if(!Array.isArray(board.storyLinks)||board.storyLinks.length>10000)return false;
    const seen=new Set();
    for(const edge of board.storyLinks){
      if(!ids.has(edge?.from)||!ids.has(edge.to)||edge.from===edge.to)return false;
      const key=JSON.stringify([edge.from,edge.to]);
      if(seen.has(key))return false;
      seen.add(key);
    }
  }
  if (board.timeline !== undefined && !validTimeline(board.timeline, board.shots)) return false;
  return board.resumed === undefined || (Array.isArray(board.resumed) && board.resumed.every(id => ids.has(id)));
}

/* ============================================================================
 * Versioned optional multitrack timeline (schema: p1.director.timeline.v1)
 * Modeled after OpenTimelineIO Timeline/Stack/Track/Clip/TimeRange semantics
 * (explicit start, sourceOffset, duration) and Kdenlive lock/snap/trim rules.
 * Pure, deterministic, JSON-only. Never mutates world time or legacy shots.
 * ========================================================================== */

export const DIRECTOR_TIMELINE_SCHEMA = 'p1.director.timeline.v1';
export const DIRECTOR_TRACK_KINDS = Object.freeze(['background', 'portrait', 'subtitle', 'audio']);
export const DIRECTOR_DEFAULT_TRACKS = Object.freeze([
  { id: 'trk-bg', kind: 'background', label: '背景轨', order: 0, locked: false },
  { id: 'trk-actor', kind: 'portrait', label: '立绘轨', order: 1, locked: false },
  { id: 'trk-sub', kind: 'subtitle', label: '字幕轨', order: 2, locked: false },
  { id: 'trk-audio', kind: 'audio', label: '配乐轨', order: 3, locked: false },
]);
const TL_MIN_DURATION = 0.1;
const TL_MAX_TIME = 86400; // 24h ceiling prevents precision/memory bombs
const TL_MAX_TRACKS = 32;
const TL_MAX_CLIPS = 2000;
const TL_EPS = 1e-6;
const TL_ROUND = v => Math.round(Number(v) * 1000) / 1000;
const TL_FINITE = v => typeof v === 'number' && Number.isFinite(v);
const TL_ID_OK = v => nonempty(v) && v.length <= 128;

export function hasEditableTimeline(board) {
  return Boolean(record(board) && board.timeline && record(board.timeline) && board.timeline.schema === DIRECTOR_TIMELINE_SCHEMA);
}

export function validateTimeline(timeline, shots = []) {
  if (!record(timeline)) return { ok: false, code: 'INVALID_TIMELINE', reason: '时间轴必须是对象' };
  if (timeline.schema !== DIRECTOR_TIMELINE_SCHEMA) return { ok: false, code: 'UNSUPPORTED_TIMELINE_SCHEMA', reason: '不支持的时间轴版本' };
  if (!Array.isArray(timeline.tracks) || !timeline.tracks.length || timeline.tracks.length > TL_MAX_TRACKS) {
    return { ok: false, code: 'INVALID_TRACKS', reason: '轨道数量非法' };
  }
  const trackIds = new Set();
  const trackKindById = new Map();
  for (const trk of timeline.tracks) {
    if (!record(trk) || !TL_ID_OK(trk.id) || trackIds.has(trk.id)) {
      return { ok: false, code: 'INVALID_TRACK_ID', reason: '轨道 ID 缺失或重复' };
    }
    if (!DIRECTOR_TRACK_KINDS.includes(trk.kind)) {
      return { ok: false, code: 'INVALID_TRACK_KIND', reason: '不支持的轨道类型' };
    }
    if (typeof trk.label !== 'string' || !trk.label.trim() || trk.label.length > 64) {
      return { ok: false, code: 'INVALID_TRACK_LABEL', reason: '轨道名称非法' };
    }
    if (!Number.isInteger(trk.order) || trk.order < 0 || trk.order > 999) {
      return { ok: false, code: 'INVALID_TRACK_ORDER', reason: '轨道排序非法' };
    }
    if (typeof trk.locked !== 'boolean') {
      return { ok: false, code: 'INVALID_TRACK_LOCK', reason: '轨道锁定字段必须为布尔值' };
    }
    trackIds.add(trk.id);
    trackKindById.set(trk.id, trk.kind);
  }
  if (!Array.isArray(timeline.clips) || timeline.clips.length > TL_MAX_CLIPS) {
    return { ok: false, code: 'INVALID_CLIPS', reason: '片段数量非法' };
  }
  const shotIds = new Set((Array.isArray(shots) ? shots : []).map(s => s?.id).filter(nonempty));
  const clipIds = new Set();
  for (const clip of timeline.clips) {
    if (!record(clip) || !TL_ID_OK(clip.id) || clipIds.has(clip.id)) {
      return { ok: false, code: 'INVALID_CLIP_ID', reason: '片段 ID 缺失或重复' };
    }
    if (!trackIds.has(clip.trackId)) {
      return { ok: false, code: 'UNKNOWN_TRACK', reason: '片段指向不存在的轨道' };
    }
    if (clip.shotId !== null && clip.shotId !== undefined) {
      if (!TL_ID_OK(clip.shotId)) return { ok: false, code: 'INVALID_SHOT_REF', reason: '镜头引用非法' };
      if (shotIds.size && !shotIds.has(clip.shotId)) {
        // Allow detached clip refs? No, reject dangling shotId if shots list is explicitly checked and non-empty
        return { ok: false, code: 'UNKNOWN_SHOT_REF', reason: `片段引用了不存在的镜头 ${clip.shotId}` };
      }
    }
    if (!TL_FINITE(clip.start) || clip.start < 0 || clip.start > TL_MAX_TIME) {
      return { ok: false, code: 'INVALID_CLIP_START', reason: '片段起点超出范围' };
    }
    if (!TL_FINITE(clip.duration) || clip.duration < TL_MIN_DURATION || clip.duration > TL_MAX_TIME) {
      return { ok: false, code: 'INVALID_CLIP_DURATION', reason: '片段时长超出范围' };
    }
    if (!TL_FINITE(clip.sourceOffset) || clip.sourceOffset < 0 || clip.sourceOffset > TL_MAX_TIME) {
      return { ok: false, code: 'INVALID_SOURCE_OFFSET', reason: '素材入点偏移超出范围' };
    }
    if (clip.start + clip.duration > TL_MAX_TIME) {
      return { ok: false, code: 'CLIP_END_OVERFLOW', reason: '片段结束时间超出上限' };
    }
    if (typeof clip.locked !== 'boolean') {
      return { ok: false, code: 'INVALID_CLIP_LOCK', reason: '片段锁定字段必须为布尔值' };
    }
    if (clip.label !== undefined && (typeof clip.label !== 'string' || clip.label.length > 120)) {
      return { ok: false, code: 'INVALID_CLIP_LABEL', reason: '片段标题非法' };
    }
    if (clip.assetRef !== undefined && (typeof clip.assetRef !== 'string' || clip.assetRef.length > 512)) {
      return { ok: false, code: 'INVALID_ASSET_REF', reason: '素材引用非法' };
    }
    if (clip.speaker !== undefined && (typeof clip.speaker !== 'string' || clip.speaker.length > 120)) {
      return { ok: false, code: 'INVALID_SPEAKER', reason: '说话人非法' };
    }
    if (clip.text !== undefined && (typeof clip.text !== 'string' || clip.text.length > 5000)) {
      return { ok: false, code: 'INVALID_CLIP_TEXT', reason: '字幕文本非法' };
    }
    if (clip.camera !== undefined && (typeof clip.camera !== 'string' || clip.camera.length > 64)) {
      return { ok: false, code: 'INVALID_CAMERA', reason: '景别非法' };
    }
    if (clip.transition !== undefined && !validTransition(clip.transition)) {
      return { ok: false, code: 'INVALID_TRANSITION', reason: '转场方式非法' };
    }
    if (clip.motion !== undefined && !validMotion(clip.motion)) {
      return { ok: false, code: 'INVALID_MOTION', reason: '画面运动非法' };
    }
    if (clip.subtitleMode !== undefined && !validSubtitleMode(clip.subtitleMode)) {
      return { ok: false, code: 'INVALID_SUBTITLE_MODE', reason: '字幕入场方式非法' };
    }
    if (clip.fadeIn !== undefined && (!TL_FINITE(clip.fadeIn) || clip.fadeIn < 0 || clip.fadeIn > TL_MAX_TIME)) {
      return { ok: false, code: 'INVALID_FADE_IN', reason: '淡入时长超出范围' };
    }
    if (clip.fadeOut !== undefined && (!TL_FINITE(clip.fadeOut) || clip.fadeOut < 0 || clip.fadeOut > TL_MAX_TIME)) {
      return { ok: false, code: 'INVALID_FADE_OUT', reason: '淡出时长超出范围' };
    }
    if (clip.inPoint !== undefined && (!TL_FINITE(clip.inPoint) || clip.inPoint < 0 || clip.inPoint > TL_MAX_TIME)) {
      return { ok: false, code: 'INVALID_IN_POINT', reason: '入点超出范围' };
    }
    if (clip.outPoint !== undefined && (!TL_FINITE(clip.outPoint) || clip.outPoint < 0 || clip.outPoint > TL_MAX_TIME)) {
      return { ok: false, code: 'INVALID_OUT_POINT', reason: '出点超出范围' };
    }
    if (clip.zIndex !== undefined && (!Number.isInteger(clip.zIndex) || clip.zIndex < -1000 || clip.zIndex > 1000)) {
      return { ok: false, code: 'INVALID_ZINDEX', reason: '层级非法' };
    }
    // Check track kind is valid (already ensured above)
    if (!trackKindById.has(clip.trackId)) return { ok: false, code: 'UNKNOWN_TRACK', reason: '未知轨道' };
    clipIds.add(clip.id);
  }
  if (
    timeline.snap !== undefined
    && (
      !record(timeline.snap)
      || (timeline.snap.enabled !== undefined && typeof timeline.snap.enabled !== 'boolean')
      || (timeline.snap.threshold !== undefined
        && (!TL_FINITE(timeline.snap.threshold) || timeline.snap.threshold < 0 || timeline.snap.threshold > 10))
    )
  ) {
    return { ok: false, code: 'INVALID_SNAP', reason: '吸附设置非法' };
  }
  if (timeline.nextSeq !== undefined && (!Number.isSafeInteger(timeline.nextSeq) || timeline.nextSeq < 1)) {
    return { ok: false, code: 'INVALID_SEQ', reason: '序列号非法' };
  }
  return { ok: true, code: 'OK' };
}

function validTimeline(timeline, shots) {
  return validateTimeline(timeline, shots).ok;
}

function defaultTrackForKind(kind) {
  return DIRECTOR_DEFAULT_TRACKS.find(t => t.kind === kind) || DIRECTOR_DEFAULT_TRACKS[0];
}

function allocClipId(timeline) {
  const used = new Set((timeline.clips || []).map(c => c.id));
  let seq = Math.max(1, Number.isSafeInteger(timeline.nextSeq) ? timeline.nextSeq : (used.size + 1));
  while (used.has(`clip-${seq}`)) seq += 1;
  return { id: `clip-${seq}`, nextSeq: seq + 1 };
}

/**
 * Derive an independent multitrack timeline from legacy sequential shots.
 * Preserves existing shots untouched and allocates stable clip IDs.
 */
export function buildTimelineFromShots(board, { snap = { enabled: true, threshold: 0.25 } } = {}) {
  const tracks = DIRECTOR_DEFAULT_TRACKS.map(t => ({ ...t }));
  const clips = [];
  let seq = 1;
  let t = 0;
  const shots = Array.isArray(board?.shots) ? board.shots : [];
  for (const shot of shots) {
    const start = TL_ROUND(t);
    const dur = TL_ROUND(Math.max(TL_MIN_DURATION, Number(shot.duration) || 2));
    const base = { shotId: shot.id, start, sourceOffset: 0, duration: dur, locked: Boolean(shot.locked), zIndex: seq };
    const clipTransition = normalizeTransition(shot.transition, presets[styleName(board?.style) ?? 'vn'].transition);
    const clipMotion = normalizeMotion(shot.motion, 'none');
    const clipSubtitleMode = normalizeSubtitleMode(shot.subtitleMode, 'fade');
    if (shot.sceneId) {
      clips.push({
        ...base, id: `clip-${seq++}`, trackId: 'trk-bg',
        label: `背景 · ${shot.speaker || shot.id}`, assetRef: shot.sceneId, camera: shot.camera || 'medium',
        transition: clipTransition, motion: clipMotion,
      });
    }
    if (shot.actorId) {
      clips.push({
        ...base, id: `clip-${seq++}`, trackId: 'trk-actor',
        label: `立绘 · ${shot.speaker || shot.id}`, assetRef: shot.actorId, camera: shot.camera || 'portrait',
        transition: clipTransition, motion: clipMotion,
      });
    }
    clips.push({
      ...base,
      id: `clip-${seq++}`,
      trackId: 'trk-sub',
      label: `${shot.speaker || '旁白'}：${String(shot.caption ?? shot.text ?? '').slice(0, 16)}`,
      speaker: shot.speaker || '',
      text: shot.caption ?? shot.text ?? '',
      subtitleMode: clipSubtitleMode,
      assetRef: '',
    });
    if (shot.sound) {
      clips.push({ ...base, id: `clip-${seq++}`, trackId: 'trk-audio', label: `配乐 · ${shot.id}`, assetRef: shot.sound });
    }
    t += dur;
  }
  return {
    schema: DIRECTOR_TIMELINE_SCHEMA,
    version: 1,
    tracks,
    clips,
    snap: { enabled: Boolean(snap?.enabled ?? true), threshold: TL_FINITE(snap?.threshold) ? TL_ROUND(snap.threshold) : 0.25 },
    nextSeq: seq,
  };
}

export function timelineDuration(timeline) {
  if (!record(timeline) || !Array.isArray(timeline.clips) || !timeline.clips.length) return 0;
  return TL_ROUND(timeline.clips.reduce((max, c) => Math.max(max, (Number(c.start) || 0) + (Number(c.duration) || 0)), 0));
}

/**
 * Find deterministic snap target time for a clip start or end edge.
 * Candidates: 0, playhead (if provided), and start/end of other clips.
 */
export function snapTime(timeline, candidate, { excludeClipId = null, playhead = null, threshold = null, enabled = null } = {}) {
  const isEnabled = enabled === null ? (timeline?.snap?.enabled !== false) : Boolean(enabled);
  const thr = threshold === null ? (TL_FINITE(timeline?.snap?.threshold) ? timeline.snap.threshold : 0.25) : Number(threshold);
  const raw = TL_ROUND(Math.max(0, Number(candidate) || 0));
  if (!isEnabled || !TL_FINITE(thr) || thr <= 0) return { time: raw, snapped: false, target: null };
  const anchors = [0];
  if (TL_FINITE(playhead) && playhead >= 0) anchors.push(TL_ROUND(playhead));
  for (const c of timeline?.clips || []) {
    if (c.id === excludeClipId) continue;
    anchors.push(TL_ROUND(c.start), TL_ROUND(c.start + c.duration));
  }
  let best = raw;
  let bestDist = thr + TL_EPS;
  let hit = null;
  for (const a of anchors) {
    const d = Math.abs(a - raw);
    if (d <= thr + TL_EPS && (d < bestDist - TL_EPS || (Math.abs(d - bestDist) <= TL_EPS && a < best))) {
      best = a;
      bestDist = d;
      hit = a;
    }
  }
  return { time: TL_ROUND(best), snapped: hit !== null, target: hit };
}

/**
 * Deterministic overlap detection per track.
 * Winner rule: highest zIndex wins; ties broken by later start, then lexicographically greater id.
 */
export function detectTimelineOverlaps(timeline) {
  if (!record(timeline) || !Array.isArray(timeline.clips)) return [];
  const byTrack = new Map();
  for (const c of timeline.clips) {
    if (!byTrack.has(c.trackId)) byTrack.set(c.trackId, []);
    byTrack.get(c.trackId).push(c);
  }
  const overlaps = [];
  for (const trackId of [...byTrack.keys()].sort()) {
    const list = byTrack.get(trackId).slice().sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        const aEnd = a.start + a.duration;
        const bEnd = b.start + b.duration;
        if (b.start >= aEnd - TL_EPS) break;
        const winner = pickOverlapWinner(a, b);
        overlaps.push({
          trackId,
          a: a.id,
          b: b.id,
          start: TL_ROUND(b.start),
          end: TL_ROUND(Math.min(aEnd, bEnd)),
          winner: winner.id,
        });
      }
    }
  }
  return overlaps;
}

function pickOverlapWinner(a, b) {
  const za = Number.isInteger(a.zIndex) ? a.zIndex : 0;
  const zb = Number.isInteger(b.zIndex) ? b.zIndex : 0;
  if (za !== zb) return za > zb ? a : b;
  if (Math.abs(a.start - b.start) > TL_EPS) return a.start > b.start ? a : b;
  return a.id >= b.id ? a : b;
}

function pickTrackWinner(activeClips) {
  if (!activeClips.length) return null;
  return activeClips.reduce((best, cur) => (pickOverlapWinner(best, cur) === cur ? cur : best));
}

/**
 * Pure deterministic playhead sampler for the multitrack timeline.
 * Returns active clips per track plus resolved winner for each layer (background, portrait, subtitle, audio).
 * Never mutates board, timeline, or world time.
 */
export function sampleTimeline(timeline, seconds) {
  const duration = timelineDuration(timeline);
  const t = TL_ROUND(Math.min(duration, Math.max(0, TL_FINITE(seconds) ? seconds : 0)));
  if (!record(timeline) || !Array.isArray(timeline.tracks) || !Array.isArray(timeline.clips)) {
    return { seconds: 0, duration: 0, active: [], layers: { background: null, portrait: null, subtitle: null, audio: null }, overlaps: [] };
  }
  const trackById = new Map(timeline.tracks.map(tr => [tr.id, tr]));
  const activeByKind = { background: [], portrait: [], subtitle: [], audio: [] };
  const active = [];
  for (const clip of timeline.clips) {
    const start = Number(clip.start) || 0;
    const end = start + (Number(clip.duration) || 0);
    const inRange = duration > 0 && t >= start - TL_EPS && (t < end - TL_EPS || (t === duration && end === duration));
    if (!inRange) continue;
    const trk = trackById.get(clip.trackId);
    const localTime = TL_ROUND(Math.max(0, Math.min(clip.duration, t - start)));
    const sourceTime = TL_ROUND((Number(clip.sourceOffset) || 0) + localTime);
    const item = {
      clip, track: trk, kind: trk?.kind || 'subtitle', localTime, sourceTime,
      progress: clip.duration > 0 ? TL_ROUND(localTime / clip.duration) : 0,
    };
    active.push(item);
    if (trk && activeByKind[trk.kind]) activeByKind[trk.kind].push(clip);
  }
  const layers = {};
  const overlapAtPlayhead = {};
  for (const kind of DIRECTOR_TRACK_KINDS) {
    const winner = pickTrackWinner(activeByKind[kind]);
    layers[kind] = winner ? active.find(x => x.clip.id === winner.id) : null;
    if (activeByKind[kind].length > 1) overlapAtPlayhead[kind] = activeByKind[kind].map(c => c.id).sort();
  }
  return {
    seconds: t,
    duration,
    done: t >= duration - TL_EPS,
    active,
    layers,
    overlapAtPlayhead,
    overlaps: detectTimelineOverlaps(timeline),
  };
}

/**
 * Pure timeline editor. All operations return { ok, timeline, code?, ... } without mutating inputs.
 * Enforces clip & track locks deterministically.
 */
export function editTimeline(timeline, op, shots = []) {
  const fail = (code, reason = code) => ({ ok: false, timeline, code, reason });
  const check = validateTimeline(timeline, shots);
  if (!check.ok) return fail(check.code, check.reason);
  if (!record(op) || !nonempty(op.type)) return fail('INVALID_OP', '操作无效');
  const tracks = timeline.tracks.map(t => ({ ...t }));
  const clips = timeline.clips.map(c => ({ ...c }));
  const trackById = id => tracks.find(t => t.id === id);
  const clipIndex = id => clips.findIndex(c => c.id === id);
  const save = (nextTracks = tracks, nextClips = clips, extra = {}) => {
    const next = { ...timeline, tracks: nextTracks, clips: nextClips, ...extra };
    const v = validateTimeline(next, shots);
    return v.ok ? { ok: true, timeline: next } : fail(v.code, v.reason);
  };

  if (op.type === 'setSnap') {
    const nextSnap = {
      enabled: op.enabled !== undefined ? Boolean(op.enabled) : (timeline.snap?.enabled !== false),
      threshold: op.threshold !== undefined ? TL_ROUND(Number(op.threshold)) : (timeline.snap?.threshold ?? 0.25),
    };
    return save(tracks, clips, { snap: nextSnap });
  }

  if (op.type === 'lockTrack') {
    const trk = trackById(op.trackId);
    if (!trk) return fail('UNKNOWN_TRACK', '轨道不存在');
    if (typeof op.locked !== 'boolean') return fail('INVALID_TRACK_LOCK', '锁定状态无效');
    trk.locked = op.locked;
    return save();
  }

  if (op.type === 'addClipFromShot' || op.type === 'addClip') {
    const trk = op.trackId ? trackById(op.trackId) : (op.kind ? tracks.find(t => t.kind === op.kind) : tracks[0]);
    if (!trk) return fail('UNKNOWN_TRACK', '目标轨道不存在');
    if (trk.locked) return fail('TRACK_LOCKED', '目标轨道已锁定');
    const shot = op.shotId ? (Array.isArray(shots) ? shots.find(s => s.id === op.shotId) : null) : null;
    if (op.type === 'addClipFromShot' && !shot) return fail('UNKNOWN_SHOT_REF', '未找到指定镜头');
    const kind = trk.kind;
    const rawStart = op.start !== undefined ? Number(op.start) : timelineDuration(timeline);
    const snapped = op.snap === false
      ? { time: TL_ROUND(Math.max(0, rawStart)) }
      : snapTime(timeline, rawStart, { playhead: op.playhead, enabled: op.snap });
    const start = TL_ROUND(Math.max(0, snapped.time));
    const duration = TL_ROUND(op.duration !== undefined ? Number(op.duration) : (shot?.duration || 2));
    const sourceOffset = TL_ROUND(op.sourceOffset !== undefined ? Number(op.sourceOffset) : 0);
    const maxZ = clips.reduce((m, c) => Math.max(m, Number.isInteger(c.zIndex) ? c.zIndex : 0), 0);
    const { id, nextSeq } = allocClipId(timeline);
    const clip = {
      id: op.id && TL_ID_OK(op.id) && !clips.some(c => c.id === op.id) ? op.id : id,
      trackId: trk.id,
      shotId: shot ? shot.id : (op.shotId ?? null),
      start,
      sourceOffset,
      duration,
      locked: false,
      zIndex: maxZ + 1,
      label: (typeof op.label === 'string' && op.label.trim()) ? op.label.trim().slice(0, 120)
        : (shot ? `${{ background: '背景', portrait: '立绘', subtitle: '字幕', audio: '配乐' }[kind]} · ${shot.speaker || shot.id}` : '新片段'),
      assetRef: op.assetRef !== undefined ? String(op.assetRef) : (
        kind === 'background' ? (shot?.sceneId || '') :
        kind === 'portrait' ? (shot?.actorId || '') :
        kind === 'audio' ? (shot?.sound || '') : ''
      ),
      ...(kind === 'subtitle'
        ? {
          speaker: op.speaker ?? shot?.speaker ?? '',
          text: op.text ?? shot?.caption ?? shot?.text ?? '',
          subtitleMode: normalizeSubtitleMode(op.subtitleMode ?? shot?.subtitleMode, 'fade'),
        }
        : {}),
      ...(kind === 'background' || kind === 'portrait'
        ? {
          camera: op.camera ?? shot?.camera ?? (kind === 'portrait' ? 'portrait' : 'medium'),
          transition: normalizeTransition(op.transition ?? shot?.transition, 'fade'),
          motion: normalizeMotion(op.motion ?? shot?.motion, 'none'),
        }
        : {}),
    };
    clips.push(clip);
    const res = save(tracks, clips, { nextSeq });
    return res.ok ? { ...res, clipId: clip.id, snapped: Boolean(snapped.snapped), snapTarget: snapped.target ?? null } : res;
  }

  const idx = clipIndex(op.clipId);
  if (idx < 0) return fail('UNKNOWN_CLIP', '片段不存在');
  const clip = clips[idx];
  const srcTrack = trackById(clip.trackId);

  if (op.type === 'lockClip') {
    if (typeof op.locked !== 'boolean') return fail('INVALID_CLIP_LOCK', '锁定状态无效');
    clips[idx] = { ...clip, locked: op.locked };
    return save();
  }

  if (srcTrack?.locked) return fail('TRACK_LOCKED', '所属轨道已锁定，请先解锁轨道');
  if (clip.locked) return fail('CLIP_LOCKED', '片段已锁定，请先解锁片段');

  if (op.type === 'removeClip') {
    clips.splice(idx, 1);
    return save();
  }

  if (op.type === 'moveClip') {
    const destTrack = op.trackId ? trackById(op.trackId) : srcTrack;
    if (!destTrack) return fail('UNKNOWN_TRACK', '目标轨道不存在');
    if (destTrack.locked) return fail('TRACK_LOCKED', '目标轨道已锁定');
    if (!TL_FINITE(op.start) || op.start < 0) return fail('INVALID_CLIP_START', '起点必须大于等于 0');
    const snapped = op.snap === false
      ? { time: TL_ROUND(op.start), snapped: false, target: null }
      : snapTime(timeline, op.start, { excludeClipId: clip.id, playhead: op.playhead, enabled: op.snap });
    let finalStart = snapped.time;
    if (!snapped.snapped && op.snap !== false) {
      const endSnap = snapTime(timeline, op.start + clip.duration, { excludeClipId: clip.id, playhead: op.playhead, enabled: op.snap });
      if (endSnap.snapped && endSnap.time - clip.duration >= 0) {
        finalStart = TL_ROUND(endSnap.time - clip.duration);
        snapped.snapped = true;
        snapped.target = endSnap.target;
      }
    }
    const maxZ = clips.reduce((m, c) => Math.max(m, Number.isInteger(c.zIndex) ? c.zIndex : 0), 0);
    clips[idx] = { ...clip, trackId: destTrack.id, start: finalStart, ...(op.bringToFront ? { zIndex: maxZ + 1 } : {}) };
    const res = save();
    return res.ok ? { ...res, clipId: clip.id, start: finalStart, snapped: snapped.snapped, snapTarget: snapped.target } : res;
  }

  if (op.type === 'trimClip') {
    let { start, sourceOffset, duration } = clip;
    let snapped = false;
    let snapTarget = null;
    if (op.edge === 'left') {
      if (!TL_FINITE(op.delta) && !TL_FINITE(op.newStart)) return fail('INVALID_TRIM', '裁剪参数无效');
      let targetStart = TL_FINITE(op.newStart) ? Number(op.newStart) : start + Number(op.delta);
      const snapRes = op.snap === false
        ? { time: TL_ROUND(targetStart), snapped: false, target: null }
        : snapTime(timeline, targetStart, { excludeClipId: clip.id, playhead: op.playhead, enabled: op.snap });
      targetStart = snapRes.time;
      const actualDelta = TL_ROUND(targetStart - start);
      const nextDuration = TL_ROUND(duration - actualDelta);
      const nextOffset = TL_ROUND(sourceOffset + actualDelta);
      if (nextOffset < 0) return fail('NEGATIVE_SOURCE_OFFSET', '素材入点偏移不能小于 0');
      if (targetStart < 0) return fail('INVALID_CLIP_START', '起点不能小于 0');
      if (nextDuration < TL_MIN_DURATION) return fail('INVALID_CLIP_DURATION', '裁剪后时长过短');
      start = TL_ROUND(targetStart);
      duration = nextDuration;
      sourceOffset = nextOffset;
      snapped = snapRes.snapped;
      snapTarget = snapRes.target;
    } else if (op.edge === 'right') {
      if (!TL_FINITE(op.delta) && !TL_FINITE(op.newEnd) && !TL_FINITE(op.newDuration)) return fail('INVALID_TRIM', '裁剪参数无效');
      let targetEnd = TL_FINITE(op.newEnd) ? Number(op.newEnd)
        : (TL_FINITE(op.newDuration) ? start + Number(op.newDuration) : start + duration + Number(op.delta));
      const snapRes = op.snap === false
        ? { time: TL_ROUND(targetEnd), snapped: false, target: null }
        : snapTime(timeline, targetEnd, { excludeClipId: clip.id, playhead: op.playhead, enabled: op.snap });
      targetEnd = snapRes.time;
      const nextDuration = TL_ROUND(targetEnd - start);
      if (nextDuration < TL_MIN_DURATION) return fail('INVALID_CLIP_DURATION', '裁剪后时长过短');
      duration = nextDuration;
      snapped = snapRes.snapped;
      snapTarget = snapRes.target;
    } else {
      if (op.start !== undefined) start = TL_ROUND(Number(op.start));
      if (op.sourceOffset !== undefined) sourceOffset = TL_ROUND(Number(op.sourceOffset));
      if (op.duration !== undefined) duration = TL_ROUND(Number(op.duration));
    }
    clips[idx] = { ...clip, start, sourceOffset, duration };
    if (clip.inPoint !== undefined || op.inPoint !== undefined) {
      clips[idx].inPoint = op.inPoint !== undefined ? TL_ROUND(Number(op.inPoint)) : sourceOffset;
    }
    if (clip.outPoint !== undefined || op.outPoint !== undefined) {
      clips[idx].outPoint = op.outPoint !== undefined ? TL_ROUND(Number(op.outPoint)) : TL_ROUND(sourceOffset + duration);
    }
    const res = save();
    return res.ok ? { ...res, clipId: clip.id, start, sourceOffset, duration, snapped, snapTarget } : res;
  }

  if (op.type === 'patchClip') {
    const allowed = [
      'label', 'assetRef', 'speaker', 'text', 'camera', 'transition',
      'motion', 'subtitleMode', 'zIndex', 'fadeIn', 'fadeOut', 'inPoint', 'outPoint',
    ];
    if (!record(op.patch) || !Object.keys(op.patch).every(k => allowed.includes(k))) {
      return fail('INVALID_PATCH', '片段更新字段非法');
    }
    clips[idx] = { ...clip, ...op.patch };
    return save();
  }

  if (op.type === 'bringToFront') {
    const maxZ = clips.reduce((m, c) => Math.max(m, Number.isInteger(c.zIndex) ? c.zIndex : 0), 0);
    clips[idx] = { ...clip, zIndex: maxZ + 1 };
    return save();
  }

  return fail('INVALID_OP', '不支持的时间轴操作');
}

export { defaultTrackForKind };

/**
 * Build a whitelisted public playback manifest for a board with an editable timeline.
 * Keeps private/editable identifiers (shotId, actorId, sceneId, assetRef, label) out of the output.
 * Resolves every clip assetRef via `resolveAsset(clip, trackKind)` and fails loudly on missing assets.
 */
export function timelinePlaybackManifest(board, resolveAsset) {
  if (!hasEditableTimeline(board)) {
    const err = new Error('NO_TIMELINE');
    err.code = 'NO_TIMELINE';
    throw err;
  }
  const tl = board.timeline;
  const check = validateTimeline(tl, board.shots);
  if (!check.ok) {
    const err = new Error(check.code);
    err.code = check.code;
    throw err;
  }
  const trackById = new Map(tl.tracks.map(t => [t.id, t]));
  const urlIndex = new Map();
  const tracks = tl.tracks.map(t => ({
    id: t.id,
    kind: t.kind,
    order: t.order,
  }));
  const clips = tl.clips.map(c => {
    const trk = trackById.get(c.trackId);
    const kind = trk?.kind || 'subtitle';
    let refIndex = -1;
    if (c.assetRef) {
      const url = typeof resolveAsset === 'function' ? resolveAsset(c, kind) : '';
      if (!url) {
        const err = new Error('missing');
        err.code = 'MISSING_ASSET';
        err.clipId = c.id;
        throw err;
      }
      if (!urlIndex.has(url)) urlIndex.set(url, urlIndex.size);
      refIndex = urlIndex.get(url);
    }
    const base = {
      id: c.id,
      trackId: c.trackId,
      kind,
      start: c.start,
      sourceOffset: c.sourceOffset,
      duration: c.duration,
      zIndex: Number.isInteger(c.zIndex) ? c.zIndex : 0,
      ref: refIndex,
    };
    if (kind === 'subtitle') {
      base.speaker = c.speaker || '';
      base.text = c.text || '';
      base.subtitleMode = normalizeSubtitleMode(c.subtitleMode, 'fade');
    } else if (kind === 'background' || kind === 'portrait') {
      base.camera = c.camera || (kind === 'portrait' ? 'portrait' : 'medium');
      base.transition = normalizeTransition(c.transition, presets[styleName(board.style) ?? 'vn'].transition);
      base.motion = normalizeMotion(c.motion, 'none');
    }
    return base;
  });
  return {
    work: {
      mode: 'timeline',
      schema: DIRECTOR_TIMELINE_SCHEMA,
      style: board.style,
      duration: timelineDuration(tl),
      tracks,
      clips,
    },
    urls: [...urlIndex.keys()],
  };
}

export function editBoard(board, op) {
  const fail = code => ({ ok: false, board, code });
  if (!validBoard(board)) return fail('invalid_board');
  if (!record(op)) return fail('invalid_op');
  const { type, id } = op;
  const shots = board.shots.slice();
  function save(changes = {}) {
    const next = { ...board, shots, resumed: [], ...changes };
    return validBoard(next) ? { ok: true, board: next } : fail('invalid_board');
  }
  if (type === 'story-link') {
    const {from,to,remove=false}=op;
    const ends=shots.filter(s=>s.id===from||s.id===to);
    if(ends.length!==2)return fail('invalid_link');
    if(ends.some(s=>s.locked))return fail('locked');
    const links=storyLinks(board);
    const same=e=>e.from===from && e.to===to;
    if(links.some(same)!==remove)return fail(remove?'not_found':'duplicate');
    return save({storyLinks:remove?links.filter(e=>!same(e)):[...links,{from,to}],resumed:board.resumed??[]});
  }
  if (type === 'replay') return save();
  if (type === 'resume') {
    const at = sampleBoard(board, Number.MAX_SAFE_INTEGER);
    if (!at.waiting || at.shot.id !== id) return fail('not_waiting');
    return save({ resumed: [...(board.resumed ?? []), id] });
  }
  if (type === 'template' || type === 'reflow') {
    const template = type === 'reflow' ? { style: op.style ?? board.style } : op.template;
    if (!record(template) || Object.keys(template).some(key => !['style', 'patch'].includes(key))) return fail('invalid_template');
    const { style, patch } = template;
    if (style === undefined && patch === undefined) return fail('invalid_template');
    if (patch !== undefined && !validPatch(patch, presentation)) return fail('invalid_patch');
    const nextStyle = styleName(style === undefined ? board.style : style);
    if (!nextStyle) return fail('invalid_style');
    const staged = shots.map((shot, index) => {
      if (shot.locked) return shot;
      return { ...(style === undefined ? shot : stage(shot, index, nextStyle)), ...patch };
    });
    return save({ style: nextStyle, shots: staged });
  }
  if (!['patch', 'move', 'lock'].includes(type)) return fail('invalid_op');
  const index = shots.findIndex(shot => shot.id === id);
  if (index < 0) return fail('not_found');
  const shot = shots[index];
  if (type === 'lock') {
    if (typeof op.locked !== 'boolean') return fail('invalid_lock');
    shots[index] = { ...shot, locked: op.locked };
    return save({ resumed: board.resumed ?? [] });
  }
  if (shot.locked) return fail('locked');
  if (type === 'move') {
    const { to } = op;
    if (!Number.isInteger(to) || to < 0 || to >= shots.length) return fail('invalid_index');
    if (shots.slice(Math.min(index, to), Math.max(index, to) + 1).some(item => item.locked)) return fail('locked');
    shots.splice(index, 1);
    shots.splice(to, 0, shot);
  } else {
    if (!validPatch(op.patch, fields)) return fail('invalid_patch');
    shots[index] = { ...shot, ...op.patch };
    if (op.patch.text && op.patch.caption === undefined && shot.caption === shot.text) shots[index].caption = op.patch.text;
  }
  return save();
}

/**
 * 每条分支独立传入 run（初始 {}），按 1,2,... 串行提交。mode 选择一个纯规则函数。
 * rules[mode](state,input) -> { state, text }，只向演出传公开 text。规则自行返回新状态。
 * settings.requireInput=true 且 input 缺失时不调用规则。拒绝重放或跳号，失败沿用原 run。
 * 调用方负责持久化和并发版本检查，采样、重排和等待恢复均不触发规则。
 */
export function settleTurn(settings, run, event, rules) {
  const fail = code => ({ ok: false, run, code, waiting: code === 'waiting' });
  const mode = settings?.mode;
  if (!['simulation', 'story', 'game'].includes(mode) || typeof rules?.[mode] !== 'function') return fail('invalid_mode');
  if (!record(run) || !Number.isSafeInteger(run.turn ?? 0) || (run.turn ?? 0) < 0) return fail('invalid_run');
  if (!Number.isSafeInteger(event?.turn) || event.turn !== (run.turn ?? 0) + 1) return fail('invalid_turn');
  if (settings.requireInput && (event.input == null || (string(event.input) && !event.input.trim()))) return fail('waiting');
  const result = rules[mode](run.state, event.input);
  if (!record(result) || !Object.hasOwn(result, 'state') || !nonempty(result.text)) return fail('invalid_result');
  const board = makeBoard(result.text, settings);
  if (!board.shots.length) return fail('invalid_result');
  return { ok: true, run: { ...run, turn: event.turn, state: result.state }, board, waiting: false };
}
