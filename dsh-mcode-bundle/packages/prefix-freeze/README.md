# dsh-plugin-mcode-prefix-freeze

Step 2：Turn 级前缀冻结护栏。在接入 PTC / 动态工具插件前先锁定单次 Turn 内模型可见的系统提示与工具集合，避免 Cordis 热插拔击穿 KV Cache 前缀。

## 行为

- 提供轻量 Cordis Service `mcodePrefixFreeze`，维护 `Map<sessionId, FrozenTurnSnapshot>`。
- 读取 `ctx.agents.turnBoundaryOf(session)` 的共享 `turnBoundary`（回退到最后一条 `turn/start`），在每个 Turn 的首个 `agent/pre-step` 固化：
  - `system-prompt/assemble` 首次装配得到的 System Prompt 段落/上下文/变量快照；
  - 当前生效工具集合（名称与轻量 schema 快照）；
  - 首个 `agent/request` 观测到的采样控制（`maxTokens`/`temperature`/`stop`）。
- 通过 `agent.ctx.tools.restrict({ allow: frozenNames })` 把该 Turn 后续 Step 的工具可见集锁定在快照内：Turn 中途热加载的新工具被屏蔽；新 Turn 的 `turn/start` 释放旧 restriction，首个 pre-step 刷新快照后新工具生效。
- `system-prompt/assemble` 在已冻结 Turn 内直接返回冻结快照；Turn 中途新增/移除的提示段落不会进入本 Turn 的后续 Step。
- `agent/request` 在该 Turn 内复用快照中的采样控制。
- 所有监听器、服务提供与 disposer 都属于同一个 `ctx.effect()`；卸载时按 LIFO 释放工具 restriction、清空快照 Map。

## 配置

```yaml
- insert:
    - id: mcode-prefix-freeze
      name: dsh-plugin-mcode-prefix-freeze
      config:
        enabled: true
        probeFile: ''
```

`probeFile` 仅用于隔离验证，非空时记录 apply/snapshot/release/request-controls-pinned/dispose 事件。

## 限制

当前实现通过 `tools.restrict({ allow })` 屏蔽 Turn 中途新增的全局工具，并保持本 Turn 声明的工具执行。Turn 中途被注销的全局工具会按 dsh 语义从后续 Step 消失（未在内存中克隆执行定义以伪造可调用性）；Step 2 验收关注的热加载屏蔽与下一 `turnBoundary` 生效已完整覆盖。

## 验证

```sh
node --test packages/prefix-freeze/test/*.test.js
node scripts/verify-dsh.mjs
```
