# 并行工具调用闸门 v1

目标：在不改 provider 请求、不拒绝用户正常工具调用的前提下，把无法确认可并行的 assistant 工具批次降级为**按会话串行**，并为之后调优留下每批可观测记录。

## 配置

顶层配置（默认安全生效）：

```json
{
  "parallelToolGate": {
    "enabled": true,
    "mode": "enforce",
    "maxParallel": 8,
    "trustConcurrencySafe": true,
    "allow": ["read", "read_image", "glob", "grep", "web_search", "web_fetch", "enhancer_readonly_branch"],
    "block": []
  }
}
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | true | false 时不注册闸门钩子、不排队、不写闸门记录（完全回退）；接受布尔或字符串 `true/false/1/0/yes/no/on/off` |
| `mode` | `enforce` | trim/lowercase 后接受 `enforce`/`observe`；`observe` 只记录不排队；非法值 → warning + observe |
| `maxParallel` | 8 | 数值或数值字符串，取整后夹到 1..10；默认 8 |
| `trustConcurrencySafe` | true | true 时 `isConcurrencySafe(args)===true` 即可并行（不必在 allowlist）；false 时只有 allowlist 可信 |
| `allow` | 上面的 7 个工具 | 额外信任的显式例外，可数组或逗号/空白分隔字符串；命中后即使不声明 isConcurrencySafe 也 trusted |
| `block` | `[]` | 强制串行名单（同样接受数组/分隔字符串）；优先于 allowlist 与 isConcurrencySafe |

`parallelToolGate:false` 等价于 `enabled:false`。关闭时不会删除已有记录。该记录不受 `features.events` 控制：闸门开启时即使 events 关闭也写 `data/parallel_gate.jsonl`。

配置归一化会收集 `warnings` 并随 `resolveParallelToolGate` 返回：`enabled` 非法则 false，`mode` 非法则 observe，任何非法值且仍 enabled 时 mode 自动降为 observe（不会静默 enforce）。`apply` 会把 warnings 合成一条日志，优先用可用的 `ctx.logger.warn` / `ctx.logger(name).warn` / `ctx.warn`，没有则 `console.warn`。

## 判定（纯函数）

`src/parallelGate.js` 导出 `assessParallelBatch(calls, {allow, block, trustConcurrencySafe, maxParallel})`，返回 `{decision:'allow'|'serial', reasons:[], size}`。批量 ≤1 直接不干预（allow，无 reasons）；运行期 `assessGateBatch` 也在这个 fast path 直接返回，不调用 `tools.getAll`/`isConcurrencySafe`。对 >1 的批次，只有同时满足以下条件才 allow，否则 serial，无法确认的一律 serial：

- 没有被 `block` 命中（block 永远优先）；
- 每个调用 `isConcurrencySafe(parsedArgs)===true` 且 `trustConcurrencySafe` 为 true，或在 allowlist 中（allowlist 是可手动加的额外信任例外）；不在 allowlist 且 `isConcurrencySafe` 缺失/抛错/不为 true 一律不可并发；
- `arguments` 是合法 JSON 对象（空字符串按 `{}` 处理）；
- 没有重复 signature（工具名 + 排序后的参数 JSON）；
- 调用数 ≤ `maxParallel`；
- 参数中不出现同批其它调用的长 callId（只查长度 ≥6 的 callId；按 Unicode 字母/数字/下划线/连字符边界匹配，路径样字符串不算依赖）。较短 callId 不参与匹配，避免 `a` 命中 `alpha`。

多调用批运行期只有 `tools/execute` 里拿到 `exec.agent` 后才调用 `tools.getAll(exec.agent)` 做上述 `isConcurrencySafe` 判定；判定后内存快照不再保留解析后的 arguments。`enhancer_readonly_branch` 的定义补了 `isConcurrencySafe: ()=>true`（只读本地事实；仍会同步写少量 events/内存计数）。

## 运行期

- `session/event`：只处理工作区会话的 `assistant/message`，按 `data.turn/step/message.content` 的 `tool-call` 块建立 batch 快照（callId、顺序、工具名、结构预览；不存参数原文，也不写哈希）；`turn/end` 清掉该会话映射。`agent/disposed` 也清理。
- `tools/execute`：以 `{prepend:true}` 注册为最外层，排队等待不计入更早注册的 timeout-policy 工具超时；按 `exec.agent.id + exec.callId` 找快照，找不到关联就原样 `next()`（放行、不记录）。
- `observe`：所有已关联调用都直接 `next()`，只记录 decision/reasons。
- `enforce`：`decision==='serial'` 的调用按 session 进入 FIFO 队列，前一个 `next()` 完成后才释放；`allow` 批次直接 `next()`，不排队/不占锁。不同 session 的队列独立。
- 队列用 `finally` 释放；等待中 signal abort 会以 `AbortError` 退出等待并记录 `aborted:true,dispatched:false`，后续调用仍排在当前活动调用之后；下一次调用抛错也会释放。
- 顺序/允许/observe 均只包装 `next()`，不修改 `exec`，不 deny 调用。未关联调用永远放行。

## 记录

文件：`<dataDir>/parallel_gate.jsonl`。为降噪，只写多调用批（`batch_size>1`）、任何失败（`ok:false`，含 next 抛错或 `isError:true`）或实际排队等待过的调用；**单调用且 ok 的 allow 不写**。上限 5MB（5,242,880 bytes）：追加下一行会超限时，把当前文件 rename 为 `parallel_gate.jsonl.1`，只保留这一个旧档（旧 `.1` 被替换）。writer 在 apply 时创建并 `mkdir`/`stat` 一次，之后每行只做同步 append，不再每次 stat 或 mkdir。

示例（字段值为示意）：

```json
{"ts":"2026-12-27T00:00:00.000Z","session_id":"s-1","turn":2,"step":1,"batch_id":"pg-s-1-2-1-42","call_id":"call_a","tool":"read","order":0,"batch_size":2,"decision":"serial","reasons":["not_allowlisted:write","not_concurrency_safe:write"],"mode":"enforce","enforced":true,"started_ms":1766793600000,"ended_ms":1766793600015,"waited_ms":3,"ok":true,"dispatched":true,"args_preview":"{\"path\":string(12)}"}
```

固定字段：`ts, session_id, turn, step, batch_id, call_id, tool, order, batch_size, decision, reasons, mode, enforced, started_ms, ended_ms, waited_ms, ok, dispatched, args_preview`；等待中被 abort 时另有 `aborted:true`。`enforced` 仅在 enforce 且 serial 时为 true。`ok` 是 `next()` 结果 `isError !== true`；`started_ms` 是真正调用 `next()` 前（排队后）的 epoch ms，等待中 abort 未 dispatch 时为 null。`args_preview` 只有键名和值类型/长度（如 `{"path":string(12)}`），**不写参数原文**；为了去隐私，记录不再包含未加盐的 `args_hash`（批内重复只用内存 canonical signature 判定）。旧的 `cost_ledger.jsonl` 仍只保留每次模型调用的 `tool_calls/parallel_tool_calls` 汇总，不存工具参数。

清理：`python -m plugin1214 purge --yes` 的名单包含 `parallel_gate.jsonl` 和 `parallel_gate.jsonl.1`。

## 回退

- 软回退：`parallelToolGate.mode="observe"`（仍写记录，不排队）。
- 全关：`parallelToolGate.enabled=false`（不注册钩子、不排队、不写记录；已有记录保留）。
- 该 v1 是客户端串行化，不是 provider 的 `parallel_tool_calls:false`；此前的 `parallel_tool_probe` 9 次对照仍显示公开 GenerateOptions 无该字段，额外传 camel/snake 无效（见 `PARALLEL_TOOL_CONTROL.md`）。
