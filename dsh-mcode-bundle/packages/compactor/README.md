# dsh-plugin-mcode-compactor

Step 1：把 MCode 的上下文压缩预算与摘要协议移植为 dsh 外挂插件。

## 组成

- 纯函数投影 `mcode.compaction`：注册在 `ctx.sessionProjections`，`apply` 同步；无关事件返回原引用；`init(header, inheritedEventCount)` 保留 fork 继承切点。
- 事件：逻辑事件名 `mcode/compaction-committed`，载荷是完整压缩后状态（summary、cutSeq、shadowedRange/Seqs、tokensBefore/After、summarySeq、compactionId、provider、model 等）。
  - dsh 0.3 的持久化读取要求未知事件带 `ignorable: true`，因此生产路径通过 `@deepseek-ai/dsh-session-store` 的 `appendPluginRecord` 写入 `plugin:mcode/compaction-committed`（ignorable 记录），投影同时接受逻辑事件名与记录名。这样冷恢复、fork 与注释插件后的重放都不会被未知事件卡住。
- 预算：`C - O - R - S`（contextWindow - outputReserve - reserveTokens - safetyMargin），并受 provider 实际输入上限 `min(0.95C, C-R, C-O-S)` 约束；摘要输出预算按 `min(max(4/5 R, C/8), modelMaxOutput)` 推导。
- 摘要提示词：迁入 MCode 的八段式 checkpoint 协议，明确保留有效命令，并保留“死胡同”（尝试过并失败的方案，避免重试）。出处见仓库根目录 `NOTICE.md`。
- 事务：`agent/pre-step` 计算投影后的 Token 占用，超过阈值时异步调用 `ctx.llm.stream()` 生成摘要，随后同步提交 `compaction/start → compaction/summary → user/message(replace) → compaction/end → plugin:mcode/compaction-committed`，使模型可见历史真正缩短且可从日志确定性重建。

## 配置示例

```yaml
- insert:
    - id: mcode-compactor
      name: dsh-plugin-mcode-compactor
      config:
        reserveTokens: 16384
        safetyMargin: 2048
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

投影注册、`agent/pre-step` 监听、`session/disposed` 监听均挂在插件 `ctx.effect()` / 注册句柄上；卸载时投影撤回、监听移除、in-flight 表清空，会话原始事件仍保留在追加日志中。

## 验证

- 单测：`node --test packages/compactor/test/*.test.js`
- 真实 dsh headless：`node scripts/verify-dsh.mjs`
