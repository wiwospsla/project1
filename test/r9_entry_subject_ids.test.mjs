import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { wireInspectorEntries } from '../src/ui/static/context_inspector.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const LINE_SPLIT = new RegExp('\\r?\\n');

function setupClickHarness() {
  const listeners = new Map();
  const fakeTarget = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const calls = [];
  const detach = wireInspectorEntries(fakeTarget, { openImpl: (ctx) => calls.push(ctx) });
  return {
    calls,
    click: (entry) => listeners.get('click')({
      target: { closest: (sel) => (sel === '[data-inspector-entry]' ? entry : null) },
    }),
    detach,
  };
}

function makeFakeEntry(source, initialSubjectId = '') {
  const attrs = { 'data-source': source, 'data-subject-id': initialSubjectId };
  return {
    attrs,
    dataset: { source, subjectId: initialSubjectId },
    getAttribute: (name) => attrs[name] ?? '',
    setAttribute: (name, value) => {
      attrs[name] = String(value);
      if (name === 'data-subject-id') {
        entrySubjectWriteCount += 1;
      }
    },
  };
}

let entrySubjectWriteCount = 0;

test('source checks: studio_shell exposes hook, context_inspector reads it, subject_panel initializes it', () => {
  const studio = read('src/ui/static/studio_shell.js');
  assert.ok(studio.includes('window.p1ActiveSubjectId = () => resolveActiveSubjectId(store.getState())'));
  assert.ok(studio.includes('syncInspectorEntrySubjects(store.getState())'));

  const inspector = read('src/ui/static/context_inspector.js');
  assert.ok(inspector.includes('window.p1ActiveSubjectId'));
  assert.ok(!inspector.includes("'oc_1'") && !inspector.includes('"oc_1"'));
  assert.ok(inspector.includes("setAttr(entry, 'data-subject-id', subjectId)"));

  const panel = read('src/ui/static/subject_panel.js');
  assert.ok(panel.includes('window.p1ActiveSubjectId'));
  assert.ok(panel.includes("dialog.setAttribute('data-subject-id', activeSubjectId ? String(activeSubjectId) : '')"));
});

test('wireInspectorEntries falls back to window.p1ActiveSubjectId and writes back attribute', () => {
  const prevWindow = globalThis.window;
  entrySubjectWriteCount = 0;
  try {
    globalThis.window = { p1ActiveSubjectId: () => 'oc_1' };
    const harness = setupClickHarness();
    const entry = makeFakeEntry('subject', '');
    harness.click(entry);
    harness.detach();
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].subjectId, 'oc_1');
    assert.equal(entry.attrs['data-subject-id'], 'oc_1');
    assert.equal(entrySubjectWriteCount, 1);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('wireInspectorEntries keeps empty subjectId when hook returns empty and does not fabricate', () => {
  const prevWindow = globalThis.window;
  entrySubjectWriteCount = 0;
  try {
    globalThis.window = { p1ActiveSubjectId: () => '' };
    const harness = setupClickHarness();
    const entry = makeFakeEntry('starmap', '');
    harness.click(entry);
    harness.detach();
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].subjectId, '');
    assert.equal(entry.attrs['data-subject-id'], '');
    assert.equal(entrySubjectWriteCount, 0);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('touched files keep lines <= 140 cols', () => {
  const files = [
    'src/ui/static/context_inspector.js',
    'src/ui/static/subject_panel.js',
    'test/r9_entry_subject_ids.test.mjs',
  ];
  for (const rel of files) {
    read(rel).split(LINE_SPLIT).forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
});
