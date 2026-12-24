# dsh-plugin-async（可选异步基础层）

为 dsh 提供有界等待、后台监控与事件驱动唤醒的可选层。默认 `cordis.patch.yml` 不启用；缺省或卸载时核心链与 Bunny 核心继续可用。

## 能力

- `wait`：有界等待。kind 支持 `agent-idle`、`inbox`、`job`、`approval`、`question`、`monitor`。
  - 每实例等待图，自等与 A→B→A 环拒绝；默认 5 分钟、1 秒–1 小时；超时正常结果；不消费 inbox；用户 steer 提前结束；卸载立即取消。
- `monitor` / `monitor_cancel`：基于 `ctx.jobs` runner 的监控，逐行事件、TTL 默认 30 分钟/上限 30 分钟、到期一次通知、级联停止、权限/审批路径。
- `wakeRuntime`：事件先写 `plugin:async/wake` → 纯投影 `async` → 忙 steer/inject、闲 followup；系统来源白名单与预算/去重/退避；静默 Turn 元数据。

## 说明

- 不注册原生同名工具；工具使用 native 名称（`wait`、`monitor`、`monitor_cancel`），通过 `deferLoading: true` 进入按需检索。
- 无轮询：全部由事件、回调与一次性 deadline 驱动。
- 与多 agent 对话相关的等待与唤醒路径已随该能力删除，仅保留通用等待/监控/唤醒。
- 安装依赖：`cd dsh-mcode-bundle && npm install --omit=dev --legacy-peer-deps --ignore-scripts`。
