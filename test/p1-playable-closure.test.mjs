import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

test('story_process resolves are deduplicated and failures are caught locally with Chinese retry UI', () => {
  const shell = readFileSync(join(ROOT, 'src/ui/static/studio_shell.js'), 'utf8');
  assert.match(shell, /inflight:\s*null/);
  assert.match(shell, /inflightKey:\s*''/);
  assert.match(shell, /stState\.inflight\s*&&\s*stState\.inflightKey\s*===\s*key/);
  assert.match(
    shell,
    new RegExp(
      "Promise\\.all\\(\\[\\s*wpFetch\\('GET', '/api/story-process/provider'\\),"
      + "\\s*wpFetch\\('POST', '/api/story-process/resolve'",
    ),
  );
  assert.match(shell, /function stFormatLoadError/);
  assert.match(shell, /id:\s*'ss-st-retry'/);
  assert.match(shell, /id:\s*'ss-st-loading'/);
  assert.match(shell, /id:\s*'ss-st-graph-empty'/);
  assert.match(shell, /id:\s*'ss-st-graph-unavailable'/);
  assert.match(shell, /code:\s*'FETCH_FAILED'/);
  assert.match(shell, /code:\s*'BAD_JSON'/);
  assert.match(shell, /!stState\.resolved\s*&&\s*!stState\.error\s*&&\s*!stState\.loading\s*&&\s*!stState\.inflight/);
});

test('gallery provides high-contrast monogram fallback avatar and explicit invitation manager', () => {
  const galJs = readFileSync(join(ROOT, 'src/ui/static/oc_gallery.js'), 'utf8');
  const galCss = readFileSync(join(ROOT, 'src/ui/static/oc_gallery.css'), 'utf8');

  assert.match(galJs, /oc-avatar-fallback/);
  assert.match(galJs, /oc-avatar-name/);
  assert.match(galJs, /暂无立绘/);
  assert.match(galCss, /color:#fff8e6/);
  assert.match(galCss, /background:var\(--oc-avatar-bg,\s*#24554a\)/);

  assert.match(galJs, /invBox\.id = 'oc-invite-manager'/);
  assert.match(galJs, /邀约回应 \/ 管理/);
  assert.match(galJs, /answerInvite/);
  assert.match(galJs, /planTogether/);
  assert.match(galJs, /disAcc\.disabled = true/);
  assert.match(galJs, /disDec\.disabled = true/);
  assert.match(galJs, /已保留你的婉拒决定/);
});

test('director default source bar shows origin or honest 未绑定来源 and keeps zero-shot story graph link', () => {
  const dirHtml = readFileSync(join(ROOT, 'src/ui/static/director.html'), 'utf8');
  const dirJs = readFileSync(join(ROOT, 'src/ui/static/director.js'), 'utf8');
  const dirCss = readFileSync(join(ROOT, 'src/ui/static/director.css'), 'utf8');

  assert.match(dirHtml, /id="source-banner"/);
  assert.match(dirHtml, /来源：未绑定来源/);
  assert.match(dirJs, /来源：未绑定来源/);
  assert.match(dirJs, /banner\.classList\.add\('is-unbound'\)/);
  assert.match(dirJs, /banner\.hidden = false;/);
  assert.match(dirCss, /#source-banner\.is-unbound/);
  assert.match(dirHtml, /id="story-graph-link"/);
});
