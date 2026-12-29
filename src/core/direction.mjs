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
export function playbackManifest(board,resolve){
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
    return {id,end,refs,sound:refs[2],duration:s.duration,wait:!!s.wait,speaker:s.speaker,caption:s.caption??s.text,camera:s.camera};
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
        environment: '', sound: '', wait, locked: false,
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

const presentation = {
  duration: validDuration, camera: nonempty, transition: nonempty, expression: nonempty,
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
  return board.resumed === undefined || (Array.isArray(board.resumed) && board.resumed.every(id => ids.has(id)));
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
