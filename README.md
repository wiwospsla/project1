# project1

P1 是本地优先的世界、人物与互动作品创作引擎。保留救济机构 30 分钟危机模拟和命令行玩法。

开发从[工程架构设计书](docs/P1_ARCHITECTURE.md)和[迁移、回退与验收](docs/P1_MIGRATION.md)开始。规格描述目标约束，实际支持范围以对应版本的验证记录为准。

- 协议：MIT
- 原生 Node.js ESM，零外部 npm 依赖（使用内置 `node:sqlite`、`node:crypto`、`node:test`）
- 每个 `.mjs` 文件每行不超过 140 个字符，不使用裸 `.split('\n')`

## 测试

```
npm test
```

运行 `test/` 下全部 13 个测试文件，全部通过。

## 运行

```
npm start
node src/cli/play.mjs --scenario relief30m --db ./data/relief.sqlite
```

`relief30m` 场景共 6 幕 12 个决策。输入 `1`~`6` 选择行动，也可以直接输入一句话；输入 `q` 随时退出。

每个决策都会原子写入存档（WAL 单事务）。下次用同一个 `--db` 再启动，会打印 `【隔日读档摘要】` 并从存档状态续玩，直到结局。

存档损坏、被截断、被篡改、版本不符，或数据库只有 `events` 而没有存档时，程序打印错误码并以退出码 1 退出，不会改写原文件。
读档后如果没有做任何决策就退出，同样视为未续玩，退出码为 1。

## 分层架构（单向 DAG，无循环依赖）

```
core  ->  streams  ->  ir  ->  scenarios  ->  shell  ->  cli
```

- `src/core/*`：纯内核（ADT、事件步进、视图）
- `src/streams/*`：三流（作者、博弈、模拟）与仲裁
- `src/ir/*`：算子中间表示与逆向剖析
- `src/scenarios/*`：`relief30m` 场景规则（纯函数）
- `src/shell/*`：SQLite 事件账本（`sqlite_shell.mjs`）、跨重启存读档与冷热分页（`save_store.mjs`）、HFG 适配器
- `src/cli/play.mjs`：命令行入口，只做薄接入
