# maximinke 设计文档：按 Cordis 可逆效应与协同效应偏序分步骤移植

本文整理自项目发起时的设计文本，并随集成研究（见 [integration-study.md](integration-study.md)）同步更新步骤编号、Seam 校准与“不阻碍 minimax 化”约束。设计只描述架构、拓扑与接口约定，不包含 mcode 或 dsh 的专有源码。

## 〇、两条铁律

在 Cordis 架构下，任何插件对共享上下文 Γ 的修改都必须通过 `ctx.effect()` 或 `ctx.on()` 注册并返回 disposer，保证卸载时按 LIFO 逆序回滚。

同时，`dsh` 强制执行不变量 **“Model-visible means logged”**：凡是发给模型的上下文，必须能从 `session/event` 事件流确定性重建。

基于这两条铁律，`mcode` 拆解后的组件不能平铺挂载，必须收敛为 **核心主路径 + 正交可逆层**。默认主路径是 mcode 核心红利的来源；异步、peer、UI/HCI 是可选增强层，不得成为核心的硬前置依赖或改写核心行为。

## 一、移植的代数拓扑（核心主路径 + 正交可选层）

### 核心链 A：工具与前缀纠缠管道（强偏序，严格不可交换）

```text
ctx.tools ≼ mcodeToolView ≼ mcode-ptc-quickjs ≼ mcode-prefix-freeze
```

- **代数原因**：`tool-search`（Step 4，按需）、`ptc-quickjs`（Step 3，TS 签名折叠）、`prefix-freeze`（Step 2）全部读写“模型可见工具集”这同一个上下文键，在扭曲复合幺半群 𝔗_Γ 中**不可交换**。
- **解法**：定义统一中间 Seam（`mcodeToolView`）串行化变换，再用 `inject` 锁死加载顺序，绝不让各插件各自直接篡改 `ctx.tools`。dsh 0.3 中 `run_code` 为保留名：`ptc-quickjs` 通过公开可逆的 `ctx.tools.setHosts()` 安装唯一宿主视图；可选层只能以普通 `ctx.tools.register()` 注册 `mcode_*` 工具，由 PTC 自动折叠，不得安装第二个 root。

### 态射 B：上下文压缩投影（纯函数态射，与链 A 正交）

```text
ctx.sessionProjections ≼ mcode-context-compactor
```

- **代数原因**：压缩绝不能原地修改历史消息数组（破坏可逆性）。必须实现为 `ctx.sessionProjections` 上的纯函数折叠（`apply(state, event)`），卸载即撤回投影视图，原始日志零污染。
- **策略唯一性**：compactor（Step 1）是核心压缩权威；示例 patch 关闭 dsh 自带 `compaction-basic.auto`；后续可选层不得另造压缩器或把 SQLite/隐藏内存直接拼进 Prompt。

### 核心链 C：Bunny 统筹内核（外部状态观察等价，与链 A 正交）

```text
(ctx.sessionProjections × ctx.agents × ctx.approval) ≼ mcode-bunny-ledger ≼ mcode-bunny-coordinator ≼ mcode-decision-policy
```

- **代数原因**：Bunny 的 SQLite 账本属于系统边界外副作用，Cordis 无法物理回滚。必须将其降级为**宿主侧物化索引**：所有注入模型的约束（≤ 500 tokens）先写 `SessionEventMap` 再投影；卸载时通过 disposer 撤回投影与关闭句柄，满足**观察等价（Observational Equivalence）**。
- **核心模式独立**：Step 5B（账本+协调器）核心模式只依赖 Step 0–2 与 dsh 原生 seam（`agents/subagents/jobs/approval/inbox/commands/sessionProjections`）；Step 5A 的 `mcodeAsync` 是可选增强注入，不启用时使用原生 `whenIdle` / `ctx.jobs` 路径仍可跑通。
- **决策政策**：Step 5C 在 5B 之上提供 routine 自主、`ask_user` 指导与红线同意门/审计；不改变 dsh 原生审批 `ApprovalOutcome` 的 fail-closed 语义。

### 正交可选层（不进入核心主路径，可独立启停与卸载）

| 层 | 步骤 | 包/服务 | 与核心边界 |
| --- | --- | --- | --- |
| 异步基础层 | Step 5A | `dsh-plugin-mcode-async`（`mcodeAsync` / `mcodeWait` / `mcodeMonitors` / `mcodeWake`；工具 `mcode_wait`、`mcode_monitor`、`mcode_monitor_cancel`） | 不碰工具视图/前缀/压缩；每实例等待图、有界 5m/1h/1s、超时正常结果；缺省不影响核心 0–4/5B |
| Peer / 多 agent 对话 | Step 6 | `dsh-plugin-mcode-peer`（`mcodePeer`；`mcode_peer_send` / `mcode_peer_list` 等） | 独立包；复用 `ctx.agents/inbox/session-query/agentTeams`；不自称原生跨会话 API；不双写任务源 |
| UI/HCI | Step 7 | `dsh-plugin-mcode-ui`（Host + `./client`，`dsh.client`）；U0–U5 | 纯消费者：只读投影/事件/命令，不注册模型工具、不改 `ctx.tools`/请求装配/系统提示；卸载零残留 |

## 二、核心插件拓扑与 Seam 映射表（已按 dsh 源码校准）

| 阶段 | 插件包名 | mcode 剥离源 | dsh Coeffect（`inject`） | 挂载点与可逆效应 | 核心代数约束 |
| --- | --- | --- | --- | --- | --- |
| **P0-1 / Step 1** ✅ | `dsh-plugin-mcode-compactor` | 预算公式 C − O − R − S + 保留死胡同的摘要器 | `sessionProjections` | `SessionEventMap` + `agent/pre-step`；ignorable `plugin:mcode/compaction-committed` 记录 | 纯函数态射；事件带完整状态而非 delta；关闭 `compaction-basic.auto` |
| **P0-2 / Step 2** ✅ | `dsh-plugin-mcode-prefix-freeze` | Turn 级 Capability Pinning | `tools` | `system-prompt/assemble` + `agent/pre-step` + `agent/request` + `session/event` | 隔离 Cordis 热插拔，仅在 `turnBoundary` 刷新；`restrict` 对 `run_code` 受限由 PTC Turn 缓存补足 |
| **P0-3 / Step 3** ✅ | `dsh-plugin-mcode-ptc-quickjs` | QuickJS Wasm 沙箱 + TS 签名编译器 + `run_code` | `tools`, `mcodePrefixFreeze` | `ctx.tools.setHosts()` 唯一宿主视图 + `agent/request` + `tools/*`；ignorable `plugin:mcode/ptc-store` | 沙箱内工具调用必须回流 dsh 工具管道；不与 dsh 内置 PTC root 并用 |
| **P1 / Step 4** 未启动 | `dsh-plugin-mcode-tool-search` | MCP 动态按需检索（>64 工具或 Schema >15% 窗口） | `tools`, `mcodeToolView`（规划中） | 挂载于 `ptc-quickjs` 上游，通过 `mcodeToolView` 串行化 | 不可与 `ptc-quickjs` 交换顺序；命中写日志、下一 `turnBoundary` 生效 |
| **P2 / Step 5A** 未启动 | `dsh-plugin-mcode-async` | 有界等待图/监控/唤醒策略（借鉴 dsh-await 契约，不依赖） | `tools`, `agents`；可选 `jobs` / `approval` / `userQuestions` | `ctx.effect` + 统一 abort lifetime + `ctx.jobs` runner；工具 `mcode_*` | 每实例等待图（非模块全局）；超时正常结果；自等/环拒绝；不消费 inbox；不注册原生同名工具 |
| **P2 / Step 5B** 未启动 | `dsh-bundle-mcode-bunny`（`mcodeBunnyLedger` + coordinator） | mcode bunny 服务层（只取逻辑大脑） | `sessionProjections`, `agents`, `subagents`, `jobs`, `approval`, `commands`；可选 `mcodeAsync` | Domain Service + 事件先写日志再投影 + SQLite 异步旁路；自检挂 `agent/turn-stopping` 或工具结果 | 丢弃自有进程调度，映射到 `ctx.agents/subagents/jobs`；任务子会话不反向派 Bunny；卸载观察等价 |
| **P2 / Step 5C** 未启动 | 政策/红线/审计模块（可并入 bundle） | Bunny 决策原则与红线清单 | `approval`, `userQuestions`, `commands`, `sessionProjections` | 插件自有政策 Service `mcodeDecisionPolicy` + consent 契约 + 决策事件/投影 | 不改变原生审批 outcome；审批/红线/身份永不自动；决策可解释/可重放 |
| **P3 / Step 6** 未启动 | `dsh-plugin-mcode-peer` | mcode 跨会话信封/空闲订阅/群组协作语义 | `agents`, `session-query`, `agentTeams`；可选 `mcodeAsync` | 自建 `mcodePeer`；`mcode_peer_send` / `mcode_peer_list`；日志先行 source kind `mcode-*` | dsh 无原生跨会话工具（仅树内 `send_message`）；不占用原生名；relayed 不携带用户授权 |
| **P4 / Step 7** 未启动 | `dsh-plugin-mcode-ui`（Host+Client） | mcode TUI 的决策/任务/交付/Bunny 交互语义，转译到 dsh Web | Client：slots/commands/contextMenus/commandUi/useProjection；Host：投影/命令/consent 契约 | `ctx.slots` / `ctx.commands` / `ctx.effect`；`dsh.client` `./client` | 纯消费；不注册模型工具/不改请求；Phase 1 原生 Pin+徽标（系统置顶需上游决策） |

> **Seam 校准要点**：dsh 无 `agent/validation` 事件（以 `agent/turn-stopping` / 工具结果管线或插件自有 validation Service 替代）；dsh 无 `monitors` 服务（自建 `mcodeMonitors`，以 `ctx.jobs` 为 runner）；dsh 无跨会话原生消息工具（Step 6 自建）；`SessionSendWaitGraph` 在 mcode 开源树无实现（不作依据）；`SessionEventMap` 自定义必需事件在 dsh 0.3 冷读会失败，持久化使用 ignorable `plugin:mcode/*` 记录，投影同时接受逻辑名与记录名。详见 [integration-study.md](integration-study.md)。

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

### Step 1：落地态射 B —— `dsh-plugin-mcode-compactor` ✅

选择它作为第一个实现的原因：与工具链完全正交、无沙箱依赖，最适合先把 `dsh` 的 `SessionEventMap` + `ctx.sessionProjections` 机制跑通。

1. **定义不可变事件**：在插件中扩展 `SessionEventMap`，新增 `mcode/compaction-committed` 事件。事件负载必须携带**完整的压缩后快照状态（complete post-change state）**，不能只存增量 delta；dsh 0.3 持久化载体为 ignorable 的 `plugin:mcode/compaction-committed` 记录。
2. **注册纯函数投影**：声明 `inject = ['sessionProjections']`，注册一个 `ProjectionDefinition`：
   - `apply` 必须完全同步；无关事件必须原样返回 `state` 引用（`Object.is` 相等则零下游开销）；
   - `init` 不能假设从 0 开始，要尊重 `inheritedEventCount` 以兼容 session fork；
   - state 为 plain JSON，携带完整压缩后状态。
3. **接入预算与摘要触发**：迁入预算公式 C − O − R − S 及“保留有效命令 + 保留死胡同（dead ends）”的摘要提示词。监听 `agent/pre-step`，计算当前投影后的 Token 占用，超阈值则异步调用 `ctx.llm` 生成摘要，把结果写入会话日志。使用 compactor 时关闭 dsh 自带 `compaction-basic.auto`。

### Step 2：在动工具之前先建护栏 —— `dsh-plugin-mcode-prefix-freeze` ✅

在 PTC 之前实现的原因：Cordis 支持运行时动态启停插件，如果不先锁死 Turn 内前缀，后面一接 PTC 或 MCP 工具，单次 Turn 内的 KV Cache 会被频繁击穿。

1. **设计 Seam**：定义轻量 Cordis Service `mcodePrefixFreeze`，维护 `Map<sessionId, FrozenTurnSnapshot>`。
2. **绑定 Turn 边界**：读取 `turnBoundary`（`ctx.get('agents')?.turnBoundaryOf(session)` 的 `openTurnStartSeq`，回退最后 `turn/start`），在首个 `agent/pre-step` 对 System Prompt 段落/上下文/变量与当前生效工具集合拍快照。
3. **拦截请求与缓冲热插拔**：在 `agent/request` 中复用当前 Turn 快照的采样控制；`system-prompt/assemble` 后续 Step 返回冻结呈现；Turn 中途动态注册/注销的工具在下一个 `turnBoundary` 才刷新。`tools.restrict({ allow })` 对 `run_code` 在 dsh 0.3 被拒（记录 `restrictError`），由 Step 3 PTC Turn 缓存保持工具视图冻结。
4. **可逆卸载**：通过 `ctx.effect()` 注册所有监听器，disposer 清空快照 Map 并释放 restriction。

### Step 3：剥离核心红利 —— `dsh-plugin-mcode-ptc-quickjs` ✅

这是整个移植收益最高、也最容易破坏 Cordis 代数的一步。核心原则：**只做代理与折叠，绝不绕过 `dsh` 的工具执行管道。**

1. **抽离纯逻辑层**：从 mcode 剥离两部分无框架耦合的代码放入独立内部模块：QuickJS Wasm 沙箱封装（超时、内存上限、`store / load`）与 `JSON Schema → 紧凑 TypeScript 函数签名` 编译器。
2. **可逆安装 `run_code` 执行宿主视图**：`inject = ['tools', 'mcodePrefixFreeze']`；因 `run_code` 为 dsh 保留名，通过公开可逆的 `ctx.tools.setHosts()` 安装执行宿主注册表（`getAll` 返回派生 `run_code`，`get` 对普通工具继续解析原 root）；不改动原 `ctx.tools` 注册表，且不与 dsh 内置 `dsh-tool-registry-ptc` 并用。
3. **视图折叠**：在请求装配阶段（`ToolStep.capture(ctx.tools, agent)`，早于 `agent/pre-step`）读取当前可见工具，将 JSON Schema 隐去并编译为紧凑 TS 声明写入 `run_code` 描述；按 Turn 缓存同一对象保证 Turn 内系统消息与工具定义逐字节稳定；Turn 中途热插拔工具下一 Turn 才进入签名。卸载后模型立即恢复原生 JSON Schema 工具列表。
4. **管道回流（绝不直调底层）**：QuickJS 沙箱中的 JS 调用工具时，宿主桥接把调用重新派发进 `ctx.tools.execute()`，经过完整工具管道：`tools/pre-execute` → guards → `ctx.approval` → `tools/execute` → `tools/post-execute` → `tools/result`。嵌套子调用不伪造模型消息事件，外层 `run_code` 结果是模型唯一可见结果。
5. **持久化沙箱状态**：`store(key, val)` 写入的跨步变量在 `tools/post-execute` 阶段落盘为 ignorable `plugin:mcode/ptc-store` 记录，携带完整 post-change `entries`，确保冷恢复/fork/replay 可重建。

### Step 4：补齐链 A 上游 —— `dsh-plugin-mcode-tool-search`（按需，未启动）

当挂载大量 MCP 工具（超过 64 个，或 Schema 占用窗口 15% 以上）时，在 `ptc-quickjs` 上游挂载这一层。

1. 将 Step 3 的工具过滤抽象为三角色 Seam：`mcodeToolView` Service Definition + Provider + Consumer。
2. `tool-search` 作为 Provider 挂载在 `ptc-quickjs` 之前，默认只向下游暴露 `search_tools` 与当前 Turn 已激活的工具子集；检索命中后，通过日志事件记录已激活工具名，在下一 `turnBoundary` 合并进冻结视图。
3. 不安装第二个 PTC root、不注册 `run_code`；卸载后恢复 Step 3 折叠视图；加载顺序由 `inject` 锁定。

### Step 5A：正交异步基础层 —— `dsh-plugin-mcode-async`（可选增强，未启动）

不进入核心链，独立包；可被 Step 5B/6 消费，但缺少时核心仍可运行。

1. **`mcodeAsync` / `mcodeWait`**：有界等待图（agent-idle、inbox、job、approval、question，monitor/peer-reply 后续接入）；每实例 `Map<waiter, Set<edge>>`（不用模块级全局 Map）；自等待与成环 BFS 拒绝；默认 5 分钟、范围 1 秒–1 小时；超时返回正常结果；`exec.signal` + lifetime abort；等待不消费 inbox（先扫 `nextStep/nextTurn` 再订阅 `agent/inbox/inserted`）；缺服务给 capability error。工具名 `mcode_wait`，不与原生 `wait_agent` / `job_output` 冲突。
2. **`mcodeMonitors`**：dsh 无 `monitors` 服务，故自建 Service + `ctx.jobs` runner；命令/WebSocket watcher、逐行事件、TTL 5m/30m、到期一次通知、级联停止、权限走标准工具管线/审批、大输出 spill；工具 `mcode_monitor` / `mcode_monitor_cancel`。
3. **`mcodeWake`**：事件源 → SessionEvent → 投影 → 投递；忙 `steer/inject`、闲 `followup`；`maxConsecutiveWakes` 与用户输入恢复预算；系统来源白名单、不冒充用户；静默 Turn 元数据；去重/退避/指标。
4. **可逆生命周期**：`ctx.effect` 注册监听/工具/服务；卸载 abort 全部等待、停 monitor job、清订阅/timer/等待边；重复 dispose 幂等；不写全局模块状态。

### Step 5B：Bunny 核心 —— `dsh-bundle-mcode-bunny`（核心主路径，未启动）

不照搬原 bunny 服务的全部代码，只取其**逻辑大脑**，把所有“腿脚”（子进程、调度器、审批弹窗）替换成 `dsh` 原生 Seam。

1. **账本 `mcodeBunnyLedger`**：
   - 保留活跃约束账本（硬限制 ≤ 500 tokens）、Item/Space/Project 关联、任务 assignment 状态图、context.md（带 revision）、记忆影子、交付角色与 Library 索引；
   - 所有变更先写 `SessionEventMap`（逻辑名 + ignorable `plugin:mcode/*` 记录），再经 `ctx.sessionProjections` 投影；SQLite 仅异步旁路索引用于跨会话检索/浏览；向模型暴露约束走日志/投影/隐藏消息，严禁 SQLite 直拼 Prompt；
   - 卸载通过 disposer 撤回投影并关闭 SQLite 句柄，保留数据满足观察等价。
2. **协调器**：
   - 注入必需 `mcodeBunnyLedger`、`agents`、`subagents`、`jobs`、`approval`、`commands`、`tools`；**可选** `mcodeAsync`（缺失时使用原生 `whenIdle` / `ctx.jobs` 路径，核心模式不依赖 5A）；
   - 任务派发/继续/取消映射到 `ctx.subagents` / `ctx.agents` 与 `ctx.jobs`；用户维度 20 槽、等待审批/提问不占槽、超限 FIFO 排队；报告成批，不塞忙 Turn，待 idle 另起 Turn；任务子会话禁止嵌套派发 Bunny、禁止直接向协调器发消息；helper explore/verifier 为受控只读/验证子代理；
   - 交付前自检（Pre-delivery Self-check）挂 `agent/turn-stopping` 或工具结果管线（**不引用不存在的 `agent/validation`**）；任务提问/权限经 root/协调器路由（规避子代理 `ask_user_question` 的 `DELEGATED_CALLER`）；任务模型沿用用户配置；
   - 工具名使用 `mcode_*` / bunny 命名空间并经冲突校验，不覆盖 dsh 原生工具。

### Step 5C：决策政策、红线门与审计（未启动）

把 mcode Bunny 原则落成模型与用户契约；不改变原生审批。

1. **决策政策**：日常组织/任务拆分/派发/续作/返工/低风险可逆偏好由协调器自主；低成本猜测按最小范围推进并说明假设；高成本方向 `ask_user` 带推荐项/理由；偏好类超时默认关闭或显式 opt-in，仅用于非红线/非审批，记录假设并保留 late answer。
2. **红线同意门**：外部/不可逆动作（push、PR/MR、合并 worktree、对外发布、改在线文档、删文件/分支/会话/数据、写工作区外、归档项目全部会话、移除项目/侧栏分区、启停卸载插件等）必须当前同意；卡片点名 target + action + 后果；Always Allow/高自主不豁免；关闭/未答/跳过不授权；身份/支付/凭据永远用户本人；工具审批/Plan Review 保持原生用户操作，协调器不可代答。
3. **审计与可解释**：决策理由/政策/来源写日志并投影，fork/replay 一致；审计查询只读；卸载撤回投影。Host+Client 共享 consent 请求/响应契约，但 UI 仅呈现，不改变审批 outcome。

### Step 6：peer / 多 agent 对话 —— `dsh-plugin-mcode-peer`（可选，未启动）

dsh 原生只有树内 `send_message`；本步自建本机跨会话通道，不假设原生跨会话 API。

1. **发现与发送**：peers 列表基于 `ctx.agents.list` + 持久会话查询（`session-query`），权限范围显式；`mcode_peer_send` 异步接纳（目标忙 `steer`、闲 `followup`），冻结 origin 属性；返回受理 id，不等待回答；远程/云不在本阶段时给 capability error。
2. **信封与防环**：模型可见输入以 `<cross-session-message>` 信封呈现并中和标签；记录回包提示与禁 ack；来源为 mcode 命名空间 source kind（`MessageSourceMap` 声明合并），不占用原生 kind；relayed 消息不携带用户授权；任务子会话禁止直接向协调器发送，走 5B 报告通道。
3. **空闲订阅与等待**：`notify_when_idle` 等价一次性订阅（TTL 12h，已空闲立即通知、运行中完成一次、不唤醒目标、日志先写后投递）；peer 等待可选复用 5A 等待图（拒绝自等/环、不消费输入）；共享任务复用 `ctx.agentTeams`，不另造任务板，不与 Bunny 账本双写；卸载无残留。

### Step 7：UI/HCI —— `dsh-plugin-mcode-ui`（外挂 Host+Client，U0–U5，未启动）

不重造聊天壳：保留 dsh Web 骨架，在插件槽位上补 Bunny HQ、事项/任务/交付工作台、决策卸载 UX、等待视图与每项目 Bunny 语义。

1. **集成边界**：纯外挂 Cordis Host + 浏览器 `/client` half（`dsh.client`、slots、commands、contextMenus、commandUi、useProjection、原生审批/提问/Plan/Jobs/Subagent/Workspace UI 复用）；不改 dsh 核心；结构性缺口（系统强制置顶行、WorkspaceRecord 扩展、内置菜单移除、全局红线拦截）列为已知限制/上游 seam 用户决策项。
2. **Bunny 拓扑**：默认全局 HQ + 按项目 opt-in Project Bunny；不自动为所有 Workspace 创建会话；Phase 1 采用原生 `pinSession` + 特殊徽标/hover，`keepPinned` 尊重用户手动 Unpin；不宣称系统置顶。
3. **纯消费者约束**：UI 只读投影/事件/命令与原生审批卡；不注册模型工具、不改 `ctx.tools` /工具视图/系统提示/请求装配、不写模型可见日志或投影；独立包卸载后槽位/命令/投影/监听全部撤回，核心链保持可用；U0 可在 Step 3 结束后立即并行 spike。
4. **U0–U5**：U0 外挂 Client seam spike 与基线冻结；U1 Bunny HQ/事项/任务/交付库 MVP；U2 决策卸载 UX（同意卡/决策日志/渐进披露/非阻塞偏好）；U3 每项目 Bunny 与置顶语义；U4 后台监控/多 agent/允许等待 UI；U5 对照验收、打包、文档与发布。验收细项见 [roadmap.md](roadmap.md)。

## 四、最短闭环与“不阻碍 minimax 化”约束

最短闭环不变：**Step 0 → Step 1（compactor）→ Step 2（prefix-freeze）→ Step 3（ptc-quickjs）→ Step 4（tool-search，按需）→ Step 5B（Bunny 核心）**。前三步跑通即可在 dsh 中获得 mcode 最核心的 Token 降本与长程防退化收益，同时完全符合 Cordis 的可逆组合代数；Step 4 按工具规模启用；Step 5B 核心模式以原生 seam 跑通，不等待 5A。

**不阻碍 minimax 化的关键约束**（完整对照表、必须避免/允许清单见 [integration-study.md](integration-study.md)）：

- 核心链（compactor / prefix-freeze / ptc-quickjs / tool-search / Bunny 核心）保持默认主路径；5A/6/7 是可选增强，不能成为核心硬前置依赖，也不能进入核心必需 `inject`。
- 可选层不得安装第二个 PTC root/调用 `setHosts/setRoot`、不得注册 `run_code`、不得与 dsh 原生工具/服务/事件/投影撞名（统一 `mcode` 命名空间）。
- 可选层不得在 Turn 中途改写工具视图/系统提示/采样控制/前缀；关键工具启动时静态注册，动态激活只在 `turnBoundary` 生效。
- 模型可见内容一律先写日志再经纯投影呈现（沿用 ignorable `plugin:mcode/*` 载体）；不写未知必需事件；SQLite 仅旁路不直拼 Prompt；compactor 是唯一压缩策略。
- 可选层审批/权限走完整工具管道与 fail-closed 原生审批；不修改 `ApprovalOutcome` /权限预设，不代答审批/Plan/身份/红线。
- 可选层各自独立加载/卸载/失败隔离；卸载清理所有等待/监控/任务/投影/槽位并保留数据；核心链在无可选层时全量验收通过。
- 不改 dsh 核心源码与用户配置；每步隔离 `DSH_HOME` 真实 headless 验证；跟随 dsh 上游升级，结构缺口走上游反馈/用户决策而非私改核心。
