# maximinke 设计文档：按 Cordis 可逆效应与协同效应偏序分步骤移植

本文整理自项目发起时的设计文本，作为 maximinke 的总体设计依据。设计只描述架构、拓扑与接口约定，不包含 mcode 或 dsh 的专有源码。

## 〇、两条铁律

在 Cordis 架构下，任何插件对共享上下文 Γ 的修改都必须通过 `ctx.effect()` 或 `ctx.on()` 注册并返回 disposer，保证卸载时按 LIFO 逆序回滚。

同时，`dsh` 强制执行不变量 **“Model-visible means logged”**：凡是发给模型的上下文，必须能从 `session/event` 事件流确定性重建。

基于这两条铁律，`mcode` 拆解后的组件不能平铺挂载，必须收敛为 **3 条互不纠缠的代数结构**。

## 一、移植的代数拓扑（两正交链 + 一纯态射）

### 链 A：工具与前缀纠缠管道（强偏序，严格不可交换）

```text
ctx.tools ≼ mcode-tool-view ≼ mcode-ptc-quickjs ≼ mcode-prefix-freeze
```

- **代数原因**：`tool-search`、`ptc-quickjs`（TS 签名折叠）、`prefix-freeze` 全部读写“模型可见工具集”这同一个上下文键，在扭曲复合幺半群 𝔗_Γ 中**不可交换**。
- **解法**：定义一个统一的中间 Seam（`mcode-tool-view`）串行化变换，再用 `inject` 锁死加载顺序，绝不让三个插件各自直接篡改 `ctx.tools`。

### 态射 B：上下文压缩投影（纯函数态射，与链 A 正交）

```text
ctx.sessionProjections ≼ mcode-context-compactor
```

- **代数原因**：压缩绝不能原地修改历史消息数组（破坏可逆性）。必须实现为 `ctx.sessionProjections` 上的纯函数折叠（`apply(state, event)`），卸载即撤回投影视图，原始日志零污染。

### 链 C：Bunny 统筹内核（外部状态观察等价，与链 A 正交）

```text
(ctx.sessionProjections × ctx.agents × ctx.approval) ≼ mcode-bunny-ledger ≼ mcode-bunny-coordinator
```

- **代数原因**：Bunny 的 SQLite 账本属于系统边界外副作用，Cordis 无法物理回滚。必须将其降级为**宿主侧物化索引**：所有注入模型的约束（≤ 500 tokens）先写 `SessionEventMap` 再投影；卸载时通过 disposer 撤回投影与关闭句柄，满足**观察等价（Observational Equivalence）**。

## 二、核心插件拓扑与 Seam 映射表

| 阶段 | 插件包名 | mcode 剥离源 | dsh Coeffect（`inject`） | 挂载点与可逆效应 | 核心代数约束 |
| --- | --- | --- | --- | --- | --- |
| **P0-1** | `dsh-plugin-mcode-compactor` | 预算公式 C − O − R − S + 保留死胡同的摘要器 | `sessionProjections` | `SessionEventMap` + `agent/pre-step` | 纯函数态射；事件带完整状态而非 delta |
| **P0-2** | `dsh-plugin-mcode-prefix-freeze` | Turn 级 Capability Pinning | `tools` | `agent/pre-step` + `agent/request` | 隔离 Cordis 热插拔，仅在 `turnBoundary` 刷新 |
| **P0-3** | `dsh-plugin-mcode-ptc-quickjs` | QuickJS Wasm 沙箱 + TS 签名编译器 + `run_code` | `tools`, `mcode-prefix-freeze` | `ctx.tools` + `agent/request` + `tools/*` | 沙箱内工具调用必须回流 `dsh` 工具管道 |
| **P1** | `dsh-plugin-mcode-tool-search` | MCP 动态按需检索（>64 工具阈值） | `tools` | 挂载于 `mcode-tool-view` 上游 | 不可与 `ptc-quickjs` 交换顺序 |
| **P2** | `dsh-bundle-mcode-bunny` | mcode 的 bunny 服务层（仅取逻辑大脑） | `sessionProjections`, `agents`, `approval` | Domain Service + `agent/validation` | 丢弃自有进程调度，直接映射到 `ctx.agents` |

## 三、各步骤的设计要点

每一步都应能在 headless 模式下独立跑通、独立验证可逆性。逐步的目标与验收清单见 [roadmap.md](roadmap.md)，此处记录技术设计要点。

### Step 0：插件工作区与 `cordis.patch.yml` 空壳挂接

- 不直接改 dsh 核心源码，以独立 Bundle 形式外挂，确保随时可通过 patch 启停。
- 建立独立的插件工作区 `dsh-mcode-bundle/`，在 dsh profile 目录下通过 `cordis.patch.yml` 挂载空壳插件并启动调试：

```yaml
# cordis.patch.yml
- id: mcode-compactor
  name: ./dsh-mcode-bundle/packages/compactor
  config:
    reserveTokens: 16384
    safetyMargin: 2048
```

### Step 1：落地态射 B —— `dsh-plugin-mcode-compactor`

选择它作为第一个实现的原因：与工具链完全正交、无沙箱依赖，最适合先把 `dsh` 的 `SessionEventMap` + `ctx.sessionProjections` 机制跑通。

1. **定义不可变事件**：在插件中扩展 `SessionEventMap`，新增 `mcode/compaction-committed` 事件。事件负载必须携带**完整的压缩后快照状态（complete post-change state）**，不能只存增量 delta。
2. **注册纯函数投影**：声明 `inject = ['sessionProjections']`，注册一个 `ProjectionDefinition`：

```ts
ctx.sessionProjections.register({
  key: 'mcode.compaction',
  stateSchema: compactionStateSchema,
  stateVersion: 1,
  init: (_header, _inheritedEventCount) => ({ summary: null, cutSeq: 0 }),
  apply: (state, event) => {
    if (event.type !== 'mcode/compaction-committed') return state // 必须返回原引用
    return { summary: event.data.summary, cutSeq: event.data.cutSeq }
  },
})
```

   **关键陷阱**：
   - `apply` 必须完全同步；
   - 遇到无关事件必须原样返回 `state` 引用（`Object.is` 相等则零下游开销）；
   - `init` 不能假设从 0 开始，要尊重 `inheritedEventCount` 以兼容 session fork。
3. **接入预算与摘要触发**：迁入预算公式 C − O − R − S 及“保留有效命令 + 保留死胡同（dead ends）”的摘要提示词。监听 `agent/pre-step`，计算当前投影后的 Token 占用，超阈值则异步调用 `ctx.llm` 生成摘要，把结果作为 `mcode/compaction-committed` 写入会话日志。

### Step 2：在动工具之前先建护栏 —— `dsh-plugin-mcode-prefix-freeze`

在 PTC 之前实现的原因：Cordis 支持运行时动态启停插件，如果不先锁死 Turn 内前缀，后面一接 PTC 或 MCP 工具，单次 Turn 内的 KV Cache 会被频繁击穿。

1. **设计 Seam**：定义一个轻量的 Cordis Service `mcodePrefixFreeze`，维护 `Map<sessionId, FrozenTurnSnapshot>`。
2. **绑定 Turn 边界**：读取 `agent-loop` 注册的共享 `turnBoundary` 状态。在每个 Turn 的首个 `agent/pre-step` 时，对当前生效的 System Prompt 段落与工具集合拍一次快照。
3. **拦截请求与缓冲热插拔**：在 `agent/request` 中强制用当前 Turn 的快照组装请求；若 Turn 执行中途有其他 Cordis 插件动态注册/注销了工具，忽略本 Turn 内的变更，等到下一个 `turnBoundary` 才刷新快照。
4. **可逆卸载**：通过 `ctx.effect()` 注册所有监听器，disposer 清空 `FrozenTurnSnapshot` Map。

### Step 3：剥离核心红利 —— `dsh-plugin-mcode-ptc-quickjs`

这是整个移植收益最高、也最容易破坏 Cordis 代数的一步。核心原则：**只做代理与折叠，绝不绕过 `dsh` 的工具执行管道。**

1. **抽离纯逻辑层**：从 mcode 剥离两部分无框架耦合的代码放入独立内部模块：
   - QuickJS Wasm 沙箱封装（含超时、内存上限、`store / load` 键值存储）；
   - `JSON Schema → 紧凑 TypeScript 函数签名` 编译器。
2. **注册 `run_code` 工具（可逆）**：在 `apply(ctx)` 中声明 `inject = ['tools', 'mcodePrefixFreeze']`，通过 `ctx.tools` 注册单个 `run_code` 工具（自动受 Cordis disposer 管理）。
3. **视图折叠（不破坏原注册表）**：在 `agent/request`（位于 `prefix-freeze` 之前）中读取 `ctx.tools` 的工具列表，将普通工具的 JSON Schema 从本次请求的 `tools` 参数中隐去，编译为紧凑 TS 声明注入 `run_code` 的工具描述或系统提示中。卸载插件时，原 `ctx.tools` 注册表纹丝不动。
4. **管道回流（绝不直调底层）**：QuickJS 沙箱中的 JS 代码调用某个工具（如 `read_file(...)`）时，宿主桥接函数**必须把调用重新派发进 `dsh` 的完整工具管道**：`tools/pre-execute` → `tool-fs` 单调守卫 → `ctx.approval` 审批 → `tools/execute` → `tools/result`。
5. **持久化沙箱状态**：`run_code` 执行期间通过 `store(key, val)` 写入的跨步变量，在 `tools/post-execute` 阶段同步写成一条 `mcode/ptc-store` 会话事件落盘，确保崩溃恢复与 `replay` 时 Wasm 状态可重建。

### Step 4：补齐链 A 上游 —— `dsh-plugin-mcode-tool-search`（按需）

当接入大量 MCP 工具（超过 64 个，或 Schema 占用窗口 15% 以上）时，在 `ptc-quickjs` 上游挂载这一层。

1. 将 Step 3 的工具过滤抽象为三角色 Seam（`mcodeToolView` Service Definition + Provider + Consumer）。
2. `tool-search` 作为 Provider 挂载在 `mcode-ptc-quickjs` 之前，默认只向下游暴露 `search_tools` 与当前 Turn 已激活的工具子集；检索命中后，通过 `session/event` 记录已激活工具名，在下一轮 `turnBoundary` 合并进冻结视图。

### Step 5：接入正交链 C —— Bunny 最小内核（`dsh-bundle-mcode-bunny`）

不照搬原 bunny 服务的全部代码，只取其**逻辑大脑**，把所有“腿脚”（子进程、任务队列、审批弹窗）替换成 `dsh` 原生 Seam。

1. **`dsh-service-bunny-ledger`**：
   - 仅保留活跃约束账本（硬限制 ≤ 500 tokens）和 Item/Task 状态图；
   - 所有变更先写 `SessionEventMap`，通过 `ctx.sessionProjections` 投射为当前约束视图；SQLite 仅作为异步旁路索引用于跨会话检索与 `/library` 浏览；
   - 向模型暴露约束时走 `agent.inject()` 或统一投影，严禁直接把 SQLite 查询结果拼进裸 Prompt。
2. **`dsh-plugin-bunny-coordinator`**：
   - 声明 `inject = ['bunnyLedger', 'agents', 'jobs', 'approval']`；
   - 把并行空间与委派任务直接映射到 `ctx.agents`（子代理）和 `ctx.jobs`（后台任务）；
   - 把交付前自检（Pre-delivery Self-check）与选择性人工中断（Selective Interruption）挂到 `agent/validation` 与 `ctx.approval` 上。

## 四、最短闭环

先只建 `dsh-mcode-bundle`，按 **Step 0 → Step 1（compactor）→ Step 2（prefix-freeze）→ Step 3（ptc-quickjs）** 推进。这三个插件跑通后，即可在 `dsh` 中获得 mcode 最核心的 Token 降本与长程防退化收益，同时完全符合 Cordis 的可逆组合代数。
