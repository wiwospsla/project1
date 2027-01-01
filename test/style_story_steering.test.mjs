// test/style_story_steering.test.mjs - W5: styleEffect injection into compileStorySteeringBlock
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createStoryProcessState,
  compileStorySteeringBlock,
} from '../src/core/story_process.mjs';

const WINDBLUME_JEAN_FIXTURE = [
  '【讲故事过程外置约束 · 叙事编排=dramatic_irony · 结构=冲突升级(McKee/StoryGrid)】',
  '- 隐藏底牌(Fabula 非公开真相): 去年风花节某位骑士因夜巡冲突未赴旧约，留下无名诗签与铜徽记号。 / 温迪把旧约真相编入半首未完成的民谣，故意不点破主角姓名。',
  '- 待回收伏笔: 无名诗签背面的旧风车刻痕→旧约违背者的真实身份与苦衷；芙萝拉留给守约者的最后一束风之花→街坊信用网在戒严夜的掩护作用；天使的馈赠二楼换班骑士私谈→正式律令与酒馆潜规则之间的裂缝',
  '- 前提论断(Egri): 唯有承认制度盲区与旧约代价（+），才能重建持久互信；靠强制掩盖（-）只会招致沉默退出。',
  '- 期望⊥现实裂隙(McKee Gap): 以为「琴以为发布临时戒严就能稳住秩序、把旧约压进档案。」→ 撞墙「行会反弹与民谣暗涌同步升温，官方告示反而暴露了信任裂缝。」',
  '- 角色逻辑(BDI/琴): 立场=康德式义务伦理（秩序与承诺本身是目的）× 韦伯科层责任 | 信念=夜巡戒严能防骚乱；行会抗议只是短期利益摩擦；误以为无名诗签只是普通情书 | 欲望=零伤亡守住风花节秩序并维系骑士团公信',
  '  意图=压住冲突同时暗中核查旧约记录 | 认知盲区=低估了底层摊贩与酒馆的非正式互助网络（斯科特「清晰度盲区」）（严禁让角色无故全知）',
  '  弱点/道德需求(Truby): 弱点=过度依赖正式程序，不敢在规则之外承担个人情绪与失约愧疚 | 道德需求=从“替全城守住完美表象”转向“敢于公开脆弱与真实代价”',
  '- 对抗关系网(Truby): jean⊥diluc[正式律令秩序 vs 民间自由与实效]；venti⊥jean[复调真相与发声 vs 统一叙事可控]',
  '- 现实制度摩擦: 正式法令 vs 民间潜规则（诺思 / 斯科特）；集体行动与搭便车（奥尔森 / 奥斯特罗姆）；合法性来源（蒂利 / 韦伯 / 赫希曼）',
  '- Story Grid 控制思想: 唯有在冲突中主动承认旧约与制度盲区、以透明代价重建互信（+），方能换取持久秩序；掩盖与强压（-）只会招致沉默退出与失序。',
  '- 本幕价值反转轴: 秩序表象 / 隐瞒旧约（-） → 代价透明 / 互信重建（+）',
].join('\n');

test('W5 default call matches null styleEffect and pre-change fixture byte-for-byte', () => {
  const state = createStoryProcessState('windblume');
  const omitted = compileStorySteeringBlock(state, { activeActorId: 'jean' });
  const explicitNull = compileStorySteeringBlock(state, { activeActorId: 'jean', styleEffect: null });
  const noOpts = compileStorySteeringBlock(state);
  const noOptsNull = compileStorySteeringBlock(state, { styleEffect: null });

  assert.equal(omitted, explicitNull);
  assert.equal(omitted, WINDBLUME_JEAN_FIXTURE);
  assert.equal(noOpts, noOptsNull);
});

test('W5 appends non-empty string lines from styleEffect.prompt', () => {
  const state = createStoryProcessState('windblume');
  const base = compileStorySteeringBlock(state, { activeActorId: 'jean' });
  const withStyle = compileStorySteeringBlock(state, {
    activeActorId: 'jean',
    styleEffect: {
      prompt: ['- 风格约束: 克制白描，少用感叹号', '- 节奏提示: 保持中景对白推进'],
      render: { stageStyle: 'film' },
    },
  });

  assert.equal(
    withStyle,
    `${base}\n- 风格约束: 克制白描，少用感叹号\n- 节奏提示: 保持中景对白推进`,
  );
  assert.equal(withStyle.includes('film'), false);
});

test('W5 safely ignores dirty styleEffect inputs and caps prompt entries at 16', () => {
  const state = createStoryProcessState('windblume');
  const base = compileStorySteeringBlock(state, { activeActorId: 'jean' });

  const badEffects = [
    undefined,
    false,
    0,
    'not-an-object',
    [],
    { prompt: null },
    { prompt: 'string-instead-of-array' },
    { prompt: 42 },
    { prompt: { length: 2, 0: 'fake' } },
  ];
  for (const styleEffect of badEffects) {
    assert.equal(compileStorySteeringBlock(state, { activeActorId: 'jean', styleEffect }), base);
  }

  const mixedPrompt = [
    '',
    '   ',
    null,
    undefined,
    123,
    {},
    ['nested'],
    true,
    '- 有效行1',
    '- 有效行2',
  ];
  assert.equal(
    compileStorySteeringBlock(state, { activeActorId: 'jean', styleEffect: { prompt: mixedPrompt } }),
    `${base}\n- 有效行1\n- 有效行2`,
  );

  const overCap = Array.from({ length: 20 }, (_, i) => `- 风格条${i + 1}`);
  const cappedOut = compileStorySteeringBlock(state, {
    activeActorId: 'jean',
    styleEffect: { prompt: overCap },
  });
  const expected = [base, ...overCap.slice(0, 16)].join('\n');
  assert.equal(cappedOut, expected);
  assert.equal(cappedOut.includes('- 风格条16'), true);
  assert.equal(cappedOut.includes('- 风格条17'), false);
});
