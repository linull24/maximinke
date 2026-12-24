# Step 5D：PTC `run_code` 超时自动转后台实施与验证记录

Step 5D 在 Step 3 `dsh-plugin-ptc-quickjs` 中加入“长耗时 `run_code` 自动转后台”能力：默认对单个 `run_code` 调用设置 **300000 ms（5 分钟）** 一次性墙钟 deadline；到期仍未返回时立即把仍在运行的沙箱执行转交后台 monitor（优先复用 Step 5A `mcodeMonitors` / `ctx.jobs` 契约）或等价原生后台 job，当前 Turn 立即拿到带句柄、查询方式与取消方式的工具结果并可继续对话。后台完成、失败、超时或取消后，结果通过一次性事件/回调投递回发起会话并进入 `mcode.async` 投影；5A 未挂载时核心链仍正常运行并显式降级到原生 `ctx.jobs`。

本实现不改 dsh 核心源码，不依赖轮询，不把 Step 5A 变成核心前置；阈值可配置，设为 `0` 关闭并保留原来的内联阻塞路径。

## 1. 改动范围

- `dsh-mcode-bundle/packages/ptc-quickjs/src/background.js`（新增）：
  - `normalizeBackgroundConfig`、`formatBackgroundHandleText`、`PtcBackgroundManager`。
  - 默认 `DEFAULT_AUTO_BACKGROUND_MS = 300000`，`0` 表示关闭；`autoBackgroundMonitorTtlMs` 默认 `0`（沿用 5A monitor 默认 30 分钟 TTL），显式配置范围 `1..1800000`。
- `dsh-mcode-bundle/packages/ptc-quickjs/index.js`：
  - config 增加 `autoBackgroundAfterMs` / `autoBackgroundMonitorTtlMs`，并在 `run_code` 描述中向模型说明当前自动转后台阈值；
  - 启用自动转后台时不在工具定义上声明 `timeoutMs`（避免 dsh 工具调用超时策略在计算预算处提前截断），由一次性 deadline 接管墙钟预算；沙箱计算超时 `timeoutMs` 仍保留；
  - `run_code` 执行改为 `completion = sandboxPromise.then(...)` + `backgroundManager.awaitWithDeadline({ completion, finalize, cleanup, cancel, ... })`；
  - 后台完成后由 `finalizeBackground` 一次性落盘 `plugin:mcode/ptc-store`（探针 `store-persisted-background`），并写 `run-background-result`；
  - 卸载时 `backgroundManager.dispose(reason)` 清空计时器、取消并等待后台任务、移除已结算的 fallback job 记录，同时中止 active run 控制器与 QuickJS pool；
  - `session/disposed` 级联取消该会话的后台运行；`exec.signal` abort 时同步取消已转后台的句柄；
  - 可选消费 `mcodeMonitors`：通过 `ctx.inject(['mcodeMonitors'])` 探测挂载/卸载但**不作为前置依赖**；缺失时写 `background-monitor-seam-attached` 缺失探针并降级。
- `dsh-mcode-bundle/packages/async/src/monitors.js`：
  - 扩展 `mcodeMonitors.startTask()`（task-backed monitor）：以 `ctx.jobs.start({ kind: 'mcode-monitor' })` 为 runner，承载 PTC 后台任务；一次性 deadline timer 驱动 TTL；完成/失败产生一次 closed 事件 + 一次 wake；到期产生一次 deadline 通知并取消 task；显式取消一次 cancelled 通知，owner/plugin dispose 静默；无轮询。
  - taskBacked 期间保持内部 `jobs.wait()`，避免 `dsh-tool-jobs` 对同一 job 重复投递完成通知。
- `dsh-mcode-bundle/packages/async/src/projection.js`：
  - `mcode.async` 投影增加客户端可见 `wire` 视图（`summary: false`）：Web Host `sessionProjections` baseline/stream 能读取后台 monitor 与 wake 状态；完整状态不进入会话列表摘要以免膨胀。
- `dsh-mcode-bundle/packages/ptc-quickjs/index.d.ts`：公开 `autoBackgroundAfterMs` / `autoBackgroundMonitorTtlMs` 配置类型。
- `dsh-mcode-bundle/tests/fixtures/verify-ptc-bg/index.js`（新增验证夹具）：慢工具（响应 `exec.signal` abort）、会话/事件/探针记录、fork 一致性检查、进程内卸载 PTC、Web Host `sessionQuery` 投影只读路由。
- `dsh-mcode-bundle/scripts/verify-step5d.mjs` 与 `verify-step5d-web.mjs`：隔离 `DSH_HOME` 的 headless 与 Web Host/HTTP/投影验证。
- 单测：`packages/ptc-quickjs/test/background.test.js`、`packages/async/test/monitors.test.js`（补充 task monitor 7 项）、`packages/async/test/projection.test.js`（wire 视图）。

## 2. 行为设计

### 2.1 配置与开关

| 配置 | 默认 | 语义 |
| --- | --- | --- |
| `autoBackgroundAfterMs` | `300000`（5 分钟） | 单个 `run_code` 的墙钟 deadline；`0` 关闭自动转后台，保留原内联阻塞路径；只接受 `0` 或正安全整数 |
| `autoBackgroundMonitorTtlMs` | `0` | 传给 5A monitor 的 `ttlMs`；`0` 省略并沿用 5A 默认 `monitorDefaultTtlMs = 1800000`（30 分钟），显式值范围 `1..1800000` |

非法配置在插件 `apply` 时立即报错，不静默回退。

### 2.2 一次性 deadline（无轮询）

- `awaitWithDeadline` 只创建一个 `setTimeout` `deadline` 并使用 `Promise.race([completion, deadline])`：
  - 运行先完成：`clearTimeout` + 删除计时器，返回内联结果（原路径不变）；
  - deadline 先到：计时器触发后自行删除，调用 `tryDetach`；若没有可用后台载体（无 5A 且无 jobs）则写 `auto-background-unavailable` 探针并继续等待原 `completion`（不丢等待）。
- 代码中不存在 `setInterval`、重复 `setTimeout` 状态循环或 `while/for(;;)` 轮询。`background.js` 仅有 2 处一次性 `setTimeout`：一次 deadline 与一次 dispose 3 秒安全等待上限；`index.js` 不新增任何计时器。5A monitor 的 TTL 也是每个 monitor 一个一次性 deadline timer。

### 2.3 转后台载体：5A 优先，缺 5A 显式降级

1. **5A `mcodeMonitors.startTask`（首选）**：
   - sourceType `ptc`，owner 为发起 Agent/Session，带 `toolCallId → rootCallId` 映射、可选 `outputLimitBytes` 与显式 `ttlMs`；
   - task 的 `run()` 等待原 `completion` 并调用一次 `finalize` 得到 completed/failed 结果；`finally` 中执行一次 `cleanup` 并从 manager 记录表移除；
   - task 的 `cancel()` 调用 `input.cancel` → 中止 `exec` 转发控制器 → 沙箱中止、嵌套工具（`exec.signal`）协作 abort；
   - 返回句柄 `{ mode: 'monitor', monitor_id, job_id, source, status, ttl_ms?, expires_at?, detail? }`。
   - 后台完成/失败/取消通过 monitor 一次性 `closed` / `cancelled` 事件与一次 `mcodeWake` 投递回发起会话（忙时 `inject` 不新开 Turn，空闲时 `followup`）；TTL 到期发出一次 `deadline` 通知并取消任务。由于底层是 `ctx.jobs` job（kind `mcode-monitor`），stock dsh Web 原生 Jobs UI 自动显示该后台行，无需自定义前端。
2. **无 5A 时原生 `ctx.jobs` fallback**：
   - `ctx.jobs.start({ kind: 'mcode-ptc-background', label, owner, toolCall, outputLimitBytes? })`；
   - 自行写 `job.updateProgress('run_code background running')`，`done` 等待 `completion → finalize`，`cancel` 中止控制器；
   - 句柄 `mode: 'jobs'`，文本明确标注 **“Step 5A async layer is not mounted: degraded to native dsh jobs fallback (no mcode.async projection)”**；完成后由 dsh 原生 `tool-jobs` 投递一次通知并显示在 Jobs UI；不写 `mcode.async` 事件；
3. **两者都不可用**：保持原内联等待，仅记录 `auto-background-unavailable` 探针（含 `hasMonitors/hasJobs`）。

### 2.4 句柄文本与取消方式

模型立即收到工具结果文本：

- 5A 路径：后台 monitor id（即 job id）、当前 Turn 可继续；查询用 `mcode_wait kind "monitor" target "<id>"` 或 `job_output job_id "<id>"`；取消用 `mcode_monitor_cancel monitor_id "<id>"` 或 `job_kill job_id "<id>"`；结果/失败/超时/取消只向本会话投递一次，并可见于 `mcode.async` 投影与 Jobs UI；如配置了 TTL 附 `ttl_ms/expires_at`。
- fallback 路径：job id、显式降级说明、`job_output job_id "<id>"` / `job_list` 查询、`job_kill job_id "<id>"` 取消、原生 job 通知一次投递且可见于 Jobs UI。

### 2.5 结果落盘、重放与 fork

- 后台完成时 `ptc-store` 记录仍通过 `appendPluginRecord(session, 'plugin:mcode/ptc-store', payload)` 写入发起会话；即使前台工具结果已是后台句柄，变量状态在续跑/冷重放/fork 后仍可读取。
- 模型可见历史包含：后台句柄工具结果、一次 `mcode-wake`（5A）或 `tool-jobs`（fallback）来源消息、以及持久 `plugin:mcode/*` ignorable 记录。
- `mcode.async` 纯投影对同一日志前缀折叠结果一致；fork 子会话保留相同派生消息/请求头/工具历史/投影（仅 `inheritedEventCount` 反映切口）与相同 ptc store。

### 2.6 取消、会话销毁与卸载清理

- 显式取消：5A `mcode_monitor_cancel` 或原生 `job_kill` 触发 task cancel → 转发 abort → 沙箱与嵌套慢工具协作中止；5A 路径发一次 `cancelled` 事件与 wake，fallback 路径 job 结算为 `killed`。
- 会话销毁：`session/disposed` 取消该会话全部后台记录并中止 active run；取消通知保持静默（`notify: false`）。
- 插件卸载：`backgroundManager.dispose()` 立即清空全部一次性计时器，取消并等待后台任务结算（3 秒 guard），移除 fallback 已结算 job 记录，并中止 QuickJS pool；探针记录 `backgroundBefore/backgroundAfter` 与 `remainingActiveRuns/backgrounds/timers` 均为 0。重复 dispose 幂等。

## 3. 验证结果（快速非浏览器；本轮未以 Playwright 为前置）

验证环境：隔离临时 `DSH_HOME` + stock dsh `0.3.0-rc.4`，不读写用户日常 `~/.dsh` profile；确定性 fixture 模型不发网络请求。

| 检查 | 结果 |
| --- | --- |
| `npm run test:unit`（全工作区单测） | **通过：206 tests / 206 pass / 0 fail** |
| `npm run verify:ptc-bg`（`scripts/verify-step5d.mjs`） | **8 checks passed** |
| `npm run verify:ptc-bg-web`（`scripts/verify-step5d-web.mjs --no-browser`） | **4 Host/HTTP/projection checks passed (no browser)** |
| `npm run verify:all`（非浏览器，现包含 `verify-step5d.mjs` 与 `verify-step5d-web.mjs --no-browser`） | **通过（退出码 0）**：Step 5D headless 8 项与 Web Host/HTTP/投影 4 项 PASS，当时整链核心验证全部 PASS（后续已移除过时的多 agent 与政策验证脚本） |
| 静态无轮询检查 | 单测 + 验证脚本均断言 `background.js/index.js/monitors.js` 无 `setInterval`，`background.js` 无 `while` / 无限循环，且仅 2 个一次性 `setTimeout` |

### 3.1 单测覆盖

- `packages/ptc-quickjs/test/background.test.js`（9 项）：默认值/关闭/TTL 校验与非法值拒绝；句柄文本（monitor 与 fallback 降级/查询/取消）；一次性 deadline 转 5A monitor 并只 finalize 一次、句柄立即返回；5A 启动失败或缺失回退原生 jobs 且显式降级；无 5A 且无 jobs 保持内联并记录探针；`autoBackgroundAfterMs=0` 不转后台且不建计时器；取消/会话级联/卸载清理无重复且 fallback 结算 job 被移除；后台失败只 finalize 一次且配置的 monitor TTL 透传；静态无轮询计时器检查。
- `packages/async/test/monitors.test.js` 新增 task monitor 7 项：task 完成一次 closed 事件/wake/投影且无 job 残留；task 失败映射一次 failed 事件/wake；TTL 到期一次 deadline 通知并取消 task、不重开；显式取消通知一次而 owner dispose/卸载静默；task/服务校验；无轮询。
- `packages/async/test/projection.test.js` 新增 1 项：`mcode.async` 暴露客户端可见 wire 视图（`summary:false`），wire 视图 schema 解析与状态一致。

### 3.2 隔离 headless 验证（`verify-step5d.mjs`，8 块）

1. **静态默认 patch + 无轮询**：默认 `cordis.patch.yml` 保持 ptc 核心 active（`autoBackgroundAfterMs: 300000`）、5A 仍为注释可选；新增代码无 `setInterval` / 轮询循环。
2. **5A monitor 自动转后台完成**：慢 tool 2200ms、阈值 150ms；模型收到后台句柄后当前 Turn 在慢工具完成前继续输出；恰好 1 条 `closed` monitor 事件 + 1 条 `mcode-wake` + 1 条 `plugin:mcode/wake` 记录（busy Turn `inject`）；`ptc-store` 后台落盘；原生 `job/registered` + `job/settled` 记录 kind `mcode-monitor` 且 settled `completed`（证明 Web Jobs UI 行数据存在）；`mcode.async` 实时投影与按记录纯折叠一致；fork 消息/请求头/工具历史/投影/store 一致；卸载后 monitor/timers/waiters 与 backgrounds 归零。
3. **5A 冷重放**：以 `--session-id` 冷重放后台完成会话，模型可见历史保留后台句柄与 `mcode-wake` 结果，重放投影与折叠状态完全一致。
4. **5A 取消**：模型中嵌套调用 `mcode_monitor_cancel`，产生一次 `cancelled` 事件/wake，慢嵌套工具协作 abort，后台任务 `run-background-result` `errorCode: aborted`，无 monitor/task 残留。
5. **无 5A 原生 jobs fallback**：只挂 PTC + prefix-freeze；阈值到期返回 `mcode-ptc-background` 句柄并带显式降级提示；当前 Turn 同样在慢工具完成前继续；原生 `tool-jobs` 恰好 1 次通知；无 `mcode.async` 事件；`ptc-store`/fork 一致；卸载零残留。
6. **无 5A 取消**：嵌套 `job_kill` 取消 fallback job，慢嵌套工具 abort，job 结算 `killed`。
7. **`autoBackgroundAfterMs=0` 关闭**：仅 run_code + 最终文本两步，无后台句柄、无 wake；原内联阻塞路径等待慢工具完成后才进入下一步；保留工具 `timeoutMs` 声明。
8. **进程内卸载清理**：后台句柄返回后立即卸载 PTC 插件；原生工具视图恢复（无 `run_code`），活动慢工具 abort，无 wake 通知，monitor 恰好 1 条 `cancelled` 事件，`mcodeMonitors` 与 `backgroundManager`/pool 归零，无 orphan monitor/job。

### 3.3 Web Host/HTTP/投影无浏览器验证（`verify-step5d-web.mjs --no-browser`，4 项）

1. **headless 前置会话**：同一隔离 `DSH_HOME` 中先以 headless 生成后台完成会话（monitor closed 一次、`mcode-wake` 一次、纯折叠状态）。
2. **stock Web boot graph 包含原生 Jobs UI client**：GET `/` 页面引用 `@deepseek-ai/dsh-client-ui-jobs/client.js`；后台 monitor job（kind `mcode-monitor`）由原生 Jobs UI 渲染，无需自定义客户端。
3. **Web Host session wire 投影可见 `mcode.async`**：启动真实 stock dsh Web（5A + PTC 挂载）；通过夹具只读路由 `GET /plugins/verify-ptc-bg/state?sessionId=...` 用 `ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'all' })` 读取 Web Host `sessionProjections` 基线：`projectionKeys` 含 `mcode.async`，投影值与日志纯折叠一致，monitor `closedCount=1`、`wakeCount=1`、`wakeReasons.monitor>=1`，且 `mcodeMonitors`/`mcodeAsync` 服务在 Web Host 存在。
4. **Web Host 挂载 5D + 5A 可逆探针**：Web 启动探针显示 5A `apply`、PTC `apply`（`autoBackgroundAfterMs=600` 测试值、`wallTimeoutEnforced=false`）、`background-monitor-seam-attached hasStartTask=true`、夹具状态路由实际服务投影。证据写入 `docs/evidence/step-5d/verification-host.json`。

### 3.4 未在本轮执行的目视/浏览器检查

- **本轮按要求未运行 Playwright/Chromium 浏览器自动化**（不以浏览器自动化作为验收前置，也未调试 Playwright）。因此未通过截图/人工目视确认真正的 Web 对话 transcript 展开效果、Jobs UI 行视觉排版与两段式停止按钮点击交互；这些路径由代码实现与 Host/HTTP/headless/jobs 事件断言间接覆盖，但**目视验证未做**。
- `verify-step5d-web.mjs` 的浏览器分支保留为可选（`PLAYWRIGHT_MODULE=... node scripts/verify-step5d-web.mjs`），默认 `--no-browser` 作为确定性快速验证；当前 `docs/evidence/step-5d/` 仅有 Host/HTTP 证据 JSON，无新截图。

## 4. 已知边界

- 后台任务的生命周期是进程内结构；进程退出后不恢复已转入后台的 `run_code` 执行（会话日志与投影可重放）。
- 5A 未挂载时降级到原生 `ctx.jobs`，没有 `autoBackgroundMonitorTtlMs`/monitor deadline；超时由原生 job/工具策略与取消路径处理。
- 5A monitor 的 TTL 默认 30 分钟上限 30 分钟（`autoBackgroundMonitorTtlMs` 可显式配置 1..1800000）；到期发送一次 deadline 通知并取消后台 task。
- 启用自动转后台时 `run_code` 工具定义不再声明 dsh `timeoutMs`，改由一次性 deadline 负责墙钟；沙箱计算超时 `timeoutMs` 仍生效。
