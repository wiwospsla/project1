import { createHash } from 'node:crypto';

const INVITE_PATTERN = /^(黄昏|晨光|早晨|午后|夜晚|dusk|morning)[：:]\s*(.+)$/;
const RUMOR_PATTERN = /^(传闻|听说|风声|rumor)[：:]\s*(.+)$/;
const MAX_TXT_BYTES = 2 * 1024 * 1024;

export function createDailyRhythmState({ t0 = 0 } = {}) {
  const attrs = Object.freeze({
    vitality: Object.freeze({ anchor: 6200, base: 5000, t0, rate: 2 }),
    ease: Object.freeze({ anchor: 5800, base: 5000, t0, rate: 2 }),
    warmth: Object.freeze({ anchor: 5400, base: 5000, t0, rate: 1 }),
    buzz: Object.freeze({ anchor: 4600, base: 5000, t0, rate: 3 }),
  });

  return Object.freeze({ scale: 10000, attrs });
}

export function readDailyAttribute(state, attr, t = 0) {
  const rec = state?.attrs?.[attr];
  if (!rec || !Object.hasOwn(state.attrs, attr)) return 5000;

  const dt = Math.max(0, Math.floor(t) - rec.t0);
  const d = rec.anchor - rec.base;
  const rem = Math.max(0, Math.abs(d) - rec.rate * dt);

  return Math.max(0, Math.min(10000, rec.base + Math.sign(d) * rem));
}

export function applyDailyEvent(state, { attr, value, delta = 0, t = 0 } = {}) {
  const current = readDailyAttribute(state, attr, t);
  const rec = state?.attrs?.[attr];

  if (!rec || !Object.hasOwn(state.attrs, attr)) return state;

  const nextVal = Math.max(0, Math.min(10000, Number.isInteger(value) ? value : current + delta));
  const updated = Object.freeze({ ...rec, anchor: nextVal, t0: Math.floor(t) });
  const attrs = Object.freeze({ ...state.attrs, [attr]: updated });

  return Object.freeze({ ...state, attrs });
}

function dailyMoodLine(vitality, ease, warmth, buzz) {
  if (vitality < 3500) {
    return '脚步有些倦了，去花架下坐一会儿，听风翻过树叶吧。';
  }

  if (ease < 3500) {
    return '心里还挂着些小事，捧一杯温热的花茶，慢慢理清也好。';
  }

  if (buzz >= 7000 && vitality >= 6000) {
    return '广场上传来轻快的琴声，正好有精神去看看新开的花摊。';
  }

  if (buzz >= 7000) {
    return '街角渐渐热闹起来，沿着安静的小巷散步也很惬意。';
  }

  if (warmth >= 6500) {
    return '刚才那句问候还暖在心头，连迎面吹来的风都柔和了几分。';
  }

  if (warmth < 3500) {
    return '窗台上的小花开了，或许可以摘一朵送给久未见面的朋友。';
  }

  if (ease >= 6000 && vitality >= 6000) {
    return '今天的脚步格外轻快，绕过喷泉去买一块刚出炉的面包吧。';
  }

  if (buzz < 4000) {
    return '街上很安静，能听见风吹动花店门前的小铃铛。';
  }

  return '微风送来淡淡的花香，沿着熟悉的石板路慢慢走着，心里很安稳。';
}

export function snapshotDailyRhythm(state, t = 0) {
  const vitality = readDailyAttribute(state, 'vitality', t);
  const ease = readDailyAttribute(state, 'ease', t);
  const warmth = readDailyAttribute(state, 'warmth', t);
  const buzz = readDailyAttribute(state, 'buzz', t);
  const moodLine = dailyMoodLine(vitality, ease, warmth, buzz);

  return Object.freeze({ t: Math.floor(t), vitality, ease, warmth, buzz, moodLine });
}

export function advanceStoryOrGame({
  hasConflict = false,
  slot = 'morning',
  trustBelief = 0.5,
  inviteId = '',
} = {}) {
  if (!hasConflict) {
    const ambientLine = slot === 'dusk'
      ? '风花节的暮色落在喷泉边，花摊亮起小灯，晚风轻轻吹动彩带。'
      : '风花节的晨风吹过花铺，店主正把带着露水的鲜花摆上窗台。';

    return Object.freeze({ mode: 'DAILY', slot, ambientLine, tree: null });
  }

  const payoffs = Object.freeze({
    keep_promise: Object.freeze({
      trustDelta: 0.12,
      broken: false,
      note: '守约稳固关系，代价是错失另一场邀约',
    }),
    reschedule: Object.freeze({
      trustDelta: -0.22,
      broken: true,
      note: '改约释放当下冲突，但刻下爽约与替补需求',
    }),
    delegate: Object.freeze({
      trustDelta: 0.04,
      broken: false,
      note: '寻替补协调，温和降险但减少亲历见证',
    }),
  });

  const tree = Object.freeze({
    treeId: 'windblume_dusk_choice',
    actors: Object.freeze(['player', 'counterpart']),
    trustBelief,
    moves: Object.freeze(['keep_promise', 'reschedule', 'delegate']),
    payoffs,
  });

  return Object.freeze({ mode: 'GAME', slot, inviteId, tree });
}

export function parseCasualTxtToDraft(rawText = '') {
  if (typeof rawText !== 'string') {
    return Object.freeze({ ok: false, code: 'INVALID_TEXT_TYPE' });
  }

  const byteLength = Buffer.byteLength(rawText, 'utf8');

  if (byteLength > MAX_TXT_BYTES) {
    return Object.freeze({ ok: false, code: 'TXT_TOO_LARGE' });
  }

  if (rawText.includes('\u0000')) {
    return Object.freeze({ ok: false, code: 'INVALID_NUL_BYTE' });
  }

  const sha256 = createHash('sha256').update(rawText, 'utf8').digest('hex');
  const inviteId = 'txt_' + sha256.slice(0, 8);
  const lines = rawText.split(/\r?\n/);
  const proposals = [];
  const rawLines = [];

  let byteOffset = 0;
  let charOffset = 0;

  for (const quote of lines) {
    const startByte = byteOffset;
    const endByte = startByte + Buffer.byteLength(quote, 'utf8');
    const lineEnd = charOffset + quote.length;
    const separatorLength = lineEnd >= rawText.length ? 0 : rawText.startsWith('\r\n', lineEnd) ? 2 : 1;

    byteOffset = endByte + separatorLength;
    charOffset = lineEnd + separatorLength;

    if (!quote.trim()) continue;

    const inviteMatch = INVITE_PATTERN.exec(quote);

    if (inviteMatch && inviteMatch[2].trim()) {
      const prefix = inviteMatch[1];
      const slot = prefix === '黄昏' || prefix === 'dusk' || prefix === '夜晚' ? 'dusk' : 'morning';

      proposals.push(Object.freeze({
        kind: 'invite',
        slot,
        title: inviteMatch[2].trim(),
        rumor: '',
        quote,
        startByte,
        endByte,
        inviteId,
      }));

      continue;
    }

    const rumorMatch = RUMOR_PATTERN.exec(quote);

    if (rumorMatch && rumorMatch[2].trim()) {
      proposals.push(Object.freeze({
        kind: 'rumor',
        slot: 'dusk',
        title: '传闻摘记',
        rumor: rumorMatch[2].trim(),
        quote,
        startByte,
        endByte,
        inviteId,
      }));

      continue;
    }

    rawLines.push(Object.freeze({
      quote,
      startByte,
      endByte,
      reason: 'UNMATCHED_OR_AMBIGUOUS',
    }));
  }

  const summary = Object.freeze({
    proposalCount: proposals.length,
    rawCount: rawLines.length,
  });

  return Object.freeze({
    ok: true,
    schema: 'p1.txt_draft.v1',
    sha256,
    byteLength,
    proposals: Object.freeze(proposals),
    rawLines: Object.freeze(rawLines),
    summary,
  });
}
