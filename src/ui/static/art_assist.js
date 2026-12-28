const LIMIT = 2 * 1024 * 1024;
const formats = /^data:image\/(png|jpeg|webp|gif);base64,/i;

function readLocal(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取本地图片。'));
    reader.readAsDataURL(file);
  });
}

// Always sample the original, so moving the slider back restores removed pixels.
function draw(canvas, image, maxSide, tolerance) {
  const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  if (tolerance === null) return;
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const rgba = pixels.data;
  for (let i = 0; i < rgba.length; i += 4) {
    const distance = Math.max(rgba[i], 255 - rgba[i + 1], rgba[i + 2]);
    if (distance <= tolerance) rgba[i + 3] = 0;
  }
  ctx.putImageData(pixels, 0, 0);
}

async function draft(source, tolerance, current) {
  if (tolerance === null && source.file.size <= LIMIT) return source.file;
  const canvas = document.createElement('canvas');
  const encode = (type, quality) => new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.size && blob.type === type) resolve(blob);
      else reject(new Error('图片编码失败，请换用支持 WebP 的浏览器或缩小原图。'));
    }, type, quality);
  });
  const image = source.image;
  let side = Math.min(4096, Math.max(image.naturalWidth, image.naturalHeight));
  draw(canvas, image, side, tolerance);
  if (source.file.size <= LIMIT) {
    const png = await encode('image/png');
    if (png.size <= LIMIT) return new File([png], 'draft.png', { type: png.type });
  }
  while (current()) {
    for (const quality of [0.92, 0.78, 0.6]) {
      if (!current()) return;
      const blob = await encode('image/webp', quality);
      if (blob.size <= LIMIT) return new File([blob], 'draft.webp', { type: blob.type });
    }
    if (side <= 256) throw new Error('草稿仍超过 2 MiB，请换用较小的图片。');
    side = Math.floor(side * 0.75);
    draw(canvas, image, side, tolerance);
  }
}

// Mount a fresh instance for each target. Only the explicit accept action hands a file to the host.
// A new board gets a new batch even when every line of dialogue is identical.
export function shotCache(storage, space, preset, batch) {
  const prefix = JSON.stringify(['shot-preview-v1',space,preset,batch])+'|';
  return {
    entry(id, field) {
      const key = prefix+JSON.stringify([id,field]);
      return {
        read() { try { return JSON.parse(storage.getItem(key)); } catch { return null; } },
        write(value) {
          try { storage.setItem(key,JSON.stringify(value)); return true; }
          catch { this.remove(); return false; }
        },
        remove() { try { storage.removeItem(key); } catch {} }
      };
    },
    previous() {
      const scope = JSON.stringify(['shot-preview-v1',space,preset]).slice(0,-1)+',';
      const items=[];
      for (let i=0;i<storage.length;i++) {
        const key=storage.key(i);
        if (!key?.startsWith(scope) || key.startsWith(prefix)) continue;
        try {
          const [id,field]=JSON.parse(key.slice(key.indexOf(']|[',scope.length)+2));
          const {dataUrl,label}=JSON.parse(storage.getItem(key));
          if (typeof dataUrl!=='string' || !formats.test(dataUrl)) continue;
          items.push({id,field,dataUrl,label,remove:()=>storage.removeItem(key)});
        } catch { /* Ignore unreadable entries without touching their contents. */ }
      }
      return items;
    },
    hasPending() {
      for (let i=0;i<storage.length;i++) if (storage.key(i)?.startsWith(prefix)) return true;
      return false;
    },
    clear() {
      for (let i=storage.length-1;i>=0;i--) {
        const key=storage.key(i);
        if (key?.startsWith(prefix)) storage.removeItem(key);
      }
    }
  };
}
if (typeof window !== 'undefined') window.p1ShotCache=shotCache;

export function artAssist({ kind, id, label, slot, onAccept, cache }) {
  const actor = kind === 'actor';
  if (!actor && kind !== 'scene') throw new TypeError('请选择角色或场景。');
  const root = document.createElement('details');
  root.className = 'art-assist';
  Object.assign(root.dataset, { kind, id, slot });
  const template = `
    <summary>图片助手 · 一键生成 / 本地抠图</summary>
    <div class="art-body">
      <strong class="art-target"></strong>
      <label>生成提示词（可编辑）<textarea class="art-prompt" rows="4" autocomplete="off" spellcheck="false"></textarea></label>
      <p class="art-cost">每次生成可能收费，等待可能需要数分钟。点击即同意提交目标类型、ID、位置和框内提示词。请勿填写隐私信息。</p>
      <div class="art-actions">
        <button type="button" class="art-generate">一键生成图片</button>
        <button type="button" class="art-cancel" hidden>取消本地等待</button>
      </div>
      <label>或导入本地绿幕图（仅在本机处理）<input class="art-import" type="file" accept="image/png,image/jpeg,image/webp,image/gif"></label>
      <div class="art-status" role="status" aria-live="polite"></div>
      <div class="art-result" hidden>
        <div class="art-compare">
          <figure><figcaption>原图</figcaption><img class="art-original" alt="原图预览"></figure>
          <figure><figcaption>草稿预览</figcaption><canvas class="art-preview" aria-label="草稿预览"></canvas></figure>
        </div>
        <div class="art-actions">
          <label><input class="art-key" type="checkbox"> 抠纯绿幕</label>
          <label>阈值 <input class="art-threshold" type="range" min="0" max="120" value="40"> <output></output></label>
        </div>
        <p>阈值越高，去除的绿色越多，可能影响绿色衣物。草稿上限 2 MiB，超限自动转 WebP，必要时缩小尺寸。请在换图前下载原图。</p>
        <div class="art-actions"><a class="art-download">下载原图</a><button type="button" class="art-accept">采用为草稿</button></div>
      </div>
    </div>`;
  root.append(document.createRange().createContextualFragment(template));
  const find = name => root.querySelector('.art-' + name);
  const prompt = find('prompt'), generate = find('generate'), cancel = find('cancel');
  const input = find('import'), status = find('status'), accept = find('accept');
  const key = find('key'), threshold = find('threshold'), download = find('download');
  const target = `${actor ? '角色' : '场景'} · ${label || id}（ID：${id}） · 位置：${slot}`;
  find('target').textContent = target;
  prompt.value = actor
    ? '角色全身立绘，人物居中，头脚完整。背景为均匀纯绿幕 #00FF00，无阴影、无文字，服饰避开绿色。'
    : '横版场景背景，空间层次清晰，前景留出角色站位，无人物、无文字。';
  const where = {night:'夜晚',morning:'清晨',dusk:'黄昏',afternoon:'午后',default:'默认'};
  prompt.value = `${label || ''} · ${where[slot] || slot}。${prompt.value}`;
  let source, task;
  const tolerance = () => key.checked ? Number(threshold.value) : null;
  function preview() {
    threshold.disabled = !key.checked || !!task;
    root.querySelector('output').value = threshold.value;
    if (source) draw(find('preview'), source.image, 900, tolerance());
  }
  key.onchange = threshold.oninput = preview;
  function busy(active, waiting = false) {
    generate.disabled = input.disabled = key.disabled = prompt.readOnly = active;
    threshold.disabled = active || !key.checked;
    accept.disabled = active || !source;
    cancel.hidden = !waiting;
  }
  function attached() {
    return root.isConnected && root.dataset.kind === kind && root.dataset.id === String(id)
      && root.dataset.slot === String(slot) && !root.closest('[hidden],dialog:not([open])');
  }
  async function run(message, action, waiting = false) {
    if (task || !attached()) return;
    const controller = task = new AbortController();
    const current = () => task === controller && (attached() || (waiting && root.isConnected && root.dataset.shot === 'true'));
    busy(true, waiting);
    status.textContent = message;
    try {
      const result = await action(current, controller.signal);
      if (current()) status.textContent = result;
    } catch (error) {
      if (current()) status.textContent = error.message || '操作失败，请检查图片或网络。';
    } finally {
      if (task === controller) {
        if (!attached() && !root.dataset.shot) status.textContent = '目标已切换，操作已停止。';
        task = null;
        busy(false);
      }
    }
  }
  cancel.onclick = () => {
    if (!task || cancel.hidden) return;
    task.abort();
    task = null;
    busy(false);
    status.textContent = '已取消本地等待。服务端可能仍在生成并计费，不会自动重试。';
  };
  async function load(dataUrl, current, local, restored) {
    if (!current()) return;
    const format = typeof dataUrl === 'string' && dataUrl.match(formats);
    if (!format) throw new Error('需要 PNG、JPEG、WebP 或 GIF 图片。');
    const image = new Image();
    image.src = dataUrl;
    try { await image.decode(); } catch { throw new Error('图片无法解码，请检查原图。'); }
    if (!current()) return;
    const type = 'image/' + format[1].toLowerCase();
    const file = local || new File([Uint8Array.from(atob(dataUrl.slice(format[0].length)), c => c.charCodeAt(0))],
      `original.${format[1]}`, { type });
    source = { image, file };
    root.dataset.pendingImage = 'true';
    find('original').src = dataUrl;
    download.href = dataUrl;
    download.download = file.name;
    key.checked = restored?.keyed ?? (!!local || actor);
    preview();
    find('result').hidden = false;
    if (restored) return '已找回本标签页的未采用原图，请核对预览。';
    if (cache && !cache.write({dataUrl,keyed:key.checked,label})) {
      root.dataset.uncached='true';
      return '未能暂存此图，请在刷新前下载原图。';
    }
    delete root.dataset.uncached;
    if (cache) return '已暂存至本标签页，关闭或替换整份分镜前请下载原图。';
    return `已载入 ${image.naturalWidth} × ${image.naturalHeight} 图片，请核对预览后采用。`;
  }
  input.onchange = () => {
    const file = input.files[0];
    input.value = '';
    if (file) run('正在读取本地图片…', async current => load(await readLocal(file), current, file));
  };
  generate.onclick = () => {
    const text = prompt.value;
    if (!text.trim()) {
      status.textContent = '请先填写生成提示词。';
      prompt.focus();
      return;
    }
    run('正在生成，可能需要数分钟。取消仅停止本地等待，服务端可能仍会计费。', async (current, signal) => {
      const response = await fetch('/api/art/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
        referrerPolicy: 'no-referrer', redirect: 'error',
        body: JSON.stringify({ kind, id, slot, prompt: text })
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.ok !== true) throw new Error(result?.message || '生成失败，请检查服务状态。');
      return load(result.dataUrl, current);
    }, true);
  };
  accept.onclick = () => run('正在本地制作草稿…', async current => {
    const file = await draft(source, tolerance(), current);
    if (!current()) return;
    await onAccept(file);
    delete root.dataset.pendingImage;
    cache?.remove();
    return `已采用为草稿（${file.type}，${(file.size / LIMIT * 2).toFixed(2)} MiB）。`;
  });
  busy(false);
  const restored=cache?.read();
  if (restored) queueMicrotask(()=>run('正在找回原图…',current=>load(restored.dataUrl,current,null,restored),true));
  return root;
}
if (typeof window !== 'undefined') window.p1ArtAssist = artAssist;
