# 1214

[![CI](https://github.com/1743561/dsh-plugin-1214-enhancer/actions/workflows/ci.yml/badge.svg)](https://github.com/1743561/dsh-plugin-1214-enhancer/actions/workflows/ci.yml)

1214 是 DeepSeek Harness (DSH) 的本地工作区插件，用于对模型能力做编排榨取与验证：任务分桶、自洽校验、主线幻觉检测、置信度/推理预算实验、检索与多样性重组，以及可溯源的代码/思路库。

## 能力现状

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 任务分桶与 LLM 兜底 | 已可用 | code / repo / conversation / unknown，结果带缓存 |
| 成本账本与事件 | 已可用 | token、cache、tool_calls、会话事件；默认关闭，仅显式 `features.ledger/events=true` 才写 |
| 并行工具调用闸门 v1 | 已可用（默认 enforce） | assistant/message 快照 + tools/execute 包装；不安全批次按会话排队降级串行，写 `parallel_gate.jsonl` |
| 答案验证与升档 | 已可用 | code/repo 桶 3 票校验，失败 `agent.steer` 一次 |
| 主线幻觉检测 | 已可用（观察模式） | pass / drift / unsupported / contradict，默认只记录 |
| 语义熵 / 置信度 / effort 实验 | 实验套件 | 可通过 `enhancer_experiment` 调用 |
| 代码库 / 思路库 / 检索 | 已可用 | 本地优先，缺失时 GitHub 自动收录并返回 `user_notice` |
| 周度代码采集与候选池 | 已可用（基础） | `HARVEST_PLAN.md`、`harvest-report`、每周 100–300 目标 |
| 契约验证 | 已接线（默认关） | 仅显式 `contractVerifyEnabled=true` 才跑 contract.tests；失败 steer 一次 |
| 用户项目判断器 / 跨项目隔离 | 已可用 | project_id + 规则 judge；跨项目需显式 global |
| 自动逆推 L1→L2/L3 | 已可用 | 结构锚点 + pending 区 + 多源互证置信度 |
| FTS5 检索 | 已可用 | FTS5 + LIKE 回退；embedding 维持关闭 |

## 安装

要求：DSH 0.3.0-rc.2 或兼容版本，Node 22.5+（使用 `node:sqlite`），Python 3.10+。

1. 将仓库克隆到你的 DSH workspace 子目录，例如：

   ```bash
   git clone https://github.com/1743561/dsh-plugin-1214-enhancer.git dsh-plugin-1214-enhancer
   ```

2. 在 DSH 的 Plugins 页面安装/启用该目录对应的 bundle（或按 DSH 的 profile bundle 格式把它加入 profile）。
3. 重载插件。插件列表名称为 **1214**。
4. 默认 `workspaceRoot` 是插件目录的父目录；若仓库放在 workspace 之外，请在 config 中设置 `workspaceRoot`。

升级：拉取新代码后重载插件。卸载：在 Plugins 页面禁用/移除，或从 profile bundle 列表移除；`data/` 不会被自动删除。

## 快速开始

Windows (PowerShell)：

```powershell
cd D:\path\to\dsh-plugin-1214-enhancer
$env:PYTHONPATH = "$PWD\src"
python -m plugin1214 init
python -m plugin1214 seed
python -m plugin1214 stats
```

macOS / Linux：

```bash
cd /path/to/dsh-plugin-1214-enhancer
PYTHONPATH=src python3 -m plugin1214 init
PYTHONPATH=src python3 -m plugin1214 seed
PYTHONPATH=src python3 -m plugin1214 stats
```

之后可直接运行 `python -m plugin1214 harvest-report` 查看周度采集状态。

## 配置项

完整列表见 [docs/CONFIG.md](docs/CONFIG.md)，样例见 `config.example.json`。常用：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | 插件目录父目录 / `DSH_1214_WORKSPACE` | 插件只处理该工作区内的会话；不能是盘根、家目录等过宽根 |
| `dataDir` | `<workspaceRoot>/dsh-plugin-1214-enhancer/data` | 数据目录 |
| `features.ledger` / `events` / `pierce` | 默认关闭 | 账本 / 事件 / 会话采样开关；仅显式 `true` 才开启，已有文件不自动恢复 |
| `parallelToolGate` | `enabled:true, mode:"enforce", maxParallel:8, trustConcurrencySafe:true` | 并行工具闸门；`mode:"observe"` 只记录，`enabled:false` 回退；`allow` 是额外信任例外，`block` 强制串行；详见 [PARALLEL_TOOL_GATE.md](docs/PARALLEL_TOOL_GATE.md) |
| `mainlineCheckEnabled` | `true` | 主线检测默认仅观察 |
| `mainlineSteerEnabled` | `false` | 主线检查不通过时是否自动重答 |
| `verifyBuckets` | `["code","repo"]` | 答案验证适用范围 |
| `protectedPaths` | 环境变量 / 本地受保护路径 | 受保护路径 |
| `codeReviewWeekday` / `Hour` / `Minute` | 1 / 3 / 30 | 周一 03:30 周度代码复查 |

## 功能开关与停用

- 在 config 的 `features` 中开关 `ledger`、`events`、`pierce`。
- 并行工具闸门是顶层 `parallelToolGate`；默认任何 `isConcurrencySafe(args)===true` 的工具都可并行，`trustConcurrencySafe:false` 可退回只用 allowlist；`block` 永远强制串行。设 `enabled:false` 全关，设 `mode:"observe"` 只记录不排队。开启时 `data/parallel_gate.jsonl` 独立落盘，即使 `features.events=false`。
- `branchInjectEnabled`（默认 false）、`mainlineSteerEnabled`（默认 false）等开关见配置文档。
- 用 Dashboard/Plugins 页面禁用插件即可停止所有钩子；`data/` 会保留。
- 清空账本、采样、实验与代码复查产物：`python -m plugin1214 purge --yes`（不会删除 `library.db`）。

## 数据与隐私

- 数据文件、默认落盘开关与脱敏/导出说明见 [docs/DATA.md](docs/DATA.md)。
- 新并行闸门记录只存参数结构预览，不存参数原文或 hash（旧版写过的 `args_hash` 仍在历史数据里，不追溯删除）；只写多调用/失败/实际排队批，日志 5MB 轮转保留一个 `.1`；详见 [docs/PARALLEL_TOOL_GATE.md](docs/PARALLEL_TOOL_GATE.md)。
- `data/` 已加入 `.gitignore`，不会被发布到 Git 仓库。
- `bucket_cache.json` 的分类缓存只存 SHA-256 摘要，不存用户原文。
- 外部代码组带 source/license/trust_level，新导入默认 `unverified`，不会自动执行。
- 导出前会做凭据正则脱敏，但仍需人工复核。

## 安全边界

- 工作区根必须是明确、足够窄的项目目录；盘根/家目录/过宽根会被拒绝。
- 读侧默认拒绝，`ingest` 只允许工作区与 `--allow-read` 显式放行的路径。
- `ingest url` 必须有显式 license。
- CUA 工具默认关闭，guard 会拒绝 CUA 工具名。
- `contract.tests` 默认关闭，需显式 `contractVerifyEnabled=true`；仅 reviewed/trusted 可跑，子进程使用最小环境变量白名单，但仍不是 OS 级沙箱。
- 详见 [SECURITY.md](SECURITY.md)。

## 开发与测试

```bash
python -m unittest discover -s tests
node tests/host_plugin.test.mjs
python -m plugin1214 check
python -m plugin1214 harvest-report
```

- 测试/实验记录：[TEST_REPORT.md](TEST_REPORT.md)
- 统一待办与审核：[NEXT_TASKS.md](NEXT_TASKS.md)
- 周度采集计划：[HARVEST_PLAN.md](HARVEST_PLAN.md)
- 架构与维护边界：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 数据库迁移：[docs/MIGRATION.md](docs/MIGRATION.md)
- Hook 映射调研：[docs/HOOKS_MAPPING.md](docs/HOOKS_MAPPING.md)

## 许可与贡献

本项目使用 [MIT License](LICENSE)。参与前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [SECURITY.md](SECURITY.md)。变更记录见 [CHANGELOG.md](CHANGELOG.md)。
