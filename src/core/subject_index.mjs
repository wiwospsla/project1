import { DEFAULT_LOCATIONS, companionIdentity } from './rp_engine.mjs';
import { DSMP_LOCATIONS } from './presets.mjs';
import { lifeWorld, trainingStatus } from './life.mjs';
import { matchIdentity } from './actor_identity.mjs';

export const timeSlots = ['default','morning','afternoon','dusk','night'];
const labels = { default:'默认', morning:'清晨', afternoon:'午后', dusk:'黄昏', night:'夜晚' };
const key = (...parts) => JSON.stringify(parts);
const fits = (a,b) => Object.entries(a).every(([k,v]) => b[k] === v);

// Derive the active rule without losing inactive or ambiguous alternatives in the editor.
export function resolveRules(rows, context) {
  const matches = rows.filter(r => fits(r.when,context));
  const best = matches.filter(r => !matches.some(other => fits(r.when,other.when) && !fits(other.when,r.when)));
  const values = new Set(best.map(r => r.url));
  return { status: !best.length ? 'missing' : values.size > 1 ? 'conflict' : 'active',
    url: values.size === 1 ? best[0].url : '', sources: best.map(r => r.id) };
}

export function mediaKey(preset, owner, channel, slot) { return key(preset || 'windblume',owner,channel,slot); }
export function mediaAt(bindings, preset, owner, channel, slot, fallback = '') {
  const read = t => bindings?.[mediaKey(preset,owner,channel,t)]?.url;
  const own = read(slot);
  const inherited = slot === 'default' ? '' : read('default');
  const rows = [];
  if (own) rows.push({id:slot,when:{slot},url:own});
  if (inherited) rows.push({id:'default',when:{},url:inherited});
  const match = resolveRules(rows,{slot});
  const source = own ? labels[slot] : inherited ? '继承默认' : fallback ? '原有素材' : '未设置';
  return { url:match.url || fallback, source, explicit:Boolean(own) };
}

export function indexSubjects(studio,rp,slots,portraitSlotFor) {
  const preset = rp.preset || 'windblume';
  const locations = preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
  const people = Object.entries(rp.relationships || {}).map(([id,n]) => ({ ...n,id }));
  const s = lifeWorld(studio,rp);
  const cards = Object.values(s.actors);
  const graph = new Map(), reverse = new Map();
  const media = studio.cube?.mediaBindings || {};
  const current = { scene:rp.scene,slot:rp.slot,actorId:'' };
  function add(kind,id,name,summary,tools) {
    const row = {kind,id,name,summary,links:[],modes:[],tools:tools.map(([cat,label])=>({cat,label}))};
    graph.set(key(kind,id),row);
    return row;
  }
  function relate(a,b,label,inverse) {
    if (!a || !b) return;
    a.links.push({kind:b.kind,id:b.id,label:`${label} · ${b.name}`});
    b.links.push({kind:a.kind,id:a.id,label:`${inverse} · ${a.name}`});
  }
  function indexMedia(subject,channel,slot,url) {
    if (!url) return;
    if (!reverse.has(url)) reverse.set(url,[]);
    reverse.get(url).push({kind:subject.kind,id:subject.id,name:subject.name,channel,slot});
  }
  const mode = (row,label,requires) => {
    const missing = Object.keys(requires).filter(k=>!requires[k]);
    row.modes.push({label,available:missing.length===0,missing});
  };
  for (const a of cards) {
    const n = matchIdentity(a,cards,people);
    if (n && n.id === companionIdentity(rp)) current.actorId = a.id;
    const row = add('actor',a.id,a.name,a.life?.activity || a.archetype || '尚未安排活动',
      [['actors','人物资料'],['memories','经历与痕迹'],['solo_au','单独互动']]);
    row.portraitSlot = portraitSlotFor(n?.id || `card:${a.id}`,rp);
    const portrait = mediaAt(media,preset,row.portraitSlot,'image','default',slots[row.portraitSlot]?.url);
    row.portrait = portrait.url;
    row.portraitFrom = portrait.source;
    indexMedia(row,'image','default',row.portrait);
  }
  const aliases = new Map();
  for (const sc of Object.values(s.scenes)) {
    const local = locations.filter(l => l.name === sc.name);
    const id = local.length === 1 && !s.scenes[local[0].id] && !aliases.has(local[0].id) ? local[0].id : sc.id;
    aliases.set(sc.id,id); aliases.set(id,id);
  }
  for (const loc of [...locations,...Object.values(s.scenes)]) {
    const id = aliases.get(loc.id) || loc.id;
    if (graph.has(key('scene',id))) continue;
    const row = add('scene',id,loc.name,loc.desc || loc.atmosphere || '场景与在场人物', [['scenes','地点资料'],['flows','道路与影响']]);
    row.variants = timeSlots.map(slot => {
      const image = mediaAt(media,preset,`scene_${id}`,'image',slot,slots[`scene_${id}`]?.url || slots.bg?.url);
      const music = mediaAt(media,preset,`scene_${id}`,'music',slot,slots.bgm?.url);
      indexMedia(row,'image',slot,image.url);
      indexMedia(row,'music',slot,music.url);
      return {slot,image:image.url,music:music.url,imageFrom:image.source,musicFrom:music.source};
    });
    const active = row.variants.find(v=>v.slot===rp.slot) || row.variants[0];
    mode(row,'当前时段图景与配乐',{'背景图':active.image,'音乐':active.music});
  }
  const occupants = new Map();
  for (const sc of Object.values(s.scenes)) {
    const scene = graph.get(key('scene',aliases.get(sc.id)));
    scene.cardId = sc.id;
    for (const id of sc.occupants) {
      const actor = graph.get(key('actor',id));
      if (!actor) continue;
      relate(actor,scene,'所在地点','在场人物'); occupants.set(id,sc);
    }
    for (const exit of sc.exits || []) relate(scene,graph.get(key('scene',aliases.get(exit.toSceneId))),'通往','来自');
  }
  for (const a of cards) {
    const actor = graph.get(key('actor',a.id));
    const sc = occupants.get(a.id);
    mode(actor,'私下交谈',{'所在地点':sc,'同场交谈对象':sc?.occupants.some(id=>id!==a.id && s.actors[id])});
    actor.modes.push({label:'安排训练',available:true,missing:[],...trainingStatus(s,a,sc)});
    for (const id of Object.keys(a.relations || {})) relate(actor,graph.get(key('actor',id)),'关系','关联人物');
  }
  // Only unique names identify a possible mention. No narrative fact or participation is inferred.
  const names = new Map();
  for (const item of graph.values()) {
    if (!item.name) continue;
    let node = names;
    for (const ch of item.name) {
      if (!node.has(ch)) node.set(ch,new Map());
      node = node.get(ch);
    }
    node.set('',node.has('') ? null : item);
  }
  function mentions(text) {
    const hits = new Set(), chars = Array.from(text);
    for (let i=0; i<chars.length; i++) {
      let node = names, target;
      for (let j=i; j<chars.length && node.has(chars[j]); j++) {
        node = node.get(chars[j]);
        if (node.has('')) target = node.get('');
      }
      if (target) hits.add(target);
    }
    return hits;
  }
  const bundles = Object.values(s.cube?.facetBundles || {});
  for (const b of bundles) add('event',b.id,b.label,b.triggerFacet?.summary || b.form || '事件', [['bundle','编辑事件']]);
  for (const b of bundles) {
    const row = graph.get(key('event',b.id));
    for (const ref of b.ports?.out || []) relate(row,graph.get(key('event',ref.targetId || ref)),'通知','上游');
    const condition = b.triggerFacet?.condition || {};
    const sources = new Set();
    function collect(c) {
      if (!c) return;
      if (c.actorId) sources.add(key('actor',c.actorId));
      if (c.sceneId) sources.add(key('scene',c.sceneId));
      if (c.targetId) sources.add(key(c.scope === 'scene' ? 'scene' : 'actor',c.targetId));
      for (const k of ['all','any']) if (Array.isArray(c[k])) c[k].forEach(collect);
      collect(c.not); collect(c.reportSources); collect(c.stockCmp);
    }
    collect(condition);
    for (const cmd of b.effectFacet?.commands || []) collect(cmd);
    for (const source of sources) {
      const [kind,id] = JSON.parse(source);
      const target = kind === 'scene' ? graph.get(key(kind,aliases.get(id) || id)) : graph.get(source);
      relate(row,target,kind === 'scene' ? '关联地点' : '关联人物','涉及事件');
    }
    const text = String(b.triggerFacet?.summary || '');
    for (const target of mentions(text)) {
      if (row.links.some(l=>l.kind===target.kind && l.id===target.id)) continue;
      relate(row,target,'文字提及','文字提及');
    }
    mode(row,'事件执行',{'执行内容':b.effectFacet?.commands?.length,'关联冰山':!b.icebergRef || s.cube.icebergNodes?.[b.icebergRef]});
  }
  for (const row of graph.values()) {
    if (row.kind === 'actor') row.needsCard = !studio.actors[row.id];
    if (row.kind === 'scene') row.needsCard = !studio.scenes[row.cardId || row.id];
  }
  return {subjects:[...graph.values()],current,uses:Object.fromEntries(reverse)};
}
