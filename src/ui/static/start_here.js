(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const element = (tag, text = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  const names = new Map([['windblume','风花之刻'], ['dsmp_s2','DSMP · 第二季']]);
  const RAW_NAME_FALLBACKS = new Map([
    ['windblume', '风花之刻'],
    ['unnamed', '未填写姓名档案'],
    ['未命名角色', '未填写姓名档案'],
    ['温', '温迪（简称：温）'],
  ]);
  function displayName(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return '未填写姓名档案';
    return RAW_NAME_FALLBACKS.get(s.toLowerCase()) || RAW_NAME_FALLBACKS.get(s) || s;
  }
  const slots = new Map([['morning','清晨'], ['afternoon','午后'], ['dusk','黄昏'], ['night','夜晚']]);
  let actors = new Map(), stars = new Set(), recent = [], mode = 'all', limit = 12;
  let key, current, ready = false;

  async function get(path) {
    const response = await fetch(path, { method:'GET', cache:'no-store', signal:AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(path);
    const data = await response.json();
    if (!data?.ok) throw new Error(path);
    return data;
  }

  function temporary() {
    $('storage').textContent = '本地存储不可用，收藏和最近访问仅在本页有效';
  }
  function restore() {
    if (!key) return temporary();
    try {
      const data = JSON.parse(localStorage.getItem(key) || '{}');
      const ids = list => Array.isArray(list) ? list.filter(id => typeof id === 'string') : [];
      stars = new Set(ids(data?.stars));
      recent = [...new Set(ids(data?.recent))].slice(0,24);
    } catch { temporary(); }
  }
  function save() {
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify({ stars:[...stars], recent })); }
    catch { temporary(); }
  }

  function avatar(actor) {
    const box = element('span', Array.from(actor.name)[0]);
    box.className = 'avatar';
    box.setAttribute('aria-hidden','true');
    if (!actor.portrait) return box;
    let url;
    try { url = new URL(actor.portrait, location.href); } catch { return box; }
    if (url.origin !== location.origin || !['http:', 'https:'].includes(url.protocol)) return box;
    const image = element('img');
    image.loading = 'lazy';
    image.alt = '';
    image.onerror = () => { box.textContent = Array.from(actor.name)[0]; };
    image.src = url.href;
    box.replaceChildren(image);
    return box;
  }

  function card(actor) {
    const {id,summary} = actor;
    const shownName = displayName(actor.name);
    const row = element('article'), link = element('a'), info = element('span');
    row.className = 'person';
    link.href = '/oc-gallery?actorId=' + encodeURIComponent(id);
    info.append(element('strong', shownName), element('small', (id === current ? '同行中 · ' : '') + (summary || '查看人物资料')));
    link.append(avatar({ ...actor, name: shownName }), info);
    function visit() {
      recent = [id, ...recent.filter(value => value !== id)].slice(0,24);
      save();
    }
    link.onclick = visit;
    link.onauxclick = event => { if (event.button === 1) visit(); };
    const star = element('button');
    star.setAttribute('aria-label','收藏角色 ' + shownName);
    function updateStar() {
      star.textContent = stars.has(id) ? '★' : '☆';
      star.setAttribute('aria-pressed', String(stars.has(id)));
      star.title = stars.has(id) ? '取消收藏' : '收藏';
    }
    updateStar();
    star.onclick = () => {
      if (stars.has(id)) stars.delete(id); else stars.add(id);
      save();
      if (mode === 'stars') render(); else updateStar();
    };
    row.append(link, star);
    return row;
  }

  function render() {
    for (const button of $('filters').children) button.setAttribute('aria-pressed', String(mode === button.dataset.mode));
    if (!ready) return;
    const query = $('search').value.trim().toLowerCase();
    const list = mode === 'recent' ? recent : mode === 'stars' ? [...stars] : [...actors.keys()];
    const rows = list.map(id => actors.get(id)).filter(a => a && `${a.name} ${a.summary}`.toLowerCase().includes(query));
    $('people').replaceChildren(...rows.slice(0,limit).map(card));
    $('more').hidden = rows.length <= limit;
    $('clear').hidden = mode !== 'recent' || !recent.length;
    const status = $('results');
    status.replaceChildren();
    if (rows.length) return;
    if (!actors.size) {
      const link = element('a','去人物馆创建第一位角色 ↗');
      link.href = '/oc-gallery';
      status.append('当前世界还没有角色。',link);
    } else if (query) status.textContent = '没有找到匹配的角色，试试其他关键词或筛选条件。';
    else status.textContent = mode === 'stars' ? '点角色旁的 ☆，把喜欢的角色放在这里。' : '从这里打开角色资料后，就能在最近访问里找到他们。';
  }
  $('filters').onclick = event => {
    if (!event.target.dataset.mode) return;
    mode = event.target.dataset.mode;
    limit = 12;
    render();
  };
  $('search').oninput = () => { limit = 12; render(); };
  $('more').onclick = () => { limit += 12; render(); };
  $('clear').onclick = () => { recent = []; save(); render(); };

  get('/api/board').then(({board,text,rev}) => {
    const count = board?.shots?.length || 0;
    const first = text?.trim().split(/\r?\n/,1)[0];
    $('work').textContent = first || (count ? '未命名分镜' : '写下第一段戏');
    $('shots').textContent = first || count ? `${count} 个镜头 · 版本 ${rev} · 继续编辑` : '暂无已保存作品，打开分镜台开始创作';
  }).catch(() => { $('shots').textContent = '暂时无法读取作品，前往分镜台查看'; });

  get('/api/ops/full-backups').then(({ backups, recoveries }) => {
    const n = Array.isArray(backups) ? backups.length : 0;
    const r = Array.isArray(recoveries) ? recoveries.length : 0;
    const el = $('backup-status');
    if (el) el.textContent = n
      ? `本机已有 ${n} 份私有全量备份 · ${r} 个隔离恢复副本（仅本机保存，与公开分享导出分离）`
      : '尚无私有全量备份 · 建议定期在工作台创建（仅本机保存，不含应用设置与外部日志）';
  }).catch(() => {
    const el = $('backup-status');
    if (el) el.textContent = '暂时无法读取本机备份状态，请进入工作台查看';
  });

  Promise.allSettled([get('/api/rp/state'),get('/api/subjects')]).then(([rp, index]) => {
    const world = rp.value, subjects = index.value?.subjects, here = index.value?.current;
    const scene = world?.state?.scene ?? here?.scene;
    const place = world?.locations?.find(loc => loc.id === scene)?.name || subjects?.find(row => row.kind === 'scene' && row.id === scene)?.name;
    const time = slots.get(world?.state?.slot ?? here?.slot);
    $('world').textContent = names.get(world?.preset) || world?.preset || '进入主舞台';
    $('scene').textContent = [place,time,world ? '继续故事' : '世界状态暂不可用'].filter(Boolean).join(' · ');
    if (!Array.isArray(subjects)) {
      $('results').textContent = '角色暂时无法读取，请刷新重试或前往人物馆。';
      return;
    }
    current = here?.actorId;
    const rows = subjects.filter(a => a.kind === 'actor' && a.id && a.name);
    rows.sort((a,b) => Number(b.id === current) - Number(a.id === current));
    actors = new Map(rows.map(a => [a.id,a]));
    if (world?.preset) key = 'start.characters.v1:' + world.preset;
    restore();
    ready = true;
    render();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) render(); });
})();
