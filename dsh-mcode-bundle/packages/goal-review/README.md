# dsh-plugin-goal-review

事件驱动的 Goal 完成检查插件。它把 Claude Code `/goal` 的“turn 结束后由独立评审模型判定”语义移植到 dsh，以外挂 Cordis 插件运行，不改 dsh 核心源码，不注册/遮蔽任何模型工具，因此 PTC 顶层工具视图与核心链路保持不变。

## 行为

### 触发时机与冷态

1. 监听 `session/event` 的 `turn/end`（prepend 优先）。当 turn 以 `completed` 结束、当前 session 存在 `active` 且 `armed` 的 goal 时，插件同步调用 `ctx.goals.disarm(agent)`，阻止原生 `goal-round-driver` 在 agent 进入 idle 时立即排队下一个自动轮次。
2. 插件不会在 turn 刚结束时直接评审，而是等待会话彻底 cold。冷态的判定（`src/cold.js`）全部是同步快照读，且只在事件回调中调用：
   - owning agent 在线且 `status === 'idle'`；
   - agent 的维护任务结束（通过一次性的 `agent.whenIdle()` 回调确认，不轮询）；
   - inbox 为空（`hasPending` 为 false，且 `nextStep/nextTurn` 无待处理项）；
   - 没有该 Session 拥有的 `running`/`stopping` job（`ctx.jobs.list`）；
   - 没有该 Session 的活跃 monitor（`ctx.monitorRuntime.list`）；
   - 没有仍在 `running` 的子代理后代（按 `session.header.parentSession` 血缘判断）；
   - 没有待回答的 `userQuestions` 投影项；
   - 日志中没有未收到 `approval/decided` 的 `approval/asked`。
3. 冷态事实变化完全由事件驱动：`session/event`、`agent/status`、`agent/disposed`、`session/disposed`、`goal/changed`、`ctx.jobs.events` 的 `settled/registered`、`async/changed` 的 monitor settled。没有 `setInterval`，没有循环 `setTimeout`，也没有轮询循环。
4. 如果 turn 结束时仍有后台工作（job/monitor/子代理）在运行，评审被延后；这是 Claude Code 的“background work defers evaluation”行为。等待中的 goal 仍保持 `active`，但暂时 `disarmed` 以免原生 driver 抢跑。后台工作结束事件到达并确认 cold 后立即触发评审。
5. 后台工作持续运行时的 check-in 由一次性 deadline 驱动：每个等待周期最多挂一个 `setTimeout`，默认 30 分钟（`1_800_000ms`）。第一次 check-in 之后依次等待 2 倍（1 小时）、4 倍（2 小时）；两次人工 prompt 之间最多 3 次 idle check-in，第 3 次会提示后续 idle check-in 暂停直到用户再次发言。把 `checkinDefaultMs` 设为 `0` 可关闭 check-in，对应 Claude Code 的 `CLAUDE_CODE_GOAL_CHECKIN_MINUTES=0`。check-in 会把这些任务列给模型，要求读取输出、继续等待有进展的任务、修复或停止卡住的任务，但不会替代最终评审，也不允许模型自行标记完成。

### 独立评审

- 每次判定都发一条新的、无工具的私有 `prepareCall/stream` 请求，不创建 subagent、不新增会话轮次、不写入会话日志。
- 评审者只看到 goal objective（在 system prompt 的 `<goal>` 标签内，作为数据）和派生会话转录（`renderTranscript`）。转录省略 system/developer 消息，隐藏 `create_goal/get_goal/update_goal` 的调用与结果，证据被截断时保留最新消息，objective 永不丢弃。
- 模型路由：配置了 `reviewProvider` + `reviewModel` 时使用显式独立模型；二者必须成对提供。都省略时退回会话最近请求头中的 provider/model，但仍是一条全新的、隔离上下文的独立请求（不是工作对话续写，也不带工具）。
- 推理强度：配置 `reviewReasoningEffort` 时使用它；否则选择评审模型暴露的最低推理强度（`off/none/minimal/low/...` 优先），对应 Claude Code 用“小快模型”做评估的成本取向。
- 评审输出严格 JSON：
  - `{"verdict":"met","reason":"..."}`
  - `{"verdict":"not_met","reason":"...","instruction":"..."}`
  - `{"verdict":"impossible","reason":"..."}`
  额外键、缺字段、非 JSON 或非 `stop` 结束都会失败关闭。每次评审最多尝试 `reviewMaxAttempts`（默认 3）次；全部失败后调用 `ctx.goals.pause` 暂停 goal，避免无评审完成或死循环。
- 判定结果：
  - **met**：调用 `ctx.goals.complete(agent, ref)` 让 goal 正常完成（记录 `goal/change complete` 并 disarm），结束循环。
  - **not_met**：构造 `<goal_review_next_step>` 消息，包含 evaluator 的 `reason` 与具体 `instruction` 下一步，作为新的模型可见 turn 通过 `agent.followup` 入队并重新 arm goal；模型在转录中看到下一步后继续推进。插件自己的续轮使用 source kind `goal-review`，避免触发原生 `goal-round-driver` 对未预留 goal-round 的拒绝检查。
  - **impossible**：调用 `ctx.goals.block(agent, ref, {code:"goal-impossible", message})` 记录具体阻塞原因并停止继续。

### 模型工具门槛

当 active goal 匹配 `goal_id` 时，插件在 `tools/pre-execute`（prepend）拒绝模型调用 `update_goal` 的 `complete` 和 `blocked`，并返回说明“完成/阻塞由 turn 结束后的独立评审决定，请结束本轮并报告结果与证据”。`edit/pause/resume` 仍按 dsh 原生权限规则处理。其他工具调用原样放行，不触碰 PTC 工具视图。

### 续轮与停顿上限

- 统计连续“无工具调用”的 not_met 判定，默认上限 `continuationBlockCap=8`（对应 Claude Code Stop hook 的 8 次连续续轮上限）。任一评审 turn 内出现 `tool/call` 或 `tool/result`，或收到人工 `user/message`，计数重置。达到上限后进入 `stalled`：不再自动续轮，goal 保持 active/disarmed；用户下一次发言会重置计数，并在该 turn 结束后恢复评审。
- dsh 原生 goal `maxGoalRounds` 仍作为上限：插件续轮数（统计 `user/message` 中 `source.kind === 'goal-review'` 的条数）加上 `goal.roundsStarted` 达到上限时，以 `code:"round-limit"` 阻塞 goal，与原生 driver 语义一致。

## 与 Claude Code 的对照

官方依据（抓取日期 2026-12-19）：

- [Keep Claude working toward a goal — /goal](https://code.claude.com/docs/en/goal.md)
- [Hooks reference — Stop input / 8-consecutive-continuation cap](https://code.claude.com/docs/en/hooks.md)
- [Hooks guide — Stop hook hits the block cap](https://code.claude.com/docs/en/hooks-guide.md)
- [Claude Code changelog](https://code.claude.com/docs/en/changelog.md)
- [Claude Code docs index](https://code.claude.com/docs/llms.txt)

| 维度 | Claude Code `/goal` | 本插件 |
| --- | --- | --- |
| 实现位置 | 会话级 prompt-based Stop hook 的包装，属于 hooks 系统 | 外挂 Cordis 插件，监听 dsh turn/status/goal/job 事件，不改 dsh 核心 |
| 触发时机 | 每次 turn 结束后；若 subagent/后台 shell 仍在运行则跳过本次评估，等下一个无后台工作的 turn 结束再评估 | 每次 `completed` turn 结束后，但先 disarm，并等 agent idle、无 inbox/job/monitor/子代理/待答提问/未决审批后才评审 |
| 评审模型 | 配置的 small fast model（默认 Haiku 类，可用 `ANTHROPIC_DEFAULT_HAIKU_MODEL` 指定），每次是 fresh model，不调用工具，只看对话转录 | 可配置独立 `reviewProvider/reviewModel`；未配置时退回会话同路由的全新隔离请求；默认最低推理强度；同样无工具、只看派生转录 |
| 裁决 | met / not yet met / impossible，各带短 reason；not met 的 reason 作为下一轮指导 | met / not_met（reason + instruction 下一步）/ impossible；通过 `ctx.goals.complete` / `block` 落地 |
| 后台等待 check-in | 后台工作拖住 30 分钟后 check-in，之后 1h、2h；两次用户 prompt 之间最多 3 次 idle check-in；可设置 0 关闭 | 同左；默认 `checkinDefaultMs=1_800_000`，倍率 1x/2x/4x，默认最多 3 次，`0` 关闭；由一次性 deadline + 事件驱动 |
| 连续无工具续轮上限 | Stop hook 连续 block 8 次且中间无工具调用后强制结束；工具调用重置 | `continuationBlockCap=8`，有工具调用或人工 prompt 重置；达到后留下 active/disarmed 的 goal 等用户下一步 |
| 错误与失败 | 不可恢复错误清除 goal；可重试错误最多自动重试 3 次后 pause | 评审自身失败最多尝试 3 次后 `ctx.goals.pause`；turn 自身 error/aborted/max-tokens 不接管，沿用 dsh 原生 driver 的 disarm/pause 语义 |
| 状态记录 | 在转录里显示 verdict/achieved 条目和最近 reason | goal 状态由 dsh 原生 `goal/change` 记录；not_met 的下一步与 reason 作为 `user/message` 进入会话日志；评审请求本身保持私有 |

### 与旧插件 `@local/dsh-goal-review`（/Users/linull/Documents/gits/dsh-goal-review）的差异

旧插件位于 `/Users/linull/Documents/gits/dsh-goal-review/index.js`（源目录保持原样），此前通过 `dsh-goal-review` bundle 挂载在 web profile；现已在 `web` 与 `maximinke-check` 两个 profile 中停用（不在 bundles、dependencies 与 node_modules 链接中），由本插件接管：

- **拦截点不同**：它只在模型调用 `update_goal` 的 `complete/blocked` 前，于 `tools/pre-execute` 拦截并评审；不会在 turn 结束、会话 cold 后主动触发。若模型不调用 `update_goal` 就停下，它不会检查。
- **不是独立模型**：它取 `agent.session.requestHeader()` 的同一 provider/model，只把推理强度压到中等（`mid/medium`），不是 Claude Code 的“small fast model”或显式独立模型；本插件支持显式独立路由并提供隔离请求回退。
- **没有冷态与后台延后**：旧插件在工具调用当刻评审，无法感知后台 job/monitor/子代理/待答提问；本插件把“无活跃 run、无等待工具/提问/后台任务/monitor、无运行子代理”作为触发前置条件，并在后台任务期间用一次性 30 分钟起的 check-in deadline 延后评审。
- **状态机不同**：旧插件只有 pass/fail/stalled 两态裁决并把拒绝理由回给主 agent 重试工具调用；本插件是 met/not_met/impossible 三态，通过 `ctx.goals.complete/block` 走原生 goal 状态迁移，未通过时把具体下一步作为新 turn 的指引回灌，且把“模型自行 complete/blocked”视为绕过门槛而拒绝。

### profile 实际挂载结果

`web` 与 `maximinke-check` 两个 profile 均已切换为本插件，旧 `dsh-goal-review` 已停用：

- **解析方式**：两个 profile 都在各自的 `node_modules` 中创建了指向本包 `dsh-mcode-bundle/packages/goal-review` 的符号链接（dsh 启动时会把 profile `node_modules` 中指向 profile 树外的链接目录作为可加载插件根；沿用 maximinke 既有外挂做法，不改 dsh 核心，也未在 profile `package.json` 新增 dependency 行）。
- **maximinke-check**：`cordis.patch.yml` 的 `insert` 列表加入 `goal-review` 行；`package.json` 的 dependencies、`node_modules` 链接与锁文件中不再保留旧 `dsh-goal-review`（该 profile 的 bundles 原本就不含旧插件）。
- **web**：`cordis.patch.yml` 增加包含 `goal-review` 行的 `insert` 块；`package.json` 的 `dsh.profile.bundles` 与 dependencies、`node_modules` 链接和锁文件均已移除旧 `dsh-goal-review`。
- **加载核对**：两个 profile 均已通过 dsh 启动探针记录到本插件 `apply` 事件，组合后的配置中不再出现旧 `goal-review` 条目。

两个 profile 实际使用的 patch 行：

```yaml
    - id: goal-review
      name: dsh-plugin-goal-review
      config:
        enabled: true
        probeFile: ''
        # 显式独立评审模型（可换成比主工作模型更小更快的模型）
        reviewProvider: magpie
        reviewModel: deepseek/deepseek-flash
        reviewReasoningEffort: low
        reviewMaxAttempts: 3
        checkinDefaultMs: 1800000
        maxIdleCheckins: 3
        continuationBlockCap: 8
```

## 可逆性与卸载

- 所有监听器、jobs 订阅、一次性 deadline 定时器、在途评审 AbortController 都由一个 `ctx.effect()` 拥有；卸载/停用（`enabled: false` 或删除挂载行）时全部撤回并清空状态 map。
- 插件不注册 tool、不修改 `ctx.tools`/host registry/系统提示/请求头/会话投影，因此卸载后 PTC 顶层工具与原生核心链原样恢复。
- 已处于 `pending/reviewing/stalled` 的 goal 在卸载时保持其 durable phase，不会在没有评审的情况下被完成。

## 已知边界与未验证项

- 本任务只做了轻量单点单元测试；没有运行整套 `verify`、`verify:all`、Playwright 或浏览器自动化，也没有在真实 dsh Web 进程内实测该插件的 turn/cold 事件顺序。
- 后台任务结束时，Claude Code 会把后台结果作为新 turn 送给 Claude；dsh 是否自动把 job 结果 wake 成新 turn 取决于已挂载的 dsh/5A/5D 组件。本插件在 cold 后直接基于派生转录评审；若结果尚未进入转录，评审会返回 not_met 并在下一步要求模型读取 job 输出。
- Claude Code 对“必须用户修复的不可恢复错误”会清空 goal；本插件把 turn 结束原因 `error/aborted/max-tokens` 留给 dsh 原生 driver 语义，不自行清空 goal。
- 评审失败的重试是有限的串行尝试（无退避定时器），失败后 pause；未移植 Claude Code 的指数退避/usage-limit 暂停恢复。
- 插件自己的续轮消息使用 `goal-review` source kind，因此 dsh `goal.roundsStarted` 不统计这些续轮；插件用会话事件 + `goal.roundsStarted` 合计来执行 `maxGoalRounds` 上限，`get_goal` 显示的 `roundsStarted` 可能与插件内部总轮数不同。

## dsh Web 检查方式

1. `maximinke-check` 与 `web` 两个 profile 已按上述方案链接本包并在 `cordis.patch.yml` 插入 `goal-review` 行，旧 `dsh-goal-review` 已从 bundles、dependencies 与 `node_modules` 链接中移除。新增 profile 时同样在 `node_modules` 创建指向本包的符号链接并插入上述 patch 行（该包无第三方依赖；若改用 `dsh plugin --profile <profile> add link:<repo>/dsh-mcode-bundle/packages/goal-review`，会在 profile `package.json` 额外写入依赖行）。
2. 重新加载/重启 dsh Web 打开一个真实会话，确认 PTC 顶层 `create_goal` / `get_goal` / `update_goal` 仍可见可用；用 `/goal <可验证条件>` 或让模型 `create_goal` 建一个 active goal。
3. 让模型执行一小段工作并结束 turn。Turn 结束后 goal 先短暂进入 disarmed，等 agent idle、无 job/monitor/子代理/待答提问/未决审批后发出一次独立评审请求：`met` 时 goal 变成 `complete`；`not_met` 时出现一条新的 `<goal_review_next_step>` 用户消息并带着评审给出的下一步开始新 turn；`impossible` 时 goal 变为 `blocked` 且带 `goal-impossible` 原因。
4. 后台延后检查：让模型启动一个仍在运行的后台 job 或 `monitors` 后结束 turn，应看到评审不立即触发；后台结束事件到达后立即触发评审。可把 `checkinDefaultMs` 临时调小（如 `60000`）观察一次性 check-in：达到 deadline 才出现 `<goal_checkin>` 消息，列表包含运行中任务，之后按 2x/4x 退避且默认最多 3 次 idle check-in。
5. 诊断（可选）：把 `probeFile` 指向一个临时 JSONL 路径（不影响模型可见历史），可看到 `apply`、`turn-end-pending`、`cold-check`、`deadline-armed`、`deadline-fired`、`review-start`、`review-verdict`、`next-step-queued`、`goal-completed`、`goal-blocked`、`dispose` 等事件；生产使用保持 `probeFile: ''`。
6. 卸载/禁用后重新加载：goal durable phase 保留；插件不再触发评审；PTC 顶层工具、原生 core 链与原生 `goal-round-driver` 保持原样。

## 测试

```sh
cd dsh-mcode-bundle
node --test packages/goal-review/test/unit.test.js
```

单测覆盖：裁决协议与转录脱敏、独立路由/最低推理强度选择、冷态判定（run/inbox/job/monitor/子代理/提问/审批）、turn 结束同步 disarm + 冷态后独立评审完成、not_met 下一步回灌后续轮 met 完成、后台任务延后 + 一次性 check-in deadline + job settle 触发冷态评审、`update_goal` 门槛拒绝与卸载清理。
