# maximinke 分步骤路线图

本路线图把设计文档中的拓扑展开为可独立验收的步骤：**Step 0–3 已完成**；后续统一为 **Step 4（tool-search）、Step 5A（异步基础层）、Step 5B（Bunny 账本+协调器核心）、Step 5C（决策政策/红线/审计）、Step 6（peer / 多 agent 对话）、Step 7（UI/HCI，U0–U5）**。步骤编号、Seam 校准与“不阻碍 minimax 化”约束的完整研究见 [integration-study.md](integration-study.md)。

原则：

- 每一步都在 headless 模式下独立跑通、独立验收；UI 步骤在隔离 `DSH_HOME` 的真实 dsh Web 上验收。
- 从底向上按 Coeffect 偏序推进，不跳过前置 Seam；核心主路径为 Step 1→2→3→4 与 Step 5B 核心模式。
- **可选层隔离**：Step 5A/6/7 是可选增强，不得成为核心的前置依赖，不得改写/遮蔽核心工具视图、前缀冻结、压缩与审批；缺失或卸载时核心链必须继续可用。
- 卸载即回滚（Cordis 可逆效应），日志可重放（Model-visible means logged）；不改 dsh 核心源码，每步不引入与 dsh 原生工具/服务/事件撞名的入口。
- 后续实现任务在独立 worktree 中落盘，不扰动主目录已完成步骤。

## 总览

| 步骤 | 代数位置/定位 | 交付物 | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| Step 0 | 挂接基础 | `dsh-mcode-bundle` 空壳 + `cordis.patch.yml` 挂载说明 | 无 | ✅ 已完成 |
| Step 1 | 态射 B（与链 A 正交） | `dsh-plugin-mcode-compactor` | Step 0 | ✅ 已完成 |
| Step 2 | 链 A 护栏 | `dsh-plugin-mcode-prefix-freeze` | Step 0 | ✅ 已完成 |
| Step 3 | 链 A 核心 | `dsh-plugin-mcode-ptc-quickjs` | Step 0、Step 2 | ✅ 已完成 |
| Step 4 | 链 A 上游（按需） | `dsh-plugin-mcode-tool-search` + `mcodeToolView` Seam | Step 3 | 未启动 |
| Step 5A | 正交异步基础层（可选增强） | `dsh-plugin-mcode-async`（`mcodeAsync`/`mcodeWait`/`mcodeMonitors`/`mcodeWake`） | Step 0；dsh 原生 seam；独立于核心链 | 未启动 |
| Step 5B | 链 C Bunny 核心（主路径） | `dsh-bundle-mcode-bunny`（`mcodeBunnyLedger` + coordinator） | Step 0–2；可选 Step 3/4、Step 5A（非硬前置） | 未启动 |
| Step 5C | 决策政策与安全审计 | 政策/红线 consent 契约/决策审计/bundle 示例 | Step 5B | 未启动 |
| Step 6 | 可选 peer / 多 agent 对话 | `dsh-plugin-mcode-peer` | Step 0；dsh agents/inbox/session-query/agentTeams；可选 Step 5A | 未启动 |
| Step 7 | 可选 UI/HCI（外挂 Host+Client） | `dsh-plugin-mcode-ui`（U0–U5） | U0 可并行；U1+ 依赖 5B/5C/6 契约 | 未启动 |

> 默认 patch 只挂核心链 Step 0–4（以及按需 5B）；5A/5C/6/7 按需追加。后续所有步骤均使用 `mcode` 命名空间，不与 dsh 原生 `wait_agent`、`job_output`、`send_message`、`ask_user_question`、`run_code` 保留名等冲突。

## Step 0：建插件工作区与 `cordis.patch.yml` 空壳挂接 ✅

**目标**

- 以独立 Bundle 形式外挂到 dsh，不修改 dsh 核心源码。
- 建立插件工作区 `dsh-mcode-bundle/`，并在 dsh profile 的 `cordis.patch.yml` 中挂载第一个空壳插件（示例配置：`reserveTokens: 16384`、`safetyMargin: 2048`）。

**验收点**

- [x] 运行 `dsh --profile headless "ping"`，确认空壳插件的 `apply(ctx)` 被执行（在隔离 `DSH_HOME` 下用真实 headless 与确定性夹具模型验证）。
- [x] 进程退出时，`ctx.effect()` 返回的 disposer 被正常触发（`probeFile` 记录 apply/dispose 两条 JSONL）。
- [x] 注释掉 patch 中的插件条目后，dsh 可正常启动，证明挂接可启停。

## Step 1：落地态射 B —— `dsh-plugin-mcode-compactor` ✅

**目标**

- 在插件中扩展 `SessionEventMap`，新增 `mcode/compaction-committed` 事件，负载携带完整压缩后快照状态；持久化载体为 ignorable `plugin:mcode/compaction-committed` 记录。
- 声明 `inject = ['sessionProjections']`，注册纯函数投影 `mcode.compaction`（同步 `apply`、无关事件返回原引用、尊重 `inheritedEventCount`）。
- 接入预算公式 C − O − R − S 与保留死胡同的摘要提示词，监听 `agent/pre-step` 触发压缩并写入会话事件；示例 patch 关闭 dsh 自带 `compaction-basic.auto`。

**验收点**

- [x] 故意调小 `reserveTokens` 可触发一次压缩，并生成 `mcode/compaction-committed` 逻辑事件（dsh 0.3 持久化载体为 ignorable 的 `plugin:mcode/compaction-committed` 记录，投影同时接受二者）。
- [x] 执行会话 `fork` 与 `replay`，重建出的模型请求与原请求完全一致（真实 headless 夹具探针校验派生消息、请求头与工具历史一致）。
- [x] 在 `cordis.patch.yml` 中注释掉该插件后重放，原始对话历史毫发无损（冷重放重建同一压缩请求前缀，原始历史事件仍在日志中）。

## Step 2：先建护栏 —— `dsh-plugin-mcode-prefix-freeze` ✅

**目标**

- 定义轻量 Cordis Service `mcodePrefixFreeze`，维护 `Map<sessionId, FrozenTurnSnapshot>`。
- 读取 `turnBoundary`，在 Turn 首个 `agent/pre-step` 对 System Prompt 段落与工具集合拍快照。
- 在 `agent/request` 中强制用当前 Turn 快照复用采样控制；Turn 中途的工具热插拔延后到下一个 `turnBoundary` 生效。
- 所有监听器通过 `ctx.effect()` 注册，disposer 清空快照 Map。

**验收点**

- [x] 在多步工具调用的 Turn 中途热加载一个测试工具插件，检查发往 LLM 的原始请求日志（真实 headless 同进程多 Turn，探针在第 1 Turn 第 2 Step 热加载 Cordis 工具插件）。
- [x] 确认该 Turn 内后续 Step 的工具定义前缀字节级一致（第 1/2/3 Step 的 tools 与 system 首消息 JSON 逐字节一致；热加载工具被屏蔽至下一 Turn）。
- [x] 卸载插件后快照状态被清空，无残留监听器（disposer 记录 remainingSnapshots=0 / remainingPending=0，单测覆盖 clear 及 release 幂等）。

## Step 3：剥离核心红利 —— `dsh-plugin-mcode-ptc-quickjs` ✅

**目标**

- 抽离 QuickJS Wasm 沙箱封装（超时、内存上限、`store / load`）与 JSON Schema → 紧凑 TypeScript 函数签名编译器为独立内部模块。
- 声明 `inject = ['tools', 'mcodePrefixFreeze']`，通过公开可逆的 `ctx.tools.setHosts()` 安装仅暴露派生 `run_code` 的执行宿主视图；不修改原 `ctx.tools` 注册表，不与 dsh 内置 PTC root 并用。
- 在请求装配阶段折叠工具视图：从请求的 `tools` 参数隐去普通工具 JSON Schema，编译为紧凑 TS 声明注入 `run_code` 描述；按 Turn 缓存保持视图稳定。
- 沙箱内工具调用必须回流 `dsh` 完整工具管道（`tools/pre-execute` → `tool-fs` 守卫 → `ctx.approval` → `tools/execute` → `tools/post-execute` → `tools/result`）。
- `store(key, val)` 写入的跨步变量在 `tools/post-execute` 阶段落盘为 ignorable `plugin:mcode/ptc-store` 会话记录，支持崩溃恢复与 `replay`。

**验收点**

- [x] “同时读 5 个文件并统计行数”的任务只需模型 1 次 `run_code` 调用即可完成，Token 消耗明显低于原生逐个调用。
- [x] 在 `run_code` 中尝试写受保护路径，能正常触发 `ctx.approval` 拦截而非静默穿透。
- [x] 卸载插件后 QuickJS Wasm 实例释放，模型立即恢复原生 JSON Schema 工具调用。
- [x] 与 prefix-freeze 协作：Turn 内视图与系统消息逐字节一致、热加载屏蔽到下一 Turn、disposer 清理（详见 [step-3-implementation.md](step-3-implementation.md)）。

## Step 4：补齐链 A 上游 —— `dsh-plugin-mcode-tool-search`（按需，未启动）

**依赖**：Step 3（已完成）；不要求 Step 5/6/7 存在；作为核心主路径的按需上游。

**目标**

- 将 Step 3 的工具过滤抽象为三角色 Seam：`mcodeToolView` Service Definition + Provider + Consumer。
- 当工具超过 64 个或 Schema 占窗口 15% 以上时，作为 Provider 挂载在 `ptc-quickjs` 上游（顺序由 `inject` 锁定）。
- 默认只向下游暴露 `search_tools` 与当前 Turn 已激活的工具子集；命中后通过日志事件记录激活工具名，在下一 `turnBoundary` 合并进冻结视图。
- 不安装第二个 PTC root、不注册 `run_code`、不绕过 `ctx.tools.register()` 的原注册表；卸载恢复 Step 3 视图。

**验收点**

- [ ] 挂载 80 个模拟工具，首轮发给模型的 TS 签名体积保持常量级。
- [ ] 命中工具后不会破坏当前 Turn 的前缀冻结；新工具名只在下一 Turn 进入折叠视图。
- [ ] 与 `ptc-quickjs` 的加载顺序由 `inject` 锁定，卸载后可逆；原 `ctx.tools` 注册表与原生 JSON Schema 工具可恢复。

## Step 5A：正交异步基础层 —— `dsh-plugin-mcode-async`（可选增强，未启动）

**依赖**：Step 0 工作区；dsh 原生 `agents/jobs/approval/userQuestions/sessionProjections`；独立于核心链与 Step 5B/6/7，可与 Step 4/5B 并行。不依赖 `dsh-await`。

**目标**

- 新建独立插件包，提供 `mcodeAsync`（及 `mcodeWait`/`mcodeMonitors`/`mcodeWake` 子服务）；所有监听/工具/服务经 `ctx.effect` 可逆注册，统一 abort lifetime。
- **有界等待图**（工具 `mcode_wait`）：每实例 `Map<waiter, Set<edge>>`（禁止模块级全局 Map）；支持 agent-idle、inbox、job、approval、question（monitor/peer-reply 后续接入）；先检查已到达状态（`nextStep/nextTurn`、job 终态）再订阅事件；自等待与 A→B→A 成环拒绝；默认 5 分钟、范围 1 秒–1 小时；超时返回正常结果；等待不消费 inbox；用户 `steer`/Stop 可提前结束长等待；缺服务给明确 capability error。
- **Monitor**（自建 `mcodeMonitors`，不假设 dsh 有 `monitors`）：以 `ctx.jobs` 为 runner 的命令/WebSocket watcher；逐行事件、TTL 默认 5 分钟/上限 30 分钟、到期一次通知、级联停止、权限走标准工具管线/审批、输出 spill；工具 `mcode_monitor` / `mcode_monitor_cancel`。
- **唤醒策略**（`mcodeWake`）：事件源 → SessionEvent → 投影 → 投递；忙 `steer/inject` 不新开 Turn、闲 `followup`；`maxConsecutiveWakes` 与用户输入恢复预算；系统来源白名单、不冒充用户；静默 Turn 元数据；去重/退避/指标。
- 工具名统一 `mcode_` 前缀，不注册原生 `wait_agent`/`job_output`/`send_message` 同名工具；不碰工具视图/前缀/压缩。

**验收点**

- [ ] headless 可加载与卸载；卸载时监听器/定时器/等待边/monitor job 清空（探针/单测记录 apply/dispose）；重复 dispose 幂等；注释 patch 后 dsh 正常启动；核心 Step 0–4 全量回归不受影响。
- [ ] 单测覆盖自等待拒绝、A→B→A 成环拒绝、并发多边与精确释放、超时/取消/卸载清理、越界/非法参数；headless 中等待挂起时卸载插件立即以取消结束、不挂死。
- [ ] 每种等待 kind 有单测与夹具：pending 先到达不丢、job settle 只通知一次、inbox 不被消费且由下一步正常投递、缺服务给 capability error、用户 steer 打断长 job wait。
- [ ] monitor 逐行事件送达、deadline 通知且不无限重开、取消/卸载无孤儿、权限拒绝/审批路径、事件先入 SessionEvent 再投递；headless 真实运行并验证日志/投影一致。
- [ ] 唤醒单测：忙注入不新开 Turn、闲唤醒、预算耗尽降级、用户输入恢复预算、伪造来源拒绝、静默抑制；重放/fork 一致。

## Step 5B：Bunny 核心 —— `dsh-bundle-mcode-bunny`（核心主路径，未启动）

**依赖**：必需 Step 0–2（挂载/可逆/投影模式）与 dsh 原生 `sessionProjections/agents/subagents/jobs/approval/commands/tools`；可选 Step 3/4（工具折叠与检索）；**Step 5A 为可选增强，不是硬前置**——无 5A 时使用原生 `whenIdle`/`ctx.jobs`/`ctx.approval` 路径完成核心验收。

**目标**

- **账本 `mcodeBunnyLedger`**：活跃约束账本（硬限制 ≤ 500 tokens）、Item/Space/Project 关联（workspaceId + canonical path）、assignment 任务状态机（归属事项、执行 Workspace、assigned-by-Bunny、sessionId、report_back、doneWhen/userWords、状态标签）、context.md（带 revision）、记忆影子、交付角色（deliverable/evidence）与 Library 索引；所有变更先写 `SessionEventMap`（逻辑名 + ignorable `plugin:mcode/*` 记录）再经 `sessionProjections` 投影；SQLite 仅异步旁路索引；严禁 SQLite 直拼 Prompt；卸载撤回投影/关闭句柄并保留数据。
- **协调器**：注入必需账本与 dsh 原生 seam，可选 `mcodeAsync`；Bunny 工具面（事项/任务/账本/简报/发送用户/询问用户路由，工具名 `mcode_*`/bunny 命名空间并做冲突校验）；任务派发/继续/取消映射 `ctx.subagents`/`ctx.agents`/`ctx.jobs`；用户维度 20 槽、等待审批/提问不占槽、超限 FIFO 排队；报告成批且不塞运行中 Turn，待 idle 后另起 Turn；任务子会话禁止嵌套派发 Bunny、禁止直接向协调器发消息；helper explore/verifier 为受控只读/验证子代理；任务模型沿用用户配置；交付前自检挂 `agent/turn-stopping` 或工具结果管线（不引用不存在的 `agent/validation`）；任务提问/权限经 root/协调器路由（规避子代理 `DELEGATED_CALLER`）。
- **模式划分**：核心模式（仅 Step 0–2 + 原生 seam）与增强模式（接入 5A 等待/监控/唤醒）；默认 patch 核心模式即可运行，不要求先装 5A。
- 与 dsh Team 不双写：Bunny 账本 authoritative；Team 仅可选展示/协作。

**验收点**

- [ ] headless 创建/更新事项并关联 Workspace、创建任务并绑定子会话；重放 session 日志与 fork 后事项/任务/账本/约束投影与实时一致（尊重 `inheritedEventCount`、无关事件返回原引用、`apply` 同步、state plain JSON）。
- [ ] 模型请求中的约束/简报摘录全部可从 `session/event` 重建（探针）；不出现 SQLite 直拼 Prompt；活跃约束输出硬上限/截断测试；200+ 事项/任务列表分页/上限明确。
- [ ] 委派 2 个并发子任务时主会话非阻塞继续交互；任务不能反向派发 Bunny；任务报告不进忙 Turn；20 槽/FIFO/审批与提问不占槽规则通过。
- [ ] 卸载协调器：disposer 正确终止挂起子任务/等待并清理；主会话日志仍可完整 replay；无 5A 环境下核心验收全部通过。
- [ ] 帐本卸载：投影撤回、SQLite 句柄关闭、原始会话日志与历史不受损，满足观察等价。

## Step 5C：决策政策、红线门与审计（未启动）

**依赖**：Step 5B（账本/协调器）；dsh `approval/userQuestions/commands/sessionProjections`；Step 7 U0 通信方式验证（用于 consent 契约呈现，不阻塞 5C headless 验收）。

**目标**

- 决策政策：日常组织/低风险可逆判断由协调器自主；低成本猜测按最小范围推进并说明假设；高成本方向 `ask_user` 带推荐项/理由；偏好类非阻塞超时默认关闭或显式 opt-in，仅用于非红线/非审批，记录假设并保留 late answer。
- 红线同意门：外部/不可逆动作（push、PR/MR、合并 worktree、对外发布、改在线文档、删文件/分支/会话/数据、写工作区外、归档项目全部会话、移除项目/侧栏分区、启停卸载插件等）当前同意；卡片点名 target + action + 后果；Always Allow/高自主不豁免；关闭/未答/跳过不授权；身份/支付/凭据永远用户本人；工具审批/Plan Review 保持原生用户操作，协调器/子代理不可代答。
- 决策审计事件与投影（谁/为何/依据政策/可否撤回）；`send_to_user` 低噪音摘要规则；Bunny preset 行示例与项目/全局偏好契约；Host+Client 共享 consent 请求/响应类型（仅契约）。
- 不修改 dsh `ApprovalOutcome`/permission presets/审批 fail-closed 语义；红线覆盖缺口（第三方非 Bunny 动作）明确记录，如需要全局拦截提交上游 seam 决策。

**验收点**

- [ ] 日常归置/拆分/任务模型沿用/续作返工场景零用户打断且决策记录可查。
- [ ] 高成本方向未决走 `ask_user`（推荐项/理由/Skip/Other）；偏好超时按默认继续并显示假设、late answer 可覆盖；测试断言审批/红线/身份永不超时自动通过。
- [ ] 红线矩阵全通过（Always Allow/高自主亦须当前同意）；Bunny 提议动作不因历史同意自动延展；跳过/关闭/未答不授权。
- [ ] 工具审批/Plan Review 不被代答；`approval/asked`/`approval/decided` 可完整重放；决策理由写日志、fork/replay 一致；审计只读；卸载撤回投影。

## Step 6：peer / 多 agent 对话 —— `dsh-plugin-mcode-peer`（可选，未启动）

**依赖**：独立包；dsh `ctx.agents.get/list/resume`、`steer/followup/inject`、`agent/inbox/*`、`session-query`、`ctx.agentTeams`；可选 Step 5A 等待图/`mcodeWake`；与 Step 5B 任务子会话规则对齐。

**目标**

- dsh 无跨会话原生消息工具（只有树内 `send_message`），自建 `mcodePeer`：peers 列表基于 `ctx.agents.list` + 持久会话查询，权限范围显式、不暴露历史全文；`mcode_peer_send` 异步接纳（忙 `steer`/闲 `followup`）；冻结 origin（`from_session_id/from_agent/from_title/from_device`）；`<cross-session-message>` 信封与标签中和；回包提示与禁 ack；来源为 mcode 命名空间 source kind（`MessageSourceMap` 声明合并），不占用原生 kind；任务子会话禁止直接向协调器发送，走报告通道；relayed 不携带用户授权；远程/云不在本阶段时 capability error。
- `notify_when_idle` 等价一次性订阅（TTL 默认 12h；已空闲立即通知、运行中完成通知一次、不唤醒目标、日志先写后投递、取消/卸载清理）。
- peer 等待可选复用 5A 等待图（拒绝自等/环、不消费输入）；共享任务复用 `ctx.agentTeams`，不另造任务板、不与 Bunny 账本双写；提供多 agent 面板状态数据契约供 Step 7 U4 消费。
- 不注册同名 `send_message`；不依赖 `dsh-await`；不修改 dsh 核心。

**验收点**

- [ ] 本机跨会话双向消息（目标忙/闲）；信封属性/标签中和/origin 冻结正确；重复 ack 不再触发（提示约束）；已归档/不存在/越权目标拒绝；任务子会话发送限制生效；relayed 不携带用户授权。
- [ ] `notify_when_idle`：目标已空闲即刻回、运行中完成回一次、TTL 到期通知、不唤醒目标、取消/卸载清除、不重复通知；与 send 组合正确。
- [ ] 等待图集成（如启用 5A）：自等/环拒绝、超时正常、取消/卸载清理。
- [ ] 卸载后无监听/等待残留；重放/fork 后模型可见请求一致；卸载不影响 Step 0–4/5B。

## Step 7：UI/HCI —— `dsh-plugin-mcode-ui`（外挂 Host+Client，U0–U5，未启动）

**依赖**：U0 可立即启动（Step 0 工作区 + dsh client/slots，可用 stub 投影，无须等 Step 5）；U1 依赖 U0 + 5B 投影契约；U2 依赖 U1 + 5C 政策/审计/consent 契约；U3 依赖 U0/U1 + 5B 事项-项目关联 + 用户拓扑/Pin 拍板；U4 依赖 U1/U2 + 5A 等待/监控 + 5B 任务 + 6 peer + 多 agent 契约；U5 依赖 U0–U4 + 5A–5C + 6。

**硬约束**：纯消费者——不注册模型工具、不改 `ctx.tools`/工具视图/系统提示/请求装配、不写模型可见日志或投影；不阻断核心插件；卸载后槽位/命令/投影/监听全部撤回、核心链保持可用；保留 dsh Web 骨架，复用原生审批/提问/Plan/Jobs/Subagent/Workspace UI；Phase 1 原生 Pin + 徽标，不承诺系统强制置顶；不改 dsh 核心。

### U0：外挂 Client seam spike 与对照基线冻结（可立即并行）

- **目标**：隔离 profile/`DSH_HOME` 中证明 stock dsh Web 可加载/卸载 `dsh.client` + `./client` bundle；注册 `sidebar.panellist`+`main` 面板、`sidebarRightTabs`、`sidebar.session.row.leading` 徽标、`contextMenus` Workspace 动作、`commandUi`、`conversation.chat.turnTail`；读取自定义 wire 投影；客户端触发 Host 命令/动作并回传投影；卸载无残留、无 console 错误。
- **验收点**：
  - [ ] 同一 stock dsh Web profile 挂载/卸载成功；页面重建/HMR 后仍工作；不改 dsh 源码。
  - [ ] bundle 符合 `dsh-client-modules` 校验；若现有构建工具不可外复制，记录阻断并提交用户选择（上游 seam/独立 UI），不硬造不兼容 bundle。
  - [ ] Bunny preset 行外部 bundle patch 插入可行性（或记录限制）；Host→Client 可靠通道（commands/projection wire/stream 等）选定并有测试；不假设任意 Remote namespace 可用。
  - [ ] 对照基线清单覆盖保留/缺失/差异/可移植/不可移植项。

### U1：Bunny HQ、事项/任务/交付库 MVP

- **目标**：Bunny HQ 全局面板（项目/事项/任务/等你处理/等待/交付库/决策摘要）；右栏 Tab（事项简报、任务详情、Library/交付文件含 deliverable/evidence 与来源会话跳转）；会话行徽标/悬停/计数；`/bunny`、`/space`、`/library`、`/tasks` 命令/选择器；任务直达原生子会话/右栏聊天；空状态/错误/加载/索引失败提示；纯消费投影。
- **验收点**：
  - [ ] 新建事项关联 Workspace、派 2 个任务；HQ/任务台状态正确（事项/项目归属、等待与等你处理分开）；主会话可继续交互。
  - [ ] 打开任务直达原生子会话/右栏聊天；交付物打开/预览/打开来源会话；deliverable 优先、evidence 分区；Library 单页/索引失败/重试/缓存对照通过。
  - [ ] 刷新/重连后由历史+投影重建一致；无数据不渲染空控件；窄屏/键盘/ARIA 符合 dsh 规范。
  - [ ] 卸载后 HQ/右栏 Tab/徽标/命令/投影全部撤回；原生 dsh Web 不受污染；数据保留符合声明。

### U2：决策卸载 UX（默认/渐进披露/非阻塞/审批门）

- **目标**：Turn Tail/摘要“安排/核对/等待/需要你”；决策日志（为何自动/为何需要你/政策/依据）；偏好与项目自主设置入口；应用同意卡（复用卡片视觉，target+action+后果，确认/拒绝，关闭/未答不授权，Always Allow 不豁免）；偏好类非阻塞默认仅限非红线/非审批；审批/Plan 卡仍由原生用户操作、Bunny 上下文标签附在关联工具/任务；低噪音 digest。
- **验收点**：
  - [ ] 剧本 A：常规派发/归置/续作/核对零弹窗，Turn Tail 摘要可查任务链接与决策依据。
  - [ ] 剧本 B：高成本未决出现原生问题卡（Recommended 预选/描述/Other/Skip/关闭）；协调器不擅自决定。
  - [ ] 剧本 C：偏好超时按推荐默认继续并显示假设、可 late answer 覆盖；审批/红线/身份同类超时绝不自动通过（测试断言）。
  - [ ] 剧本 D：红线动作弹出 consent 卡显示对象/动作/后果；未确认不执行；关闭/未答不授权；Always Allow/高自主不豁免；确认后记审计。
  - [ ] 剧本 E：工具审批走原生卡（Allow once/Always allow if offered/Reject）；Plan Review 仅用户 Approve/Request changes；Bunny 不可代答；Auto review 拒绝可 Inspect。
  - [ ] 决策状态写事件、重放一致；卸载清理 UI 槽/监听；键盘/读屏/窄屏检查通过。

### U3：每个项目 Bunny 与置顶语义

- **目标**：opt-in Project Bunny + 全局 HQ；Workspace 动作启用/停用/项目设置（`contextMenus`）；创建 Project Bunny session（Bunny preset，关联 Workspace）+ 原生 `pinSession`；特殊徽标/hover/标题；`keepPinned` 尊重手动 Unpin；跨项目事项关联；Workspace 重命名/删除/归档清理；卸载清理插件管理的 Pin/入口但保留数据。
- **验收点**：
  - [ ] 仅 opt-in Workspace 创建 Project Bunny；默认不自动建会话；启用后原生 Pin + 特殊徽标/hover；用户可 Unpin/Archive（尊重模式），文档说明；`keepPinned` 在项目打开/列表同步时尊重用户 Unpin。
  - [ ] 项目内任务默认在所属 Workspace 执行且带项目规则；跨项目需事项关联/用户显式指定；项目偏好不改安全基线。
  - [ ] Workspace 重命名/重排不破坏关联；删除时 Sessions 归 Ungrouped、配置/徽标清理正确、数据保留；归档/Unpin 互斥规则不违反。
  - [ ] HQ 始终可用不依赖项目会话 Pin；不宣称系统置顶；若需真正系统置顶，记录为需 dsh Web/controller seam 的用户决策项。
  - [ ] 卸载后插件 UI/命令/标记/Pin 管理清理正确；普通会话保留；观察等价测试通过。

### U4：后台监控、多 agent 对话与允许等待 UI

- **目标**：任务台按等待类型分组；等待 vs 等你处理分离（等待不冒充用户 pending）；等待计数徽标；peek/reply/attach 子任务；监控走原生 `ui-jobs`（流式输出/两按停止/settled）；Team 可选且不与 Bunny 账本双写；Stop/Steer/超时/取消显示；多 agent 消息摘要（非完整 transcript）。
- **验收点**：
  - [ ] 等待子代理 idle / Job 终态 / inbox 消息 / monitor 事件均有硬超时；UI 显示“等待中（对象/截止/原因）”，不进入“等你处理”；超时正常且 UI 转显式状态。
  - [ ] 自等/闭环 wait 拒绝并给可行动错误；无轮询循环；Stop 可中断等待；卸载中止等待并停 owned 任务。
  - [ ] 监控 Job 在原生 Job 列表可展开流式输出/停止；无 Job 不渲染空控件。
  - [ ] 两子任务可 peek/reply 或打开子会话；报告/摘要按 dsh inbox/事件呈现；任务不能派 Bunny；Team 不与账本双写。
  - [ ] 页面重连/replay 后等待/任务/交付投影一致；窄屏/键盘可用；卸载无残留。

### U5：对照验收、打包、文档与发布

- **目标**：完成对照清单逐项核对；自动化验收 + 视觉/可访问性快照 + 隔离环境验证；文档与示例（README、HCI 设计、roadmap、bundle patch、卸载/回退、已知不可移植/需上游 seam 项）；记录用户拍板结果；可选 upstream seam RFC。
- **验收点**：
  - [ ] 全新隔离 profile/`DSH_HOME` 安装 maximinke bundle 及 UI 包，stock dsh Web 全量场景通过；禁用/卸载后无残留 UI/监听/等待/owned 任务，数据保留与文档一致；不改 dsh 源码/配置。
  - [ ] 对照矩阵：保留项不回退；缺失项有实现或明确延后；差异项有适配说明；不可移植项有清单；每项有测试/截图/证据。
  - [ ] 关键 UX 指标门：日常决策零打断；审批/红线零自动同意；等待不冒充用户 pending；决策可解释/重放一致；响应式/键盘/焦点/ARIA 通过；大量事项/任务性能可接受。
  - [ ] 文档列出包名/挂载/依赖（不依赖 `dsh-await`）/卸载/回滚/已知限制/上游 seam 选择；T1–T14 与 U0–U5 验收记录齐全。

## 推荐推进顺序

最短核心闭环：**Step 0 → Step 1（compactor）→ Step 2（prefix-freeze）→ Step 3（ptc-quickjs）→ Step 4（tool-search，按规模按需）→ Step 5B（Bunny 核心模式）**。Step 4 按 MCP 工具规模启用；Step 5A/6/7 为可选增强层，按需追加且不得阻塞核心。

- **Wave 0**：Step 4 与 Step 7 U0 可立即并行（U0 低风险证伪外挂 Client seam）；默认 patch 仅挂核心链。
- **Wave 1**：Step 5A（T2→T3→T4→T5/T8）与 Step 5B 账本 T9 并行；T10 先完成无 5A 的核心模式验收，再接入 5A 增强。
- **Wave 2**：Step 5C（T10 政策骨架/T12 红线权限矩阵）与 Step 6 peer（T6→T7，可复用 5A）并行；T13 回归夹具贯穿；T14 文档随行。
- **Wave 3**：Step 7 U1/U2/U3/U4 按契约依赖落地，U5 最后统一验收；实现任务均在独立 worktree。

## 文档索引

- [design.md](design.md)：代数拓扑、Seam 映射与各步骤设计要点。
- [integration-study.md](integration-study.md)：本轮集成研究、两提案取舍、编号决策、minimax 化逐项评估、T1–T14 与 U0–U5 下发顺序。
- [step-0-2-implementation.md](step-0-2-implementation.md)、[step-3-implementation.md](step-3-implementation.md)：已完成步骤实现与验证记录。
