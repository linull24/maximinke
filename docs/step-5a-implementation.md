# Step 5A 实现与验证记录：可选异步基础层 `dsh-plugin-async`

> 执行日期：2026-12-18（Asia/Shanghai）；独立工作树 `feat/auto-20261218-5f5f4a09`，已更新到本地 main `2c6f38c`（合并含 Step 4 `8902ab8` 与 Step 7 U0 `2c6f38c`）。  
> 范围：新建外挂 Cordis 插件包 `dsh-mcode-bundle/packages/async`，不修改 dsh 核心源码，不触碰用户 `~/.dsh`，不依赖已卸载的 `dsh-await`；默认 `cordis.patch.yml` 保持 Step 0–4 核心链激活（含 Step 4 tool-search 与 Step 3 ptc-quickjs），不启用 5A（仅注释示例），缺它或卸载时 Step 0–4 核心链不受影响。

## 1. 交付物与文件清单

- 新包：`dsh-mcode-bundle/packages/async/`
  - `index.js`：生产入口，绑定 `@deepseek-ai/dsh-tools` 的 `defineTool`、`@deepseek-ai/dsh-session-store` 的 `appendPluginRecord`、`@deepseek-ai/dsh-llm` 的 `createUserMessage` 与 `HarnessError`。
  - `src/plugin.js`：纯装配工厂（可脱离 dsh 做单测）、配置校验、服务/工具/监听注册与单一 `ctx.effect()` 清理。
  - `src/wait-graph.js`：每插件实例一份的 `WaitGraph`（`Map<waiter, Set<edge>>`，无模块级全局 Map）。
  - `src/wait-service.js`：`McodeWaitService`（`mcodeWait` 子服务）与 `mcode_wait` 后端。
  - `src/monitors.js`：`McodeMonitors`（`mcodeMonitors` 子服务）与 `mcode_monitor` / `mcode_monitor_cancel` 后端。
  - `src/wake.js`：`McodeWakeService`（`mcodeWake` 子服务）、来源白名单、预算/去重/退避/指标、静默 Turn 推导。
  - `src/projection.js`：纯函数投影 `mcode.async` 与三张 ignorable 记录 payload 校验。
  - `src/errors.js`：稳定错误码；生产环境以 dsh `HarnessError` 为基类，使工具管线保留结构化 `{ name, code }`。
  - `index.d.ts` / `README.md` / `package.json`。
- 单测：`packages/async/test/{wait-graph,projection,wait-service,wake,monitors,plugin-lifecycle}.test.js` 与共享 `helpers.js`（39 个用例）。
- 验证夹具与脚本：
  - `tests/fixtures/verify-async/`：仅测试用的探针插件（策略/审批应答、用户 steer 注入、进程内卸载、fork/replay 探针）。
  - `tests/fixtures/verify-llm/index.js`：新增 Step 5A 确定性场景（无网络 I/O）。
  - `scripts/verify-step5a.mjs`：隔离临时 `DSH_HOME` 的真实 headless 验证（结束自动删除临时目录）。
- 默认挂载：`dsh-mcode-bundle/cordis.patch.yml` 仅新增注释示例；无活动 `mcode-async` 行。
- 文档同步：`docs/roadmap.md`、`README.md`、`dsh-mcode-bundle/README.md`；未新增第三方依赖，`NOTICE.md` 无需变更。

## 2. 实现要点

### 2.1 服务与可逆生命周期

- 根服务 `mcodeAsync` 暴露 `wait`（`mcodeWait`）、`monitors`（`mcodeMonitors`）、`wake`（`mcodeWake`）、`projectionState(session)` 与 `stats()`；四个服务键均经 `ctx.provide()` 注册并由 `ctx.effect()` 收回。
- 所有工具（`mcode_wait`、`mcode_monitor`、`mcode_monitor_cancel`）、事件监听（`agent/inbox/claimed`、`agent/turn-stopping`、`agent/disposed`、`session/disposed`）与投影注册由同一 `ctx.effect()` 拥有。
- 一个 `AbortController` 作为统一 lifetime：卸载时先 `abort()`（同步触发每个等待的 abort 监听器：清定时器、移除监听、释放边、移除活动记录），再 `waitService.dispose()`、`await monitorsService.dispose()`、`wakeService.dispose()`、`projectionHandle.dispose()`。`disposed` 守卫 + 幂等 disposer 保证重复 dispose 不重复记录探针、不重复清理。
- 探针 `probeFile`（仅验证用）写 JSONL：`apply`/`dispose`（含清理前后统计）、`wait-start`/`wait-end`/`wait-error`、`monitor-*`、`wake-*`、`turn-meta`。卸载后统计固定为 0：`wait.edges/activeWaits/activeTimers=0`、`monitors.monitors/childProcesses/webSockets/timers/waiters=0`、`wake.dedupeEntries=0`。

### 2.2 有界等待图与 `mcode_wait`

- 每插件实例一份 `WaitGraph`；每条等待注册独立 edge，`finally`/清理只释放自己的 edge，支持同一 Session 并发多个 wait。
- 自等待拒绝（`MCODE_WAIT_SELF`）；跨 Agent 边 BFS/DFS 环检测（A→B→A、A→B→C→A 均拒绝，`MCODE_WAIT_CYCLE`）；job/monitor 仅当 owner 是其他 Agent 时参与跨 Agent 边，自己等待自己的 job 正常允许。
- 超时校验：默认 300000ms，范围 1000–3600000ms；非整数/越界/未知 kind/缺 target → `MCODE_WAIT_INVALID`；超时是正常结果 `status: "timeout"`。
- 先订阅、后检查已到达状态，避免检查与订阅间隙丢唤醒：job 终态立即 `job-settled`；inbox 扫描 `nextStep` 与 `nextTurn`、不删除/认领消息；approval 已 `decided` 的 target 立即返回；question 已结算的 callId 立即返回。
- 用户 steer（`nextStep` 中 `source.kind === "user"`/`"user_answer"`）通过 `agent/inbox/inserted` 提前结束 job/agent-idle/approval/question/monitor 等待，返回 `status: "interrupted"`、`reason: "user-steered"`（job 带当前 `job_status`），不消费 steer。
- `inbox` 同一 root tool call 内记录已报告的 pending 消息 id，避免同一调用自旋；换 root call 或新调用仍能看到仍 pending 的输入。
- 各 kind 依赖的服务缺失时分别给出明确 `MCODE_CAPABILITY_UNAVAILABLE`：agents（agent-idle/inbox）、jobs（job）、approval（approval）、userQuestions（question）、mcodeMonitors（monitor）。
- 调用方信号 abort → `MCODE_WAIT_ABORTED`；插件卸载/lifetime abort → `MCODE_WAIT_CANCELLED`；目标 Agent/Session 销毁会由插件监听级联取消等待或由目标 disposed 结束 agent-idle 等待。

### 2.3 Monitor（`mcodeMonitors`，以 `ctx.jobs` 为 runner）

- 自建 Service，不假设 dsh 有 `monitors` 服务；每个 monitor 以 `ctx.jobs.start({ kind: "mcode-monitor", owner }) ` 作为 runner job，插件 `attachController("mcode-monitors")` 并在卸载时 detach。
- 源类型：`command`（`spawn(command,{shell:true,detached,cwd})`，stdout/stderr 逐行拆分）与 `websocket`（运行时全局 `WebSocket`，支持注入 factory 便于单测；消息按行拆分）。
- 逐行事件：`plugin:mcode/monitor-event` 先由 `appendRecord` 提交 SessionEvent（并同步驱动投影 `mcode.async`），再调用 `mcodeWake.deliver()` 投递；探针记录记录序号、投影计数、唤醒结果。
- TTL：默认 1800000ms（30 分钟）、上限 1800000ms（30 分钟）；`ttl_ms` 必须为正整数且不超过上限，否则 `MCODE_MONITOR_INVALID`。到期触发一次 `deadline` 事件（一次 SessionEvent + 一次 wake + 一次通知），随后停止 watcher 且不重开；状态投影 `deadlineCount=1`，不会产生 closed/cancelled 重开事件。
- 取消/级联：`mcode_monitor_cancel` 校验 owner，停止进程组/关闭 socket、清 deadline 定时器、等待 finalize 后返回 `cancelled: true`；非本人返回 `foreign`，不存在返回 `not-found`。`agent`/`session` disposed 监听触发 `cancelByOwner`；插件卸载 `dispose()` 停止全部 watcher、等待进程退出、`ctx.jobs.wait` 等待结算并 `ctx.jobs.remove()` 清掉 runner job 可见记录，最后清 maps/timers/waiters；重复 dispose 返回同一 Promise。
- 权限：`mcode_monitor` 是标准 `ctx.tools.register` 工具，调用经过 `tools/pre-execute`（策略可 deny/ask）→ `ctx.approval.request`（ask 路径写 `approval/asked`/`approval/decided`，拒绝/无应答者 fail-closed）→ 工具执行；headless 夹具以自定义策略 + 审批应答器验证 deny/rejected/allowed-once 三条路径。
- 输出 spill：单行 UTF-8 字节超过 `monitorEventMaxBytes`（默认 2048）时，如 `ctx.spillStore.saveText()` 可用则保存完整行并以“头部预览 + spill locator + retrievalHint”替换投递文本；否则显式标注截断字节数。记录同时带 `rawBytes` 与 `spillLocator`。
- 避免重复通知：monitor job 存活期间持有一个内部 `jobs.wait()`，使结算对 `dsh-tool-jobs` 呈 `awaited: true`，因此不会额外发送普通 job 完成通知（headless 断言无 `source.kind: "tool-jobs"` 消息）。
- Agent/Session 销毁：`cancelByOwner` 立即终止进程/socket、清 deadline 定时器，异步路径 finalize 并移除记录。

### 2.4 唤醒（`mcodeWake`）

- 事件顺序：调用方事件源（如 monitor 行）先写 SessionEvent → `mcodeWake.deliver()` 校验来源 → 计算去重/退避/忙闲/预算 → 先写 `plugin:mcode/wake` SessionEvent（投影同步推进）→ 再调用 `agent.inject/steer/followup` 投递。唤醒记录与投递在同一同步调用路径内完成状态决策（`recordOutcome` 不引入多余 await），保证 idle→running 的状态切换在 `agent/status` 监听器返回前发生。
- 忙闲：`agent.status !== "idle"` 时默认 `inject`（或 `busyDelivery: "steer"`），不新开 Turn；idle 时 `followup` 唤醒新 Turn。
- 预算：`wakeMaxConsecutiveWakes` 默认 5；idle 支配额耗尽后降级为 `degraded` + `inject`（不新开 Turn，`budgetExhausted: true`）；用户在 `agent/inbox/claimed` claim `user`/`user_answer` 输入后清空该 Agent 计数；claim `mcode-wake` 系统消息不恢复预算。
- 来源白名单：`monitor`、`background_task`、`job`、`task_report`、`self_reminder`、`cron`、`subagent`。`user`/`user_answer`/`human`/`questionnaire`、未知 reason/sourceKind、伪造 `metadata.source.kind` 一律在写记录/投递前拒绝（`MCODE_WAKE_FORGED_SOURCE`），指标 `rejected` 增加；构造的消息 `source.kind` 固定为 `mcode-wake`（附 `wakeReason`、`originSourceKind`、`silentEligible`、`dedupeKey`、`sourceEventSeq`），不冒充 user。
- 去重/退避/指标：`wakeDedupeWindowMs` 默认 30000，`wakeBackoffMs` 默认 0（关闭）；命中时写 `deduped`/`backoff` 唤醒记录、不投递、探针 `wake-suppressed` 与指标计数；`getMetrics()` 汇总 delivered/followup/inject/steer/degraded/deduped/backoff/noAgent/rejected/budgetResets/silentTurns。
- 静默 Turn：`evaluateTurnSilence(events, turn)` 为纯函数；`onTurnStopping` 仅在当前 Turn 含 `mcode-wake` 用户消息时写 `plugin:mcode/turn-meta`（每个 Session+Turn 一次），`silent = 仅可静默系统 reason && 无 user/user_answer 输入 && 无可见 assistant 文本 && 非 aborted`；静默判定在非静默 Turn（有用户输入/有可见文本/不可静默 reason）一律 false。
- 重放/fork：`mcode.async` 纯投影折叠 `plugin:mcode/monitor-event`、`plugin:mcode/wake`、`plugin:mcode/turn-meta`；无关事件返回原引用；尊重并保留 `inheritedEventCount`。headless 验证 fork 子会话与父会话投影（除 inheritedEventCount）一致、派生消息/请求头/工具历史一致，冷重放投影与日志折叠一致且模型可见历史保留 `mcode-wake` 消息。

### 2.5 无轮询审计与 monitor 默认 TTL

- **审计范围**：`packages/async/src`、`packages/async/test`、`scripts/verify-step5a.mjs`、`tests/fixtures/verify-async` 与 `tests/fixtures/verify-llm`（Step 5A 相关实现/测试/脚本/夹具）。
- **无轮询结论**：无 `setInterval`、无重复 `setTimeout` 状态检查、无 `while`/`for(;;)` 循环轮询。等待（`mcode_wait` 各 kind）、monitor、wake、approval/question 均由事件/回调驱动：`ctx.on` 事件订阅（`agent/status`、`agent/inbox/inserted`、`agent/disposed`、`session/event`、`agent/inbox/claimed`、`agent/turn-stopping`）、`ctx.jobs.events.subscribe`、等候器 `resolve/reject` 通知、子进程 stdout/stderr/close 事件与 WebSocket message/close/error 回调。原先单测里的轮询式 `waitFor` 已删除；测试等待改为探针事件订阅（`waitEvent`），去重窗口衰减测试改用注入时钟，fake monitor wait 改为可通知队列，生命周期测试移除定时等待。
- **保留的一次性定时器（均只触发一次，不重试、不轮询状态）**：等待硬超时（`wait-service.js` `timer = setTimeout(..., timeoutMs)`）、monitor deadline TTL（`monitors.js` `deadlineTimer`）、进程取消 SIGTERM→SIGKILL 升级（`monitors.js` `killTimer`）、monitor dispose 安全等待上限（`monitors.js` `guardTimer`）、测试 FakeJobs `wait` 超时（`test/helpers.js`）、验证夹具单次外部事件注入调度（`verify-async/index.js` `setTimeout` 一次触发 steer/approval/unload）。
- **monitor 默认 TTL 调整**：`monitorDefaultTtlMs` 默认与 fallback 均改为 **1800000ms（30 分钟）**，`monitorMaxTtlMs` 仍为 1800000ms；`normalizeConfig` 默认校验、`McodeMonitors` fallback、`mcode_monitor` 工具描述、单测默认断言（`plugin-lifecycle` 与 `monitors`）、`packages/async/README.md`、`cordis.patch.yml` 注释示例与各文档中的 monitor TTL 默认说明已统一为 30 分钟（显式传 `ttl_ms` 的短 TTL 测试保留）。

## 3. dsh seam 校准（实现采用 vs 研究假设）

| 能力 | 研究/路线图表述 | 实际 dsh 0.3 seam（已核对源码） | 本实现采用 |
| --- | --- | --- | --- |
| Agent 状态/等待 | `ctx.agents.get`、`Agent.whenIdle/status` | `Agent.status`、`whenIdle()`、`agent/status`、`agent/disposed`；`agent/inbox/inserted/claimed` | 订阅 `agent/status`/`agent/disposed` 并订阅后复查 status；inbox 用 `inbox.nextStep/nextTurn` 与 `agent/inbox/inserted`；不消费 inbox |
| 后台任务 | `ctx.jobs` `start/wait/kill/remove/events` | `jobs.start(JobSpec)` 需已 attachController；`jobs.events.subscribe(filter, listener)`；job 结算参数含 `awaited` | monitor 以 `ctx.jobs.start({kind:"mcode-monitor"})` 承载；内部 `jobs.wait` 使结算 awaited；等待 job 用 `jobs.get` + `jobs.events.subscribe` 先订阅再查终态 |
| Monitor | 假设 dsh 有 `monitors` 服务 | dsh 0.3 无 `monitors` 服务/包 | 自建 `mcodeMonitors` Service；不使用/不声明虚构 `monitors` |
| 审批 | `ctx.approval.request` 需开放 Turn、fail-closed | `ctx.approval` 服务存在；管线 `tools/pre-execute` 返回 `{kind:"ask"}` 时调用 `approval.request` 并写审计事件 | `mcode_monitor` 走标准工具管线；`mcode_wait approval` 仅观察 `approval/asked/decided` 事件，不主动调用 `approval.request` |
| 用户问题 | `userQuestions.askTimed` 等 | `ctx.userQuestions` 服务；问题投影/答复事件 `user-question-reply` | 实现存在性检查（缺服务 capability error）；`mcode_wait question` 通过会话 `tool/call`/`tool/result` 与 `user-question-reply` 事件观察结算 |
| Session 事件/投影 | 新事件先写日志再投影 | 自定义持久事件需 `ignorable` 插件记录（`plugin:` 命名空间）；`appendPluginRecord()`；`ctx.sessionProjections.register()` 纯同步 `apply`；`inheritedEventCount` | 三类记录均用 `plugin:mcode/*` + `appendPluginRecord`；注册 host-only 投影 `mcode.async`；不写非 ignorable 未知事件 |
| 唤醒投递 | 忙 steer/inject、闲 followup；`maxConsecutiveWakes` | `Agent.inject()` 不唤醒；`Agent.steer()` 入 nextStep；`Agent.followup()` 置 running 开 Turn；`tool-jobs` 用 `agent/inbox/claimed` claim 恢复预算 | 复用相同语义；新增 `mcode-wake` 专属 source kind；白名单拒绝 user 冒充；记录—投影—投递顺序 |
| 校验生命周期 | 假定的 `agent/validation` 不存在 | 可用 `agent/turn-stopping`、`agent/pre-step`、`tools/*`、`session/event` | 静默元数据挂 `agent/turn-stopping`；不引用 `agent/validation` |
| 输出 spill | dsh spill 机制 | `ctx.spillStore.saveText({owner, source, suggestedName, content})`（base 挂载 `dsh-spill-local`）；`source.kind:"tool"` 需 toolName/callId/label | monitor 超限行调用 `saveText`；失败/缺失时截断；不依赖特定后端 |
| 工具命名 | `mcode_` 前缀，避免原生名 | 原生已有 `wait_agent`/`job_output`/`send_message` 等 | 注册 `mcode_wait`/`mcode_monitor`/`mcode_monitor_cancel`；headless 断言原生工具无重复注册 |

## 4. 真实验证结果（隔离 `DSH_HOME`，2026-12-18）

### 4.1 单测

命令：`cd dsh-mcode-bundle && npm install --omit=dev --legacy-peer-deps --ignore-scripts && npm run test:unit`

结果：**75 / 75 通过**（Step 5A 新增 39 用例 + Step 4 tool-search 9 用例 + 既有 Step 0–3 27 用例全部通过；`quickjs-emscripten` 已安装以满足原有 Step 3 单测）。

Step 5A 39 用例覆盖要点：

- `wait-graph.test.js` (3)：自等 `MCODE_WAIT_SELF`、A→B→A 与更长环 `MCODE_WAIT_CYCLE`、并发多边精确释放、`clear()`。
- `wait-service.test.js`：非法 kind/timeout/target、agent-idle 立即/事件/销毁/自等/成环/并发、超时正常结果与清理、abort `MCODE_WAIT_ABORTED`、卸载 `MCODE_WAIT_CANCELLED`+重复 dispose、inbox pending 先到不丢且不消费、同 root call 去重、各 kind 缺服务 capability error、job 终态立即/只通知一次/异常可见性、job steer 打断不杀 job/已 pending steer 立即打断、job 卸载取消、approval 已决/事件、question 已结算/result/reply、monitor 委托与超时清理。
- `wake.test.js` (9)：忙 inject/steer 不新开 Turn 且记录先于投递、闲 followup、预算耗尽降级 inject、用户输入恢复预算且 mcode-wake claim 不恢复、伪造来源（user/user_answer/未知/metadata 伪造）拒绝且零记录/零投递、去重与退避指标、去重窗口衰减、无 agent/缺 agents/已 dispose 路径、静默 Turn 纯判定（silent/visible/user/non-silenceable/no-turn-start）、`onTurnStopping` 每 Turn 一次且普通 Turn 跳过。
- `monitors.test.js` (7)：命令逐行有序事件、记录先于投递、投影一致、busy inject；deadline 一次事件/wake/通知、不重开、job 清空；取消/foreign/not-found、取消后无新行、无进程/定时器/job 残留；卸载 dispose 幂等、等待取消、job/进程/定时器/waiter 清零、probe 一次；WebSocket mock 消息拆行/关闭/取消无 socket；spill 成功带 locator 与缺失后端显式截断；TTL/source/缺 jobs/缺 agents/非活 agent 校验、next-event wait、wait abort。
- `projection.test.js` (5)：init/inherited、无关事件原引用、三类记录折叠计数、重放/fork 同前缀一致、畸形 payload 拒绝。
- `plugin-lifecycle.test.js` (2)：配置默认/范围错误、插件服务键/工具名/投影注册、原生名不重复、pending wait 卸载取消、重复 dispose 幂等与探针唯一、服务/监听/工具清零；`enabled:false` 不注册工具/监听。

### 4.2 Step 5A 隔离 headless 验证

命令：`cd dsh-mcode-bundle && npm run verify:async`（等价 `node scripts/verify-step5a.mjs`）

结果：**15 个 STEP 5A PASS 块全部通过**（真实 `dsh --profile headless`，临时 `DSH_HOME` 自动清理）：

1. **默认 patch 不启用 5A**：`cordis.patch.yml` 无活动 `mcode-async`/`dsh-plugin-async` 行；同时保留 Step 4 `mcode-tool-search` 与 Step 3 `mcode-ptc-quickjs` 活动行，Step 7 U0 `mcode-ui-spike` 保持注释。
2. **默认 Step 0–4 核心链无 5A 启动**：shell/compactor/prefix-freeze/tool-search/ptc-quickjs 正常启动并返回 `pong`；折叠视图顶层工具仅 `run_code`，无 `mcode_wait`；tool-search 低于阈值原样透传（无 transform 探针）且 dispose 归零；ptc pool 释放。
3. **headless 加载/卸载**：patch 行加载后真实请求包含唯一 `mcode_wait`/`mcode_monitor`/`mcode_monitor_cancel`，原生 `wait_agent`/`send_message` 等无重复；进程退出探针 `apply`/`dispose` 各一次，清理后等待/监控/唤醒计数全 0。
4. **wait inbox pending 先到不丢**：fixture 预先 inject 的 `pending-inbox-msg` 被立即报告为 `status:"inbox"`/`message_source:"mcode-test"`，等待后 inbox pending 仍存在（未消费），下一步模型请求正常收到该 user 消息；等待资源归零。
5. **wait job + 用户 steer + 取消**：60 秒 job 等待在 <5 秒内被用户 steer 打断，结果 `status:"interrupted"`/`reason:"user-steered"`/`job_status:"running"`，steer 作为 user 消息进入下一步；job 未被等待杀死；随后 `mcode_monitor_cancel` 取消 monitor，dispose 后 monitor 进程/定时器/记录为 0。
6. **wait approval**：夹具追加 `approval/asked` 与延迟 `approval/decided`，等待返回 `status:"approval"`/`approval_outcome:"rejected"`，会话审计事件完整，资源归零。
7. **等待挂起时卸载**：fixture 子挂载 async 插件并调用两次 dispose；等待在 <5 秒内以 `MCODE_WAIT_CANCELLED` 结束（工具结果文本含 "plugin was unloaded"），服务键全部撤销，重复 dispose 无报错且探针仅一条 `dispose`，活动等待/边/定时器全 0。
8. **monitor 运行中卸载**：卸载后 `monitors-dispose` 清理前后均无残留（before childProcesses≥1 → after 全 0），Agent 视角 `mcode-monitor` job 数 0，无孤儿。
9. **monitor 逐行 + 日志/投影 + fork/replay**：命令输出两行 `mon-alpha`/`mon-beta`，SessionEvent 记录顺序先于对应 wake 记录再先于模型投递；无 `tool-jobs` 重复通知；投影 `mcode.async` 折叠日志的 `monitorEvents`/`wakeCount`/`monitors` 与 SessionEvent 记录一致；fork 子会话与父会话派生消息/请求头/工具历史/投影一致（子 `inheritedEventCount` 写入投影状态）；同一 session 冷重放投影与日志折叠一致且模型可见历史保留 `mcode-wake` 消息。
10. **monitor deadline**：120ms TTL 到期后恰有 1 条 `deadline` SessionEvent、1 条 `:deadline` wake 记录、通知文本含 "deadline reached after 120 ms"；无 closed/cancelled 重开事件；投影 `deadlineCount=1` 且与日志一致；无 `tool-jobs` 重复通知。
11. **monitor 权限/审批**：`mcode_monitor` 经 `tools/pre-execute`：`--deny` 策略直接拒绝（未进入审批）；`--reject --ask` 进入 `approval/asked` → 应答器返回 rejected → fail-closed；`--ask` 返回 allowed-once → 唯一 monitor 启动并输出 `approved` 行；审计事件 2 对且结果顺序为 `rejected`、`allowed-once`。
12. **唤醒策略**：忙时 deliver 结果 `inject`，`turnCountBefore/After = 1`（不新开 Turn），注入消息进入下一 step 请求且 source.kind 为 `mcode-wake`；idle 时 `followup` 打开 Turn 2；`wakeMaxConsecutiveWakes=1` 下 Turn 2 结束后的再次 idle 唤醒降级为 `degraded`+`inject`、`budgetExhausted=true`、`turnCountBefore/After = 2` 且无 Turn 3；伪造 `user`/`evil` 来源 2 次均返回 `MCODE_WAKE_FORGED_SOURCE`、无消息进入模型；唤醒记录按序 `inject/followup/degraded`；投影 `wakeCount=3`、因果顺序正确；fork 投影/派生消息/请求头/工具历史一致。
13. **静默 Turn 元数据**：系统来源 idle 唤醒（`background_task`）后模型输出空文本，Turn 2 记录 `plugin:mcode/turn-meta`：`silent:true`、`wakeReasons:["background_task"]`、`consumedUserInput:false`、`visibleText:false`；探针 `turn-meta` 与投影 `silentTurns` 一致；fork 投影一致。
14. **5A 启用时与 Step 4 tool-search + Step 3 PTC 共存**：80 模拟工具 + async 行启用；顶层模型工具仍仅 `run_code`；Turn 1 视图字节稳定、只暴露 `mcode_search_tools` 且命中工具当前 Turn 不可调用；Turn 2 签名包含 `mcode_fixture_tool_42` 且调用 `activated:true`；search provider transform/activation record/dispose 与 ptc seamProviderIds/pool dispose 全部正常；async 探针 apply/dispose 各一次且清理后计数全 0。
15. **5A 进程内卸载不影响 Step 4 + PTC 共存**：夹具在 Turn 1 搜索管线 post-execute 中 dispose async 子插件（并重复调用 dispose）；服务键全部撤销、async 探针仅一条 dispose 且等待/监控/唤醒残留全 0；Step 4 仍完成 5 步流程（Turn 1 冻结不可调用命中 → Turn 2 激活并调用 `activated:true`），Turn 2 签名不含 `mcode_wait`/`mcode_monitor`；tool-search activation 记录仍落盘 1 条、dispose 归零、ptc pool 释放、prefix-freeze 快照清零。

### 4.3 核心链回归与 Step 4 / Step 7 U0 状态

- **基线**：任务分支已合并本地 main `2c6f38c`，包含 `8902ab8`（Step 4 `dsh-plugin-tool-search`）与 `2c6f38c`（Step 7 U0 `dsh-plugin-ui-spike`）。合并冲突仅涉及 README、roadmap、bundle README、cordis.patch.yml、package.json 与 verify-llm 夹具等文档/验证文件；Step 5A 代码逻辑未变。Step 4 与 Step 7 U0 的文档完成状态、默认 patch 活动/注释行均以 main 为准保留。
- **实际重跑命令与结果（合并后，2026-12-18）**：
  - `cd dsh-mcode-bundle && npm run test:unit`：**75 / 75 通过**（Step 5A 39 + Step 4 tool-search 9 + 既有 Step 0–3 27）。
  - `cd dsh-mcode-bundle && npm run verify:dsh`：**12 个 PASS 全通过**（Step 0–3 原有 10 项 + Step 4 tool search 80 tools + Step 4 in-process unload）：
    - Step 4 tool search 80 tools：首轮 folded desc=1716 字符 vs baseline 38207 字符；80/160 工具首轮 tools 字节一致（常量级）；Turn 1 命中不可调用、Turn 2 签名含 `mcode_fixture_tool_42` 且调用成功；`plugin:mcode/tool-activation` ignorable 记录落盘；冷卸载恢复 Step 3 104 工具视图。
    - Step 4 in-process unload：tool-search 子 fiber dispose 后 PTC seam detached，恢复 104 折叠工具且无搜索网关。
  - `cd dsh-mcode-bundle && npm run verify:async`：**15 个 PASS 全通过**（4.2 全部 15 项，包括默认 patch 不启用 5A、默认 Step 0–4 核心链无 5A 启动、Step 4/PTC 与 5A 启用共存、5A 卸载不影响 Step 4/PTC）。
  - `cd dsh-mcode-bundle && npm run verify:all`：依次执行 `node scripts/verify-dsh.mjs && node scripts/verify-step5a.mjs`，**退出码 0**（12 + 15 个 PASS 全通过）；隔离临时 `DSH_HOME` 自动清理。
- **默认 patch 下 Step 0–4 核心链验证**：`cordis.patch.yml` 活跃行含 `mcode-shell`/`mcode-compactor`/`mcode-prefix-freeze`/`mcode-tool-search`/`mcode-ptc-quickjs`，不含 `mcode-async`；`mcode-ui-spike` 仅保留注释示例。4.2 第 1–2 项证明无 5A 时默认 Step 0–4 启动与折叠视图正常；第 14 项证明 5A 启用时 Step 4 tool-search 与 PTC 共存正常；第 15 项证明 5A 卸载不影响二者。
- **Step 7 U0 状态**：以 main 已完成状态为准（`docs/step-7-u0-spike.md`、`docs/evidence/step-7-u0/`）；本次重合并仅保留其完成状态与说明（U0 为可选 spike，默认 patch 不挂载），未改动 U0 代码或回退其状态。
- **无轮询清理与 monitor 默认 30 分钟 TTL 返工后实际重跑（2026-12-18）**：
  - `cd dsh-mcode-bundle && npm run test:unit`：**75 / 75 通过**（Step 5A 39 + Step 4 tool-search 9 + Step 0–3 27）；
  - `cd dsh-mcode-bundle && npm run verify:async`：**15 个 PASS 全通过**；
  - `cd dsh-mcode-bundle && npm run verify:all`：**退出码 0**（`verify-dsh` 12 PASS + `verify-step5a` 15 PASS），临时 `DSH_HOME` 自动清理。

## 5. 已知限制与后续接口

- 等待图为进程内 runtime 状态，不写入会话日志；等待调用的工具结果正常入日志，进程崩溃/重启后不恢复等待边。
- 单次等待硬上限默认 1 小时（配置可覆盖范围），超时返回正常结果；没有无限等待模式。
- `agent-idle` 需要活 Agent id 或（dsh `subagents` 服务存在时）树内名称解析；跨树/跨设备 Agent 寻址不在当前通用等待层范围内。
- `approval`/`question` 等待只观察已有审计/消息事件，不会创建审批或提问；实际发起审批仍由工具管线或协调器（如 Step 5B）负责，子代理不能直接 ask_user 的 dsh 限制不变。
- 与多 agent 对话相关的等待类型已随该能力移除。
- Monitor WebSocket 依赖运行时全局 `WebSocket`（缺失时 capability error）；单测使用注入 factory 模拟，未在 headless 中连接真实远端 WebSocket。
- 命令 monitor 进程清理在 POSIX 上以独立进程组 + 负 PID 终止 shell 与子进程；Windows 平台退化为 `child.kill()`，孙进程残留需平台特定作业对象（已知限制）。
- 唤醒预算、去重/退避计时为每插件实例内存状态，重启重置；投影只持久化已发生的唤醒/监控/静默事件。
- `mcode_monitor` 内部 `jobs.wait` 依赖 `ctx.jobs`；不挂载 jobs 的极简组合下返回 capability error，不静默挂起。
- 模块/工具不注册任何原生同名工具，不修改工具视图/前缀冻结/压缩/审批；异步层独立性由默认 patch 不启用 5A、无 5A 核心启动验证与 Step 4/PTC 共存/卸载验证保证。
- 与 Step 4 tool-search 共存：5A 工具本身不改变 PTC 折叠或前缀冻结；当工具总数超过 Step 4 阈值时，`mcode_wait`/`mcode_monitor`/`mcode_monitor_cancel` 与其他普通工具一样受 Step 4 的按需激活过滤规则约束，低于阈值时随完整目录进入 PTC 折叠签名。

## 6. 归属

Step 5A 代码为最大化根据 dsh 0.3 原生 seam 自主实现（仅借鉴 MCode/Claude Code 的等待预算/监控/唤醒语义契约，未复制第三方源码），无新增第三方依赖，未修改 `NOTICE.md`。
