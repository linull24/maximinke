# dsh-plugin-compactor

Step 1：把 上游 的上下文压缩预算与摘要协议移植为 dsh 外挂插件。

## 组成

- 纯函数投影 `compaction`：注册在 `ctx.sessionProjections`，`apply` 同步；无关事件返回原引用；`init(header, inheritedEventCount)` 保留 fork 继承切点。
- 事件：逻辑事件名 `compactor/compaction-committed`，载荷是完整压缩后状态（summary、cutSeq、shadowedRange/Seqs、tokensBefore/After、summarySeq、compactionId、provider、model 等）。
  - dsh 0.4 的持久化读取要求未知事件带 `ignorable: true`，因此生产路径通过 `@deepseek-ai/dsh-session-store` 的 `appendPluginRecord` 写入 `plugin:compactor/compaction-committed`（ignorable 记录），投影同时接受逻辑事件名与记录名。这样冷恢复、fork 与注释插件后的重放都不会被未知事件卡住。
  - 替换用的 checkpoint `user/message` 使用 dsh 0.4 的 `compactCheckpointSource(compactionId)`（`source.kind === 'compact-checkpoint'`），使核心与 Web UI 识别为压缩检查点；旧 `compaction`/`mcode-compaction` 来源仍被投影与最近提问收集接受。
- 预算：对齐 上游 的 `provider-budget.ts` 与 `settings.ts` 语义：outputFloor（configured output 封顶 reserveTokens）参与 provider 输入上限 `min(0.95C, C-R, C-O-floor-S)`；自动触发线为剩余窗口的 95% 线（configured output 先按窗口四分之一封顶）并受 provider 输入上限约束；MiniMax-M3 的 512K/1M 产品模式使用 90% 特殊触发线；可选 `compactionTriggerAt` 只能降低触发线。摘要输出预算按 `min(max(4/5 R, C/8), modelMaxOutput)` 推导。
- 保留近期上下文：压缩范围从首个非 `system/message` 节点开始，保留至少 `keepRecentTokens`（默认 20000）的近期尾部，切点不会拆分 assistant tool-call 与 tool/result 对。
- 摘要提示词：迁入 上游 的八段式 checkpoint 协议，明确保留有效命令，并保留“死胡同”（尝试过并失败的方案，避免重试）。摘要后追加宿主验证的最近两条真实用户 typed query 与 上游 的 precedence note；跨多次压缩从上一份 checkpoint 附录继承。出处见仓库根目录 `NOTICE.md`。
- 事务与恢复：`agent/pre-step` 在超过阈值且消息数足够时压缩，异步调用 `ctx.llm.stream()` 生成摘要，随后同步提交 `compaction/start → compaction/summary → user/message(replace) → compaction/end → plugin:compactor/compaction-committed`；`agent/request-finish`（dsh 0.4 取代旧的 `agent/request-error`）收到 provider 确认的 `CONTEXT_WINDOW_EXCEEDED` 或运行时为适配窗口而下调的 `max-tokens` 截断时，绕过阈值与保留尾部策略做一次最大平衡头部压缩，仅在 surface replacement generation 前进时返回 `{ kind: 'retry' }`（默认每次成功请求序列最多 1 次；截断回复的压缩放进 `beforeResend` 以保持尝试记录在前，且压缩后摘要被截断视为失败关闭）。agent 回到 idle 时重置溢出恢复计数。

## 配置示例

```yaml
- insert:
    - id: compactor
      name: dsh-plugin-compactor
      config:
        reserveTokens: 16384
        safetyMargin: 2048
        keepRecentTokens: 20000
        minMessagesToCompact: 4
        maxOverflowRetries: 1
        maxSummaryTokens: 0
        contextWindowFallback: 128000
        enabled: true
```

使用本插件时，建议在 profile patch 中关闭 dsh 自带自动压缩策略以避免两套策略并发：

```yaml
- id: compaction-basic
  config:
    auto: false
```

## 可逆性

投影注册、`agent/pre-step` / `agent/request-finish` / `agent/status` / `session/event` / `session/disposed` 监听均挂在插件 `ctx.effect()` / 注册句柄上；卸载时投影撤回、监听移除、in-flight 与溢出重试计数清空，会话原始事件仍保留在追加日志中。

## 验证

- 单测：`node --test packages/compactor/test/*.test.js`
- 真实 dsh headless：`node scripts/verify-dsh.mjs`
