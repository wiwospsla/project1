// RED test: ensures P1 Windblume 66RPG CSS actually styles all festival HTML sections
// with zero dead duel/combat selectors, AND verifies director witnessThreshold config API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('FEST-CSS Windblume stylesheet covers festival theater classes and removes dead duel selectors', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'static', 'mondstadt_rpg.css'), 'utf8');
  for (const sel of [
    '.festival-stage',
    '.festival-strip',
    '.festival-command-bar',
    '.invite-list',
    '.invite-card',
    '.poem-bar',
    '.director-panel',
    '.director-header',
  ]) {
    assert.ok(css.includes(sel), `mondstadt_rpg.css must style ${sel}`);
  }
  assert.equal(/#duel-command-bar|\.wager-|#btn-strike|#btn-guard|#btn-interrupt/i.test(css), false,
    'dead duel/combat CSS selectors must be removed');
  assert.equal(/https?:\/\//i.test(css), false, 'no external URLs in CSS');
  assert.equal(/range/i.test(css), false, 'no range slider styles in CSS');
  for (const [i, line] of css.split(/\r?\n/).entries()) {
    assert.ok([...line].length <= 140, `mondstadt_rpg.css:${i + 1} exceeds 140 chars`);
  }
});

test('FEST-CSS VN choice buttons meet WCAG contrast across all four windowskins', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'static', 'mondstadt_rpg.css'), 'utf8');
  const parseRgba = (s) => {
    const t = String(s || '').trim();
    if (t.startsWith('#')) {
      const h = t.slice(1);
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
    }
    const m = t.match(/rgba?\(([^)]+)\)/);
    assert.ok(m, `expected color value, got: ${s}`);
    const p = m[1].split(',').map((x) => parseFloat(x.trim()));
    return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1];
  };
  const blend = (fg, bg) => {
    const a = fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  };
  const lum = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const cr = (c1, c2) => {
    const l1 = lum(c1);
    const l2 = lum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const blockBody = (selectorRegex) => {
    const m = css.match(selectorRegex);
    assert.ok(m, `missing CSS block for ${selectorRegex}`);
    return m[1];
  };
  const prop = (body, name) => {
    const m = body.match(new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+)`));
    return m ? m[1].trim() : null;
  };
  const resolveVar = (val, skinVars) => {
    if (!val) return null;
    const m = val.match(/^var\((--[^,)]+)(?:,\s*([^)]+))?\)$/);
    if (!m) return val;
    return skinVars[m[1]] || (m[2] ? m[2].trim() : null);
  };
  const skins = [
    { name: 'gilded', base: parseRgba('#0d151e') },
    { name: 'jade', base: parseRgba('#0c161c') },
    { name: 'obsidian', base: parseRgba('#0c121c') },
    { name: 'parchment', base: parseRgba('#e6dbc5') },
  ];
  const baseBtn = blockBody(/\.vn-choices button\s*\{([^}]*border-color[^}]*)\}/);
  const baseSel = blockBody(/\.vn-choices button:is\([^)]+\):not\(:disabled\)\s*\{([^}]*)\}/);
  const baseKey = blockBody(/\.vn-choice-key\s*\{([^}]*)\}/);
  assert.ok(prop(baseBtn, 'color')?.includes('--win-text'), 'base .vn-choices button must use --win-text');
  assert.match(css, /\.vn-choices button:focus-visible\s*\{[^}]*outline\s*:\s*3px\s+solid/, 'choice focus-visible required');
  assert.match(
    css,
    /\.skin-parchment \.vn-choices button:focus-visible\s*\{[^}]*outline\s*:\s*3px\s+solid/,
    'parchment focus-visible required',
  );
  assert.match(
    css,
    /\.vn-choices button:disabled\s*\{[^}]*opacity\s*:\s*0\.55[^}]*cursor\s*:\s*not-allowed/,
    'disabled semantics required',
  );

  for (const skin of skins) {
    const varsBody = blockBody(new RegExp(`\\.skin-${skin.name}\\s*\\{([^}]*)\\}`));
    const vars = {};
    for (const vm of varsBody.matchAll(/(--win-[a-z-]+)\s*:\s*([^;]+);/g)) vars[vm[1]] = vm[2].trim();

    const skinBtnMatch = css.match(new RegExp(`\\.skin-${skin.name} \\.vn-choices button\\s*\\{([^}]*)\\}`));
    const selRe = new RegExp(`\\.skin-${skin.name} \\.vn-choices button:is\\([^)]+\\):not\\(:disabled\\)\\s*\\{([^}]*)\\}`);
    const skinSelMatch = css.match(selRe);
    const skinKeyMatch = css.match(new RegExp(`\\.skin-${skin.name} \\.vn-choice-key\\s*\\{([^}]*)\\}`));

    const btnBgRaw = prop(skinBtnMatch?.[1] || '', 'background') || prop(baseBtn, 'background');
    const btnBg = blend(parseRgba(resolveVar(btnBgRaw, vars)), skin.base);
    const btnFg = parseRgba(resolveVar(prop(skinBtnMatch?.[1] || '', 'color') || prop(baseBtn, 'color'), vars));
    const btnBrdRaw = prop(skinBtnMatch?.[1] || '', 'border-color') || prop(baseBtn, 'border-color');
    const btnBorder = blend(parseRgba(resolveVar(btnBrdRaw, vars)), skin.base);
    assert.ok(cr(btnFg, btnBg) >= 4.5, `${skin.name} inactive text contrast ${cr(btnFg, btnBg).toFixed(2)} < 4.5`);
    assert.ok(cr(btnBorder, skin.base) >= 3.0, `${skin.name} inactive border contrast ${cr(btnBorder, skin.base).toFixed(2)} < 3.0`);

    const selBgRaw = prop(skinSelMatch?.[1] || '', 'background') || prop(baseSel, 'background');
    const selBg = blend(parseRgba(resolveVar(selBgRaw, vars)), skin.base);
    const selFg = parseRgba(resolveVar(prop(skinSelMatch?.[1] || '', 'color') || prop(baseSel, 'color'), vars));
    const selBrdRaw = prop(skinSelMatch?.[1] || '', 'border-color') || prop(baseSel, 'border-color');
    const selBorder = blend(parseRgba(resolveVar(selBrdRaw, vars)), skin.base);
    assert.ok(cr(selFg, selBg) >= 4.5, `${skin.name} selected text contrast ${cr(selFg, selBg).toFixed(2)} < 4.5`);
    assert.ok(cr(selBorder, skin.base) >= 3.0, `${skin.name} selected border contrast ${cr(selBorder, skin.base).toFixed(2)} < 3.0`);

    const keyBg = blend(parseRgba(resolveVar(prop(skinKeyMatch?.[1] || '', 'background') || prop(baseKey, 'background'), vars)), btnBg);
    const keyFg = parseRgba(resolveVar(prop(skinKeyMatch?.[1] || '', 'color') || prop(baseKey, 'color'), vars));
    assert.ok(cr(keyFg, keyBg) >= 4.5, `${skin.name} choice-key contrast ${cr(keyFg, keyBg).toFixed(2)} < 4.5`);
  }
});

test('FEST-CSS VN toast status colors meet WCAG AA contrast across all four windowskins', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'static', 'mondstadt_rpg.css'), 'utf8');
  const parseRgba = (s) => {
    const t = String(s || '').trim();
    if (t.startsWith('#')) {
      const h = t.slice(1);
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
    }
    const m = t.match(/rgba?\(([^)]+)\)/);
    assert.ok(m, `expected color value, got: ${s}`);
    const p = m[1].split(',').map((x) => parseFloat(x.trim()));
    return [p[0], p[1], p[2], p.length >= 4 ? p[3] : 1];
  };
  const blend = (fg, bg) => {
    const a = fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  };
  const lum = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const cr = (c1, c2) => {
    const l1 = lum(c1);
    const l2 = lum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const blockBody = (re) => {
    const m = css.match(re);
    assert.ok(m, `missing CSS block for ${re}`);
    return m[1];
  };
  const prop = (body, name) => {
    const m = body.match(new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+)`));
    return m ? m[1].trim() : null;
  };
  const resolveVar = (val, vars) => {
    if (!val) return null;
    const m = val.match(/^var\((--[^,)]+)(?:,\s*(.+))?\)$/);
    if (!m) return val;
    return vars[m[1]] || (m[2] ? resolveVar(m[2].trim(), vars) : null);
  };
  const toastBase = blockBody(/\.vn-toast\s*\{([^}]*)\}/);
  const toastOk = blockBody(/\.vn-toast\[data-tone="success"\]\s*\{([^}]*)\}/);
  const toastErr = blockBody(/\.vn-toast\[data-tone="error"\]\s*\{([^}]*)\}/);
  const toastNeu = blockBody(/\.vn-toast\[data-tone="neutral"\]\s*\{([^}]*)\}/);
  assert.match(
    css,
    /\.vn-toast:empty\s*\{\s*padding:\s*0;\s*border-width:\s*0;\s*background:\s*transparent;\s*\}/,
    'empty toast stays in live region without pill chrome',
  );
  assert.equal(/color\s*:\s*var\(--teal\)/.test(toastBase), false, '.vn-toast must not use dark --teal');
  const skins = [
    { name: 'gilded', base: parseRgba('#0d151e') },
    { name: 'jade', base: parseRgba('#0c161c') },
    { name: 'obsidian', base: parseRgba('#0c121c') },
    { name: 'parchment', base: parseRgba('#e6dbc5') },
  ];
  const tones = [
    { name: 'default', body: toastBase },
    { name: 'neutral', body: toastNeu },
    { name: 'success', body: toastOk },
    { name: 'error', body: toastErr },
  ];
  for (const skin of skins) {
    const varsBody = blockBody(new RegExp(`\\.skin-${skin.name}\\s*\\{([^}]*)\\}`));
    const vars = {};
    for (const vm of varsBody.matchAll(/(--win-[a-z-]+)\s*:\s*([^;]+);/g)) vars[vm[1]] = vm[2].trim();
    for (const tone of tones) {
      const fg = parseRgba(resolveVar(prop(tone.body, 'color'), vars));
      const bgRaw = parseRgba(resolveVar(prop(tone.body, 'background'), vars));
      const brdRaw = prop(tone.body, 'border-color')
        || prop(tone.body, 'border')?.replace(/^1px\s+solid\s+/, '');
      const brd = parseRgba(resolveVar(brdRaw, vars));
      const effBg = blend(bgRaw, skin.base);
      const effBgWhite = blend(bgRaw, parseRgba('#ffffff'));
      const effBgBlack = blend(bgRaw, parseRgba('#000000'));
      assert.ok(cr(fg, effBg) >= 4.5, `${skin.name} toast ${tone.name} contrast ${cr(fg, effBg).toFixed(2)} < 4.5`);
      assert.ok(cr(fg, effBgWhite) >= 4.5, `${skin.name} toast ${tone.name} over #fff ${cr(fg, effBgWhite).toFixed(2)}`);
      assert.ok(cr(fg, effBgBlack) >= 4.5, `${skin.name} toast ${tone.name} over #000 ${cr(fg, effBgBlack).toFixed(2)}`);
      assert.ok(cr(brd, skin.base) >= 3.0, `${skin.name} toast ${tone.name} border ${cr(brd, skin.base).toFixed(2)} < 3.0`);
    }
  }
  for (const [i, line] of css.split(/\r?\n/).entries()) {
    assert.ok([...line].length <= 140, `mondstadt_rpg.css:${i + 1} exceeds 140 chars`);
  }
});

test('FEST-CONFIG director can tune witnessThreshold via /api/festival/config and persist across restart', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-fest-cfg-'));
  const cfg = {
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  };
  const srv1 = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv1.start(0);
    const base = `http://127.0.0.1:${port}`;

    // Invalid witnessThreshold (< 1 or non-integer) fails closed
    const bad = await fetch(`${base}/api/festival/config`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ witnessThreshold: 0 }),
    });
    assert.equal(bad.status, 400);

    // Valid update sets threshold to 1 -> single witness freezes event ACCEPTED_BY_WIND
    const okCfg = await (await fetch(`${base}/api/festival/config`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ witnessThreshold: 1 }),
    })).json();
    assert.equal(okCfg.ok, true);
    assert.equal(okCfg.config.witnessThreshold, 1);

    const wit = await (await fetch(`${base}/api/festival/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'w-1', actorId: 'actor_b', type: 'WITNESS_EVENT', targetRef: 'inv_morning_poem' }),
    })).json();
    assert.equal(wit.ok, true);
    assert.ok(wit.settlement.addedFacts.some((f) => f.kind === 'WITNESS_FROZEN' && f.status === 'ACCEPTED_BY_WIND'),
      'witnessThreshold=1 must freeze on first witness');
  } finally {
    await srv1.stop();
  }

  // Restart -> witnessThreshold=1 persisted
  const srv2 = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv2.start(0);
    const snap = await (await fetch(`http://127.0.0.1:${port}/api/festival/state?viewerId=player`)).json();
    assert.equal(snap.ok, true);
    assert.equal(snap.config?.witnessThreshold, 1);
  } finally {
    await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
