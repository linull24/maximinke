# dsh-plugin-prefix-freeze

Step 2：会话/分段级前缀冻结护栏。在接入 PTC / 动态工具插件前锁定一个会话分段内模型可见的系统提示、工具集合与采样控制，避免 Cordis 热插拔击穿 KV Cache 前缀。

## 行为

- 提供轻量 Cordis Service `prefixFreeze`，维护 `Map<sessionId, FrozenSnapshot>`。
- 在每个会话分段的首次 `agent/pre-step` 固化（跨 Turn 保持稳定，不再每个 `turn/start` 清快照）：
  - `system-prompt/assemble` 首次装配得到的 System Prompt 段落/上下文/变量快照；
  - 当前生效工具集合（名称与轻量 schema 快照）；
  - 首个 `agent/request` 观测到的采样控制（`maxTokens`/`temperature`/`stop`）。
- 刷新边界对齐 上游 的 prefix-freeze 分段语义：已提交的 `compaction/end`（无 error）、`session/end-seed` 分支/种子切换、`model/selection` 或 pre-step 模型选择变化；`session/disposed` 清理状态。压缩后下一次 pre-step 重新冻结。
- 工具冻结通过 dsh 官方 scoped `agent.ctx.tools.restrict({ allow })` 生效：`run_code` 保留名绝不进入 allow 名单；dsh 0.4 的 restrict() 若按 `names unknown inherited tool(s) ...; known inherited tools: ...`（0.3 使用 global 措辞）拒绝 scope-local 控件/宿主名（它们本就不受 restriction 影响），prefix-freeze 会解析该错误，把被移除的精确名字与 dsh 报告的已知集合记录为 `restrict-filtered` 探针，再从 allow 重试中移除这些名字，使 restriction 真正启用且不绕过权限/沙箱。
- dsh 0.4 的 `AssembleContext` 携带步骤 `modelSelection`，首次捕获时一并传入 `systemPrompt.assemble()`，与循环自身的装配输入一致。
- `system-prompt/assemble` 在已冻结分段内直接返回冻结快照；段内新增/移除的提示段落不会进入后续 Step。
- `agent/request` 在段内复用快照中的采样控制。
- 所有监听器、服务提供与 disposer 都属于同一个 `ctx.effect()`；卸载时按 LIFO 释放工具 restriction、清空快照 Map。

## 配置

```yaml
- insert:
    - id: prefix-freeze
      name: dsh-plugin-prefix-freeze
      config:
        enabled: true
        probeFile: ''
```

`probeFile` 仅用于隔离验证，非空时记录 apply/snapshot/release/request-controls-pinned/dispose 事件。

## 验证

```sh
node --test packages/prefix-freeze/test/*.test.js
```
