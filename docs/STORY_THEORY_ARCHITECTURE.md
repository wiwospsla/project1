# P1 底层故事理论与齿轮咬合规范（V2）

> 目的：把决定“一段剧情为什么立得住、怎么推动状态、怎么跟 RPG Maker 事件页咬合”的经典叙事理论，写成可直接驱动 `src/core/story_process.mjs`、`src/core/gear_bus.mjs` 与 `src/core/rp_engine.mjs` 的硬规则与接口契约。理论未接进代码的部分单独标明。

## 1. 五位/五派底层理论各自管哪一层齿轮？

| 理论 / 作者 | 解决的核心问题 | 对应到 P1 的硬数据结构 | 缺了它会出什么毛病 |
|---|---|---|---|
| **Shawn Coyne · Story Grid**（[Frameworks Compared](https://texfaber.com/articles/story-structure-frameworks-compared/#2)、[What Does It Mean to Write a Scene That Works?](https://janefriedman.com/what-does-it-mean-to-write-a-scene-that-works/#1)） | 单场戏到底“成不成立”？ | 五诫（`incitingIncident` / `progressiveComplications` / `crisis` / `climax` / `resolution`）+ 价值反转（`startValue ≠ endValue`）+ `controllingIdea` | 场景变成水字数流水账，演完一回合世界情绪和价值极性没有任何变化 |
| **Robert McKee · 《故事》**（[Scene Design](https://elizabethcdesimone.blogspot.com/2019/05/story-chapter-10-scene-design.html?view=timeslide#1)、[Controlling Ideas](https://elizabethcdesimone.blogspot.com/2019/05/story-chapter-6-structure-and-meaning_8.html?view=timeslide#1)） | 角色为什么会不断加码行动？ | **期望 ⊥ 现实裂隙（`The Gap`）** + **最小保守行动原则（Law of Conservation）** + 价值四极（正/反/双重负/反讽） | 角色上来就掀桌子或无缘无故讲大道理，没有“先试轻办法 → 撞墙 → 裂隙迫使升级”的阻力感 |
| **John Truby · 《故事解剖》**（[Organic Anatomy](https://github.com/jtydhr88/screenwriting-skills/blob/81110874ee98d4415f86efb8310e0e78613c48e7b/plugins/screenwriting/skills/sw-truby-anatomy/SKILL.md#1)、[Moral Argument](https://github.com/hoodini/ai-agents-skills/blob/533b2fe8ab4b5b29d118d50c9fc78c13c48e7b/skills/director/references/21-theme-premise-moral-argument.md#1)） | 多角色怎么互相撕扯而不是各自演独角戏？ | **心理弱点（`weakness`）× 道德需求（`moralNeed`）** + **四人/多角对抗网（`webOfOpposition`）**（每个人都觉得自己是对的，且都抓着主角不同痛点） | NPC 全围着玩家转、非黑即白工具人 |
| **Lajos Egri · 《编剧的艺术》** | 故事的核心论断如何靠人物性格自然证成？ | **三维前提（`premise`）** + **性格三维**（生理/社会/心理）→ 对应 P1 的 `philosophy` / `belief` / `blindSpot` / `lever` | 为了推剧情强行让角色降智 OOC |
| **起承转合（Kishōtenketsu） & 俄国形式主义（Fabula/Syuzhet）** | 没有生死冲突的日常/群像/悬疑怎么依然抓人？ | **`structureMode`**：`conflict`（麦基/Story Grid 冲突升级）⊥ `kishotenketsu`（起→承→异质“转”→余韵“合”，**靠视角并置与信息错位推进**）；`fabula`（时间真相）⊥ `syuzhet`（呈现顺序） | 日常回也被强塞打架撕逼，或者戏剧反讽剧透底牌 |

## 2. 故事理论 → 齿轮流向（为什么必须先有理论再转齿轮）

```text
[层 0 · 静态前提与人物网（Egri + Truby）]
   premise / weakness / moralNeed / webOfOpposition / institutions
          │
          ▼
[层 1 · 单场力学（McKee Gap + Story Grid 五诫 + 起承转合）]
   期望动作 → 世界阻力撞墙(The Gap) → 升级动作 → 两难危机(best-bad/irreconcilable) → 价值反转
          │
          ▼  (0 次 LLM 调用 · 低算力本地结算)
[层 2 · RPG Maker MZ 式权威状态与事件页（gear_bus）]
   switches / variables / selfSwitches("mapId:eventId:A|B|C|D")
   事件页按 priority 匹配最高页：
     · 低信任/高裂隙 → 抢占「升级/摊牌页」
     · 日常/低张力   → 走「起承转合 · 观察/铺垫页」
     · 伏笔已埋够    → 解锁「回收/反转页」
          │
          ▼
[层 3 · 导演与演出（emergence + event_director + rp_engine/LLM）]
   只把本回合算出的「价值极性 + Gap 裂隙 + 命中事件页 + 活跃 BDI 盲区」喂给 LLM，
   LLM 只负责演活台词、语气、动作和贴脸选项，不篡改底层账本。
```

## 3. 本轮直接接进代码的 5 项最小理论结构（不写空话）

1. **`story_process.mjs`**：
   - 新增 **`structureMode`**（`'conflict' | 'kishotenketsu'`），与既有 `syuzhetMode` 正交；
   - 新增 **`sceneGap`**（`expected` 角色以为会怎样 / `actual` 实际撞到什么墙 / `escalation` 被迫升哪一级）；
   - 新增 **`webOfOpposition`**（Truby 式多角对抗关系，标明各自立场与抓主角哪根痛点）；
   - 为既有角色（`jean` / `diluc` / `venti` / `flora`）补齐 `weakness` 与 `moralNeed`；
   - **`evaluateSceneMechanics(scene)`**：同时校验 Story Grid 五诫、价值反转（`start ≠ end`）、McKee Gap（`expected ≠ actual`）与当前 `structureMode` 适配度；
   - **`compileStorySteeringBlock`**：把 `Gap`、`weakness/moralNeed`、`webOfOpposition` 与 `structureMode` 一并编进给 LLM 的硬约束。
2. **`dsmp` 预设对齐**：不再在 `/api/rp/turn` 屏蔽 `story_process`，而是给 DSMP 预设提供专属的 `createStoryProcessState('dsmp_s2')` 蓝图（Technoblade / Philza / Tommy / Ranboo / Dream 的弱点、道德需求、对抗网与控制思想），让两个世界都能吃满整套底层理论。
3. **诚实边界**：本规范负责把叙事力学写成可检查、可编辑、可驱动齿轮的纯数据结构；它不替代作者对台词味道与剧情立意的最终审美判断。
