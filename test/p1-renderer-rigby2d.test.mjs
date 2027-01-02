import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PUPPET_RIG_SCHEMA,
  PUPPET_RIG_LEGACY_SCHEMA,
  PUPPET_SKELETON_VERSION,
  createRigFromTwoImages,
  applyBonePose,
  computeDeformedVertices,
  resolvePuppetRig,
  planPuppetRig,
} from '../src/core/puppet_rig.mjs';
import {
  RENDERER_DELEGATE_SCHEMA,
  RENDERER_IDS,
  listRenderers,
  resolveSceneData,
  renderScene,
  previewRender,
  applyRender,
} from '../src/core/renderer_delegate.mjs';
import { readSkeletonJson } from '../src/core/vendor/rigby2d/interop.js';
import { Pose } from '../src/core/vendor/rigby2d/pose.js';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const VENDOR_DIR = join(ROOT, 'src/core/vendor/rigby2d');
const LINE_SPLIT = new RegExp('\\r?\\n');
const IMPORT_RE = /from\s+['"]([^'"]+)['"]/g;

function assertWeightedMeshValid(att, expectedVerts) {
  assert.equal(att.type, 'mesh');
  assert.equal(att.uvs.length, expectedVerts * 2);
  assert.ok(att.vertices.length > att.uvs.length, 'mesh must be weighted');
  const weights = [];
  let i = 0;
  while (i < att.vertices.length) {
    const count = att.vertices[i++];
    assert.ok(count >= 1, 'vertex must have at least 1 bone weight');
    let sum = 0;
    for (let j = 0; j < count; j += 1) {
      i += 3;
      sum += att.vertices[i++];
    }
    weights.push(sum);
    assert.ok(Math.abs(sum - 1) <= 1e-9, `weight sum ${sum} != 1`);
  }
  assert.equal(weights.length, expectedVerts);
  assert.ok(att.triangles.length > 0 && att.triangles.length % 3 === 0);
  for (const idx of att.triangles) {
    assert.ok(idx >= 0 && idx < expectedVerts, `triangle index ${idx} out of bounds`);
  }
}

function makeLegacyV1Rig(puppetId = 'legacy_1') {
  const buildVerts = (w, h, cols, rows) => {
    const out = [];
    for (let r = 0; r <= rows; r += 1) {
      const v = r / rows;
      for (let c = 0; c <= cols; c += 1) {
        const u = c / cols;
        out.push({ x: u * w, y: v * h, u, v });
      }
    }
    return out;
  };
  return {
    schema: PUPPET_RIG_LEGACY_SCHEMA,
    version: 1,
    puppetId,
    layers: [
      { id: 'base', ref: '/old/base.png', width: 200, height: 200, mesh: { cols: 4, rows: 4 }, vertices: buildVerts(200, 200, 4, 4) },
      { id: 'top', ref: '/old/top.png', width: 180, height: 240, mesh: { cols: 4, rows: 4 }, vertices: buildVerts(180, 240, 4, 4) },
    ],
    bones: [
      { id: 'bone_base', layerId: 'base', head: { x: 100, y: 150 }, tail: { x: 100, y: 50 }, influence: 150 },
      { id: 'bone_top', layerId: 'top', head: { x: 90, y: 180 }, tail: { x: 90, y: 60 }, influence: 180 },
    ],
    pose: {
      bone_base: { dx: 12, dy: -8, rot: 5 },
      bone_top: { dx: 0, dy: 0, rot: 0 },
    },
  };
}

test('vendor integrity: 20 files, SPDX headers, and local-only relative imports', () => {
  const entries = readdirSync(VENDOR_DIR).sort();
  assert.equal(entries.length, 20);
  const jsFiles = entries.filter((f) => f.endsWith('.js'));
  assert.equal(jsFiles.length, 17);
  for (const name of ['LICENSE-MIT', 'LICENSE-APACHE', 'NOTICE']) {
    assert.ok(entries.includes(name), `missing ${name}`);
  }
  for (const file of jsFiles) {
    const content = readFileSync(join(VENDOR_DIR, file), 'utf8');
    const firstLine = content.split(LINE_SPLIT)[0];
    assert.ok(
      firstLine.includes('SPDX-License-Identifier: MIT OR Apache-2.0'),
      `${file} missing SPDX header`,
    );
    let match;
    IMPORT_RE.lastIndex = 0;
    while ((match = IMPORT_RE.exec(content)) !== null) {
      const spec = match[1];
      assert.ok(spec.startsWith('./') && spec.endsWith('.js'), `${file} has non-local import ${spec}`);
      assert.ok(!spec.slice(2).includes('/'), `${file} escapes vendor dir via ${spec}`);
      assert.ok(existsSync(join(VENDOR_DIR, spec.slice(2))), `${file} missing target ${spec}`);
    }
  }
});

test('puppet_rig v2 stores single Rigby2D skeleton JSON with weighted meshes', () => {
  const rig = createRigFromTwoImages({
    puppetId: 'rig_v2_a',
    baseRef: '/img/base.png',
    topRef: '/img/top.png',
    baseSize: { width: 200, height: 260 },
    topSize: { width: 160, height: 220 },
    cols: 4,
    rows: 4,
  });
  assert.equal(rig.schema, PUPPET_RIG_SCHEMA);
  assert.equal(rig.schema, 'p1.puppet_rig.v2');
  assert.equal(rig.skeleton.skeleton.spine, PUPPET_SKELETON_VERSION);
  assert.equal(rig.skeleton.skeleton.spine, '4.2.0');
  assert.deepEqual(rig.skeleton.bones.map((b) => b.name), ['root', 'bone_base', 'bone_top']);
  assert.deepEqual(rig.skeleton.slots.map((s) => s.name), ['base', 'top']);
  assert.equal(rig.layers, undefined);
  assert.equal(rig.bones, undefined);

  const atts = rig.skeleton.skins[0].attachments;
  assertWeightedMeshValid(atts.base.base, 25);
  assertWeightedMeshValid(atts.top.top, 25);
});

test('interactive bone tail handles are separated by >= 24 world units', () => {
  const rig = createRigFromTwoImages({
    puppetId: 'rig_sep',
    baseRef: '/img/a.png',
    topRef: '/img/a.png',
    baseSize: { width: 256, height: 256 },
    topSize: { width: 256, height: 256 },
  });
  const { skeleton: sk } = readSkeletonJson(rig.skeleton, 'puppet');
  const pose = new Pose(sk);
  pose.updateWorld(sk);
  const tails = [];
  for (let i = 0; i < sk.bones.length; i += 1) {
    const bone = sk.bones[i];
    if (bone.name === 'root') continue;
    const w = pose.world[i];
    const len = bone.length ?? 0;
    tails.push({
      name: bone.name,
      x: w.tx + w.a * len,
      y: w.ty + w.b * len,
    });
  }
  assert.equal(tails.length, 2);
  const dist = Math.hypot(tails[0].x - tails[1].x, tails[0].y - tails[1].y);
  assert.ok(dist >= 24, `bone tail handle distance ${dist} < 24`);
});

test('Rigby2D runtime parses skeleton and RendererDelegate emits 2 mesh draws', () => {
  const state = createEmptyStudioState();
  const plan = planPuppetRig(state, {
    puppetId: 'p_draw',
    baseRef: '/base.png',
    topRef: '/top.png',
    baseSize: { width: 200, height: 200 },
    topSize: { width: 180, height: 180 },
  });
  assert.equal(plan.ok, true);
  const rig = plan.plan.nextPuppets.p_draw;
  const { skeleton: sk } = readSkeletonJson(rig.skeleton, 'puppet');
  assert.equal(sk.bones.length, 3);

  assert.equal(RENDERER_DELEGATE_SCHEMA, 'p1.renderer_delegate.v1');
  assert.deepEqual(RENDERER_IDS, ['rigby2d', 'theatre']);
  const renderers = listRenderers();
  assert.equal(renderers.length, 1);
  assert.equal(renderers[0].id, 'rigby2d');

  const sceneData = resolveSceneData({ studioRev: 3, puppets: plan.plan.nextPuppets }, { puppetId: 'p_draw' });
  assert.equal(sceneData.ok, true);
  assert.equal(sceneData.schema, 'p1.scene_data.v1');
  const rendered = renderScene(sceneData);
  assert.equal(rendered.ok, true);
  assert.equal(rendered.rendererId, 'rigby2d');
  assert.equal(rendered.draws.length, 2);
  for (const d of rendered.draws) {
    assert.equal(d.positions.length, 50);
    assert.ok(d.uvs.length > 0);
    assert.ok(d.triangles.length > 0);
  }
  assert.equal(rendered.metrics.draws, 2);
  assert.equal(rendered.metrics.vertices, 50);
  assert.equal(rendered.metrics.slots, 2);

  assert.equal(renderScene(sceneData, { rendererId: 'nope' }).code, 'UNKNOWN_RENDERER');
  assert.equal(renderScene({}).code, 'INVALID_SCENE_DATA');
});

test('deformation matches direct Rigby2D Pose.worldVertices within 1e-9', () => {
  const baseRig = createRigFromTwoImages({
    puppetId: 'p_deform',
    baseRef: '/b.png',
    topRef: '/t.png',
    baseSize: { width: 200, height: 200 },
    topSize: { width: 200, height: 200 },
    cols: 4,
    rows: 4,
  });
  const rest = computeDeformedVertices(baseRig, 'base');
  const posed = applyBonePose(baseRig, 'bone_base', { dx: 40, dy: -15, rot: 12 });
  const actual = computeDeformedVertices(posed, 'base');

  const { skeleton: sk } = readSkeletonJson(posed.skeleton, 'puppet');
  const pose = new Pose(sk);
  const boneIdx = sk.bones.findIndex((b) => b.name === 'bone_base');
  pose.local[boneIdx].x += 40;
  pose.local[boneIdx].y += -15;
  pose.local[boneIdx].rotation += 12;
  pose.updateWorld(sk);
  const slotIdx = sk.slots.findIndex((s) => s.name === 'base');
  const att = pose.slotAttachment(sk, slotIdx);
  const expectedFlat = pose.worldVertices(sk, slotIdx, att);

  assert.equal(actual.length, 25);
  let movedCount = 0;
  for (let i = 0; i < actual.length; i += 1) {
    assert.ok(Math.abs(actual[i].x - expectedFlat[2 * i]) <= 1e-9);
    assert.ok(Math.abs(actual[i].y - expectedFlat[2 * i + 1]) <= 1e-9);
    if (Math.hypot(actual[i].x - rest[i].x, actual[i].y - rest[i].y) > 1) {
      movedCount += 1;
    }
  }
  assert.ok(movedCount / actual.length >= 0.2, `moved ratio ${movedCount / actual.length} < 0.20`);
});

test('RendererDelegate is strictly read-only', () => {
  const baseState = createEmptyStudioState();
  const plan = planPuppetRig(baseState, { puppetId: 'ro_1', baseRef: '/a.png', topRef: '/b.png' });
  const state = { ...baseState, studioRev: 7, puppets: plan.plan.nextPuppets };
  const snapshot = structuredClone(state);

  const preview = previewRender(state, { puppetId: 'ro_1' });
  assert.equal(preview.ok, true);
  assert.equal(preview.studioRev, 7);
  assert.deepEqual(state, snapshot);

  const applyRes = applyRender();
  assert.equal(applyRes.ok, false);
  assert.equal(applyRes.code, 'RENDERER_READ_ONLY');
});

test('legacy v1 rig adapts on read and plans as v2', () => {
  const legacy = makeLegacyV1Rig('old_p1');
  const state = { ...createEmptyStudioState(), puppets: { old_p1: legacy } };

  const resolved = resolvePuppetRig(state, { puppetId: 'old_p1' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.empty, false);
  assert.equal(resolved.legacyAdapted, true);
  assert.equal(resolved.rig.schema, PUPPET_RIG_SCHEMA);
  assert.equal(resolved.rig.layers, undefined);
  assert.equal(resolved.rig.bones, undefined);
  assert.equal(resolved.deformed.base.length, 25);

  const plan = planPuppetRig(state, {
    puppetId: 'old_p1',
    boneId: 'bone_base',
    pose: { dx: 20, dy: 5, rot: 3 },
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.plan.nextPuppets.old_p1.schema, 'p1.puppet_rig.v2');
  assert.equal(plan.plan.nextPuppets.old_p1.layers, undefined);
});

test('line width guard: new/updated non-vendor files <= 140 cols', () => {
  const files = [
    'src/core/puppet_rig.mjs',
    'src/core/renderer_delegate.mjs',
    'test/p1-renderer-rigby2d.test.mjs',
    'scripts/puppet_stage_journey.mjs',
  ];
  for (const rel of files) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols`);
    });
  }
});
