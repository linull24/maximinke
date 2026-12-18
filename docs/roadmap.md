# maximinke 分步骤路线图

本路线图把设计文档中的拓扑展开为可独立验收的 6 个步骤（Step 0 至 Step 5）。原则：

- 每一步都在 headless 模式下独立跑通、独立验收；
- 从底向上按 Coeffect 偏序推进，不跳过前置 Seam；
- 卸载即回滚（Cordis 可逆效应），日志可重放（Model-visible means logged）；
- Step 0 已完成；其余步骤按 Coeffect 偏序逐步推进。

## 总览

| 步骤 | 代数位置 | 交付物 | 状态 |
| --- | --- | --- | --- |
| Step 0 | 挂接基础 | `dsh-mcode-bundle` 空壳 + `cordis.patch.yml` 挂载说明 | ✅ 已完成 |
| Step 1 | 态射 B（与链 A 正交） | `dsh-plugin-mcode-compactor` | ✅ 已完成 |
| Step 2 | 链 A 护栏 | `dsh-plugin-mcode-prefix-freeze` | ✅ 已完成 |
| Step 3 | 链 A 核心 | `dsh-plugin-mcode-ptc-quickjs` | ✅ 已完成 |
| Step 4 | 链 A 上游（按需） | `dsh-plugin-mcode-tool-search` | 未启动 |
| Step 5 | 链 C（与链 A 正交） | `dsh-bundle-mcode-bunny` | 未启动 |

## Step 0：建插件工作区与 `cordis.patch.yml` 空壳挂接

**目标**

- 以独立 Bundle 形式外挂到 dsh，不修改 dsh 核心源码。
- 建立插件工作区 `dsh-mcode-bundle/`，并在 dsh profile 的 `cordis.patch.yml` 中挂载第一个空壳插件（示例配置：`reserveTokens: 16384`、`safetyMargin: 2048`）。

**验收点**

- [x] 运行 `dsh --profile headless "ping"`，确认空壳插件的 `apply(ctx)` 被执行（在隔离 `DSH_HOME` 下用真实 headless 与确定性夹具模型验证）。
- [x] 进程退出时，`ctx.effect()` 返回的 disposer 被正常触发（`probeFile` 记录 apply/dispose 两条 JSONL）。
- [x] 注释掉 patch 中的插件条目后，dsh 可正常启动，证明挂接可启停。

## Step 1：落地态射 B —— `dsh-plugin-mcode-compactor`

**目标**

- 在插件中扩展 `SessionEventMap`，新增 `mcode/compaction-committed` 事件，负载携带完整压缩后快照状态。
- 声明 `inject = ['sessionProjections']`，注册纯函数投影 `mcode.compaction`（同步 `apply`、无关事件返回原引用、尊重 `inheritedEventCount`）。
- 接入预算公式 C − O − R − S 与保留死胡同的摘要提示词，监听 `agent/pre-step` 触发压缩并写入会话事件。

**验收点**

- [x] 故意调小 `reserveTokens` 可触发一次压缩，并生成 `mcode/compaction-committed` 逻辑事件（dsh 0.3 持久化载体为 ignorable 的 `plugin:mcode/compaction-committed` 记录，投影同时接受二者）。
- [x] 执行会话 `fork` 与 `replay`，重建出的模型请求与原请求完全一致（真实 headless 夹具探针校验派生消息、请求头与工具历史一致）。
- [x] 在 `cordis.patch.yml` 中注释掉该插件后重放，原始对话历史毫发无损（冷重放重建同一压缩请求前缀，原始历史事件仍在日志中）。

## Step 2：先建护栏 —— `dsh-plugin-mcode-prefix-freeze`

**目标**

- 定义轻量 Cordis Service `mcodePrefixFreeze`，维护 `Map<sessionId, FrozenTurnSnapshot>`。
- 读取 `turnBoundary`，在 Turn 首个 `agent/pre-step` 对 System Prompt 段落与工具集合拍快照。
- 在 `agent/request` 中强制用当前 Turn 快照组装请求；Turn 中途的工具热插拔延后到下一个 `turnBoundary` 生效。
- 所有监听器通过 `ctx.effect()` 注册，disposer 清空快照 Map。

**验收点**

- [x] 在多步工具调用的 Turn 中途热加载一个测试工具插件，检查发往 LLM 的原始请求日志（真实 headless 同进程多 Turn，探针在第 1 Turn 第 2 Step 热加载 Cordis 工具插件）。
- [x] 确认该 Turn 内后续 Step 的工具定义前缀字节级一致（第 1/2/3 Step 的 tools 与 system 首消息 JSON 逐字节一致；热加载工具被屏蔽至下一 Turn）。
- [x] 卸载插件后快照状态被清空，无残留监听器（disposer 记录 remainingSnapshots=0 / remainingPending=0，单测覆盖 clear 及 release 幂等）。

## Step 3：剥离核心红利 —— `dsh-plugin-mcode-ptc-quickjs`

**目标**

- 抽离 QuickJS Wasm 沙箱封装（超时、内存上限、`store / load`）与 JSON Schema → 紧凑 TypeScript 函数签名编译器为独立内部模块。
- 声明 `inject = ['tools', 'mcodePrefixFreeze']`，通过 `ctx.tools` 可逆注册单个 `run_code` 工具。
- 在 `agent/request`（`prefix-freeze` 之前）折叠工具视图：从请求的 `tools` 参数隐去普通工具 JSON Schema，编译为紧凑 TS 声明注入 `run_code` 描述或系统提示；不修改原 `ctx.tools` 注册表。
- 沙箱内工具调用必须回流 `dsh` 完整工具管道（`tools/pre-execute` → `tool-fs` 守卫 → `ctx.approval` → `tools/execute` → `tools/result`）。
- `store(key, val)` 写入的跨步变量在 `tools/post-execute` 阶段落盘为 `mcode/ptc-store` 会话事件，支持崩溃恢复与 `replay`。

> dsh 0.3 实现说明：`run_code` 是保留工具名，插件通过公开可逆的 `ctx.tools.setHosts()` 安装仅暴露派生 `run_code` 的执行宿主视图，不改动原 `ctx.tools` 注册表；`plugin:mcode/ptc-store` ignorable 记录与 `mcode/ptc-store` 逻辑名均被重建逻辑接受。详见 [step-3-implementation.md](step-3-implementation.md)。

**验收点**

- [x] “同时读 5 个文件并统计行数”的任务只需模型 1 次 `run_code` 调用即可完成，Token 消耗明显低于原生逐个调用。
- [x] 在 `run_code` 中尝试写受保护路径，能正常触发 `ctx.approval` 拦截而非静默穿透。
- [x] 卸载插件后 QuickJS Wasm 实例释放，模型立即恢复原生 JSON Schema 工具调用。

## Step 4：补齐链 A 上游 —— `dsh-plugin-mcode-tool-search`（按需）

**目标**

- 将 Step 3 的工具过滤抽象为三角色 Seam：`mcodeToolView` Service Definition + Provider + Consumer。
- 当 MCP 工具超过 64 个或 Schema 占窗口 15% 以上时，作为 Provider 挂载在 `mcode-ptc-quickjs` 上游。
- 默认只向下游暴露 `search_tools` 与当前 Turn 已激活的工具子集；命中后通过 `session/event` 记录激活工具名，在下一轮 `turnBoundary` 合并进冻结视图。

**验收点**

- [ ] 挂载 80 个模拟工具，首轮发给模型的 TS 签名体积保持常量级。
- [ ] 命中工具后不会破坏当前 Turn 的前缀冻结。
- [ ] 与 `ptc-quickjs` 的加载顺序由 `inject` 锁定，卸载后可逆。

## Step 5：接入正交链 C —— `dsh-bundle-mcode-bunny`

**目标**

- `dsh-service-bunny-ledger`：保留活跃约束账本（硬限制 ≤ 500 tokens）与 Item/Task 状态图；变更先写 `SessionEventMap` 再经 `ctx.sessionProjections` 投影；SQLite 仅作异步旁路索引；向模型暴露约束走 `agent.inject()` 或统一投影，禁止直接拼裸 Prompt。
- `dsh-plugin-bunny-coordinator`：声明 `inject = ['bunnyLedger', 'agents', 'jobs', 'approval']`；并行空间与委派任务映射到 `ctx.agents` 与 `ctx.jobs`；交付前自检与选择性中断挂到 `agent/validation` 与 `ctx.approval`。

**验收点**

- [ ] 委派 2 个并发子任务时，主会话非阻塞继续交互。
- [ ] 子任务运行中途卸载 `bunny-coordinator`，disposer 正确终止挂起子任务。
- [ ] 主会话日志依然完整可重放，满足观察等价。

## 推荐推进顺序

最短闭环：**Step 0 → Step 1（compactor）→ Step 2（prefix-freeze）→ Step 3（ptc-quickjs）**。Step 4 按 MCP 工具规模启用，Step 5 独立推进。
