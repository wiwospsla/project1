// Schema-driven style pack panel renderer (pure browser ESM, zero deps, zero network calls).
// Unique export: renderStylePackPanel(host, { catalog, selection, scope, capabilities, callbacks }).
// Strictly enforces four control factories matching STYLE_PARAM_TYPES: number, select, boolean, enum.

const STYLE_PARAM_TYPES = Object.freeze(['number', 'select', 'boolean', 'enum']);
const VALID_PARAM_TYPES = new Set(STYLE_PARAM_TYPES);
const ALLOWED_PARAM_TYPE_SET = VALID_PARAM_TYPES;

const STYLE_PARAM_LABELS = Object.freeze({
  restraint: '克制',
  action_ratio: '动作占比',
  keep_silence: '保留留白',
  detail_focus: '细节侧重',
  clarity: '直白度',
  dialogue_density: '对白密度',
  explicit_intent: '显式意图',
  pacing: '节奏',
  echo_strength: '回响强度',
  callback_window: '回响窗口',
  motif_strict: '母题严格度',
  style: '风格',
  formality: '正式度',
  defense_mode: '防御方式',
  keep_honorifics: '保留敬称',
  reply_length: '回复长度',
  shot_tempo: '镜头节奏',
  motion_level: '动态强度',
  subtitle_mode: '字幕模式',
  soft_transition: '柔和转场',
  layout_preset: '版式预设',
  font_scale: '字号缩放',
  show_annotations: '显示批注',
  density_mode: '密度模式',
});

const STYLE_DOMAIN_LABELS = Object.freeze({
  narrative: '故事',
  persona: '人物',
  visual: '演出',
  editorial: '版式',
});

function formatParamLabel(paramId) {
  if (typeof paramId !== 'string') return String(paramId ?? '');
  return Object.hasOwn(STYLE_PARAM_LABELS, paramId) ? STYLE_PARAM_LABELS[paramId] : paramId;
}

function formatDomainLabel(domain) {
  const key = domain || 'general';
  return Object.hasOwn(STYLE_DOMAIN_LABELS, key) ? STYLE_DOMAIN_LABELS[key] : String(key);
}

function formatParamValue(value) {
  if (value === undefined) return '未设置';
  if (typeof value === 'boolean') return value ? '开启' : '关闭';
  return String(value);
}

function formatParamsSnapshot(params) {
  const formatted = {};
  for (const [key, value] of Object.entries(params)) {
    formatted[key] = typeof value === 'boolean' ? formatParamValue(value) : value;
  }
  return JSON.stringify(formatted, null, 2);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

function createEl(doc, tag, cls = '', text = '') {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== '') node.textContent = text;
  return node;
}

function normalizeParams(rawParams) {
  if (Array.isArray(rawParams)) {
    return rawParams
      .filter((item) => isPlainObject(item) && typeof item.id === 'string' && item.id.trim() !== '')
      .map((item) => ({ ...item, id: item.id.trim() }));
  }
  if (isPlainObject(rawParams)) {
    return Object.entries(rawParams)
      .filter(([key, spec]) => key.trim() !== '' && isPlainObject(spec))
      .map(([key, spec]) => ({ ...spec, id: key.trim() }));
  }
  return [];
}

function readSelectionEntry(selection, packId) {
  const packs = Array.isArray(selection?.packs) ? selection.packs : [];
  for (const entry of packs) {
    if (!isPlainObject(entry)) continue;
    const id = entry.packId || entry.id || '';
    if (id === packId) return entry;
  }
  return null;
}

function buildInitialDraft(catalog, selection) {
  const packs = [];
  for (const pack of catalog) {
    if (!isPlainObject(pack) || typeof pack.id !== 'string' || !pack.id.trim()) continue;
    const packId = pack.id.trim();
    const existing = readSelectionEntry(selection, packId);
    const paramsList = normalizeParams(pack.params);
    const values = {};
    for (const spec of paramsList) {
      if (!ALLOWED_PARAM_TYPE_SET.has(spec.type)) continue;
      const savedVal = existing && isPlainObject(existing.params) ? existing.params[spec.id] : undefined;
      if (savedVal !== undefined) {
        values[spec.id] = savedVal;
      } else if (spec.default !== undefined) {
        values[spec.id] = spec.default;
      } else if (spec.type === 'boolean') {
        values[spec.id] = false;
      }
    }
    packs.push({
      packId,
      packVersion: typeof pack.packVersion === 'string' ? pack.packVersion : '1.0.0',
      enabled: existing && typeof existing.enabled === 'boolean' ? existing.enabled : Boolean(existing),
      params: values,
    });
  }
  return {
    packs,
    selectionHash: typeof selection?.selectionHash === 'string' ? selection.selectionHash : '',
    rev: Number.isInteger(selection?.rev) ? selection.rev : 0,
  };
}

function isSpecRenderable(spec) {
  if (!isPlainObject(spec) || !ALLOWED_PARAM_TYPE_SET.has(spec.type)) {
    return { ok: false, reason: `该参数类型 ${String(spec?.type ?? 'unknown')} 不是可调控件，本面板不提供自由文本输入` };
  }
  if (spec.type === 'number') {
    if (!isFiniteNum(spec.min) || !isFiniteNum(spec.max) || spec.min > spec.max) {
      return { ok: false, reason: '参数定义不完整' };
    }
    return { ok: true, reason: '' };
  }
  if (spec.type === 'select' || spec.type === 'enum') {
    if (!Array.isArray(spec.options) || spec.options.length === 0) {
      return { ok: false, reason: '参数定义不完整' };
    }
    return { ok: true, reason: '' };
  }
  if (spec.type === 'boolean') {
    return { ok: true, reason: '' };
  }
  return { ok: false, reason: '参数定义不完整' };
}

function makeSegmentedGroup(doc, spec, currentVal, disabled, onPick) {
  const group = createEl(doc, 'div', 'spp-segmented');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', spec.label || spec.id);
  const buttons = [];
  const options = spec.options;
  const syncPressed = (activeVal) => {
    for (const entry of buttons) {
      entry.btn.setAttribute('aria-pressed', entry.value === activeVal ? 'true' : 'false');
    }
  };
  for (const opt of options) {
    const btn = createEl(doc, 'button', 'spp-seg-btn', String(opt));
    btn.type = 'button';
    btn.disabled = disabled;
    btn.setAttribute('aria-pressed', opt === currentVal ? 'true' : 'false');
    btn.addEventListener('click', () => {
      if (disabled) return;
      syncPressed(opt);
      onPick(opt);
    });
    buttons.push({ btn, value: opt });
    group.append(btn);
  }
  return group;
}

// Control factory 1/4: number -> <input type="range"> + <output> (never type="number")
function renderNumberControl(doc, spec, value, disabled, onValue) {
  const wrap = createEl(doc, 'div', 'spp-ctrl-range');
  const min = spec.min;
  const max = spec.max;
  const step = isFiniteNum(spec.step) && spec.step > 0 ? spec.step : 1;
  const initial = isFiniteNum(value) ? Math.min(max, Math.max(min, value)) : min;
  const range = createEl(doc, 'input', 'spp-range');
  range.type = 'range';
  range.min = String(min);
  range.max = String(max);
  range.step = String(step);
  range.value = String(initial);
  range.disabled = disabled;
  range.setAttribute('aria-label', spec.label || spec.id);
  const output = createEl(doc, 'output', 'spp-range-output', String(initial));
  range.addEventListener('input', () => {
    const next = Number(range.value);
    if (!isFiniteNum(next)) return;
    output.textContent = String(next);
    onValue(next);
  });
  wrap.append(range, output);
  return wrap;
}

// Control factory 2/4: select -> options <= 4 segmented buttons, else <select>
function renderSelectControl(doc, spec, value, disabled, onValue) {
  const options = spec.options;
  const initial = options.includes(value)
    ? value
    : (options.includes(spec.default) ? spec.default : options[0]);
  if (options.length <= 4) {
    return makeSegmentedGroup(doc, spec, initial, disabled, onValue);
  }
  const select = createEl(doc, 'select', 'spp-select');
  select.disabled = disabled;
  select.setAttribute('aria-label', spec.label || spec.id);
  options.forEach((opt, idx) => {
    const optEl = createEl(doc, 'option', '', String(opt));
    optEl.value = String(idx);
    if (opt === initial) optEl.selected = true;
    select.append(optEl);
  });
  select.addEventListener('change', () => {
    const idx = Number(select.value);
    if (Number.isInteger(idx) && idx >= 0 && idx < options.length) {
      onValue(options[idx]);
    }
  });
  return select;
}

// Control factory 3/4: enum -> always segmented button group
function renderEnumControl(doc, spec, value, disabled, onValue) {
  const options = spec.options;
  const initial = options.includes(value)
    ? value
    : (options.includes(spec.default) ? spec.default : options[0]);
  return makeSegmentedGroup(doc, spec, initial, disabled, onValue);
}

// Control factory 4/4: boolean -> <input type="checkbox"> + label
function renderBooleanControl(doc, spec, value, disabled, onValue) {
  const wrap = createEl(doc, 'label', 'spp-ctrl-bool');
  const checkbox = createEl(doc, 'input', 'spp-checkbox');
  checkbox.type = 'checkbox';
  const missingDefault = spec.default === undefined;
  const initial = typeof value === 'boolean' ? value : (missingDefault ? false : Boolean(spec.default));
  checkbox.checked = initial;
  checkbox.disabled = disabled;
  checkbox.setAttribute('aria-label', spec.label || spec.id);
  const text = createEl(doc, 'span', 'spp-bool-label', spec.label || spec.id);
  wrap.append(checkbox, text);
  if (missingDefault) {
    wrap.append(createEl(doc, 'span', 'spp-badge-muted', '未设默认'));
  }
  checkbox.addEventListener('change', () => {
    onValue(Boolean(checkbox.checked));
  });
  return wrap;
}

const CONTROL_FACTORIES = Object.freeze({
  number: renderNumberControl,
  select: renderSelectControl,
  enum: renderEnumControl,
  boolean: renderBooleanControl,
});

function renderTechDetails(doc, summaryText, rows) {
  const clean = rows.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
  if (!clean.length) return null;
  const det = createEl(doc, 'details', 'spp-tech-details');
  det.append(createEl(doc, 'summary', 'spp-tech-summary', summaryText));
  const dl = createEl(doc, 'dl', 'spp-tech-list');
  for (const [k, v] of clean) {
    const row = createEl(doc, 'div', 'spp-tech-row');
    row.append(createEl(doc, 'dt', '', k), createEl(doc, 'dd', '', String(v)));
    dl.append(row);
  }
  det.append(dl);
  return det;
}

function buildMetaCopy(pack) {
  const paramsList = normalizeParams(pack.params);
  let renderableCount = 0;
  const checks = paramsList.map((spec) => {
    const check = isSpecRenderable(spec);
    if (check.ok) renderableCount += 1;
    return { spec, check };
  });
  return {
    pack,
    paramsList,
    checks,
    renderableCount,
    renderable: paramsList.length > 0 && renderableCount > 0,
  };
}

function cloneDraft(draft) {
  return {
    rev: draft.rev,
    selectionHash: draft.selectionHash,
    packs: draft.packs.map((p) => ({
      packId: p.packId,
      packVersion: p.packVersion,
      enabled: p.enabled,
      params: { ...p.params },
    })),
  };
}

export function renderStylePackPanel(host, options = {}) {
  if (!host || typeof host.replaceChildren !== 'function') {
    throw new TypeError('renderStylePackPanel requires a DOM host element');
  }
  const doc = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) {
    throw new Error('renderStylePackPanel requires an active Document');
  }

  const catalog = Array.isArray(options.catalog) ? options.catalog : [];
  const selection = isPlainObject(options.selection) ? options.selection : null;
  const scope = isPlainObject(options.scope) ? options.scope : {};
  const capabilities = isPlainObject(options.capabilities) ? options.capabilities : {};
  const callbacks = isPlainObject(options.callbacks) ? options.callbacks : {};

  const routesReady = capabilities.routesReady !== false;
  const canApply = routesReady && capabilities.canApply !== false;
  const canPreview = routesReady && capabilities.canPreview !== false;

  const packMetas = catalog
    .filter((p) => isPlainObject(p) && typeof p.id === 'string' && p.id.trim() !== '')
    .map((p) => buildMetaCopy(p));

  const draft = buildInitialDraft(catalog, selection);
  const draftById = new Map(draft.packs.map((entry) => [entry.packId, entry]));

  const hasAnyRenderable = packMetas.some((m) => m.renderable);
  let activePackId = packMetas[0]?.pack.id || '';
  let previewTab = 'diff';

  const root = createEl(doc, 'section', 'spp-root');
  root.setAttribute('aria-label', '风格参数面板');

  const header = createEl(doc, 'div', 'spp-header');
  const titleWrap = createEl(doc, 'div', 'spp-title-wrap');
  const title = createEl(doc, 'h3', 'spp-title', '风格参数');
  const scopeText = scope.scopeType || scope.scopeId
    ? `作用域：${[scope.scopeType, scope.scopeId].filter(Boolean).join(' / ')}`
    : '作用域：当前默认';
  const scopeBadge = createEl(doc, 'span', 'spp-scope', scopeText);
  titleWrap.append(title, scopeBadge);
  header.append(titleWrap);

  if (typeof callbacks.onOpenLibrary === 'function') {
    const libBtn = createEl(doc, 'button', 'spp-btn spp-btn-link', '打开风格库');
    libBtn.type = 'button';
    libBtn.addEventListener('click', () => callbacks.onOpenLibrary());
    header.append(libBtn);
  }
  root.append(header);

  if (!routesReady) {
    const degraded = createEl(doc, 'div', 'spp-banner spp-banner-warn', '风格服务尚未接通（仅显示定义）');
    degraded.setAttribute('role', 'status');
    root.append(degraded);
  }

  const statusLine = createEl(doc, 'div', 'spp-status');
  statusLine.setAttribute('role', 'status');
  root.append(statusLine);

  const layout = createEl(doc, 'div', 'spp-layout');
  const sidebar = createEl(doc, 'aside', 'spp-pack-list');
  sidebar.setAttribute('aria-label', '风格包列表');
  const mainCol = createEl(doc, 'div', 'spp-main');
  layout.append(sidebar, mainCol);
  root.append(layout);

  const previewSection = createEl(doc, 'div', 'spp-preview');
  const previewTabs = createEl(doc, 'div', 'spp-preview-tabs');
  previewTabs.setAttribute('role', 'tablist');
  const previewBody = createEl(doc, 'div', 'spp-preview-body');
  previewSection.append(previewTabs, previewBody);

  const history = Array.isArray(selection?.history) ? selection.history : [];
  const actionsBar = createEl(doc, 'div', 'spp-actions');
  const footerDiag = createEl(doc, 'div', 'spp-diagnostics');

  function setStatus(message, isError = false) {
    statusLine.textContent = message;
    statusLine.classList.toggle('is-error', isError);
  }

  function renderPreviewArea() {
    previewTabs.replaceChildren();
    const tabs = [
      ['a', 'A 当前生效'],
      ['b', 'B 草稿预览'],
      ['diff', '差异'],
    ];
    for (const [id, label] of tabs) {
      const btn = createEl(doc, 'button', 'spp-tab-btn', label);
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-pressed', previewTab === id ? 'true' : 'false');
      btn.addEventListener('click', () => {
        previewTab = id;
        renderPreviewArea();
      });
      previewTabs.append(btn);
    }
    previewBody.replaceChildren();
    const activeEntry = draftById.get(activePackId);
    const savedEntry = readSelectionEntry(selection, activePackId);
    const savedParams = isPlainObject(savedEntry?.params) ? savedEntry.params : {};
    const draftParams = isPlainObject(activeEntry?.params) ? activeEntry.params : {};
    if (previewTab === 'a') {
      const pre = createEl(doc, 'pre', 'spp-preview-box', formatParamsSnapshot(savedParams));
      previewBody.append(pre);
    } else if (previewTab === 'b') {
      const pre = createEl(doc, 'pre', 'spp-preview-box', formatParamsSnapshot(draftParams));
      previewBody.append(pre);
    } else {
      const keys = [...new Set([...Object.keys(savedParams), ...Object.keys(draftParams)])];
      const changed = keys.filter((k) => savedParams[k] !== draftParams[k]);
      if (!changed.length) {
        previewBody.append(createEl(doc, 'p', 'spp-hint', '当前草稿与已保存配置无差异。'));
      } else {
        const list = createEl(doc, 'ul', 'spp-diff-list');
        for (const key of changed) {
          const item = createEl(doc, 'li', 'spp-diff-item');
          const beforeVal = formatParamValue(savedParams[key]);
          const afterVal = formatParamValue(draftParams[key]);
          item.textContent = `${formatParamLabel(key)}: ${beforeVal} → ${afterVal}`;
          list.append(item);
        }
        previewBody.append(list);
      }
    }
  }

  function renderMainPanel() {
    mainCol.replaceChildren();
    const meta = packMetas.find((m) => m.pack.id === activePackId) || packMetas[0] || null;
    if (!meta) {
      mainCol.append(createEl(doc, 'p', 'spp-empty', '无可调参数'));
      actionsBar.replaceChildren();
      return;
    }

    const { pack, checks, renderable } = meta;
    const entry = draftById.get(pack.id);
    const cardHead = createEl(doc, 'div', 'spp-pack-head');
    const nameWrap = createEl(doc, 'div', 'spp-pack-name-wrap');
    nameWrap.append(
      createEl(doc, 'h4', 'spp-pack-title', pack.label || pack.id),
      createEl(doc, 'span', 'spp-pack-meta', `${formatDomainLabel(pack.domain)} · v${pack.packVersion || '1.0.0'}`),
    );
    cardHead.append(nameWrap);

    if (!renderable) {
      const badge = createEl(doc, 'span', 'spp-badge-warn', 'renderable:false');
      badge.dataset.renderable = 'false';
      cardHead.append(badge);
    } else {
      const enableWrap = createEl(doc, 'label', 'spp-pack-enable');
      const enableBox = createEl(doc, 'input', 'spp-checkbox');
      enableBox.type = 'checkbox';
      enableBox.checked = Boolean(entry?.enabled);
      enableBox.disabled = !canApply;
      enableBox.addEventListener('change', () => {
        if (!entry) return;
        entry.enabled = Boolean(enableBox.checked);
        if (typeof callbacks.onChange === 'function') {
          callbacks.onChange(pack.id, '__enabled__', entry.enabled);
        }
        renderPreviewArea();
      });
      enableWrap.append(enableBox, createEl(doc, 'span', '', '启用此包'));
      cardHead.append(enableWrap);
    }
    mainCol.append(cardHead);

    if (pack.description) {
      mainCol.append(createEl(doc, 'p', 'spp-pack-desc', String(pack.description)));
    }

    const paramsArea = createEl(doc, 'div', 'spp-params');
    paramsArea.dataset.renderable = renderable ? 'true' : 'false';

    if (!checks.length) {
      paramsArea.append(createEl(doc, 'p', 'spp-empty', '无可调参数'));
    } else {
      if (!renderable) {
        paramsArea.append(createEl(doc, 'p', 'spp-empty', '无可调参数'));
      }
      for (const { spec, check } of checks) {
        const row = createEl(doc, 'div', 'spp-param-row');
        row.dataset.paramId = spec.id;
        row.dataset.paramType = String(spec.type ?? 'unknown');
        const label = createEl(doc, 'div', 'spp-param-label', spec.label || spec.id);
        row.append(label);
        if (!check.ok) {
          row.dataset.renderable = 'false';
          const warn = createEl(doc, 'p', 'spp-param-readonly', check.reason);
          row.append(warn);
        } else {
          row.dataset.renderable = 'true';
          const factory = CONTROL_FACTORIES[spec.type];
          const savedEntry = readSelectionEntry(selection, pack.id);
          const initialVal = entry && entry.params[spec.id] !== undefined
            ? entry.params[spec.id]
            : (savedEntry?.params?.[spec.id] ?? spec.default);
          const control = factory(doc, spec, initialVal, !canApply, (val) => {
            if (!entry) return;
            entry.params[spec.id] = val;
            if (typeof callbacks.onChange === 'function') {
              callbacks.onChange(pack.id, spec.id, val);
            }
            renderPreviewArea();
          });
          row.append(control);
        }
        if (spec.description) {
          row.append(createEl(doc, 'p', 'spp-param-desc', String(spec.description)));
        }
        paramsArea.append(row);
      }
    }

    mainCol.append(paramsArea);
    if (renderable && hasAnyRenderable) {
      mainCol.append(previewSection);
      renderPreviewArea();
    }
    renderActions(meta);
  }

  function renderActions(activeMeta) {
    actionsBar.replaceChildren();
    if (!activeMeta || !activeMeta.renderable) {
      return;
    }
    const previewBtn = createEl(doc, 'button', 'spp-btn spp-btn-secondary', 'A/B 对比预览');
    previewBtn.type = 'button';
    previewBtn.disabled = !canPreview;
    previewBtn.addEventListener('click', () => {
      if (!canPreview) return;
      if (typeof callbacks.onPreview === 'function') {
        callbacks.onPreview(cloneDraft(draft));
      }
      setStatus('已发起草稿预览（不写回存档）。');
    });

    const saveBtn = createEl(doc, 'button', 'spp-btn spp-btn-primary', '保存');
    saveBtn.type = 'button';
    saveBtn.disabled = !canApply;
    saveBtn.addEventListener('click', () => {
      if (!canApply) return;
      const expectedRev = Number.isInteger(selection?.rev) ? selection.rev : 0;
      if (typeof callbacks.onApply === 'function') {
        callbacks.onApply(cloneDraft(draft), expectedRev);
      }
    });

    actionsBar.append(previewBtn, saveBtn);

    if (history.length > 1) {
      const prev = history[history.length - 2];
      const targetRev = Number.isInteger(prev?.rev) ? prev.rev : null;
      if (targetRev !== null) {
        const rollbackBtn = createEl(doc, 'button', 'spp-btn spp-btn-ghost', `回滚到 r${targetRev}`);
        rollbackBtn.type = 'button';
        rollbackBtn.disabled = !canApply;
        rollbackBtn.addEventListener('click', () => {
          if (!canApply) return;
          if (typeof callbacks.onRollback === 'function') {
            callbacks.onRollback(targetRev);
          }
        });
        actionsBar.append(rollbackBtn);
      }
    }
  }

  function renderSidebar() {
    sidebar.replaceChildren();
    if (!packMetas.length) {
      sidebar.append(createEl(doc, 'p', 'spp-empty', '暂无风格包定义'));
      return;
    }
    for (const meta of packMetas) {
      const btn = createEl(doc, 'button', 'spp-pack-chip');
      btn.type = 'button';
      btn.dataset.packId = meta.pack.id;
      btn.dataset.renderable = meta.renderable ? 'true' : 'false';
      btn.setAttribute('aria-pressed', meta.pack.id === activePackId ? 'true' : 'false');
      const labelEl = createEl(doc, 'span', 'spp-chip-label', meta.pack.label || meta.pack.id);
      const subEl = createEl(
        doc,
        'span',
        'spp-chip-sub',
        meta.renderable ? formatDomainLabel(meta.pack.domain) : '不可调',
      );
      btn.append(labelEl, subEl);
      btn.addEventListener('click', () => {
        activePackId = meta.pack.id;
        renderSidebar();
        renderMainPanel();
      });
      sidebar.append(btn);
    }
  }

  function renderDiagnostics() {
    footerDiag.replaceChildren();
    const diagRows = [
      ['rev', selection && Number.isInteger(selection.rev) ? `r${selection.rev}` : '未保存'],
      ['selectionHash', typeof selection?.selectionHash === 'string' ? selection.selectionHash : ''],
      ['compilerRev', typeof options.compilerRev === 'string' ? options.compilerRev : ''],
      ['effectHash', typeof options.effectHash === 'string' ? options.effectHash : ''],
    ];
    const details = renderTechDetails(doc, '只读诊断信息', diagRows);
    if (details) footerDiag.append(details);
  }

  renderSidebar();
  renderMainPanel();
  renderDiagnostics();

  root.append(actionsBar, footerDiag);
  host.replaceChildren(root);

  return {
    root,
    getDraft: () => cloneDraft(draft),
    getPackStatus: () => packMetas.map((m) => ({ id: m.pack.id, renderable: m.renderable })),
  };
}
