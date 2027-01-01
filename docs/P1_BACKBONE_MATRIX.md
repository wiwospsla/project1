# P1 公共主干 01–12 模块连接矩阵与三层设计

- 验收号：`8c112e06-7a5a-4463-afc2-2c41e6e98a1d`
- 任务：`p1-backbone-framework`
- 权威编号依据：`D:/DeepSeekHarness/P1_总蓝图与实施索引.md`（§3 全功能地图 01–12）
- 原则：**不新建第二套注册表或空壳包装**；复用既有 `src/core/backbone_contract.mjs`、`src/core/module_runtime.mjs`、`src/core/studio_backbone_adapter.mjs` 与各域现有权威存储/回执/版本检查。

## 契约级别诚实定义

| `contractLevel` | 严格定义 |
|---|---|
| `full` | 实际接入 `src/core/backbone_contract.mjs` 统一 `resolveBackbone / planBackbone / applyBackbone` 信封，**且**写入路由已接 `evaluateModuleGate` / `evaluateProviderGate` 前置硬闸。 |
| `domain_plan` | 已有域内独立 `resolve / plan / apply`（含版本校验/幂等回执），**尚未**改写为 `backbone_contract.mjs` 统一 `planId` 信封；路由写入前已接 `evaluateModuleGate` / `evaluateProviderGate` 硬闸。 |
| `partial` | 已有域内持久化与校验（如 `turn_receipts` / `rev` / `confirm`），未实现统一 `plan` 信封；路由写入前已接 `evaluateModuleGate` 硬闸。 |
| `readonly` | 纯只读聚合器，**不伪造** `plan/apply` 写入 API；停用/版本不兼容时显式返回 `503/409` 与 `unavailable: true`。 |

## 一、三层设计（合并单批主线）

### 1. 产品蓝图层
主链（按权威 01–12 编号）：
```text
01 世界与主体 / 02 哲学与人格 (world_model_routes / oc_story_routes)
 → 03–04 主线互动与记忆时间线 (rp_routes；人物馆独立生活 life_routes/gallery_routes 独立保留)
 → 05 外置故事引擎（含 06 星图/剧本台连线）(oc_story_routes / story_process.mjs)
 → 06-atlas 星图只读时间·地点·人物沙盘 (subject_routes / terra_atlas.mjs)
 → 07 玩法与博弈：工作台博弈 + 日常活动发现 (studio_routes)
 → 08 导演与演出：画板与独立作品 (board_routes)
 → 09–10 素材治理、制作控制层与工作台发布 (asset_routes / production_routes)
 → 11 学习与质量：作者偏好、盲评与质量诊断 (story_style.mjs)
 → 12 性能与维护：全量本地备份与隔离恢复 (ops_routes)
```
作者在共享工作台（`studio_shell.js`）顶栏与上下文条下方可见紧凑「主干运行状态」条（`#ss-backbone-bar`，沿用既有暖纸/松绿 tokens，非孤立新页面），真实读取 `GET /api/backbone/status` 并默认折叠明细以免占用首屏。展开后展示全部 12 个模块的严格 `contractLevel` 中文标签、停用/版本不兼容原因与受影响写入，支持跳转至对应既有面板或导演台（复用 `getReturnContext` / `buildReturnHref`），恢复默认提供者必须经作者二次确认（调用 `POST /api/backbone/provider` 且带 `authorization: { observer: "author", scope: "backbone_provider", confirmed: true }`），加载过程绝不静默写入。

### 2. 工程方案层
- **统一元数据与能力注册**：`src/core/module_runtime.mjs` 定义 `PROVIDER_KEYS`（12 个 key）、`PROVIDER_DEFAULTS` 与 `BACKBONE_MODULE_SPECS`（权威 01–12 编号与严格 `contractLevel`：`full` 仅 `story`、`gamelet`；`domain_plan` 为 `world`、`oc`、`activity`、`production`、`preference`；`partial` 为 `rp`、`director`、`asset`、`backup`；`readonly` 为 `terra_atlas`）。
- **公共契约桥接**：`src/core/studio_backbone_adapter.mjs` 暴露 `createStudioBackboneRegistry(providerStates)`，将运行时 `enabled` / `version` / `providerId` / `observers` 真实注入既有 `backbone_contract.mjs`。
- **统一 HTTP 控制与只读快照**：`src/ui/mondstadt_rpg_server.mjs` 提供：
  - `GET /api/backbone/status`：只读返回全部 12 个 provider key 的实时状态与统计（`fullContract` / `domainPlanContract` / `partialContract` / `readonlyContract`）。
  - `POST /api/backbone/provider`：作者授权（`hasAuthorAuthorization` -> `403 AUTHORIZATION_REQUIRED`）下支持 `disable` / `enable` / `replace` / `recover` / `reset`，写入 `*_module_provider_state` KV，并保留旧的 `provider_world_disabled` / `provider_story_disabled` 兼容逻辑。
- **路由前置硬闸（Before Mutation，已全部核验落盘）**：在受影响写入路由实际改动数据前调用 `evaluateModuleGate` / `evaluateProviderGate`（停用 `503 PROVIDER_DISABLED`，主版本不兼容 `409 PROVIDER_VERSION_MISMATCH`），保留原有版本锁、幂等回执、只读查询及安全恢复操作：
  - `src/ui/routes/world_model_routes.mjs`（`world`）：`evaluateProviderGate` 拦截 `/plan`、`/apply` 写入。
  - `src/ui/routes/oc_story_routes.mjs`（`oc`, `story`, `world`）：`evaluateProviderGate` 拦截 OC/故事/世界推演写入。
  - `src/ui/routes/studio_routes.mjs`（`gamelet`, `activity`）：`evaluateModuleGate` 拦截博弈与活动计划/提交/生命周期写入。
  - `src/ui/routes/board_routes.mjs`（`director`）：`evaluateModuleGate` 拦截画板与作品写入；GET/播放清单只读保留。
  - `src/ui/routes/asset_routes.mjs`（`asset`）：`evaluateModuleGate` 拦截 `/api/assets/upload`、`/api/assets/clear` 与非 `dryRun` 的 `/api/assets/gc`；`GET /api/assets/audit` 与 `gc` `dryRun:true` 只读保留。
  - `src/ui/routes/production_routes.mjs`（`production`）：`evaluateModuleGate` 拦截 `POST /api/production/library/import`、`/library/meta`、`/jobs`、`/jobs/:jobId/retry`、`/adopt/apply`；`GET /status`、`/library`、`/jobs`、`POST /assistant/plan`、`POST /adopt/preview` 与安全取消 `POST /jobs/:jobId/cancel` 保留。
  - `src/ui/routes/story_style.mjs`（`preference`）：`evaluateModuleGate` 拦截 `POST /api/story/style`、`POST /api/preferences`、`POST /api/preferences/pair`（`persist !== false`）、`/pair/rate`、`/pair/revoke`、`/pair/adopt`；`GET /api/story/style`、`GET /api/preferences`、`GET /api/preferences/quality`（客观诊断与历史负向记录）、`POST /preview` 与 `/compare`（纯读不落盘）保留。
  - `src/ui/routes/ops_routes.mjs`（`backup`）：`evaluateModuleGate` 拦截 `POST /api/ops/checkpoint`、`/backup`、`/full-backup`、`/full-backup/import`、`/full-backup/restore`；`GET /api/health`、`/backups`、`/full-backups`、`/full-backup/preview`、`/full-backup/download`、`/diagnostics` 与 `POST /full-backup/verify` 只读保留。
  - `src/ui/routes/subject_routes.mjs`（`terra_atlas`）：纯只读，`GET /api/terra-atlas/resolve` 与 `/detail` 在停用/不兼容时调用 `evaluateModuleGate` 返回 `503/409` + `unavailable: true, readOnly: true`，非 GET 维持 `405`；不伪造 `plan/apply`。
  - `src/ui/routes/rp_routes.mjs`（`rp`）：`evaluateModuleGate` 拦截 `POST /api/rp/turn`、`/set-var`、`/lore`、`/preset`；`GET /api/rp/state`、`/slots` 以及安全恢复操作 `POST /api/rp/save-slot`、`/load-slot`、`/undo`、`/reset` 保留。
  - **独立保留域**：人物馆 `gallery_routes.mjs` 与独立生活 `life_routes.mjs` 维持独立可用，不因其他模块停用而被误锁死（仅按既有逻辑展示 world/story provider 状态）。

### 3. 本批同步修复的 UI 缺陷
1. **共享「主干运行状态」条补齐（修复文档失真）**：此前 `studio_shell.js` 并未引用 `/api/backbone/status`；本批在主导航 `#ss-backbone-bar` 接入真实 `GET /api/backbone/status` 与需作者显式确认的 `POST /api/backbone/provider` 恢复流程，支持跳转既有面板/导演台并保留上下文。
2. **修复 `studio_shell.js` 订阅监听器空指针报错**：原 `app.dataset.studioRev = String(st.snap.studioRev)` 在 `st.snap` 为 `null` 时抛错；现改为显式判空保护，仅在 `st.snap?.studioRev != null` 时写入 dataset、仅在 `st.snap` 存在时调用 `comp.setStudio(st.snap)`，不吞错误。
3. **390px 窄屏顶栏紧凑双行 + 可发现「更多 ▾」菜单**：`src/ui/static/studio_shell.css` 与 `studio_shell.js` 在 `@media (max-width: 760px)` 下收拢为 2 行（第一行：品牌与模式/推进；第二行：左栏/右栏/时间轴 + `更多 ▾` 展开菜单），`撤销`、`重做`、`＋ 扔TXT/图`、`F9 数据库` 全部完整置于可访问 disclosure 菜单内（`aria-expanded`/`aria-controls`、Escape/外部点击关闭、按钮 `min-height: 36px`），无文字截断或隐藏滚动条。
4. **桌面端质量诊断正文直接暴露 `f1` 事实 ID**：`src/core/author_preference.mjs`（`compileQualityPanelReport` / `formatStoryWarningMessage`）接收 `fabula` 将正文中的 `f\d+` / `f_act_*` 映射为人类可读事实标题（或「当前事实事件」），同时保留原始 `technicalIds` / `technicalDetail` 供折叠面板；`src/ui/routes/story_style.mjs` 传入 `sp?.fabula || []`；`src/ui/static/studio_shell.js` 在质量诊断列表中默认只显示可读文案，技术编号折叠进既有 `stMakeTechDetails`（`details.ss-st-tech-details`）。
5. **R48 可玩闭环 UI 补齐（首页 → 人物馆 → 可编辑故事图 → 导演台 → 返回）**：
   - `studio_shell.js`：`stLoad` 增加 in-flight 去重与同 key 缓存（实测 `POST /api/story-process/resolve` 与 `GET /api/story-process/provider` 均降为 `1` 次），`wpFetch` 本地捕获网络与 `BAD_JSON` 失败，提供中文加载/空态/不可用/显式重试横幅并保留草稿与上下文，无未捕获 Promise/console 错误；提供者停用/替换/恢复操作显式 `force: true` 刷新。
   - `oc_gallery.js` / `oc_gallery.css`：将低对比度渐变占位头像替换为基于现有角色元数据的深色纯色高对比度首字徽章（`#fff8e6` 浅色字、`aria-label` 与大图姓名/身份说明），保留选中的高对比度视觉；在「今日人生」新增显式可见的「邀约回应 / 管理」卡片（`#oc-invite-manager`），复用既有 `answerInvite` / `planTogether` 接口，无邀约时如实禁用按钮、婉拒后保留决定。
   - `director.html` / `director.js` / `director.css`：默认 `#source-banner` 不再隐藏留白，有来源显示出处，无来源如实显示「来源：未绑定来源」，并保持 0 镜头下 `#story-graph-link` 直达 `/story-map`。
   - **诚实说明**：`full` 仍仅 2 个（`story`, `gamelet`），`domain_plan` 5 个、`partial` 4 个、`readonly` 1 个；首页冷启动浏览器实测 `DCL ~69ms / Load ~576ms`（本地接口 14–144ms，`/awei.png` 1.77MB 约 71ms），外层 ~12s  wall time 来自隔离无头浏览器冷启动建连阶段，而非前端启动阻塞请求，未做伪基准或外链优化。

### 4. 思维校验与止损
- **先前文档失真根因**：前次 workflow 返回 null 但留下了部分代码与文档，文档第 35–38 行提前声称已接好 `production_routes` / `story_style` / `asset_routes` / `ops_routes` / `subject_routes` / `rp_routes` 的门禁，且独立实采证实前端尚未引用 `/api/backbone/status`；同时 `module_runtime.mjs` 曾将 `06 星图` 错标给 `gamelet`、将多个仅用域内 plan 的模块标为 `full`。本批以源码与实测为准彻底纠偏。
- **诚实边界与剩余 plan 信封缺口**：本批不重写各域内部算法，也不把域内 plan 包装成空壳 `backbone_contract` 信封。目前仍仅 `story`（05）与 `gamelet`（07 工作台博弈）真正接入 `backbone_contract.mjs` 统一 `resolveBackbone / planBackbone / applyBackbone` 信封；`world`、`oc`、`activity`、`production`、`preference` 仍停留在 `domain_plan`（域内 plan），`rp`、`director`、`asset`、`backup` 为 `partial`（有域内持久化与硬闸，无统一 plan 信封），`terra_atlas` 保持 `readonly` 纯只读聚合。

## 二、01–12 诚实模块连接矩阵（对照权威蓝图 `P1_总蓝图与实施索引.md`）

| 权威编号/域 | Provider Key | 核心文件 | 路由入口 | 门禁实装状态 | 稳定引用 | 权威写入域 | resolve/plan/apply 现状 | 契约级别 | 缺件/停用降级与保护 | UI 入口 |
|---|---|---|---|---|---|---|---|---|---|---|
| 01 世界与主体 | `world` | `world_sim_plus.mjs` | `world_model_routes.mjs` | 已接 (`evaluateProviderGate`) | `projectId, branch, simRev, nodeId` | `world_sim_plus_state` | 域内 `resolveWorldSubject/planWorldEdit/applyWorldPlan` + `commandId/simRev/author`（未接 `backbone_contract` 信封） | `domain_plan` | 停用503/版本409拦截写；草稿与独立人格保留 | `studio_shell` `world_sim` |
| 02 哲学与人格 | `oc` | `oc_mind_engine.mjs`, `actor_identity.mjs` | `oc_story_routes.mjs` | 已接 (`evaluateProviderGate`) | `canonicalId, actorId, ocGraphRev` | `oc_mind_graph_state` | 域内 `resolveOcSubject/planOcEdit/applyOcPlan` + `commandId/ocGraphRev/author`（未接 `backbone_contract` 信封） | `domain_plan` | 停用503/版本409；人物馆独立收藏与生活可用 | `oc_lab` / `oc_gallery` |
| 03–04 人物馆/生活/RP/时间线 | `rp`（独立生活与人物馆保持独立） | `rp_engine.mjs`, `story_compass.mjs`, `life.mjs` | `rp_routes.mjs`（独立：`life_routes.mjs`, `gallery_routes.mjs`） | 已接 (`evaluateModuleGate`) | `projectId, epoch, preset, turn` | `rp_mainline_state` | `turn_receipts` 幂等与 `epoch/turn` 校验；无独立 `plan` 信封 | `partial` | `GET /api/rp/state`、`/slots` 与 `save-slot/load-slot/undo/reset` 保留；`turn/set-var/lore/preset` 停用503/版本409 | 主舞台 `/`、`/oc-gallery` |
| 05 外置故事引擎（含 06 星图连线） | `story` | `story_process.mjs` | `oc_story_routes.mjs` | 已接 (`evaluateProviderGate`) | `projectId, preset, rev, factId` | `story_process_state` | **实际接入 `backbone_contract.mjs`** 的 `resolveBackbone/planBackbone/applyBackbone` | `full` | 停用503/版本409；缺件自动归一防崩 | `studio_shell` `story_process` |
| 06 星图与剧本台（只读沙盘） | `terra_atlas` | `terra_atlas.mjs` | `subject_routes.mjs` | 已接 (`evaluateModuleGate`) | `projectId, preset, branch, epoch, observer` | 无（纯只读聚合视图） | 纯 `resolve`（`GET /api/terra-atlas/resolve`、`/detail`），写方法固定 `405` | `readonly` | 停用503/版本409返回 `unavailable: true`，不伪造写 API、不复制事实库 | `studio_shell` `terra_atlas` |
| 07 玩法与博弈（工作台结算） | `gamelet` | `gamelet_engine.mjs`, `studio_backbone_adapter.mjs` | `studio_routes.mjs` | 已接 (`evaluateModuleGate`) | `projectId, epoch, instanceId, studioRev` | `unified_studio_state` | **实际接入 `backbone_contract.mjs`** 的 `backbone_plan_gamelet/backbone_apply_gamelet` | `full` | 停用503/版本409拦截博弈开局与结算；其余读取保留 | `studio_shell` 博弈栏 |
| 07 玩法与博弈（日常活动） | `activity` | `activity_engine.mjs` | `studio_routes.mjs` | 已接 (`evaluateModuleGate`) | `projectId, epoch, activityId, instanceId, studioRev` | `unified_studio_state` | 域内 `activity_discover/activity_plan/activity_commit` 与 `activity-receipt-v1`（未接 `backbone_contract` 信封） | `domain_plan` | 停用503/版本409；活动发现返回只读降级提示 | `studio_shell` 活动面板 |
| 08 导演与演出 | `director` | `direction.mjs` | `board_routes.mjs` | 已接 (`evaluateModuleGate`) | `projectId, preset, workId, rev` | `director_boards`, `director_work_index`, `director_work_<id>` | `turn_receipts`/版本锁/`inspectWorkTarget`；无统一 `plan` 信封 | `partial` | 停用503/版本409拦截写；旧作品与只读播放清单可读 | `/director` |
| 09 素材与 AI 助手（素材管线） | `asset` | `asset_pipeline.mjs` | `asset_routes.mjs` | 已接 (`evaluateModuleGate`) | `assetId, contentKey, slot, projectId` | `assets` 表, `asset_meta_map` | 去重/引用审计/`planOrphanGc`；无统一 `plan` 信封 | `partial` | 停用503/版本409拦截 upload/clear/非dryRun GC；`/api/assets/audit` 与 dryRun 只读保留 | 工作台素材区 |
| 09–10 制作控制层与工作台 | `production` | `production_assistant.mjs` | `production_routes.mjs` | 已接 (`evaluateModuleGate`) | `jobId, commandId, projectId, epoch` | `production_jobs_v1`, `asset_meta_map` | 域内 `assistant/plan`、`adopt/preview`、`adopt/apply` + 取消/恢复（未接 `backbone_contract` 信封） | `domain_plan` | 停用503/版本409拦截导入/改元/创建/重试/采用；status/library/jobs/plan/preview 与安全 `cancel` 保留 | `production_assistant` |
| 11 学习与质量 | `preference` | `author_preference.mjs` | `story_style.mjs` | 已接 (`evaluateModuleGate`) | `projectId, preset, pairId, storeRev` | `author_preference_state`, `story_style:<preset>` | 域内 `preview/compare/pair/rate/revoke/adopt`（未接 `backbone_contract` 信封） | `domain_plan` | 停用503/版本409拦截写入；`GET /api/preferences/quality`、`/preview`、`/compare` 与历史负向记录只读保留 | `studio_shell` `story_process` |
| 12 性能与维护（全量备份恢复） | `backup` | `full_backup.mjs`, `full_backup_store.mjs` | `ops_routes.mjs` | 已接 (`evaluateModuleGate`) | `backupId, sha256, schemaVersion` | `backups/` 归档与隔离恢复目录 | `verify/preview/import/restore` + `confirm` 保护；无统一 `plan` 信封 | `partial` | 停用503/版本409拦截 checkpoint/backup/full-backup/import/restore；health/list/verify/preview/download/diagnostics 保留 | `start_here` / 运维 |

统计：`full` = 2（`story`, `gamelet`），`domain_plan` = 5（`world`, `oc`, `activity`, `production`, `preference`），`partial` = 4（`rp`, `director`, `asset`, `backup`），`readonly` = 1（`terra_atlas`），共 12 个 provider key。
