// quality_review_panel.js - Minimal anonymous blind review UI panel (R15 Phase 3).
// Displays blinded A/B card pair (btk_* tokens only, zero author/model/real-id DOM attributes),
// deterministic Bradley-Terry ranking with anonymous codenames, and append-only negative results.

const CODENAMES = Object.freeze([
  '甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸',
  '子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉',
]);

export function formatAnonymousCandidateLabel(index) {
  const i = Number.isSafeInteger(index) && index >= 0 ? index : 0;
  if (i < CODENAMES.length) return `候选${CODENAMES[i]}`;
  return `候选#${i + 1}`;
}

export function createQualityReviewState() {
  return {
    loading: false,
    loaded: false,
    submitting: false,
    error: '',
    notice: '',
    pair: null,
    selectedSlot: '',
    negativeFlag: false,
    ranking: null,
    negative: null,
    codenameMap: new Map(),
  };
}

function getOrAssignCodename(state, key) {
  if (!state.codenameMap || !(state.codenameMap instanceof Map)) {
    state.codenameMap = new Map();
  }
  const mapKey = String(key || 'unknown');
  if (!state.codenameMap.has(mapKey)) {
    state.codenameMap.set(mapKey, formatAnonymousCandidateLabel(state.codenameMap.size));
  }
  return state.codenameMap.get(mapKey);
}

const mkEl = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    if (typeof child === 'object' && typeof child.nodeType === 'number') node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
  return node;
};

export function sanitizePairForDom(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.cards)) return null;
  const cards = raw.cards.slice(0, 2).map((c, idx) => ({
    slot: c?.slot === 'B' ? 'B' : (c?.slot === 'A' ? 'A' : (idx === 0 ? 'A' : 'B')),
    blindToken: String(c?.blindToken || ''),
    text: String(c?.text || ''),
  }));
  if (cards.length < 2 || !cards[0].blindToken || !cards[1].blindToken) return null;
  return {
    pairId: String(raw.pairId || ''),
    cards,
  };
}

export function sanitizeRankingRows(state, raw) {
  const rows = Array.isArray(raw?.ranking) ? raw.ranking : [];
  return rows.map((row, idx) => {
    const anonKey = row?.candidateId || `row_${idx}`;
    const label = getOrAssignCodename(state, anonKey);
    return {
      rank: Number(row?.rank) || idx + 1,
      label,
      score: Number.isFinite(Number(row?.score)) ? Number(row.score).toFixed(4) : '0.0000',
      wins: Number(row?.wins) || 0,
      losses: Number(row?.losses) || 0,
      draws: Number(row?.draws) || 0,
      negativeFlagCount: Number(row?.negativeFlagCount) || 0,
    };
  });
}

export async function loadQualityReviewData(state, fetchFn = fetch, opts = {}) {
  if (state.loading) return state;
  state.loading = true;
  state.error = '';
  try {
    const pairIdxParam = Number.isSafeInteger(opts.pairIndex) ? `?pairIndex=${opts.pairIndex}` : '';
    const [pairRes, rankRes, negRes] = await Promise.all([
      fetchFn(`/api/quality/blind-pair${pairIdxParam}`, { cache: 'no-store' })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
        .catch((err) => ({ ok: false, status: 0, error: err?.message || 'FETCH_FAILED' })),
      fetchFn('/api/quality/ranking', { cache: 'no-store' })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
        .catch((err) => ({ ok: false, status: 0, error: err?.message || 'FETCH_FAILED' })),
      fetchFn('/api/quality/negative', { cache: 'no-store' })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
        .catch((err) => ({ ok: false, status: 0, error: err?.message || 'FETCH_FAILED' })),
    ]);

    if (pairRes.ok && pairRes.data?.ok) {
      state.pair = sanitizePairForDom(pairRes.data);
      state.selectedSlot = '';
    } else if (pairRes.status !== 409) {
      state.error = pairRes.data?.code || pairRes.error || `HTTP_${pairRes.status}`;
    } else {
      state.pair = null;
    }

    if (rankRes.ok && rankRes.data?.ok) {
      state.ranking = rankRes.data;
    }
    if (negRes.ok && negRes.data?.ok) {
      state.negative = negRes.data;
    }
    state.loaded = true;
  } finally {
    state.loading = false;
  }
  return state;
}

export async function refreshQualityRanking(state, fetchFn = fetch) {
  const rankRes = await fetchFn('/api/quality/ranking', { cache: 'no-store' })
    .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
    .catch((err) => ({ ok: false, status: 0, error: err?.message || 'FETCH_FAILED' }));
  if (rankRes.ok && rankRes.data?.ok) {
    state.ranking = rankRes.data;
    state.notice = `已重新计算排序（共 ${rankRes.data.verdictCount ?? 0} 条判定）`;
  } else {
    state.error = rankRes.data?.code || rankRes.error || `HTTP_${rankRes.status}`;
  }
  return state.ranking;
}

export async function submitQualityVerdict(state, fetchFn = fetch) {
  if (!state.pair || !state.selectedSlot || state.submitting) return null;
  const winnerCard = state.pair.cards.find((c) => c.slot === state.selectedSlot);
  const loserCard = state.pair.cards.find((c) => c.slot !== state.selectedSlot);
  if (!winnerCard || !loserCard) return null;

  state.submitting = true;
  state.error = '';
  state.notice = '';
  try {
    const commandId = `qr_${Date.now()}_${state.selectedSlot}`;
    const res = await fetchFn('/api/quality/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairId: state.pair.pairId,
        winnerToken: winnerCard.blindToken,
        loserToken: loserCard.blindToken,
        negative: Boolean(state.negativeFlag),
        commandId,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      state.error = data?.code || `HTTP_${res.status}`;
      return null;
    }
    state.notice = `已记录匿名判定（累计 ${data.totalVerdicts ?? 0} 条）`;
    state.negativeFlag = false;
    state.selectedSlot = '';
    await loadQualityReviewData(state, fetchFn);
    return data;
  } finally {
    state.submitting = false;
  }
}

export function renderQualityReviewPanel(state, rerender, opts = {}) {
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : fetch;
  const wrap = mkEl('section', {
    id: 'qr-blind-review-panel',
    class: 'qr-panel',
    'aria-label': '匿名盲评与质量排序面板',
    'data-qr-loaded': state.loaded ? '1' : '0',
    'data-qr-blinded': 'true',
  });

  const head = mkEl('div', { class: 'qr-head' },
    mkEl('div', { class: 'qr-title-wrap' },
      mkEl('h3', { class: 'qr-title' }, '匿名盲评与质量排序'),
      mkEl('span', { class: 'qr-sub' },
        '双盲对比卡片（已隐去来源与模型标识），排序基于确定性 Bradley-Terry 算法；负结果只追加不删除。'),
    ),
    mkEl('div', { class: 'qr-actions' },
      mkEl('button', {
        type: 'button',
        id: 'qr-refresh-btn',
        class: 'qr-btn',
      }, state.loading ? '读取中…' : '刷新配对'),
      mkEl('button', {
        type: 'button',
        id: 'qr-recompute-btn',
        class: 'qr-btn',
      }, '重新计算'),
    ),
  );
  head.querySelector('#qr-refresh-btn')?.addEventListener('click', () => {
    loadQualityReviewData(state, fetchFn).then(() => { if (typeof rerender === 'function') rerender(); });
  });
  head.querySelector('#qr-recompute-btn')?.addEventListener('click', () => {
    refreshQualityRanking(state, fetchFn).then(() => { if (typeof rerender === 'function') rerender(); });
  });
  wrap.append(head);

  if (state.error) {
    wrap.append(mkEl('div', { id: 'qr-error', class: 'qr-alert', role: 'alert' }, `操作失败：${state.error}`));
  }
  if (state.notice) {
    wrap.append(mkEl('div', { id: 'qr-notice', class: 'qr-notice', role: 'status' }, state.notice));
  }

  // 1) Blinded A/B comparison pair card (strictly no reverse-lookup attributes)
  const pairBox = mkEl('div', { id: 'qr-pair-section', class: 'qr-section' },
    mkEl('h4', { class: 'qr-sec-title' }, '盲化配对对比'),
  );
  if (!state.pair) {
    pairBox.append(mkEl('div', { class: 'qr-empty' },
      state.loading ? '正在抽取盲评配对…' : '当前可用文本不足两段，无法生成盲评配对。'));
  } else {
    const grid = mkEl('div', { id: 'qr-pair-grid', class: 'qr-pair-grid' });
    for (const card of state.pair.cards) {
      const isSelected = state.selectedSlot === card.slot;
      const cardEl = mkEl('div', {
        class: `qr-card${isSelected ? ' is-selected' : ''}`,
        'data-blind-slot': card.slot,
        'data-blind-token': card.blindToken,
      },
      mkEl('div', { class: 'qr-card-head' },
        mkEl('span', { class: 'qr-card-label' }, `选项 ${card.slot}`),
        mkEl('span', { class: 'qr-token-badge' }, card.blindToken),
      ),
      mkEl('p', { class: 'qr-card-text' }, card.text),
      mkEl('button', {
        type: 'button',
        id: `qr-pick-${card.slot}`,
        class: `qr-pick-btn${isSelected ? ' is-selected' : ''}`,
        'data-blind-token': card.blindToken,
        'aria-pressed': String(isSelected),
      }, isSelected ? `已选 ${card.slot} 更好` : `选择 ${card.slot} 更好`),
      );
      cardEl.querySelector('button')?.addEventListener('click', () => {
        state.selectedSlot = card.slot;
        if (typeof rerender === 'function') rerender();
      });
      grid.append(cardEl);
    }
    const negCheck = mkEl('input', {
      type: 'checkbox',
      id: 'qr-negative-flag',
      ...(state.negativeFlag ? { checked: 'checked' } : {}),
    });
    negCheck.addEventListener('change', () => {
      state.negativeFlag = Boolean(negCheck.checked);
    });
    const submitBtn = mkEl('button', {
      type: 'button',
      id: 'qr-submit-verdict',
      class: 'qr-btn is-primary',
      disabled: !state.selectedSlot || state.submitting,
    }, state.submitting ? '提交中…' : '提交判定');
    submitBtn.addEventListener('click', () => {
      submitQualityVerdict(state, fetchFn).then(() => { if (typeof rerender === 'function') rerender(); });
    });
    const bar = mkEl('div', { class: 'qr-submit-bar' },
      mkEl('label', { for: 'qr-negative-flag', class: 'qr-check-label' }, negCheck, '标记落败方为负结果（永久保留）'),
      submitBtn,
    );
    pairBox.append(grid, bar);
  }
  wrap.append(pairBox);

  // 2) Anonymous ranking section
  const rankBox = mkEl('div', { id: 'qr-ranking-section', class: 'qr-section' },
    mkEl('h4', { class: 'qr-sec-title' }, '匿名质量排序'),
  );
  const rows = sanitizeRankingRows(state, state.ranking);
  if (rows.length === 0) {
    rankBox.append(mkEl('div', { id: 'qr-ranking-empty', class: 'qr-empty' }, '暂无判定记录，提交盲评后生成排序。'));
  } else {
    const list = mkEl('ol', { id: 'qr-ranking-list', class: 'qr-rank-list' });
    for (const row of rows) {
      list.append(mkEl('li', { class: 'qr-rank-row' },
        mkEl('span', { class: 'qr-rank-pos' }, `#${row.rank}`),
        mkEl('span', { class: 'qr-rank-name' }, row.label),
        mkEl('span', { class: 'qr-rank-score' }, `分数 ${row.score}`),
        mkEl('span', { class: 'qr-rank-stats' }, `胜${row.wins} / 负${row.losses}`),
        row.negativeFlagCount > 0
          ? mkEl('span', { class: 'qr-neg-tag' }, `负标 ${row.negativeFlagCount}`)
          : null,
      ));
    }
    rankBox.append(list);
  }
  wrap.append(rankBox);

  // 3) Append-only negative results section (strictly no delete button)
  const negBox = mkEl('div', { id: 'qr-negative-section', class: 'qr-section' },
    mkEl('div', { class: 'qr-neg-head' },
      mkEl('h4', { class: 'qr-sec-title' }, '负结果档案（只追加，不可删除）'),
      mkEl('span', { class: 'qr-policy-badge' }, 'append_only'),
    ),
  );
  const negData = state.negative || {};
  const negVerdicts = Array.isArray(negData.negativeVerdicts) ? negData.negativeVerdicts : [];
  const underperf = Array.isArray(negData.underperformingCandidates) ? negData.underperformingCandidates : [];
  if (negVerdicts.length === 0 && underperf.length === 0) {
    negBox.append(mkEl('div', { id: 'qr-negative-empty', class: 'qr-empty' }, '当前无负结果记录。'));
  } else {
    const negList = mkEl('ul', { id: 'qr-negative-list', class: 'qr-neg-list' });
    for (const u of underperf) {
      const label = getOrAssignCodename(state, u.candidateId);
      negList.append(mkEl('li', { class: 'qr-neg-item' },
        mkEl('strong', { class: 'qr-neg-name' }, label),
        mkEl('span', { class: 'qr-neg-meta' },
          `胜${u.wins ?? 0} / 负${u.losses ?? 0} · 负向标记 ${u.negativeFlagCount ?? 0}`),
      ));
    }
    for (const v of negVerdicts) {
      const loserLabel = getOrAssignCodename(state, v.loserId);
      negList.append(mkEl('li', { class: 'qr-neg-item is-verdict' },
        mkEl('span', { class: 'qr-neg-name' }, `${loserLabel} 落败记录`),
        mkEl('span', { class: 'qr-neg-meta' }, v.at ? String(v.at).slice(0, 19).replace('T', ' ') : '已归档'),
      ));
    }
    negBox.append(negList);
  }
  wrap.append(negBox);
  return wrap;
}
