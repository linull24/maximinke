# dsh-plugin-repeat-guard

外挂 dsh Cordis 插件包：在 `tools/pre-execute` 官方 seam 上拦截连续重复的工具调用（轮询循环）。不改 dsh 核心，不覆盖其它 hook，状态仅存内存并按 agent/session 释放。

## 拦截语义

- 在同一 agent/session 内，按 `工具名 + 规范化参数` 记录连续出现次数；默认 `maxRepeats: 2`，即完全相同的前两次调用放行，第 3 次及之后由系统直接返回 `deny`，不执行工具。
- 一旦出现不同的工具调用或不同参数，该连续计数重置为 1。
- 分为两条独立连续链：顶层模型调用链（带 `toolStep` 且无 `parent` 的调用）与 PTC 嵌套调用链（带 `parent` 或无 `toolStep` 的调用；dsh 0.4 的 PTC 嵌套调用同时携带 `parent` 与 `toolStep`，按 `parent` 归入 nested 链）。嵌套调用不会重置顶层 `run_code` 的重复计数，顶层调用也不会重置 run_code 内联工具计数。
- 参数规范化：
  - `run_code` 以 `code` 字符串作为键，忽略说明性 `description`。
  - `bash` 以 `command` 字符串为键，忽略说明性 `description` / `justification` 及外围超时、工作目录变化。
  - 其他工具使用递归按键排序的稳定序列化。
- 拒绝返回 `{ kind: 'deny', reason, info: { name: 'RepeatCallGuardError', code: 'DUPLICATE_TOOL_CALL_REJECTED' } }`；`reason` 明确说明检测到重复轮询、调用被拒绝且未执行、不要原样重试，并提示改用事件等待、不同命令或推进实际工作。
- 计数在调用进入 seam 时发生；前两次放行时始终调用 `next()`，因此提问 critic、goal-review、auto-review、jobs、权限/计划门禁等其它 `tools/pre-execute` hook 仍按原顺序运行。第 3 次起的拒绝会短路后续 hook 与工具执行。

## 覆盖路径（dsh 0.4.0-alpha.1 契约核对）

- dsh 0.4.0-alpha.1 文档与 `dsh-tools` 管线源码确认：`ctx.tools.execute()` 的调用会先进入 `tools/pre-execute` waterfall。
- 模型顶层调用由 `AgentLoop` 传入 `toolStep`，直接覆盖 `bash`、`run_code`、`read` 等全部模型工具。
- `dsh-plugin-ptc-quickjs` 的 `dispatchNestedTool` 通过 `ctx.tools.execute()` 回流，未传 `toolStep`/`parent`；该嵌套调用同样经过 `tools/pre-execute`，由本守卫的 nested 链覆盖，无需在 PTC 层重复计数。dsh 原生 PTC 的嵌套调用带 `parent`，同样归入 nested 链。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 开关；`false` 时不注册任何监听器。 |
| `maxRepeats` | `2` | 允许的连续完全重复次数；第 `maxRepeats + 1` 次起拒绝（默认即第 3 次拒绝）。要求正整数，非法值回退为 2。 |
| `scope` | `session` | 状态作用域：`session` 按会话键控（同一 agent/session），`agent` 按 agent 键控；仍按 agent/session 隔离。 |
| `probeFile` | `''` | 可选 JSONL 诊断探针；空字符串不做文件 I/O。 |

## 生命周期

- 单个 `ctx.effect()` 持有 `tools/pre-execute`、`agent/disposed`、`session/disposed` 监听器及内存状态。
- `agent/disposed` / `session/disposed` 移除对应状态；插件卸载时清空全部计数并注销监听器。
- 仅事件/调用计数，无 `setInterval`、无 `setTimeout` 轮询或定时器。

## 验证

单文件轻量单测：`node --test packages/repeat-guard/test/unit.test.js`。
