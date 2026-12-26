# 1214 配置项

配置由 DSH profile 的插件配置传入；下表为当前代码读取的键。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | `DSH_1214_WORKSPACE`，否则插件目录父目录 | 插件作用域；禁止盘根/家目录/过宽根 |
| `dataDir` | `<workspaceRoot>/dsh-plugin-1214-enhancer/data` | 数据目录，必须在工作区内 |
| `features.ledger` | false | 仅显式 `true` 才写 cost_ledger.jsonl；已有文件不会自动恢复开启 |
| `features.events` | false | 仅显式 `true` 才写 host_events.jsonl；已有文件不会自动恢复开启 |
| `features.pierce` | false | 是否允许实验套件 pierce 采样会话 |
| `ledgerPath` / `eventsPath` | dataDir 下默认文件 | 覆盖落盘路径 |
| `protectedPaths` | `~/.dsh-fish/home` 或环境变量 | 受保护路径列表，命中即拒绝 |
| `mainlineCheckEnabled` | true | turn-stopping 主线检查开关（默认只观察） |
| `mainlineSteerEnabled` | false | 主线检查非 pass 时是否 agent.steer 重答 |
| `verifyBuckets` | `["code", "repo"]` | 答案验证器适用的桶 |
| `verifyMaxAttempts` | 1 | 验证失败后 agent.steer 最多次数 |
| `contractVerifyEnabled` | false | 仅显式 `true` 才在 turn-stopping 跑 contract.tests（需提及契约/contract/code-）；失败 agent.steer 一次 |
| `branchInjectEnabled` | false | 旧版只读支路注入 |
| `classifyWithLlm` | true | 规则桶为 unknown 时是否调 LLM 兜底 |
| `cua.enabled` | false | 是否允许 CUA 工具 |
| `cuaToolNames` | 内置名单 | 被 guard 拒绝的 CUA 工具名 |
| `parallelToolGate.enabled` | true | 总开关；false 时不注册钩子、不排队、不写记录。接受布尔或字符串 `true/false/1/0/yes/no/on/off`；不受 `features.events` 影响 |
| `parallelToolGate.mode` | `enforce` | 接受 trim/lowercase 后的 `enforce`/`observe`；`observe` 只记录不排队；非法值 warning 并降为 observe |
| `parallelToolGate.maxParallel` | 8 | 数值或数值字符串，取整并夹到 1..10；超出数量的批次整批 serial |
| `parallelToolGate.trustConcurrencySafe` | true | true：`isConcurrencySafe(args)===true` 即 eligible（无需在 allowlist）；false：只有 allowlist 可信；接受布尔/字符串 |
| `parallelToolGate.allow` | `read`、`read_image`、`glob`、`grep`、`web_search`、`web_fetch`、`enhancer_readonly_branch` | 额外信任的显式例外；接受数组或逗号/空白分隔字符串；仍要参数合法、无重复签名、无依赖痕迹、数量不超限 |
| `parallelToolGate.block` | `[]` | 强制串行名单，接受数组或逗号/空白分隔字符串；显式 block 永远优先 |
| `codeReviewEnabled` | true | 周度代码复查开关 |
| `codeReviewWeekday` / `Hour` / `Minute` | 1 / 3 / 30 | 周一 03:30（Asia/Shanghai） |
| `pythonPath` | 自动探测 DSH runtime Python | 子进程用 Python |
| `profile` | `full` | 账本 profile 字段 |
| `experimentProvider` / `experimentModel` | 当前 route | 实验工具默认路由 |

`workspaceRoot` 也可以设置环境变量 `DSH_1214_WORKSPACE`；受保护路径支持 `DSH_1214_PROTECTED_PATHS`（`os.pathsep` 分隔）；额外读取路径可用 `DSH_1214_ALLOW_READ_PATHS` 或 CLI `--allow-read`。

## 关闭账本后的 check

`features.ledger` 未显式设为 `true` 时不写 `cost_ledger.jsonl`（已有文件也不会自动恢复开启）；没有可用的采集文件时，`python -m plugin1214 check` 的 C-01 / C-02 基线类检查会显示 `pending`，不是启动故障。需要采集时请显式设置 `features.ledger=true` 并积累数据。`features.events` 未显式设为 `true` 时不写 `host_events.jsonl`，依赖事件的检查同样会停在 pending。关闭开关不会删除已有数据文件。

## 并行工具闸门

`parallelToolGate` 默认安全生效（`enabled:true`、`mode:enforce`、`maxParallel:8`、`trustConcurrencySafe:true`）。要回退可设 `enabled:false`（或 `parallelToolGate:false`），或先设 `mode:"observe"` 只观察记录。非法配置会返回 `warnings`：`enabled` 非法→false，`mode` 非法→observe，其他非法值且仍在 enforce 时自动降为 observe，并尽量经可用 logger 输出 warning（否则 console.warn）。`enabled:false` 时不写 `parallel_gate.jsonl`；开启时即使 `features.events` 关闭也会写这个独立小文件，字段和隐私说明见 [PARALLEL_TOOL_GATE.md](PARALLEL_TOOL_GATE.md) 与 [DATA.md](DATA.md)。
