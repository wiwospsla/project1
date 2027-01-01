import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STYLE_TOKENS_STYLE_ID,
  applyStyleTokensCss,
  refreshStyleTokens,
} from '../src/ui/static/style_tokens_client.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const LINE_SPLIT = new RegExp('\\r?\\n');

function createFakeDoc() {
  const byId = new Map();
  const headChildren = [];
  const head = {
    children: headChildren,
    append(node) {
      node.parentNode = head;
      headChildren.push(node);
      if (node.id) byId.set(node.id, node);
    },
    removeChild(node) {
      const idx = headChildren.indexOf(node);
      if (idx >= 0) headChildren.splice(idx, 1);
      if (node.id && byId.get(node.id) === node) byId.delete(node.id);
      node.parentNode = null;
    },
  };
  return {
    head,
    documentElement: head,
    getElementById(id) {
      return byId.get(id) || null;
    },
    createElement(tag) {
      const attrs = {};
      const node = {
        tagName: String(tag).toUpperCase(),
        id: '',
        textContent: '',
        parentNode: null,
        attributes: attrs,
        setAttribute(k, v) {
          attrs[k] = String(v);
        },
        remove() {
          if (node.parentNode) node.parentNode.removeChild(node);
        },
      };
      return node;
    },
  };
}

test('applyStyleTokensCss injects once, replaces on repeat, and removes on empty/invalid', () => {
  const doc = createFakeDoc();
  const cssA = ':root {\n  --p1-color-bg: #14171c;\n}';
  const cssB = ':root {\n  --p1-color-bg: #090d14;\n  --p1-color-accent: #d8ab4e;\n}';

  const r1 = applyStyleTokensCss(cssA, { doc });
  assert.equal(r1.ok, true);
  assert.equal(r1.id, STYLE_TOKENS_STYLE_ID);
  assert.equal(doc.head.children.length, 1);
  assert.equal(doc.getElementById(STYLE_TOKENS_STYLE_ID).textContent, cssA);

  const r2 = applyStyleTokensCss(cssB, { doc });
  assert.equal(r2.ok, true);
  assert.equal(r2.replaced, true);
  assert.equal(doc.head.children.length, 1);
  assert.equal(doc.getElementById(STYLE_TOKENS_STYLE_ID).textContent, cssB);

  const r3 = applyStyleTokensCss('   ', { doc });
  assert.equal(r3.ok, false);
  assert.equal(r3.removed, true);
  assert.equal(doc.head.children.length, 0);
  assert.equal(doc.getElementById(STYLE_TOKENS_STYLE_ID), null);

  assert.doesNotThrow(() => applyStyleTokensCss('<style>bad{}</style>', { doc }));
  assert.equal(doc.head.children.length, 0);
});

test('refreshStyleTokens handles success, HTTP error, and fetch rejection without throwing', async () => {
  const doc = createFakeDoc();
  const cssInitial = ':root { --p1-color-bg: #14171c; --p1-color-accent: #6c9bd2; }';
  const okRes = await refreshStyleTokens({
    doc,
    scopeId: 'project:default',
    fetchImpl: async (url) => {
      assert.ok(url.includes('/api/style/tokens?'));
      assert.ok(url.includes('format=css'));
      assert.ok(url.includes('scopeId=project%3Adefault'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, source: 'default', hash: 'h1', css: cssInitial }),
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(doc.getElementById(STYLE_TOKENS_STYLE_ID).textContent, cssInitial);

  const httpFail = await refreshStyleTokens({
    doc,
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  assert.equal(httpFail.ok, false);
  assert.equal(httpFail.code, 'HTTP_503');
  assert.equal(doc.getElementById(STYLE_TOKENS_STYLE_ID).textContent, cssInitial);

  const netFail = await refreshStyleTokens({
    doc,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(netFail.ok, false);
  assert.equal(netFail.code, 'NETWORK_ERROR');
  assert.equal(doc.getElementById(STYLE_TOKENS_STYLE_ID).textContent, cssInitial);
});

test('context_inspector.js defines #ctx-inspector styles with --p1- vars and fixed fallbacks', () => {
  const src = read('src/ui/static/context_inspector.js');
  assert.ok(src.includes('#ctx-inspector'), 'must style #ctx-inspector');
  assert.match(src, /var\(--p1-color-surface,\s*#[0-9a-fA-F]{6}\)/);
  assert.match(src, /var\(--p1-color-bg,\s*#[0-9a-fA-F]{6}\)/);
  assert.match(src, /var\(--p1-color-ink,\s*#[0-9a-fA-F]{6}\)/);
  assert.match(src, /var\(--p1-color-ink-muted,\s*#[0-9a-fA-F]{6}\)/);
  assert.match(src, /var\(--p1-color-accent,\s*#[0-9a-fA-F]{6}\)/);
  assert.ok(src.includes('.ctx-inspector-body section'));
  assert.ok(src.includes('.ctx-inspector-body h4'));
  assert.ok(src.includes('.ctx-inspector-body li'));
});

test('real entries wire data-subject-id cleanly with empty string fallback', () => {
  const studio = read('src/ui/static/studio_shell.js');
  assert.ok(studio.includes('function syncInspectorEntrySubjects('));
  assert.ok(studio.includes("'data-subject-id': resolveActiveSubjectId("));
  assert.ok(studio.includes("setAttribute('data-subject-id', subjectId)"));
  assert.ok(studio.includes("return actorId ? String(actorId) : ''"));

  const director = read('src/ui/static/director.js');
  assert.ok(director.includes('function syncTlLanesSubject('));
  assert.ok(director.includes("const subId = workId ? String(workId) : ''"));
  assert.ok(director.includes("lanes.setAttribute('data-subject-id', subId)"));
});

test('modified files respect 140-column limit and server <= 1250 lines', () => {
  const files = [
    'src/ui/static/style_tokens_client.js',
    'src/ui/static/context_inspector.js',
    'test/r9_style_tokens_client.test.mjs',
  ];
  for (const rel of files) {
    const lines = read(rel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(
        line.replace(/\r$/, '').length <= 140,
        `${rel}:${idx + 1} exceeds 140 cols (${line.length})`,
      );
    });
  }
  for (const cssRel of ['src/ui/static/director.css', 'src/ui/static/mondstadt_rpg.css']) {
    const lines = read(cssRel).split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      if (!line.includes('var(--p1-color-')) return;
      assert.ok(
        line.replace(/\r$/, '').length <= 140,
        `${cssRel}:${idx + 1} exceeds 140 cols (${line.length})`,
      );
    });
  }
  const serverLines = read('src/ui/mondstadt_rpg_server.mjs').split(LINE_SPLIT).length;
  assert.ok(serverLines <= 1250, `mondstadt_rpg_server.mjs has ${serverLines} lines (max 1250)`);
});
