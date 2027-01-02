// Canvas 2D puppet stage backed by RendererDelegate (Rigby2D geometry).
// Line length <= 140 cols. Exposes window.p1PuppetStage when mounted in browser.

import { renderScene, resolveSceneData } from '/core/renderer_delegate.mjs';
import { uvToImagePoint } from '/core/puppet_uv.mjs';

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function isV2Rig(rig) {
  return (
    isPlain(rig) &&
    isPlain(rig.skeleton) &&
    Array.isArray(rig.skeleton.bones) &&
    Array.isArray(rig.skeleton.slots)
  );
}

function normalizeRigInput(raw) {
  if (!isPlain(raw)) return null;
  if (isV2Rig(raw)) return clone(raw);
  if (typeof raw.puppetId === 'string' && raw.puppetId.trim()) {
    const scene = resolveSceneData({ puppets: { [raw.puppetId]: raw } }, { puppetId: raw.puppetId });
    if (scene.ok && !scene.empty && scene.skeleton) {
      return {
        schema: 'p1.puppet_rig.v2',
        puppetId: scene.puppetId,
        skeleton: scene.skeleton,
        images: scene.images,
        pose: scene.pose,
      };
    }
  }
  return null;
}

function applyBonePoseLocal(rig, boneId, pose = {}) {
  if (!isV2Rig(rig)) return rig;
  if (!rig.skeleton.bones.some((b) => b && b.name === boneId)) return rig;
  const dx = isFiniteNum(pose.dx) ? pose.dx : 0;
  const dy = isFiniteNum(pose.dy) ? pose.dy : 0;
  const rot = isFiniteNum(pose.rot) ? pose.rot : 0;
  const next = clone(rig);
  if (!isPlain(next.pose)) next.pose = {};
  next.pose[boneId] = { dx, dy, rot };
  return next;
}

function worldToCanvas(wx, wy, w, h) {
  return { x: w * 0.5 + wx, y: h * 0.5 - wy };
}

function drawTexturedTriangle(ctx, img, s0, s1, s2, d0, d1, d2) {
  const sx0 = s0.x; const sy0 = s0.y;
  const sx1 = s1.x; const sy1 = s1.y;
  const sx2 = s2.x; const sy2 = s2.y;
  const dx0 = d0.x; const dy0 = d0.y;
  const dx1 = d1.x; const dy1 = d1.y;
  const dx2 = d2.x; const dy2 = d2.y;
  const denom = sx0 * (sy1 - sy2) - sy0 * (sx1 - sx2) + (sx1 * sy2 - sx2 * sy1);
  if (Math.abs(denom) < 1e-6) return;

  const m11 = (dx0 * (sy1 - sy2) - sy0 * (dx1 - dx2) + (dx1 * sy2 - dx2 * sy1)) / denom;
  const m12 = (dy0 * (sy1 - sy2) - sy0 * (dy1 - dy2) + (dy1 * sy2 - dy2 * sy1)) / denom;
  const m21 = (sx0 * (dx1 - dx2) - dx0 * (sx1 - sx2) + (sx1 * dx2 - sx2 * dx1)) / denom;
  const m22 = (sx0 * (dy1 - dy2) - dy0 * (sx1 - sx2) + (sx1 * dy2 - sx2 * dy1)) / denom;
  const dx = (sx0 * (sy1 * dx2 - sy2 * dx1) - sy0 * (sx1 * dx2 - sx2 * dx1) + dx0 * (sx1 * sy2 - sx2 * sy1)) / denom;
  const dy = (sx0 * (sy1 * dy2 - sy2 * dy1) - sy0 * (sx1 * dy2 - sx2 * dy1) + dy0 * (sx1 * sy2 - sx2 * sy1)) / denom;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(dx0, dy0);
  ctx.lineTo(dx1, dy1);
  ctx.lineTo(dx2, dy2);
  ctx.closePath();
  ctx.clip();
  ctx.transform(m11, m12, m21, m22, dx, dy);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

function makeCommandId(puppetId, boneId) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `pup_${puppetId}_${boneId}_${Date.now()}_${rand}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96);
}

export function createPuppetStage(canvas, opts = {}) {
  const statusEl = opts.statusEl || null;
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  const apiBase = typeof opts.apiBase === 'string' ? opts.apiBase : '/api/subject/puppet/rig';
  const ImageCtor = opts.ImageCtor || (typeof Image !== 'undefined' ? Image : null);

  let puppetId = typeof opts.puppetId === 'string' && opts.puppetId.trim() ? opts.puppetId.trim() : '';
  let rig = null;
  let lastStatus = '';
  let lastRenderCount = 0;
  let saving = false;
  let drag = null;
  const imageCache = new Map();
  const imageErrors = new Set();

  function setStatus(text) {
    lastStatus = String(text || '');
    if (statusEl) statusEl.textContent = lastStatus;
    if (typeof opts.onStatus === 'function') opts.onStatus(lastStatus);
  }

  let ctx = null;
  if (canvas && typeof canvas.getContext === 'function') {
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
  }

  function ensureImage(ref) {
    if (!ref || !ImageCtor) return null;
    const cached = imageCache.get(ref);
    if (cached) return cached;
    const img = new ImageCtor();
    const rec = { img, loaded: false, failed: false };
    imageCache.set(ref, rec);
    img.onload = () => {
      rec.loaded = true;
      rec.failed = false;
      imageErrors.delete(ref);
      render();
    };
    img.onerror = () => {
      rec.loaded = false;
      rec.failed = true;
      imageErrors.add(ref);
      setStatus('部分图片加载失败，已降级为网格占位');
      render();
    };
    img.src = ref;
    return rec;
  }

  function getBoneHandle(bone, w, h) {
    const bp = isPlain(rig?.pose?.[bone.name]) ? rig.pose[bone.name] : {};
    const dx = isFiniteNum(bp.dx) ? bp.dx : 0;
    const dy = isFiniteNum(bp.dy) ? bp.dy : 0;
    const drot = isFiniteNum(bp.rot) ? bp.rot : 0;
    const wx = (isFiniteNum(bone.x) ? bone.x : 0) + dx;
    const wy = (isFiniteNum(bone.y) ? bone.y : 0) + dy;
    const rotDeg = (isFiniteNum(bone.rotation) ? bone.rotation : 0) + drot;
    const len = isFiniteNum(bone.length) ? bone.length : 0;
    const rad = (rotDeg * Math.PI) / 180;
    const twx = wx + len * Math.cos(rad);
    const twy = wy + len * Math.sin(rad);
    const head = worldToCanvas(wx, wy, w, h);
    const tail = worldToCanvas(twx, twy, w, h);
    return { hx: head.x, hy: head.y, tx: tail.x, ty: tail.y };
  }

  function getInteractiveBones() {
    if (!isV2Rig(rig)) return [];
    return rig.skeleton.bones.filter((b) => isPlain(b) && typeof b.name === 'string' && b.name !== 'root');
  }

  function drawEmptyHint(msg) {
    if (!ctx || !canvas) return;
    const w = canvas.width || 640;
    const h = canvas.height || 360;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#181d25';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#364152';
    ctx.strokeRect(12, 12, Math.max(0, w - 24), Math.max(0, h - 24));
    ctx.fillStyle = '#9aa5b4';
    ctx.font = '14px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(msg, w * 0.5, h * 0.5);
  }

  function render() {
    if (!ctx || !canvas) {
      setStatus('当前环境不支持 Canvas 2D，已降级为只读状态');
      return false;
    }
    const w = canvas.width || 640;
    const h = canvas.height || 360;
    lastRenderCount += 1;
    if (!isV2Rig(rig)) {
      drawEmptyHint('暂无绑骨木偶（请准备两张图片后载入）');
      return true;
    }
    const sceneData = {
      skeleton: rig.skeleton,
      images: isPlain(rig.images) ? rig.images : {},
      pose: isPlain(rig.pose) ? rig.pose : {},
    };
    const rendered = renderScene(sceneData);
    if (!rendered.ok || !Array.isArray(rendered.draws) || rendered.draws.length === 0) {
      drawEmptyHint('暂无可渲染图元');
      return true;
    }

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#141922';
    ctx.fillRect(0, 0, w, h);

    for (let di = 0; di < rendered.draws.length; di += 1) {
      const draw = rendered.draws[di];
      const imgEntry = isPlain(rig.images) ? rig.images[draw.image] : null;
      const ref = typeof imgEntry?.ref === 'string' ? imgEntry.ref : '';
      const imgRec = ref ? ensureImage(ref) : null;
      const canDrawImg = Boolean(imgRec && imgRec.loaded && !imgRec.failed && imgRec.img.naturalWidth > 0);
      const pos = draw.positions;
      const uvs = draw.uvs;
      const tris = draw.triangles;

      if (canDrawImg) {
        const iw = imgRec.img.naturalWidth;
        const ih = imgRec.img.naturalHeight;
        for (let ti = 0; ti + 2 < tris.length; ti += 3) {
          const i0 = tris[ti]; const i1 = tris[ti + 1]; const i2 = tris[ti + 2];
          const p0 = worldToCanvas(pos[2 * i0], pos[2 * i0 + 1], w, h);
          const p1 = worldToCanvas(pos[2 * i1], pos[2 * i1 + 1], w, h);
          const p2 = worldToCanvas(pos[2 * i2], pos[2 * i2 + 1], w, h);
          const s0 = uvToImagePoint(uvs[2 * i0], uvs[2 * i0 + 1], iw, ih);
          const s1 = uvToImagePoint(uvs[2 * i1], uvs[2 * i1 + 1], iw, ih);
          const s2 = uvToImagePoint(uvs[2 * i2], uvs[2 * i2 + 1], iw, ih);
          drawTexturedTriangle(ctx, imgRec.img, s0, s1, s2, p0, p1, p2);
        }
      }

      ctx.strokeStyle = di === 0 ? 'rgba(108, 155, 210, 0.55)' : 'rgba(240, 173, 78, 0.72)';
      ctx.lineWidth = 1;
      for (let ti = 0; ti + 2 < tris.length; ti += 3) {
        const i0 = tris[ti]; const i1 = tris[ti + 1]; const i2 = tris[ti + 2];
        const p0 = worldToCanvas(pos[2 * i0], pos[2 * i0 + 1], w, h);
        const p1 = worldToCanvas(pos[2 * i1], pos[2 * i1 + 1], w, h);
        const p2 = worldToCanvas(pos[2 * i2], pos[2 * i2 + 1], w, h);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.closePath();
        ctx.stroke();
      }
    }

    const bones = getInteractiveBones();
    for (const bone of bones) {
      const { hx, hy, tx, ty } = getBoneHandle(bone, w, h);
      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(hx, hy);
      ctx.lineTo(tx, ty);
      ctx.stroke();

      ctx.fillStyle = '#141922';
      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(hx, hy, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = drag?.boneId === bone.name ? '#ff6b6b' : '#4ecdc4';
      ctx.beginPath();
      ctx.arc(tx, ty, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    return true;
  }

  function pointerToCanvas(ev) {
    const rect = typeof canvas.getBoundingClientRect === 'function'
      ? canvas.getBoundingClientRect()
      : { left: 0, top: 0, width: canvas.width || 640, height: canvas.height || 360 };
    const sx = (canvas.width || 640) / Math.max(1, rect.width || canvas.width || 640);
    const sy = (canvas.height || 360) / Math.max(1, rect.height || canvas.height || 360);
    return { x: (ev.clientX - rect.left) * sx, y: (ev.clientY - rect.top) * sy };
  }

  function findHitBone(px, py) {
    const w = canvas?.width || 640;
    const h = canvas?.height || 360;
    const bones = getInteractiveBones();
    for (let i = bones.length - 1; i >= 0; i -= 1) {
      const bone = bones[i];
      const { tx, ty } = getBoneHandle(bone, w, h);
      if (Math.hypot(px - tx, py - ty) <= 18) return bone;
    }
    return null;
  }

  async function savePose(boneId, pose) {
    if (!fetchImpl || !puppetId || !boneId) return { ok: false, code: 'UNAVAILABLE' };
    saving = true;
    try {
      const res = await fetchImpl(`${apiBase}/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          puppetId,
          boneId,
          pose,
          commandId: makeCommandId(puppetId, boneId),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setStatus(`保存姿态失败：${data?.code || res.status}`);
        return data || { ok: false, code: `HTTP_${res.status}` };
      }
      if (data.rig) rig = normalizeRigInput(data.rig) || data.rig;
      setStatus(`已保存姿态（${boneId}）`);
      render();
      return data;
    } catch {
      setStatus('网络异常，姿态仅在本地生效');
      return { ok: false, code: 'NETWORK_ERROR' };
    } finally {
      saving = false;
    }
  }

  function applyLocalPose(boneId, pose) {
    if (!rig) return null;
    rig = applyBonePoseLocal(rig, boneId, pose);
    render();
    return rig;
  }

  async function loadPuppetStage(nextId = puppetId) {
    puppetId = typeof nextId === 'string' && nextId.trim() ? nextId.trim() : puppetId;
    if (!puppetId) {
      rig = null;
      setStatus('未指定木偶 ID');
      render();
      return { ok: true, empty: true, rig: null };
    }
    if (!fetchImpl) {
      setStatus('当前环境无网络能力，无法读取木偶');
      render();
      return { ok: false, code: 'NO_FETCH' };
    }
    try {
      const res = await fetchImpl(`${apiBase}?puppetId=${encodeURIComponent(puppetId)}`);
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        rig = null;
        setStatus(`读取木偶失败：${data?.code || res.status}`);
        render();
        return data || { ok: false, code: `HTTP_${res.status}` };
      }
      if (data.empty || !data.rig) {
        rig = null;
        setStatus('当前作品暂无绑骨木偶（空态）');
        render();
        return data;
      }
      rig = normalizeRigInput(data.rig) || data.rig;
      setStatus(`已载入木偶：${puppetId}（拖动青色圆点变形）`);
      render();
      return data;
    } catch {
      rig = null;
      setStatus('读取木偶异常，已降级为空态');
      render();
      return { ok: false, code: 'NETWORK_ERROR' };
    }
  }

  function setRig(nextRig) {
    rig = nextRig ? (normalizeRigInput(nextRig) || clone(nextRig)) : null;
    if (rig?.puppetId) puppetId = rig.puppetId;
    render();
    return rig;
  }

  const onPointerDown = (ev) => {
    if (!rig || !ctx) return;
    const pt = pointerToCanvas(ev);
    const bone = findHitBone(pt.x, pt.y);
    if (!bone) return;
    const bp = isPlain(rig.pose?.[bone.name]) ? rig.pose[bone.name] : { dx: 0, dy: 0, rot: 0 };
    drag = {
      boneId: bone.name,
      pointerId: ev.pointerId,
      startX: pt.x,
      startY: pt.y,
      baseDx: isFiniteNum(bp.dx) ? bp.dx : 0,
      baseDy: isFiniteNum(bp.dy) ? bp.dy : 0,
      baseRot: isFiniteNum(bp.rot) ? bp.rot : 0,
      moved: false,
    };
    if (typeof canvas.setPointerCapture === 'function' && ev.pointerId !== undefined) {
      try { canvas.setPointerCapture(ev.pointerId); } catch {}
    }
    render();
  };

  const onPointerMove = (ev) => {
    if (!drag || (ev.pointerId !== undefined && ev.pointerId !== drag.pointerId)) return;
    const pt = pointerToCanvas(ev);
    const dx = Math.round((drag.baseDx + (pt.x - drag.startX)) * 100) / 100;
    const dy = Math.round((drag.baseDy - (pt.y - drag.startY)) * 100) / 100;
    const rot = drag.baseRot;
    drag.moved = true;
    applyLocalPose(drag.boneId, { dx, dy, rot });
  };

  const onPointerUp = (ev) => {
    if (!drag || (ev.pointerId !== undefined && ev.pointerId !== drag.pointerId)) return;
    const active = drag;
    drag = null;
    if (typeof canvas.releasePointerCapture === 'function' && ev.pointerId !== undefined) {
      try { canvas.releasePointerCapture(ev.pointerId); } catch {}
    }
    render();
    if (active.moved && rig?.pose?.[active.boneId]) {
      savePose(active.boneId, rig.pose[active.boneId]);
    }
  };

  if (canvas && typeof canvas.addEventListener === 'function') {
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
  }

  function destroy() {
    if (canvas && typeof canvas.removeEventListener === 'function') {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
    }
  }

  render();
  const api = {
    loadPuppetStage,
    setRig,
    getRig: () => (rig ? clone(rig) : null),
    render,
    applyLocalPose,
    savePose,
    destroy,
    getStats: () => ({ puppetId, hasCanvas: Boolean(ctx), renderCount: lastRenderCount, saving, status: lastStatus }),
    getImageErrors: () => [...imageErrors],
  };
  if (typeof window !== 'undefined') window.p1PuppetStage = api;
  return api;
}
