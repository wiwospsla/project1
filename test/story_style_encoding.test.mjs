import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TARGET_FILE = path.resolve(__dirname, '../src/ui/routes/story_style.mjs');

const readTarget = () => {
  const bytes = fs.readFileSync(TARGET_FILE);
  const text = Buffer.from(bytes).toString('utf8');
  return { bytes, text };
};

const LINE_SPLIT = new RegExp('\\r\\n|\\r|\\n');
const splitLines = (text) => text.split(LINE_SPLIT);

test('story_style.mjs bytes are strictly self-consistent UTF-8', () => {
  const { bytes } = readTarget();
  const roundTrip = Buffer.from(Buffer.from(bytes).toString('utf8'), 'utf8');
  assert.equal(roundTrip.equals(bytes), true, 'UTF-8 round-trip mismatch detected in story_style.mjs');
});

test('story_style.mjs contains no Unicode replacement character U+FFFD', () => {
  const { text } = readTarget();
  const index = text.indexOf('\uFFFD');
  assert.equal(index, -1, `Found U+FFFD at offset ${index} in story_style.mjs`);
});

test('story_style.mjs contains no consecutive Latin-1 mojibake sequences', () => {
  const { text } = readTarget();
  const match = text.match(/[\u00C0-\u00FF]{2,}/);
  assert.equal(match, null, `Found Latin-1 mojibake sequence: ${match ? match[0] : ''}`);
});

test('story_style.mjs contains no common GBK/UTF-8 garbled glyphs', () => {
  const { text } = readTarget();
  const match = text.match(/锛|銆|鈥|锟斤拷/);
  assert.equal(match, null, `Found garbled sequence: ${match ? match[0] : ''}`);
});

test('story_style.mjs line 851 preserves valid Chinese summary text', () => {
  const { text } = readTarget();
  const lines = splitLines(text);
  const line851 = lines[850] ?? '';
  assert.ok(line851.includes('独立副本'), `Expected line 851 to include 独立副本, got: ${line851}`);
  assert.ok(line851.includes('。'), `Expected line 851 to include句末 。, got: ${line851}`);
  assert.ok(/。['"`],?\s*$/.test(line851) || line851.trimEnd().endsWith('。'),
    `Expected line 851 summary to end with 。, got: ${line851}`);
});
