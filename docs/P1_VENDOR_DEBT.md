# P1 Vendor 体积预算与瘦身债（Opus #26 第 2 条）

本文档登记 `src/core/vendor` 与 `src/ui/static/vendor` 的体积上限、当前实测基线、vendor-only 策略原因、后续瘦身债务以及超限处置规范。

> **状态声明**：本文档仅建立守卫上限与瘦身债务台账，**当前尚未执行**任何第三方文件的删除、裁剪或目录迁移；`src/core/vendor/`、`src/ui/static/vendor/` 及 `src/ui/static/vendor/THIRD_PARTY_NOTICES.md` 均保持原样。

---

## 1. 预算上限与守卫测试

| 指标 | 上限值 | 当前余量（相对 2027-01-03 实测） | 守卫方式 |
| --- | --- | --- | --- |
| 合计文件数 | `<= 1000` 个文件 | 剩余 `33` 个（约 `3.4%`） | CI/本地测试硬断言 |
| 合计字节数 | `<= 30 * 1024 * 1024`（`31,457,280` B / `30.00 MB`，Opus #27 拍板上限） | 剩余 `5,878,395` B（约 `5.61 MB` / `18.7%`） | CI/本地测试硬断言 |
| `package.json` `dependencies` | 必须为 `{}` | 严格相等 | CI/本地测试硬断言 |

- **守卫测试位置**：`test/p1-vendor-budget.test.mjs`
- **统计范围**：`src/core/vendor` 与 `src/ui/static/vendor` 两个目录下的全部常规文件（不绑定具体库清单，新增任意库目录或文件都会计入总量）。
- **超限行为**：断言直接失败（fail），输出当前值、上限值、超出量、按字节与文件数的 Top 8 大库明细，以及处置指引（「请按可达性剔除，或在 notices 记录按需加载方案」）。
- **性能约束**：仅做文件数与字节数遍历统计（不读取文件内容、不做全仓 140 列扫描），总耗时控制在 5 秒以内。
- **注意**：`src/**/*.mjs` / `test/**/*.mjs` 的 140 列代码规范门禁不扫描 vendor 目录；本次新增的守卫测试本身严格遵守 `<= 140` 列与仅使用 `node:` 内置模块导入。

---

## 2. 当前实测基线（2027-01-03 实测）

- **总计**：**967 个文件 / 25,578,885 字节（24.39 MB）**（主窗口同步估算总行数约 432,280 行）
  - `src/core/vendor`：`937` 个文件 / `24,335,145` 字节（`23.21 MB`），共 **28 个库目录**
  - `src/ui/static/vendor`：`30` 个文件 / `1,243,740` 字节（`1.19 MB`），含 **11 个库目录** 及根目录 `THIRD_PARTY_NOTICES.md`（`50,964` B）
- **最近大幅增量**：提交 `63cddc0` 新增约 `66,802` 行（Phase 4 引入 `file-type`、`image-size`、`chardet`、`iconv-lite`、`marked`、`music-metadata`、`minisearch`、`sentence-splitter`、`natural`、`wink-nlp` 等）。

### 2.1 按体积（字节）Top 10

| 排名 | 目录 | 文件数 | 字节数 | 体积（MB） | 备注 |
| --- | --- | --- | --- | --- | --- |
| 1 | `src/core/vendor/local_embedder` | 6 | 14,993,668 | 14.30 | `ort/ort-wasm-simd-threaded.wasm` 单文件占 14,848,852 B |
| 2 | `src/core/vendor/wink-nlp` | 82 | 4,045,047 | 3.86 | 含 `wink-eng-lite-web-model`（37 文件 / 3,812,917 B） |
| 3 | `src/core/vendor/music-metadata` | 235 | 1,342,977 | 1.28 | 含 `lib/write/`（42 文件 / 363,040 B） |
| 4 | `src/ui/static/vendor/cytoscape` | 2 | 444,673 | 0.42 | 关系图前端包 |
| 5 | `src/core/vendor/yjs` | 37 | 433,374 | 0.41 | 含传递依赖 `lib0`（34 文件） |
| 6 | `src/core/vendor/iconv-lite` | 41 | 373,687 | 0.36 | 编码表与运行时 |
| 7 | `src/core/vendor/ajv` | 142 | 362,783 | 0.35 | JSON Schema 校验器及依赖 |
| 8 | `src/core/vendor/theatre` | 7 | 296,531 | 0.28 | `@theatre/core` + `@theatre/dataverse` |
| 9 | `src/core/vendor/rigby2d` | 20 | 284,620 | 0.27 | Rigby2D 核心模块 |
| 10 | `src/core/vendor/file-type` | 65 | 251,887 | 0.24 | 文件魔数识别及依赖 |

### 2.2 按文件数 Top 10

| 排名 | 目录 | 文件数 | 字节数 | 体积（MB） |
| --- | --- | --- | --- | --- |
| 1 | `src/core/vendor/music-metadata` | 235 | 1,342,977 | 1.28 |
| 2 | `src/core/vendor/ajv` | 142 | 362,783 | 0.35 |
| 3 | `src/core/vendor/wink-nlp` | 82 | 4,045,047 | 3.86 |
| 4 | `src/core/vendor/file-type` | 65 | 251,887 | 0.24 |
| 5 | `src/core/vendor/natural` | 53 | 221,853 | 0.21 |
| 6 | `src/core/vendor/orama` | 49 | 234,453 | 0.22 |
| 7 | `src/core/vendor/iconv-lite` | 41 | 373,687 | 0.36 |
| 8 | `src/core/vendor/yjs` | 37 | 433,374 | 0.41 |
| 9 | `src/core/vendor/image-size` | 32 | 46,502 | 0.04 |
| 10 | `src/core/vendor/json-rules-engine` | 30 | 220,876 | 0.21 |

---

## 3. 为什么采用 vendor 而不是 `package.json` `dependencies`

1. **仓库硬门禁**：`package.json` 的 `dependencies` 必须保持为 `{}`（由 `test/p1-vendor-budget.test.mjs` 与架构约束共同守护），避免引入不可控的 npm 传递依赖树与供应链漂移。
2. **完全离线可跑**：导出的离线 HTML 作品与本地 Node 运行时要求零外网请求即可启动与测试；本地 vendor 可确保仓库克隆后无需 `npm install` 即可直接执行测试与服务。
3. **许可证与内容可审计**：所有第三方源码均限定在 `MIT / Apache-2.0 / BSD / ISC` 范围，来源 tarball 哈希、版本及裁剪记录统一在 `src/ui/static/vendor/THIRD_PARTY_NOTICES.md` 留痕；例如 `@theatre/studio`（AGPL-3.0-only）已被明确排除。
4. **纯度扫描与运行隔离**：核心层只允许相对路径或 `node:` 导入，vendor 内的 `.mjs` 已按需转为 `.js`/`.cjs`，避免污染全仓静态检查。

---

## 4. 后续瘦身路线（均为「债务」，当前未执行）

以下条目均为待评估/待排期的技术债，**不得**误记为已完成优化：

1. **【债务】`local_embedder/ort` WASM 运行时按需加载或外置**
   - 现状：`src/core/vendor/local_embedder/ort` 仅 3 个文件却占 `14,926,949` B（`14.24 MB`），占整个 vendor 总字节数的 **58.4%**。
   - 方向：评估将 `ort-wasm-simd-threaded.wasm` 改为与 `bge-small-zh-v1.5` 模型权重类似的可选本地下载校验策略（配合现有 `local_hash` 降级路径），或通过动态 `import()` 按需加载。
2. **【债务】剔除 `music-metadata` 的 `lib/write/` 写标签模块**
   - 现状：`src/core/vendor/music-metadata/lib/write` 共 `42` 个文件 / `363,040` B（`0.35 MB`）。
   - 方向：P1 仅在资产导入场景读取音频元数据，不写回音频标签；确认入口可达性无引用后，可剔除 `lib/write/`，直接释放约 42 个文件（缓解文件数上限压力）。
3. **【债务】`wink-nlp` 模型体量优化 / 换轻量模型**
   - 现状：`wink-eng-lite-web-model` 占 `37` 个文件 / `3,812,917` B（`3.64 MB`），占 `wink-nlp` 目录体积的 **94.3%**。
   - 方向：如需压缩体积，评估替换为更轻量的分词/词性方案（或仅在需要英文句法解析时按需加载模型），同时保留基础分词降级路径。
4. **【债务】冷门格式解析器移至 optional 目录或按需加载**
   - 现状：`file-type`（65 文件）、`image-size`（32 文件）、`music-metadata`（含大量冷门音频容器解析器）等在常规文本/存档路径下并非必需。
   - 方向：按真实使用率与可达性分析，将纯解析用途的冷门格式解析器迁出核心 vendor（例如移至可选目录或惰性动态加载），缺件时显式降级并给出提示。
5. **【债务】`ajv` / `yjs` / `orama` 单文件 bundle 化或子集裁剪**
   - 现状：`ajv` 占 `142` 个文件（主要为 `dist/` 碎片文件）、`yjs` 含 `lib0` 34 个传递文件、`orama` 占 `49` 个 ESM 碎片文件。
   - 方向：后续如文件数逼近上限，优先考虑保留单文件预构建 bundle 或进一步裁剪未引用子模块（须同步更新 `THIRD_PARTY_NOTICES.md` 中的文件清单与 SHA-256）。
6. **【债务】上游停更依赖替换评估**
   - `THIRD_PARTY_NOTICES.md` 已记录 `boardgame.io@0.50.2` 自 2022 年后停更，仅保留纯 reducer 子集；后续重构状态机层时评估替换为活跃实现或内部精简版本，以降低维护债。

---

## 5. 超限处置规范（与 memo #47 衔接）

今后任何变更若触发 `test/p1-vendor-budget.test.mjs` 失败（文件数 `> 1000` 或字节数 `> 30 MB`，Opus #27 拍板上限，超限即停），**必须严格执行以下流程**，严禁静默调大上限常量放行：

1. **先做瘦身与可达性剔除**：核查新增库及存量 Top 8 大库（尤其是 `music-metadata/lib/write/`、`local_embedder/ort`、`wink-eng-lite-web-model`），剔除不可达文件或合并碎片。
2. **或改为按需加载方案**：若新增能力确实不可或缺，必须在 `src/ui/static/vendor/THIRD_PARTY_NOTICES.md`（notices）与本文档中正式记录**按需加载/动态 import/可选下载方案**及降级路径（与 memo #47 的按需加载/体积治理约定保持衔接），并经审查确认后再调整预算边界。
3. **保持红线不变**：
   - `package.json` 的 `dependencies` 始终为 `{}`；
   - 仅允许 `MIT / Apache-2.0 / BSD / ISC` 许可证；
   - 任何增删或裁剪 vendor 文件的批次必须同步更新 `THIRD_PARTY_NOTICES.md` 与 SHA-256 校验记录。
   - 调整预算上限须在评审中明确新旧数值、触发原因及后续偿还节点，禁止静默上调。
