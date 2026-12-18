# 集成研究：统一路线、Seam 校准与“不阻碍 minimax 化”约束

> 基线：仓库 HEAD `21b479c`（Step 0–3 已完成）；本轮只做只读调研与文档更新，不写实现代码、不修改 dsh 核心或其他仓库。  
> 材料：HCI/UI 提案（事项空间调研文档，633 行）、await/peer 研究报告（事项空间调研文档，373 行）、现有 `docs/design.md` / `docs/roadmap.md` / `docs/step-0-2-implementation.md` / `docs/step-3-implementation.md`，以及 dsh 源码快照（0.2.2-rc.1，实际验证运行时 0.3.0-rc.4）。

## 0. 结论摘要

1. **统一采用 7 段式路线编号**：Step 0–3 已完成；后续为 **Step 4**（链 A 上游 `tool-search`）、**Step 5A**（正交异步基础层）、**Step 5B**（Bunny 账本 + 协调器核心）、**Step 5C**（决策政策、红线门与审计）、**Step 6**（peer / 多 agent 对话）、**Step 7**（UI/HCI，U0–U5）。
2. **核心移植链保持主路径**：compactor → prefix-freeze → ptc-quickjs → tool-search，以及后续 Bunny 核心（5B），必须是默认可用的主路径与默认验收对象；**5A 异步、Step 6 peer、Step 7 UI 均为可选/增强层**，不得成为核心的硬前置依赖，不得改写或遮蔽核心工具视图、前缀冻结、压缩与审批行为。
3. **异步层不阻塞 Bunny 核心**：Step 5B 提供“原生 seam 核心模式”和“mcodeAsync 增强模式”。未启用 5A 时，账本、任务状态、协调器派发/报告/自检仍可用 dsh 原生 `agents/subagents/jobs/approval/inbox` 跑通；5A 仅提供有界等待、监控与统一唤醒增强。
4. **校准两提案与 dsh 源码不符的 seam**：`agent/validation` 不存在（改用 `agent/turn-stopping` / 工具结果管线 / 插件自有的 validation 服务）；`monitors` 服务不存在（自建 `mcodeMonitors`，以 `ctx.jobs` 为 runner）；dsh 无跨会话原生消息工具（只有树内 `send_message`），Step 6 自建 `dsh-plugin-mcode-peer`；mcode 的 `SessionSendWaitGraph` 在开源树无实现，不作为已验证依据。
5. **命名隔离**：所有新增模型工具、服务、事件/来源 kind、投影键采用 `mcode` / `mcode_` 前缀，避开 dsh 原生工具（`wait_agent`、`job_output`、`send_message`、`ask_user_question` 等）与保留名 `run_code`；`ptc-quickjs` 是唯一 PTC 工具视图 root。
6. **UI/HCI 采纳方向**：保留 dsh Web 交互骨架；纯外挂 Host + Client；Phase 1 用原生 Pin + 特殊徽标（不做“不可取消系统置顶”的虚假承诺）；全局 HQ + 按项目 opt-in Project Bunny；日常组织决策交给协调器，审批/红线/身份/计划批准永远留给用户；U0 spike 可在 Step 3 结束后立即并行启动。

## 1. 两份提案的采纳与取舍

### 1.1 来自 HCI/UI 提案的采纳

| 提案要点 | 处置 | 进入路线的位置 |
| --- | --- | --- |
| 保留 dsh Web 骨架，不在外挂层重造聊天壳 | 采纳 | Step 7 架构原则 |
| 纯外挂 Cordis Host + 浏览器 `/client` half，不改 dsh 核心 | 采纳（先做 U0 证伪） | Step 7 U0 |
| Step 5 拆为账本 → 协调器/等待/监控 → 决策政策/审计 | 采纳内容，编号按本轮统一校准（账本/协调器=5B，决策政策/审计=5C；等待/监控归 5A） | Step 5B/5C + 5A |
| Bunny 拓扑：全局 HQ + 按项目 opt-in Project Bunny（混合模式） | 采纳为默认推荐；默认不为所有 Workspace 自动创建会话 | Step 5B/7 U3 |
| 决定卸载：routine 自主 + 默认/渐进披露 + 红线同意门；审批/计划/身份/不可逆动作不卸载 | 采纳 | Step 5C + Step 7 U2 |
| Phase 1 原生 Pin + 特殊徽标；系统置顶行列为需要上游 seam 的待决项 | 采纳（不假设外挂可做到系统置顶） | Step 7 U3 |
| 不依赖 `dsh-await`，只借鉴有界/防死锁等待契约 | 采纳 | Step 5A |
| UI 台账：`dsh-plugin-mcode-ui`、HQ/右栏 Tab/行徽标/Turn Tail/命令 | 采纳，改为 Step 7（原提案标 Step 6） | Step 7 |
| HCI 提案中的结构缺口分析（WorkspaceRecord、内置菜单、全局红线拦截） | 采纳为已知限制与用户拍板项 | 风险登记 / Step 7 U5 |

### 1.2 来自 await/peer 报告的采纳

| 报告要点 | 处置 | 进入路线的位置 |
| --- | --- | --- |
| 独立异步基础层 `dsh-plugin-mcode-async`，不塞进 Bunny bundle | 采纳 | Step 5A |
| 原 Step 5 作为 Bunny 核心（账本 + 协调器） | 采纳，编号为 Step 5B | Step 5B |
| peer / 多 agent 对话独立成步 `dsh-plugin-mcode-peer` | 采纳，编号为 Step 6（因 UI 后移为 Step 7） | Step 6 |
| 有界等待默认 5 分钟、最大 1 小时、最小 1 秒；超时是正常结果；自等待/成环拒绝 | 采纳 | Step 5A T3/T4 |
| 每实例等待图，不用模块级全局 Map | 采纳 | Step 5A T3 |
| Monitor 用 `ctx.jobs` runner + 自有 Service | 采纳（自建 `mcodeMonitors`，不宣称 dsh 有 `monitors`） | Step 5A T5 |
| 复用 `ctx.jobs` / `ctx.agents` / agents inbox / `subagents` / `approval` / `userQuestions` / `agentTeams` | 采纳 | Step 5A/5B/6 |
| 5B 注入 `mcodeAsync` | 修改为**可选注入**：核心模式不依赖 5A；5A 存在时才启用增强等待/监控/唤醒 | Step 5B 依赖说明 |
| T1–T14 任务清单 | 采纳并按本轮编号合并对齐（见第 6 节） | 后续任务顺序 |
| 报告中的“Monitor 服务形态”“工具命名冲突”“Prompt 预算”等待决问题 | 本轮给出默认决定：`mcodeMonitors` + `mcode_` 前缀 + 日志先行/预算封顶 | 第 5/6 节 |

### 1.3 不采纳/修正的提案假设

- **不沿用 HCI 把 UI 编为 Step 6**：该编号与 await 报告的 peer Step 6 冲突，统一后 UI 为 Step 7，peer 为 Step 6。
- **不沿用 HCI 将“多 agent 对话、等待、监控”全归 5B**：等待/监控/唤醒抽到 5A 作为正交基础层，Bunny 与 peer 共用，避免 Bunny 未启用时能力缺失；但 5A 不阻塞核心主路径。
- **不沿用“monitors 服务”作为 dsh 既有 seam 的表述**：dsh 源码无该服务；统一改为 maximinke 自有 `mcodeMonitors`。
- **不沿用 `agent/validation`**：统一替换为 `agent/turn-stopping` / 工具结果管线 / 插件自有 validation Service。
- **不沿用 mcode v2 `SessionSendWaitGraph` 已实现的假设**：开源树缺实现，只作契约参考；等待图由 maximinke 自建并独立验证。
- **不承诺“系统强制置顶行”**：纯外挂只能原生 Pin + 徽标；不可取消置顶需要用户选择上游 seam 或另建 UI。
- **不引入 `dsh-await` 依赖**：只借鉴其有界/环检测/取消契约；避免其模块级全局 Map 与无中生有的服务依赖。

## 2. 统一后的步骤编号、依赖、核心交付与验收点

> 状态：Step 0–3 ✅ 已完成；以下后续步骤均未启动。核心主路径为 1 → 2 → 3 → 4，以及 5B（Bunny 核心）；5A/5C/6/7 为增强、安全政策或可选体验层。

| 步骤 | 定位 | 核心包/交付 | 依赖 | 与 Step 0–3 的关系 | 状态 |
| --- | --- | --- | --- | --- | --- |
| Step 4 | 链 A 上游（按需） | `dsh-plugin-mcode-tool-search`；`mcodeToolView` 三角色 Seam | Step 3；工具规模阈值触发 | 仅包裹/过滤 Step 3 折叠视图；不改 Step 1/2/3 行为 | 未启动 |
| Step 5A | 正交异步基础层（可选增强） | `dsh-plugin-mcode-async`：`mcodeAsync` / `mcodeWait` / `mcodeMonitors` / `mcodeWake`；工具 `mcode_wait`、`mcode_monitor`、`mcode_monitor_cancel` | 独立包；dsh 原生 `agents/jobs/approval/userQuestions/inbox`；可选 5B/6 适配 | 不进入核心链、不碰工具视图/前缀/压缩；失败或卸载不影响 Step 0–4；与 5B 可并行 | 未启动 |
| Step 5B | 链 C Bunny 核心（核心主路径） | `dsh-bundle-mcode-bunny`：账本服务 `mcodeBunnyLedger` + 协调器插件；核心工具面 | 必需：Step 0–2 与 dsh 原生 seam；可选：Step 3/4（工具折叠）、Step 5A（增强等待/监控/唤醒） | 沿用 Step 1 日志/投影模式与 Step 3/4 工具管道；不得要求 5A 才能工作 | 未启动 |
| Step 5C | Bunny 决策政策与安全审计 | 政策/红线门/同意契约/决策审计事件与投影；Bunny preset 行示例 | Step 5B（账本/协调器）；dsh `approval/userQuestions/commands/sessionProjections` | 为 5B 提供行为红线与可解释审计；不改 Step 0–4 核心行为 | 未启动 |
| Step 6 | 可选 peer / 多 agent 对话 | `dsh-plugin-mcode-peer`：跨会话列表/发送/信封/空闲订阅/peer 等待适配 | 独立包；dsh `agents/inbox/session-query/agentTeams`；可选 Step 5A 等待/唤醒图 | 不依赖也不改写核心 0–4/5B；任务子会话仅走 5B 报告通道 | 未启动 |
| Step 7 | 可选 UI/HCI（外挂 Host + Client） | `dsh-plugin-mcode-ui` 与 U0–U5 | U0 可立即并行；U1+ 依赖 5B/5C/6 投影与契约 | 只消费投影/事件/命令与原生审批卡；不注册模型工具、不改请求视图 | 未启动 |

### 2.1 Step 4：`dsh-plugin-mcode-tool-search`

- **依赖**：Step 3 完成（✅）；无下游硬依赖；不要求 Step 5/6/7 存在。
- **核心交付**：将 Step 3 工具过滤抽象为 `mcodeToolView` Service Definition + Provider + Consumer；`tool-search` 作为上游 Provider 挂载于 `ptc-quickjs` 之前；默认只暴露 `search_tools` 与当前 Turn 已激活工具子集；命中工具名写入日志事件，下一 `turnBoundary` 合并进冻结视图。
- **验收点**：
  - 挂载 80 个模拟工具时，首轮模型可见的 `run_code` 描述/TS 签名体积保持常量级。
  - 命中工具后不破坏当前 Turn 的 `tools` / system 前缀冻结；新工具名只在下一 Turn 生效。
  - 加载顺序由 `inject` 锁定；卸载后恢复 Step 3 原折叠视图，`ctx.tools` 原注册表与原生工具 JSON Schema 可恢复。
  - 不安装第二个 PTC root、不注册 `run_code`、不修改 dsh 核心。

### 2.2 Step 5A：`dsh-plugin-mcode-async`

- **依赖**：Step 0 工作区与挂载方式；dsh 原生 `agents/jobs/approval/userQuestions/sessionProjections`；不依赖 Step 1–6。可与 Step 4/5B 并行。
- **核心交付**：独立插件包 `dsh-plugin-mcode-async`；Service `mcodeAsync`（可包含子服务 `mcodeWait` / `mcodeMonitors` / `mcodeWake`）；有界等待图核心与适配器（agent-idle / inbox / job / approval / question / monitor / peer-reply）；`mcodeMonitors`（命令或 WebSocket 后台 watcher，以 `ctx.jobs` 为 runner，逐行事件/超时/取消级联）；`mcodeWake` 唤醒投递策略与预算（事件源 → SessionEvent → 投影 → 忙 `steer/inject` / 闲 `followup`；`maxConsecutiveWakes` 与用户输入恢复；系统来源白名单；静默 Turn 元数据；去重/退避/指标）；工具 `mcode_wait`、`mcode_monitor`、`mcode_monitor_cancel`。
- **验收点**：
  - 单测/headless：每实例等待图（非模块全局 Map），自等待与 A→B→A 成环拒绝；并发多 wait 独立边、`finally` 精确释放；超时（默认 300s、范围 1s–1h）返回正常结果而非异常；参数越界/非法给可行动错误。
  - 等待不消费 inbox（先扫 `nextStep/nextTurn` 再订阅 `agent/inbox/inserted`），不丢已到达事件；job 已终态立即返回、settle 只通知一次；缺服务给 capability error，不静默挂起；用户 `steer`/Stop 可提前结束长等待。
  - 插件卸载/销毁：所有等待 abort、monitor 进程/job 停止、订阅/timer/等待边清空；重复 dispose 幂等；无孤儿进程。
  - monitor 逐行事件先入 SessionEvent 再投递，大输出走 dsh output limit/spill；到期只通知一次；权限走标准工具管线/审批。
  - 唤醒投递：忙注入不新开 Turn、闲唤醒、预算耗尽降级、用户输入恢复预算、伪造来源被拒、静默标记记录；重放/fork 一致。
  - 不注册与 dsh 原生 `wait_agent` / `job_output` / `send_message` 同名工具；不依赖 `dsh-await`；卸载不影响 Step 0–4。

### 2.3 Step 5B：`dsh-bundle-mcode-bunny`

- **依赖**：必需 Step 0–2 的挂载/可逆/投影模式；dsh 原生 `sessionProjections/agents/subagents/jobs/approval/commands/tools`；Step 3/4 可选（工具折叠与检索）；Step 5A **可选增强**（未启用时使用原生 `whenIdle` / `jobs` / `approval` 路径）。
- **核心交付**：
  - 账本服务（暂定 `mcodeBunnyLedger`）：活跃约束账本（硬上限 ≤ 500 tokens）、Item/Space/Project 关联（workspaceId + canonical path）、assignment 任务状态机、context.md（带 revision）、记忆影子、交付角色（deliverable/evidence）与 Library 索引；变更先写日志再经 `sessionProjections` 投影；SQLite 仅异步旁路索引；禁用 SQLite 直拼 Prompt。
  - 协调器插件：Bunny 工具面（事项/任务/账本/简报/发送用户/询问用户路由）；任务派发/继续/取消；用户维度 20 槽、等待审批/提问不占槽、超限 FIFO 排队；报告成批且不塞运行中 Turn，待 idle 后另起 Turn；任务子会话禁止嵌套派发 Bunny 任务与禁止直接向协调器发消息；helper explore/verifier（受控只读/验证子代理）；交付前自检挂 `agent/turn-stopping` 或工具结果管线（不引用 `agent/validation`）；审批/提问经 root/协调器路由（规避子代理 `DELEGATED_CALLER`）；任务模型沿用用户配置。
  - 核心模式验收不要求 5A；增强模式在有 5A 时接入有界等待/监控/唤醒。
- **验收点**：
  - 重放 session 日志与 fork 后，事项/任务/账本/约束投影与实时一致（尊重 `inheritedEventCount`，无关事件返回原引用，`apply` 同步，state plain JSON）。
  - 模型请求中的约束/简报摘录都能从事件日志重建，不出现 SQLite 直拼 Prompt；活跃约束输出有硬上限与截断测试；200+ 事项/任务列表分页/上限明确。
  - headless 委派 2 个并发子任务时主会话非阻塞继续交互；任务不能反向派发 Bunny；任务提问/审批 origin 可追溯；卸载协调器时 disposer 终止挂起子任务/等待，主会话日志仍可完整 replay；无 5A 时核心流程仍通过。
  - 与 dsh Team 模式不双写任务源：Bunny 账本为 authoritative；Team 仅可选展示/协作。
  - 卸载账本：撤回投影、关闭 SQLite 句柄、保留数据满足观察等价；原会话日志不受损。

### 2.4 Step 5C：决策政策、红线门与审计

- **依赖**：Step 5B（账本/协调器）；dsh `approval/userQuestions/commands/sessionProjections`；Step 7 U0 的 Host→Client 通信验证（用于同意卡契约交付，不阻塞 5C headless 验收）。
- **核心交付**：Bunny 决策政策（routine 自主：日常归置/拆分/派发/续作/核对不打断；低成本猜测按最小范围推进并写明假设；高成本方向 `ask_user` 带推荐项/理由；偏好类超时按推荐默认**默认关闭或显式 opt-in**，绝不用于审批/红线/身份）；红线同意门（强制 target + action + 后果；Always Allow/高自主不豁免；关闭/未答/跳过不等于同意；未授权不执行）；决策审计事件与投影（谁/为何/依据哪条政策/可否撤回）；`send_to_user` 低噪音摘要规则；Bunny preset 行示例与项目/全局偏好契约；Host+Client 共享的 consent 请求/响应类型（仅契约，不含实现）。
- **验收点**：
  - 日常事项归置/任务拆分/任务模型沿用/续作返工场景零用户打断，且有可查决策记录。
  - 高成本方向未决时走 `ask_user`（推荐项、理由、Skip/Other）；偏好类超时仅按默认继续并记录假设、可 late answer 覆盖；测试断言审批/红线/身份永不超时自动通过。
  - 红线矩阵覆盖 push/PR/合并 worktree/对外发布/改在线文档/删数据/写工作区外/归档项目全部会话/移除项目/启停卸载插件等：即使 Always Allow 或高自主也阻塞用户同意；Bunny 提议动作不因历史同意自动延展。
  - 工具审批/Plan Review 不被协调器代答；审批 outcome fail-closed 不变；`approval/asked` / `approval/decided` 可完整重放；决策理由写日志可 fork/replay 一致；审计只读；卸载撤回投影。
  - 红线覆盖第三方/非 Bunny 来源动作的缺口明文记录（若需全局拦截，提交 dsh 上游 policy seam 用户决策项）。

### 2.5 Step 6：`dsh-plugin-mcode-peer`（peer / 多 agent 对话）

- **依赖**：独立插件包；dsh `ctx.agents.get/list/resume`、`steer/followup/inject`、`agent/inbox/*`、`session-query`、`ctx.agentTeams`；可选的 Step 5A 等待图与 `mcodeWake`；与 Step 5B 任务子会话规则对齐（任务子会话禁止直接向协调器 send，走报告通道）。
- **核心交付**：peers 列表（本机 alive Agent + 持久会话查询，权限范围显式，不暴露他人历史全文）；`mcode_peer_send` 异步接纳（忙 `steer` / 闲 `followup`），冻结 `from_session_id/from_agent/title/device`；`<cross-session-message>` 信封渲染与标签中和；回包提示与禁 ack 约束；来源标记为 mcode 命名空间 source kind；`notify_when_idle` 等价一次性订阅（TTL 默认 12h，已空闲立即通知、运行中完成通知一次、不唤醒目标、写日志后投递）；peer 等待适配器复用 5A 等待图（拒绝自等/环、不消费输入）；共享任务复用 `ctx.agentTeams` 不另造任务板；多 agent 状态数据契约（供 Step 7 U4 消费）；远程/云不在本阶段时给出 capability error。
- **验收点**：
  - 本机跨会话双向消息（目标忙/闲两态）；信封属性和标签中和正确；origin 冻结；重复 ack 不再触发（有提示约束）；已归档/不存在/越权目标拒绝；任务子会话发送限制生效；relayed 消息不携带用户授权。
  - notify_when_idle：目标已空闲即刻通知、运行中完成通知一次、TTL 到期通知、不唤醒目标、取消/卸载清理、不重复通知。
  - 卸载后无监听/等待边残留；重放/fork 后模型可见请求与原来一致；不注册同名 `send_message`；不依赖 `dsh-await`。
  - 不修改 dsh 核心，不与 Step 0–4/5B 的工具视图、压缩、前缀冻结冲突。

### 2.6 Step 7：`dsh-plugin-mcode-ui`（UI/HCI，U0–U5）

- **依赖**：U0 可立即启动（只依赖 Step 0 工作区与 dsh Web client/slots 能力，允许 stub 投影）；U1 依赖 5B 账本投影与 5C/6 数据契约；U2 依赖 5C 政策/审计/consent 契约 + U1；U3 依赖 U0/U1 + 5B 事项-项目关联 + 用户对拓扑/Pin 拍板；U4 依赖 5A 等待/监控、5B 任务、6 peer、U1/U2；U5 汇总全链路。
- **约束**：UI 是纯消费者；不注册模型工具、不改 `ctx.tools` / 工具视图、不改系统提示/请求装配、不写模型可见日志/投影；不阻断核心插件；卸载后槽位/命令/投影/监听全部撤回，核心链保持可用；原生审批/提问/Plan/Jobs/Subagent/Workspace UI 复用不重造；不承诺系统置顶；不改 dsh 源码。
- **U0–U5 核心内容与验收**：
  - **U0 外挂 Client seam spike 与基线冻结**：证明 `dsh.client` + `./client` 构建/加载；`sidebar.panellist` / `main` 面板、`sidebarRightTabs`、会话行 leading 徽标、`contextMenus` Workspace 动作、`commandUi`、`conversation.chat.turnTail`、自定义 wire 投影读取、Host 命令/动作回传；卸载无残留；若 bundle 格式/Remote 通道不兼容，记录阻断并提交用户选择（上游 seam vs 独立 UI）。不硬造不兼容 bundle。
  - **U1 Bunny HQ / 事项 / 任务 / 交付库 MVP**：HQ 全局面板、右栏 Tab（事项简报/任务详情/交付库）、行徽标与等待/待处理计数、人类命令 `/bunny` / `/space` / `/library` / `/tasks`；任务直达原生子会话/右栏聊天；交付物角色 deliverable 优先、evidence 分区；Library 空/错/索引状态；刷新重连投影重建一致；无数据不渲染空控件；响应式/键盘/ARIA；卸载无残留。
  - **U2 决策卸载 UX**：Turn Tail/摘要“安排/核对/等待/需要你”；决策日志（为何自动/为何需要你/政策/依据）；偏好与项目自主设置入口；应用同意卡（target+action+后果，确认/拒绝，关闭/未答不授权，Always Allow 不豁免）；偏好类问题非阻塞默认仅限非红线/非审批；原生审批/Plan 卡保持由用户操作；低噪音 digest；剧本 A–E 通过。
  - **U3 每个项目 Bunny 与置顶语义**：opt-in Workspace 才创建 Project Bunny；Workspace 动作启用/停用/项目设置；创建会话 + 原生 `pinSession`；行徽标/hover/标题；`keepPinned` 尊重用户手动 Unpin；Workspace 重命名/删除/归档清理；卸载清理插件入口与 Pin 管理但保留数据；不声称系统强制置顶，若用户要求强制置顶走 P2 决策（上游 seam/另建 UI）。
  - **U4 后台监控、多 agent 对话与允许等待 UI**：任务台按等待类型分组；等待 vs 等你处理分离（等待不冒充用户 pending）；等待计数徽标；peek/reply/attach 子任务；监控走原生 `ui-jobs` 流式输出/停止；Team 可选且不与 Bunny ledger 双写；Stop/Steer/超时/取消显示；重放/replay 后投影一致；卸载无残留。
  - **U5 对照验收、打包、文档与发布**：隔离 `DSH_HOME` + stock dsh Web 全量场景；对照矩阵（保留/缺失/差异/可移植/不可移植）逐项证据；关键 UX 指标门（日常决策零打断、审批/红线零自动同意、等待不冒充 pending、决策可解释/重放一致、可访问性、大量数据性能）；包名/挂载/依赖（不依赖 `dsh-await`）/卸载/回滚/限制文档；记录用户拍板；可选 upstream seam RFC 单独列为 P2。

## 3. Seam 校准表（对照 dsh 源码快照与运行时核实）

| 提案/旧设计假设 | dsh 源码核实结果 | 统一结论与规避 |
| --- | --- | --- |
| `agent/validation` 生命周期事件（旧 design.md Step 5） | dsh 源码全仓无匹配；仅有 `agent/created`、`agent/disposed`、`agent/status`、`agent/pre-step`、`agent/request`、`agent/request-error`、`agent/assistant-stream`、`agent/turn-stopping`、`agent/error` | 交付前自检放 `agent/turn-stopping` 或工具结果管线；如需独立校验 Service，标注为 maximinke 自有（`mcodeValidation` 之类），不称 dsh 事件 |
| `monitors` 服务 / `ctx.monitors.wait`（HCI 与 dsh-await 假设） | dsh 无 `monitors` 包/服务；全仓无匹配 | 自建 `mcodeMonitors`（可挂在 `mcodeAsync` 下），以 `ctx.jobs` job runner 承载；缺省/缺服务给明确 capability error；不依赖 dsh-await |
| 跨会话原生消息工具/API | dsh 只有树内 `send_message`（`tool-subagent-control`，要求同 subagent 树）及 `interrupt_agent`、`list_agents`；无跨树会话发送 API | Step 6 自建 `dsh-plugin-mcode-peer`，用 `ctx.agents.get/list/resume` + 持久会话查询 + `steer/followup` + 自有事件/信封；任务子会话限制 |
| mcode `SessionSendWaitGraph` | 开源树只有引用无实现；v1 适配器为同步语义 | 不作为实现依据；等待图由 Step 5A 自建并验证；不复制 dsh-await 模块级全局 Map |
| mcode 异步/等待/监控语义可直接映射 | dsh `tool-jobs` 有 `waitTimeoutMs` 30s、`maxWaitTimeoutMs` 10min、遇用户 steer 让出等待、`maxConsecutiveWakes`、完成通知 | 复用 `ctx.jobs.events/wait/kill/readAt` 与预算；跨会话/多 agent 等待由 5A 提供，不修改 dsh 核心工具 |
| 自定义 `SessionEventMap` 必需事件可冷恢复 | dsh 0.3 持久化对未知必需事件冷读拒绝；外部插件公开 `Session.append` 无法设 `ignorable` | 沿用 Step 1/3 约定：逻辑事件名 `mcode/...` + 持久化载体 ignorable `plugin:mcode/...` 记录；投影同时接受两者；所有新步骤事件/投影遵循同一约定；向上游反馈 |
| 事件/投影命名可与 dsh 共存 | dsh 已有投影/事件/来源 kind 体系；外部可经 `SessionEventMap` / `MessageSourceMap` 声明合并 | 使用 `mcode/`、`mcode.`（投影键，如 `mcode.compaction`、`mcode.bunny.*`）、`mcode-`（source kind，如 `mcode-peer` / `mcode-monitor` / `mcode-wake`）；不占用原生 kind（`user`、`tool`、`model`、`team-message`、`tool-registry` 等） |
| `peer` / `monitor` 唤醒原因是 dsh 原生枚举 | 未在 dsh 源码发现对应 wake reason 枚举；dsh jobs 有 `maxConsecutiveWakes` 等预算机制 | 作为 maximinke 自有来源/元数据与投影实现，白名单校验；不假设 dsh 原生 `isSilentTurn`；按 dsh 现有 source 校验做兼容测试 |
| `run_code` 可由 `ctx.tools.register()` 注册或由 `restrict` 控制 | `run_code` 为保留名；Step 3 改用公开可逆 `ctx.tools.setHosts()`；`tools.restrict({allow:['run_code']})` 在 0.3 被拒，prefix-freeze 记录 `restrictError` | 仅 `ptc-quickjs` 可安装 PTC root/hosts；不可与 dsh 自带 `dsh-tool-registry-ptc` 同时启用；可选层不得调用 `setHosts/setRoot` 或注册 `run_code`；不得假设 restrict 能锁 `run_code`，依赖 PTC Turn 缓存保持视图稳定 |
| 模型工具可用动态热插拔即时生效 | prefix-freeze 与 PTC Turn 缓存把 Turn 中途热加载工具屏蔽到下一 `turnBoundary` | 可选层关键工具（`mcode_wait` / `mcode_monitor` / peer 工具/Bunny 工具）在启动时静态注册；需动态激活的工具（如 tool-search 命中）写入日志并在下一 Turn 生效，不依赖 Turn 中即时可见 |
| 工具命名可复用 `wait_agent` / `job_output` / `send_message` / `ask_user_question` | 这些均为 dsh 原生工具名（另有 `job_list`、`job_kill`、`list_agents`、`interrupt_agent`、`subagent`、`team_task_*` 等） | 新工具统一 `mcode_` 前缀（`mcode_wait`、`mcode_monitor`、`mcode_monitor_cancel`、`mcode_peer_send`、`mcode_peer_list`、Bunny 工具也可用 `mcode_bunny_*` 或经确认的 bunny 命名空间）；默认不覆盖原生工具；配置可改名但需先做名称冲突校验 |
| 审批/提问可被协调器或子代理直接调用/代答 | `ApprovalOutcome` 为封闭集合（`allowed-once/rejected/cancelled/unavailable`）；`ctx.approval.request()` 需在开放 Turn 内并写 log-only `approval/asked/decided`，fail-closed；子代理调用 `ask_user_question` 抛 `DELEGATED_CALLER`；`userQuestions.askTimed` 支持有限等待后返回 pending 且可继续回答 | 审批/提问由 root/协调器路由到原生 `ctx.approval/userQuestions`，子代理不可直接 `ask_user`；不改变权限预设/审批 outcome；UI 复用原生审批/提问/Plan 卡；超时/Always Allow 永不自动同意红线 |
| 外挂可做系统强制置顶行 / WorkspaceRecord 扩展 / 全局红线拦截 | dsh `pinnedSessionIds` 为注册表全局用户 Pin（与 Archive 互斥、可 Unpin）；WorkspaceRecord 无项目置顶字段；内置菜单不可由 list 槽删除 | Phase 1 仅原生 `pinSession` + 徽标/hover/contextMenus；opt-in Project Bunny；`keepPinned` 尊重用户 Unpin；不宣称系统置顶；系统置顶/全局拦截列为需上游 seam 的用户决策项 |
| 外部 `/client` bundle 与 Remote 通信已确定可用 | HCI 提案只读证据显示 `dsh.client` 字段、client modules、slots/commands/projections 存在（如 `ui-jobs` 的 `dsh.client`），但外部 bundle 构建/Remote namespace 是否完全开放未证伪 | U0 最先做隔离 spike；优先使用 `ctx.commands`、Session Projection wire、stream/事件等可靠通道；不假设任意 Remote namespace/Typert 对外部包可用；失败则提交用户决定 |
| dsh 快照版本与运行时一致 | 源码快照 `package.json` 为 `0.2.2-rc.1`；Step 0–3 实测运行基线为 `0.3.0-rc.4`（隔离 `DSH_HOME`） | 设计以实际运行 API 行为为准（尤其 `setHosts` / `run_code` 保留/ignorable 记录/前缀冻结）；每步验收在隔离 `DSH_HOME` 运行真实 headless；兼容性按 0.3 语义测试 |
| dsh Web 交互对照面 | 源码快照无内置 TUI 应用；Web Client 为插件化交互面 | 所有 UI 移植以 dsh Web（桌面共用）为宿主骨架；不假设内置 TUI |

## 4. “不阻碍 minimax 化目标”的集成评估

**目标定义**：minimax 化指向 MCode（MiniMax Code）原版能力与体验对齐——“max-min 是 minimax 的对偶”，把 mcode 已验证的能力以外部插件方式移植进 dsh。核心收益链（压缩投影、Turn 前缀冻结、QuickJS PTC 工具视图、按需 tool-search、Bunny 统筹核心）必须保持默认主路径；其他层（异步、peer、UI/HCI）是可选增强，不能反过来成为核心的前置依赖、改写核心行为或遮蔽核心体验。

### 4.1 逐项对照表（组件 × minimax 化影响 × 约束/规避措施）

| 组件/层 | 步骤 | 对 minimax 化的影响 | 必须遵守的约束 / 规避措施 |
| --- | --- | --- | --- |
| compactor（压缩投影） | Step 1 ✅ | 核心红利：Token 降本、长程防退化；决定模型上下文预算 | 保持唯一主要压缩策略（示例 patch 关闭 `compaction-basic.auto`）；可选层不得另造压缩器或绕开预算；新增隐藏消息须日志化、可被压缩/阴影化，状态块从投影/事件重建；预算 C−O−R−S 不被可选层暗中撑爆 |
| prefix-freeze（Turn 前缀冻结） | Step 2 ✅ | 核心红利：KV Cache 前缀稳定、热插拔不击穿 Turn 内缓存 | Turn 首 `agent/pre-step` 快照、`system-prompt/assemble` 冻结、`agent/request` 采样控制复用；可选层不得在 Turn 中途改系统提示/工具定义/呈现 waterfall；动态上下文以已记录消息在 Turn/step 边界注入；接受 `restrict` 对 `run_code` 的已知限制，由 PTC 缓存补足 |
| ptc-quickjs（QuickJS PTC 折叠 + `run_code`） | Step 3 ✅ | 核心红利：工具定义折叠、单次 `run_code` 批量调用显著降 Token | `ctx.tools.setHosts()` 唯一宿主视图；不注册 `run_code`、不与 dsh 内置 PTC root 并用；可选层仅通过 `ctx.tools.register()` 注册普通工具，自然被折叠进 TS 签名；沙箱子调用继续回流完整工具管道（pre-execute/审批/守卫/execute/post-execute/result）；嵌套不伪造模型消息；卸载恢复原生 JSON Schema |
| tool-search（链 A 上游） | Step 4 未启动 | 核心红利：大工具集下保持常量级视图，否则 80+ 工具签名线性膨胀 | 必须挂在 PTC 上游，经 `mcodeToolView` 串行化；由 `inject` 固定顺序，不与 PTC 交换；命中激活写入日志、下一 `turnBoundary` 生效；不得成为 Step 0–3 默认启用前提（按阈值按需） |
| Bunny 账本（`mcodeBunnyLedger`） | Step 5B 未启动 | 核心对齐：mcode 的逻辑大脑（事项/任务/约束/记忆/交付）；模型可见约束以 ≤500 tokens 注入 | 事件先写日志再纯投影；SQLite 仅旁路；状态块走日志/投影/隐藏消息，严禁裸拼 Prompt；投影键/事件名/记录载体命名隔离；fork/replay 一致；卸载撤回投影/关闭句柄保留数据；不阻塞 1–4 |
| Bunny 协调器 | Step 5B 未启动 | 核心对齐：mcode 协调器工具面、任务派发/报告/续作/返工/自检 | 核心模式仅依赖 Step 0–2 + dsh 原生 seam；Step 5A 为可选注入（缺省仍可运行）；任务子会话限制与报告批处理；自检挂 `agent/turn-stopping` /工具结果；审批/提问经 root 路由；不代答审批；工具名不撞原生；卸载终止挂起任务 |
| 决策政策/红线/审计 | Step 5C 未启动 | 对齐 mcode Bunny 行为准则与用户信任；卸载集中决策但不卸载授权 | 政策只影响组织/低风险可逆决策；审批/Plan/身份/不可逆动作始终用户；`approval` fail-closed 不变；偏好超时默认关闭或显式 opt-in 且永不用于红线/审批；决策写事件可解释/可重放；覆盖缺口明示，不宣称全局拦截 |
| mcode-async（等待/唤醒） | Step 5A 未启动 | 可选增强：让协调器/任务/peer 有界等待而非轮询或抛给用户；非核心红利 | 独立包、非核心硬前置；不碰工具视图/前缀/压缩；工具正常注册（可被 PTC 折叠）；每实例等待图/非全局状态；默认 5m/1h/1s；超时正常结果；不消费 inbox；卸载清理；静态注册工具避免 Turn 中途被冻结 |
| mcodeMonitors | Step 5A 未启动 | 可选增强：Claude Code 式后台监控；事件可能耗上下文 | 自建服务 + `ctx.jobs` runner；事件先入日志再投递；TTL 5m/30m；输出走 spill/limit；权限走标准管线；级联停止；无孤儿；缺服务 capability error |
| peer / 多 agent 对话 | Step 6 未启动 | 可选增强：跨会话协作/摘要通信，非核心链前置 | 独立包；仅 `mcode_` 工具名；用 agents/session-query/inbox 自有通道；来源 kind 命名空间；消息是摘要文本而非完整 transcript；relayed 不携带用户授权；任务子会话限制；不双写任务源；卸载清理；可不启用 |
| UI/HCI | Step 7 未启动 | 可选体验层：呈现核心与 Bunny 能力、卸载日常决策、每项目 Bunny；不得遮蔽核心 | 纯消费者：不注册模型工具、不改 `ctx.tools` /请求装配/系统提示/模型可见事件；只读投影/事件/命令；复用原生审批/Plan/提问/Jobs/Subagent UI；Phase 1 原生 Pin + 徽标；卸载撤回槽位/命令/投影/监听且核心链保持；U0 低风险并行 spike；不承诺系统置顶 |
| 可选层之间的相互影响 | 全阶段 | 多个可选层同时启用可能叠加工具签名/上下文注入/事件复杂度 | 可选包各自独立 `apply` 与 `inject`；可选依赖用能力探测/缺省降级，不把可选服务放进核心必需 `inject`；共享设施（等待图/唤醒/投影键）用 mcode 命名空间与统一日志约定；默认 patch 只挂核心链，增强层按需追加；任一可选层失败/卸载不影响核心链与其他层 |
| dsh 原生 seam | 全阶段 | 决定升级跟随与功能上限 | 不修改 dsh 核心源码/配置；只使用公开可逆 seam；不依赖未公开内部；每步隔离 `DSH_HOME` 真实 headless 验证；兼容 dsh 0.3 实际语义；结构缺口列上游决策而非硬 fork；对 `appendPluginRecord` /PTC root 限制向上游反馈 |

### 4.2 激活顺序与互相影响清单

1. **工具注册与视图折叠**
   - 固定顺序：`ctx.tools` 原注册表 ≼ `mcodeToolView`（Step 4 Provider）≼ `ptc-quickjs`（Step 3 fold/replace 可见视图）≼ `prefix-freeze`（Turn 快照冻结）。
   - 可选层只能以普通 `ctx.tools.register()` 注册 `mcode_` 工具；由 PTC 自动折叠为 `run_code` 描述中的 TS 签名；不调用 `setHosts` / `setRoot`，不注册 `run_code`。
   - 工具视图 Turn 稳定：Turn 中途注册的工具（或 tool-search 命中）下一 Turn 才可见；因此 5A/5B/6/7 的关键工具必须启动时注册，任何动态激活都不得依赖同 Turn 立即可见。
   - 多工具集预算：Step 4 在阈值（>64 工具或 Schema 占窗口 >15%）启用；新增可选层工具应计入目录总量，避免把 Step 4 阈值推高导致折叠失效。
2. **SessionEvent / 投影命名与冷恢复**
   - 所有模型可见内容（约束、状态块、监控摘要、peer 信封、唤醒原因、决策理由）必须先写日志（逻辑 `mcode/...` + 持久化 ignorable `plugin:mcode/...`），再经纯投影/既有消息进入模型；禁止 SQLite 直拼 Prompt。
   - 投影键使用 `mcode.*` 命名空间（如 `mcode.compaction`、`mcode.bunny.ledger`、`mcode.bunny.tasks`、`mcode.async.wakes`、`mcode.peer.inbox`、`mcode.decision.audit`、`mcode.ui.*` wire 视图）；纯同步 `apply`、无关事件返回原引用、尊重 `inheritedEventCount`、state JSON-only。
   - 不写未知必需事件；可选层禁用/不存在时冷恢复与回放仍成功；fork/replay 请求前缀与工具历史一致；UI 只消费 wire 视图，不参与持久化。
3. **Turn 快照与系统提示**
   - `agent/pre-step` / `agent/request` / `system-prompt/assemble` 是核心冻结点；可选层不得替换或绕过 prefix-freeze 的快照呈现，不在后续 Step 改 system prompt/tools。
   - 状态更新/唤醒以已记录的 inbox 消息或 `agent/inject/steer/followup` 在 step/turn 边界进入，接受 `maxConsecutiveWakes` /预算封顶，避免破坏 Turn 内前缀与长程缓存。
   - Step 3 PTC Turn 缓存与 Step 2 快照的协作保持现状：`restrict` 拒绝 `run_code` 时依赖 PTC 缓存冻结视图，不引入第二个工具视图。
4. **Token / 上下文预算**
   - compactor（Step 1）是压缩/摘要权威；禁与 `compaction-basic.auto` 并行竞争；5A/6/UI 不得新增第二个压缩策略。
   - 约束/状态块硬上限（账本 ≤500 tokens）、monitor/peer 摘要与输出截断/spill、唤醒合并/去重/静默；隐藏消息仍入日志，可被 compactor 阴影化/摘要；等待图 runtime-only 不入历史，等待结果作为工具调用自然入日志。
   - 可选层默认关闭或按需启用，避免额外注入把核心请求推过触发线；每步验收包含请求 token/前缀对比回归。
5. **审批与权限**
   - 可选层工具/监控/命令/任务操作全部经过 dsh 标准工具管道（`tools/pre-execute` → guards → `ctx.approval` → `tools/execute` → `tools/post-execute/result`）；PTC 沙箱子调用同样回流完整管道。
   - 不修改 `ApprovalOutcome` /permission presets/审批策略；不代答；`ctx.approval.request` 仅在开放 Turn；`ask_user_question` 在子代理被 `DELEGATED_CALLER` 拒绝，由协调器/root 路由；`userQuestions.askTimed` 的 late answer 仅用于非红线偏好（且默认关闭/显式 opt-in）。
   - 红线同意门是插件自有门（5C），与原生审批卡分离但复用卡片视觉；Always Allow/高自主不豁免；关闭/未答不授权；审计事件与审批日志可重放。
6. **可选层卸载与失败隔离**
   - 5A/6/7 各自独立 Cordis 插件；加载失败/运行异常/卸载时，核心 0–4 与 5B 核心模式必须继续正常。
   - 核心代码不得把可选服务放入必需 `inject`；只在可选存在时增强；缺失时给 capability error 或回退原生路径（如 `whenIdle`、`ctx.jobs.wait`）。
   - disposer/effect 清理：等待 aborts、monitor/job 停止、子任务取消、监听器/timer/订阅移除、投影撤回、UI 槽位/命令撤回、SQLite 句柄关闭；数据保留（观察等价），不自动删除用户会话/数据。
7. **可逆与回退**
   - 挂载用 patch 行；注释/禁用任一增强层即可回退；核心链无需卸载其他层即可独立运行。
   - 回退验证：去掉可选 patch 行后冷重放同一会话仍成功，模型请求恢复原生 JSON Schema/原压缩前视图/原前缀；插件内 dispose 立即恢复当前会话行为；不残留全局状态（避免模块级全局 Map）。
8. **不改 dsh 核心与跟随上游升级**
   - 只改本仓库 `dsh-mcode-bundle` 与文档；不改 dsh 源码/profile；验证用隔离临时 `DSH_HOME`；用户日常配置不动。
   - 依赖公开 seam（`ctx.tools.setHosts`、`sessionProjections`、`agent/*`、`jobs`、`subagents`、`approval`、`userQuestions`、`commands`、`slots`、`dsh.client`）；版本兼容测试跟随 dsh 0.3 实际运行；对上游限制（自定义事件持久化、PTC root 扩展、系统置顶 seam）留 RFC/反馈而非私改核心。
9. **命名冲突控制**
   - 包名：`dsh-plugin-mcode-*` / `dsh-bundle-mcode-*`；服务：`mcodePrefixFreeze`（已有）、`mcodeToolView`（Step 4）、`mcodeAsync` / `mcodeWait` / `mcodeMonitors` / `mcodeWake`（5A）、`mcodeBunnyLedger`（5B）、`mcodeDecisionPolicy`（5C）、`mcodePeer`（6）；插件自有 validation 服务也带 `mcode` 前缀。
   - 工具：`run_code` 仅 ptc；其他新增全部 `mcode_` 前缀（`mcode_wait`、`mcode_monitor`、`mcode_monitor_cancel`、`mcode_peer_send`、`mcode_peer_list`、Bunny 工具 `mcode_bunny_*` 或冲突校验后的 bunny 命名空间），不注册 dsh 原生同名工具（`wait_agent`、`job_output`、`job_list`、`job_kill`、`send_message`、`interrupt_agent`、`list_agents`、`ask_user_question`、`subagent`、`subagent_fork`、`team_task_*`、`schedule_*` 等）。
   - 事件/来源/投影：`mcode/`、`plugin:mcode/`、`mcode-` source kind、`mcode.*` 投影键；不占用 dsh 原生 `user` / `tool` / `model` / `team-message` / `tool-registry` 等；实现时做工具/服务/投影键冲突检测测试。

### 4.3 结论：什么必须避免、什么允许

**必须避免**

1. 修改 dsh 核心源码、或 fork/替代 dsh 原生审批、权限预设、压缩、工具管道、会话持久化语义。
2. 让 5A/6/7 成为 Step 1–4 或 5B 核心模式的硬前置依赖；把可选服务放入核心必需 `inject`；让可选层故障导致核心插件不可用。
3. 安装第二个 PTC root/调用 `setHosts/setRoot`；注册/占用 `run_code`；注册与 dsh 原生工具同名的新工具；占用 dsh 原生事件/投影/来源命名空间。
4. 在 Turn 中途改动模型可见工具视图/系统提示/采样控制/前缀；绕过 `prefix-freeze` 快照或 `ptc-quickjs` Turn 缓存；依赖 Turn 中途热加载工具即时生效。
5. 另造第二套压缩器与 compactor 竞争；把 SQLite/隐藏内存直接拼进 Prompt；把无界等待/轮询/全局模块状态/未日志化通知引入模型或会话。
6. 让 UI/HCI 注册模型工具、改写请求装配、直接写模型可见日志/投影或干预工具视图；把 UI 作为核心链启用前提。
7. 变更权限/审批 outcome、代答审批、Plan 批准、身份/支付/凭据；用超时默认或 Always Allow/高自主自动同意红线；把“等待”伪装成“等你处理”。
8. 依赖不存在的 seam（`agent/validation`、`monitors`、跨会话原生 API）或 `dsh-await`；把 mcode 开源树无实现的 `SessionSendWaitGraph` 当真；把内部 IDL/桌面私有能力当公开契约。
9. 声称纯外挂实现“不可取消的系统置顶行”/WorkspaceRecord 扩展/全局红线拦截；把原生 Pin 说成系统置顶。
10. 用未知必需 Session 事件破坏冷恢复；把非 `mcode` 命名的全局服务/工具/投影投入运行导致与上游升级冲突。

**允许**

1. 独立外挂 Cordis 插件包挂载/禁用/卸载；通过 `ctx.effect` / `ctx.on` /disposer 可逆回滚；只读消费 dsh 原生服务与数据。
2. Step 1–4 与 5B 核心作为默认主路径；按需启用 Step 4；在核心稳定基础上追加 5A/5C/6/7 增强层。
3. 5A 自建有界等待图/monitor/jobs runner/wake 策略并在 5B/6 复用；能力缺失给明确错误或回退原生 seam。
4. 5B 用原生 `agents/subagents/jobs/approval/inbox/commands` 完成协调，可选消费 5A；5C 新增插件自有政策/同意卡/审计事件而不改原生审批。
5. Step 6 自建本机跨会话 peer 通道、信封中和、空闲订阅与等待适配；复用 `ctx.agentTeams` 共享任务板但不与 Bunny 账本双写。
6. Step 7 纯消费者 UI：外挂 Host+Client、`dsh.client`、slots/commands/contextMenus/commandUi/useProjection；Phase 1 原生 Pin + 徽标 + opt-in Project Bunny + HQ 全局面板；U0 独立并行 spike。
7. 所有新增工具/服务/事件/来源/投影使用 `mcode` 命名空间；普通工具经 `ctx.tools.register()` 自然被 PTC 折叠与 prefix-freeze 冻结。
8. 模型可见内容日志先行、纯投影重建、SQLite 仅旁路、fork/replay 一致、卸载观察等价；隔离 `DSH_HOME` 真实验证；跟随 dsh 上游版本兼容并记录已知限制/上游 RFC。

## 5. 风险登记（集成层）

| 风险 | 影响 | 缓解/验收 |
| --- | --- | --- |
| 可选层被误设为必需依赖 | 核心链被阻塞/卸载即崩 | 依赖审计：核心 `inject` 只列必需服务；核心验收在无 5A/6/7 环境跑通；默认 patch 只含核心链 |
| 第二个 PTC root / 工具名冲突 | 工具视图崩坏/权限语义混乱 | 只允许 ptc-quickjs 使用 setHosts；工具注册前冲突检测；`mcode_` 前缀；单测/headless 校验原生工具列表 |
| 自定义事件/来源冷恢复失败 | 会话无法恢复/重放不一致 | 沿用 ignorable `plugin:mcode/` 记录；双名投影接受；source kind 声明合并 + 冷恢复测试；向上游反馈 |
| Turn 中动态注入/热加载破坏前缀 | KV Cache 击穿、请求不一致 | 动态可见性只在 turnBoundary；隐藏消息入日志经 inbox/step 注入；prefix-freeze/PTC 回归逐字节对比 |
| 上下文预算被可选层撑爆 | 提前压缩/成本上升/偏离核心收益 | 状态块硬上限、输出 spill、唤醒预算、去重/静默；compactor 唯一；可选层默认关闭；token/请求回归 |
| 审批/红线被插件绕过或自动同意 | 越权/不可逆动作误执行 | 复用标准工具管道与 fail-closed；红线插件门独立；测试断言超时/Always Allow 不自动通过；缺口明示 |
| 等待阻塞用户交互/死锁/残留 | 体验接近“阻塞 Turn”、资源泄漏 | 有界 5m/1h、超时正常结果、用户 steer 提前结束、环检测、卸载 abort、每实例 Map、无轮询 |
| UI 阻塞/污染核心 | 核心链被 UI 拖垮、模型工具视图被改 | UI 不注册模型工具、不改请求/日志/投影；独立包卸载零残留；U0 先证伪；U1+ 只消费契约 |
| 结构缺口被伪装成外挂能力 | 承诺系统置顶/全局红线但做不到 | 明确已知限制；Phase 1 原生 Pin + 徽标；P2 upstream seam 单独 RFC/用户拍板 |
| dsh 版本漂移 | 外挂/槽位/类型失效 | 固定兼容范围；隔离 `DSH_HOME` 0.3 基线回归；每步验收含真实 headless；避免未公开内部 API |
| 测试夹具/跨包构建成本 | 后续验收不完整 | 沿现有 `verify-dsh.mjs` 隔离夹具；每步新增 headless 探针与快照；T13 回归矩阵贯穿任务 |

## 6. 后续可直接下发的任务顺序（对齐后的 T1–T14 与 U0–U5）

> 编号对齐说明：T1–T14 沿用 await/peer 报告的编号体系，并按本轮统一（T1 已完成；5C 政策/审计并入 T10/T12/T14/U2；Step 4 作为独立前置任务 S4 列在 T 编号外，可与 5A 并行）。U0–U5 沿用 HCI 提案编号，整体归入 Step 7。  
> 原则：核心主路径优先（Step 4 与 T9→T10 核心模式），可选层并行但不设为核心硬前置；所有实现任务在独立 worktree 中落盘，不扰动主目录已完成步骤。

| 编号 | 步骤归属 | 优先级 | 标题与范围 | 依赖 | 验收摘要 |
| --- | --- | --- | --- | --- | --- |
| T1 | 对齐（本轮） | P0 | 统一路线、Seam 校准与“不阻碍 minimax 化”文档：design/roadmap/README + integration-study | 本报告与两份提案 | ✅ 本轮完成：编号/依赖/验收统一、`agent/validation` / `monitors` /跨会话/命名校准、集成约束成文 |
| S4（Step 4 配套） | Step 4 | P1（按需） | `mcodeToolView` 三角色 Seam + `dsh-plugin-mcode-tool-search`；80 工具常量级视图、命中写日志下 Turn 生效、顺序锁定与卸载可逆 | Step 3（已完成） | 80 模拟工具首轮折叠体积常量级；命中不破坏当前 Turn 前缀；卸载恢复 Step 3 视图 |
| T2 | Step 5A | P0 | `dsh-plugin-mcode-async` 骨架与生命周期：`mcodeAsync` 服务、effect/disposer、统一 abort lifetime、配置 schema；独立包 | T1；Step 0 挂载 | headless 加载/卸载无残留、重复 dispose 幂等；注释 patch 后 dsh 正常启动；不影响核心 |
| T3 | Step 5A | P0 | 有界等待图核心与 `mcode_wait` 工具：每实例 Map、自等/成环 BFS 拒绝、并发多边、精确释放、1s–1h/默认 5m、超时正常结果、abort/卸载 | T2 | 单测覆盖自等/环/并发/超时/取消/卸载；卸载中等待立即取消不挂死；工具非原生同名 |
| T4 | Step 5A/6 | P0 | 等待适配器：agent-idle/inbox/job/approval/question（monitor/peer-reply 在 T5/T6 后接入）：先扫 pending、已终态即刻返回、缺服务 capability error、steer 提前结束、结果摘要 | T3，部分依赖 T5/T6/T8 | 各 kind 单测 + headless 夹具；不消费 inbox；job settle 只通知一次；用户 steer 可打断 |
| T5 | Step 5A | P1 | `mcodeMonitors` 服务与 `mcode_monitor` / `mcode_monitor_cancel`：命令/WS watcher、逐行事件、TTL 5m/30m、到期一次通知、级联停止、权限/审批、spill、日志先行 | T2、T4 | 事件送达与到期通知；取消/卸载无孤儿；权限路径；日志/投影一致 |
| T8 | Step 5A | P0 | `mcodeWake` 唤醒投递策略与预算：事件源→SessionEvent→投影→忙 steer/注入、闲 followup；maxConsecutiveWakes + 用户输入恢复；白名单/不可冒充用户；静默 Turn 元数据；去重/退避/指标 | T2、T4 | 单测：忙注入不新开 Turn、闲唤醒、预算降级/恢复、伪造来源拒绝、静默抑制；重放一致 |
| T9 | Step 5B | P1 | `mcodeBunnyLedger` 账本服务：事项/任务状态/项目关联/context.md revision/账本/记忆影子/交付角色/Library 索引；事件先写 + 纯投影 + SQLite 旁路；≤500 token | T1；可选 T2（增强） | 重放/fork 状态块一致；SQLite 旁路关闭不破坏投影；卸载撤回投影/关闭句柄；观察等价 |
| T10 | Step 5B/5C 核心 | P0 | `mcodeBunnyCoordinator`：工具面、派发/继续/取消、20 槽与审批/提问不占槽、FIFO、报告不塞忙 Turn、子任务限制/报告通道、helper explore/verifier、自检于 `agent/turn-stopping` /工具结果、审批/提问路由；政策骨架（routine 自主/ask_user 指导/红线 consent 契约/send_to_user）；可选消费 5A | T9；可选 T2/T3/T5/T8（核心模式不依赖 5A）；Step 0–2 | 无 5A 时核心验收通过；2 并发子任务主会话非阻塞；卸载终止子任务；报告不进忙 Turn；日志可完整 replay；不引用 `agent/validation` |
| T6 | Step 6 | P1 | `dsh-plugin-mcode-peer`：peers 列表、`mcode_peer_send` 忙 steer/闲 followup、origin 冻结、信封渲染中和、禁 ack、任务子会话限制、mcode 命名空间 source kind、远程/云 capability error | T1、T2（共享唤醒/可选）；T10 子任务规则对齐 | 忙/闲双向消息；信封/中和/origin 正确；越权/归档/不存在拒绝；卸载无残留；重放一致 |
| T7 | Step 6 | P1 | `notify_when_idle` 等价订阅 + peer 等待适配：一次性、TTL 12h、已空闲即刻、完成一次、不唤醒目标、日志先写、等待图集成/环检测、取消/卸载清理 | T3、T6 | 已空闲即刻回/运行中完成回一次/TTL 到期；取消/卸载清除；不重复发送；与 send 组合正确 |
| T12 | Step 5B/5C/6 | P1 | 权限与跨代理安全模型：审批/提问路由（`ctx.approval` 仅开放 Turn、`DELEGATED_CALLER`、root/协调器路由、`askTimed` late answer 边界）、审批日志重放、relayed 不携带用户授权、子会话不越权；红线矩阵与决策审计事件/投影；超时/Always Allow 不自动同意 | T3、T4、T6、T10 | 单测：子代理/任务不能越权 `ask_user` /代答；`approval/asked/decided` 可重放；拒绝/超时 fail-closed；红线矩阵全过；审批等待不占槽 |
| T11 | Step 6/Step 7 接口 | P2 | 多 agent 面板/共享任务/HCI 数据契约：投影 agent/subagent/teammate 状态（working/waiting/needs input/done/failed/stopped）、复用 `ctx.agentTeams`、transcript/直接消息/停止/继续数据；不含 UI 实现 | T6、T7、T10；与 Step 7 U4 协作 | 契约文档 + headless 探针：状态随 inbox/status/任务事件更新；崩溃恢复重建；不与 Bunny 置顶设计冲突 |
| T13 | 跨步骤 | P0 | 可逆/重放/恢复验证夹具与回归矩阵：等待/monitor 卸载、队列/报告恢复、fork/replay、崩溃重启、模型可见请求一致、泄漏探针、隔离 `DSH_HOME`；不依赖 dsh-await | T2–T12 逐步补齐 | 清单逐项通过；无 listener/timer/job/等待边泄漏；重放输出一致；可复现命令 |
| T14 | 跨步骤 | P1 | 文档与模型/用户说明：工具分工（vs 原生 `wait_agent` / `job_output` / `send_message` / `ask_user_question`）、超时/取消语义、monitor TTL、peer 权限、配置项、卸载/回滚、已知限制；含 5C 政策/审计说明 | T3–T12 + Step 7 U5 | 文档评审；模型可见描述与实现一致；不与 dsh 文档/原生语义冲突 |
| U0 | Step 7 | P0 | 外挂 Client seam spike 与基线冻结：`dsh.client` / `./client` 构建加载、面板/Tab/行徽标/contextMenus/commandUi/turnTail、wire 投影、Host 命令回传、卸载零残留；可 stub 投影 | Step 0 工作区；dsh client/slots；**可立即并行启动** | 隔离 profile/DSH_HOME 挂载卸载成功；页面重建仍工作；不改 dsh 源码；失败记录阻断并提交用户选择 |
| U1 | Step 7 | P1 | Bunny HQ/事项/任务/交付库 MVP：全局面板、右栏 Tab、行徽标/计数、命令；任务直达原生子会话；交付角色；空/错/索引状态；响应式/ARIA；纯消费投影 | U0、T9、T10、Step 7 契约 | 事项关联 Workspace/2 任务状态正确；刷新重连重建一致；无数据不渲染空控件；卸载零残留 |
| U2 | Step 7 | P1 | 决策卸载 UX：Turn Tail/摘要、决策日志、偏好/项目自主设置、应用同意卡（target+action+后果，未答不授权，Always Allow 不豁免）、偏好非阻塞仅非红线/非审批、原生审批/Plan 保留、低噪音 digest | U1、T10/T12（5C 政策/consent 契约） | 剧本 A–E 通过；日常零打断；审批/红线零自动同意；决策可解释/重放一致；卸载清理 |
| U3 | Step 7 | P1 | 每项目 Bunny 与置顶语义：opt-in Project Bunny、Workspace 动作、原生 `pinSession` + 徽标/hover、`keepPinned` 尊重 Unpin、Workspace 生命周期清理、卸载清理 Pin 管理保留数据 | U0、U1、T9；用户拓扑/Pin 拍板 | 仅 opt-in 创建；默认不自动建会话；Unpin 尊重；Workspace 删除/重命名正确；不宣称系统置顶；卸载清理 |
| U4 | Step 7 | P1 | 后台监控/多 agent 对话/允许等待 UI：任务台分组、等待 vs 等你处理分离、等待计数、peek/reply/attach、监控走原生 `ui-jobs`、Stop/Steer/超时状态、Team 可选不双写 | U1、U2、T5、T7、T10、T11 | 等待不冒充用户 pending；peek/reply/打开子会话；Job 原生列表；重放一致；卸载无残留 |
| U5 | Step 7 | P1 | 对照验收、打包、文档与发布：对照矩阵证据、隔离 `DSH_HOME` stock Web 全量场景、UX 指标门、包/挂载/依赖/卸载/回滚/限制文档、用户拍板记录、可选 upstream seam RFC | U0–U4、5A–5C、6 | 隔离环境全量通过；卸载零残留；对照项全证据；UX 指标达标；不依赖 dsh-await；文档齐全 |

### 6.1 推荐下发/推进顺序

1. **Wave 0（现在即可并行）**：T1 已完成；启动 **S4（Step 4 tool-search）** 与 **U0（Step 7 Client spike）**；T13 测试夹具按需起步（或待 T2 出现后补齐）。默认 patch 仅挂核心链 Step 0–4，不挂 5A/6/7。
2. **Wave 1（5A/5B 基础并行）**：T2→T3→T4→T5/T8 与 T9 并行；T9 完成后启动 T10 的**核心模式**（仅 Step 0–2 + 原生 seam，先验收无 5A 通过）；随后接入 T2/T3/T5/T8 的增强模式与 T10 增强验收。
3. **Wave 2（政策/peer/安全）**：T12 与 T10 后期并行；T6→T7 依赖共享唤醒/等待时可复用 5A，也可在 5A 未完成时用原生 inbox/whenIdle 完成基本通道（不设为核心依赖）；T14 文档随实现补齐。
4. **Wave 3（UI 落地）**：U1/U3 依赖 5B/5C 投影契约；U2 依赖 5C；U4 依赖 T5/T7/T10/T11；U2/U3/U4 可部分并行但同一 UI 包串行整合；U5 最后统一验收。
5. **全程门禁**：每步独立 headless + 隔离 `DSH_HOME`；可选层禁用/卸载后核心 0–4 与 5B 核心模式全量回归通过；任何实现任务使用独立 worktree，不改主目录已完成步骤、不改 dsh 核心、不引入 dsh-await 依赖。

## 7. 本轮交付与验证边界

- 本轮只新增/更新文档：`docs/integration-study.md`、`docs/design.md`、`docs/roadmap.md`、`README.md`；未写实现代码、未改插件包/测试、未改 dsh 核心或其他仓库、未改用户 dsh 配置。
- 事实核验基础：dsh 源码快照 grep/读取确认 `agent/validation` 无匹配、`monitors` 无匹配、原生工具名（`wait_agent` / `job_output` / `job_list` / `job_kill` / `send_message` / `interrupt_agent` / `list_agents` / `ask_user_question`）、`agent/*` 生命周期事件、`MessageSourceMap` 可声明合并、`send_message` 仅树内、`tools` 保留 `run_code` 与 `setHosts` 实现、`dsh.client` 字段示例；提案内容来自既有只读调研文档；未运行实现代码或修改 dsh。
- 未来实现仍需以隔离 `DSH_HOME` 真实 headless 对每个 seam 做行为验证（尤其外部 `/client` bundle、Remote 通道、source kind 冷恢复与 PTC/prefix-freeze 协作）。
