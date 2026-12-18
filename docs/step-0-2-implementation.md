# Step 0–2 实现与验证说明

本文记录 maximinke Step 0、Step 1、Step 2 的落地实现、与设计的对应关系、真实 dsh 验证方式及已知边界。所有插件均为外挂 Cordis 包，未修改 dsh 核心源码。

## 运行基线与环境隔离

- 本机实际运行版本为 `dsh 0.3.0-rc.4`（启动包装脚本解析 npm 最新版）；仓库内另有 `0.2.2-rc.1` 源码参考。实现以实际运行的 0.3.0 API 行为为准（如 `ToolStep`、`sessionProjections.register()` 异步句柄、SQLite/JSONL 持久化读取准入）。
- 真实验证使用隔离 `DSH_HOME`（临时目录），在其中创建 `profiles/headless` 并链接本仓库插件包，运行真实的 `dsh --profile headless`。不读取、不修改用户日常 `$HOME/.dsh` 的 profile、settings 或会话。
- 验证夹具 `@mcode-fixture/verify-llm` 在进程内注册 `mcode-fixture` provider，确定性返回文本/工具调用并记录原始模型请求（`purpose`、`messages`、`tools`、`toolHistory`、`maxTokens` 等），不访问网络。
- 验证脚本：`node dsh-mcode-bundle/scripts/verify-dsh.mjs`；临时目录默认验证后清理（`MINKE_KEEP_TMP=1` 可保留）。

## Step 0：工作区与可逆空壳插件

- 工作区：`dsh-mcode-bundle/`，含 `package.json` workspace、`cordis.patch.yml` 挂载示例、`packages/` 插件包、`tests/fixtures/` 隔离夹具、`scripts/verify-dsh.mjs`。
- 空壳插件：`dsh-plugin-mcode-shell`（`packages/shell/index.js`）。`apply(ctx)` 不修改共享上下文，只在 `ctx.effect()` 中注册一个可逆效应；验证专用 `probeFile` 非空时在激活/卸载时各写一行 JSONL。
- `cordis.patch.yml` 是可传给 `--patch` 的覆盖层示例；也可以把 `insert` 行加入 profile 自己的 `cordis.patch.yml`。移除/注释行或加 `disabled: true` 即可启停。

验证结果（真实 headless + 确定性夹具模型）：

1. 挂载空壳后运行 `dsh --profile headless --patch <overlay> "ping"` → stdout `pong`；probe 记录 `apply`、`dispose` 两条事件。
2. 移除 shell 条目后重跑 → 仍正常返回 `pong`，probe 文件不生成。
3. 单测 `packages/shell/test/unit.test.js` 覆盖 effect disposer 只触发一次。

## Step 1：`dsh-plugin-mcode-compactor`

### 实现组成

- `src/projection.js`：纯函数投影定义，key `mcode.compaction`，`stateVersion = 1`：
  - `apply(state, event)` 完全同步；只处理本插件事件，其余事件原样返回 `state` 引用（`Object.is` 相同，零下游开销）。
  - `init(_header, inheritedEventCount)` 在初始 state 中保留 fork 继承切点 `inheritedEventCount`；继承折叠父日志中的压缩事件时保留子会话自己的继承切点，满足 fork 兼容。
  - state 为纯 JSON，包含完整压缩后状态：`summary`、`cutSeq`、`compactionId`、`summarySeq`、`shadowedRange`、`shadowedSeqs`、`tokensBefore`、`tokensAfter`、`provider`、`model`、`inheritedEventCount`。
- 事件设计：
  - 逻辑事件名：`mcode/compaction-committed`（`index.d.ts` 中对 `@deepseek-ai/dsh-session/types` 的 `SessionEventMap` 做声明合并）。
  - 持久化载体：`plugin:mcode/compaction-committed`（`PluginRecordMap` 声明），通过 `@deepseek-ai/dsh-session-store` 的 `appendPluginRecord()` 写入，信封带 `ignorable: true`，载荷同样是完整压缩后状态。
  - 原因：dsh 0.3 的持久化读取路径用静态 `KNOWN_SESSION_EVENT_TYPES` 拒绝未知且非 ignorable 的事件，外部插件写入的自定义 required 事件会导致冷恢复失败；而公开的 `Session.append` 无法设置 `ignorable` 标记。采用 ignorable plugin record 后，冷恢复、fork、卸载后重放都可正常跳过/识别该状态记录；投影的 `apply` 同时接受逻辑名与记录名，便于测试或内存种子使用逻辑名。该点属于 dsh 外部插件事件写入能力的已知边界（dsh 文档也提示外部插件不要依赖 `appendPluginRecord`），后续可向上游反馈。
- 预算（`src/budget.js`）：
  - 迁入 MCode 的 `C - O - R - S` 模型：`O` 为请求输出预留（配置值上限为窗口 1/4，未知时取 1/4），触发线 `C - O - R - S`；provider 硬输入上限 `min(floor(0.95C), C - R, C - O - S)`。
  - 摘要输出容量按 `min(max(4/5 R, C/8), modelMaxOutput)` 推导（`checkpointMaxOutputTokens`）。
- 摘要提示词（`src/prompt.js`）：
  - 迁入 MCode 八段式 loss-aware checkpoint 协议；明确“保留有效命令（copy-ready effective commands）”和“保留死胡同（approaches tried and failed so they are not retried）”。
  - 采用“复用会话前缀 + 尾部 user control”的摘要请求形态，携带 `purpose: 'compaction'`。出处与 MIT 归属写在仓库根目录 `NOTICE.md`。
- 触发与提交（`index.js`）：
  - 声明 `inject = ['sessionProjections']`，异步 `apply` 先 `await ctx.sessionProjections.register(...)`，再在单个 `ctx.effect()` 内注册 `agent/pre-step` 与 `session/disposed` 监听。
  - `agent/pre-step` 中读取投影状态、`ctx.tokenMeter.measure(session)` 与 `ctx.llm.resolveModelInfo()`，计算预算；超阈值时异步调用 `ctx.llm.stream()` 生成摘要，校验摘要确实变小、表面范围未变化后同步提交：
    `compaction/start → compaction/summary → user/message(replace) → compaction/end → plugin:mcode/compaction-committed`。
  - `user/message(replace)` 为模型可见历史实际替换为带 `<mcode-compaction-summary>` 的 checkpoint 消息，因此 fork/replay 重建出的模型请求完整且确定；原始事件仍全部保留在追加日志中。
  - 失败时补写 `compaction/end { error }` 释放压缩锁；压缩失败不会阻断宿主 turn（返回 `next()`）。
  - 使用本插件时建议关闭 dsh 自带 `compaction-basic.auto`（示例见 `cordis.patch.yml` 注释）。

### 验证结果

- 单测 `packages/compactor/test/unit.test.js`：预算 `C - O - R - S` 与上限、摘要输出公式、提示词保留命令/死胡同、投影对无关事件返回原引用、逻辑事件与记录事件折叠、`inheritedEventCount` 保留。
- 真实 headless 场景（同一隔离 `DSH_HOME`）：
  1. 夹具模型 `contextWindow=160, defaultMaxTokens=20, reportedInputTokens=400`，compactor 配置 `reserveTokens=1, safetyMargin=1`；先跑 seed 会话，再 `--session-id` 续跑。探针记录恰好 1 次 `compacted`：记录类型 `plugin:mcode/compaction-committed`、逻辑事件 `mcode/compaction-committed`、`projectionSummaryPresent=true`、`projectionCutSeq=shadowedRange.end`。
  2. 压缩调用以 `purpose='compaction'` 发起，协议文本含 “actually succeeded” 与 “tried and failed (dead ends)”；续跑主请求包含 `source.kind='mcode-compaction'` 的 checkpoint 消息与 `<mcode-compaction-summary>`，且不再包含被遮蔽的 seed 长回复。
  3. 同进程在 `agent/turn-stopping` 通过真实 `session.readonlyView().fork()` + `ctx.sessions.prepare()` 构造 fork 子会话，比较父子 `deriveMessages()`、`requestHeader()`、`toolHistory()` 全部一致。
  4. 注释掉 compactor 条目后以 `--session-id` 冷重放：dsh 正常加载会话（ignorable record 不阻塞），重建出的主请求前缀与压缩后请求逐字节一致；探针在会话日志中仍看到原始 `seed task` 用户消息与长 assistant 回复事件，确认原始历史未被删除/篡改。

## Step 2：`dsh-plugin-mcode-prefix-freeze`

### 实现组成

- `src/store.js`：`FrozenTurnSnapshotStore` 维护 `Map<sessionId, FrozenTurnSnapshot>`；`set`/替换会释放旧 snapshot 的 release hook，`clear` 释放并清空全部 snapshot；`clonePresentation` 深拷贝 sections/contexts 并复制 variables。
- Service：`McodePrefixFreeze` 通过 `ctx.provide('mcodePrefixFreeze', service)` 注册（该 provide 也在同一 `ctx.effect()` 内 yield），提供 `getSnapshot(sessionId)`、`snapshotCount`、`sessionIds()`。
- Turn 快照：
  - 读取 `ctx.get('agents')?.turnBoundaryOf(session)` 的 `openTurnStartSeq`（失败时回退到最后一条 `turn/start` event seq）作为 `turnKey`。
  - 在首个 `system-prompt/assemble` 中缓存该 Turn 的装配结果（首次调用 `next()` 后深拷贝）；在首个 `agent/pre-step` 正式建立 snapshot，记录 System Prompt 段落/上下文/变量快照、当前生效工具集合（名称与轻量 schema），并在 `agent.ctx.tools` 上 `restrict({ allow: frozenNames })` 锁定本 Turn 后续 Step 的工具可见集。
  - 该 Turn 后续 `system-prompt/assemble` 直接返回冻结快照的克隆，不执行新的动态变化。
  - `agent/request` 在 snapshot 中固化首个请求的 `maxTokens`/`temperature`/`stop` 采样控制，本 Turn 后续请求复用该快照控制（不改变 provider/model/reasoningEffort 选择）。
  - `session/event` 观察到 `turn/start` 时立即释放上一 Turn 的 restriction 并移除旧 snapshot；新 Turn 的首个 pre-step 重新拍快照，使 Turn 中途热加载的工具在下一 Turn 生效。
  - `session/disposed` 清理对应会话状态；插件 disposer 释放所有 restriction、清空快照 Map 与 pending presentation 表。
  - 所有监听器与 service 注册都在同一个 `ctx.effect()` 中，disposer 最后注册、卸载时最先执行清空。

### 验证结果

- 单测 `packages/prefix-freeze/test/unit.test.js`：store 替换/释放幂等、clear 清空、presentation 深拷贝隔离。
- 真实 headless 场景（同一进程内多 Turn）：
  - 夹具模型在 Turn 1 连续 3 个 Step 返回两次 `mcode_fixture_echo` 工具调用再结束；探针在 Turn 1 Step 2 的 `agent/pre-step` 中通过 `ctx.plugin()` 热加载第二个 Cordis 工具插件，注册全局工具 `mcode_hot_tool`。
  - 原始请求日志显示 Turn 1 第 1/2/3 Step 的 `tools` 序列化结果逐字节一致，system 首消息也逐字节一致；三步请求都不含 `mcode_hot_tool`。
  - 探针在 Turn 1 结束时排队一个 followup 形成 Turn 2；Turn 2 首个请求的 `tools` 已包含 `mcode_hot_tool`，证明热插拔延后到下一 `turnBoundary` 生效。
  - prefix-freeze probe 记录 Turn 1/2 两次 snapshot（工具数 24 → 25）、一次 `turn-start` release；disposer 记录 `remainingSnapshots=0`、`remainingPending=0`，配合单测确认快照 Map 被清空、监听器由 effect 卸载。

## 验证命令

```sh
cd dsh-mcode-bundle
node --test packages/shell/test/*.test.js packages/compactor/test/*.test.js packages/prefix-freeze/test/*.test.js
node scripts/verify-dsh.mjs
```

## 已知边界与后续缺口

- **自定义事件持久化命名**：设计文档要求 `SessionEventMap['mcode/compaction-committed']`；由于 dsh 0.3 对未知必需事件冷读拒绝，生产载体使用 ignorable 的 `plugin:mcode/compaction-committed`，投影两种名字都接受。若后续 dsh 提供外部插件自定义事件注册或支持 `Session.append` 设置 `ignorable`，可切换为单一逻辑事件名。
- **Turn 中途工具注销**：当前通过 `tools.restrict({ allow })` 屏蔽 Turn 中途新增的全局工具；若 Turn 中途有工具被注销，dsh 后续 Step 会按注册表语义失去该工具（未在内存中克隆执行定义模拟可调用性）。Step 2 验收要求的热加载屏蔽与下一 Turn 刷新已覆盖。
- **系统提示冻结的作用域**：冻结 Turn 内后续 `system-prompt/assemble` 直接返回快照，不再运行其他 plugin 的 presentation waterfall；这是前缀冻结的预期行为，但与运行时新增的 prompt 变换插件存在取舍。
- **真实模型网络调用**：验证使用确定性夹具 provider 完成真实 dsh headless 进程；未额外调用真实外部 LLM 服务。dsh 的用户日常 `$HOME/.dsh` 配置未被改动。
