# maximinke 路线与当前状态

## 当前完成情况

| 阶段 | 内容 | 交付物 | 状态 |
| --- | --- | --- | --- |
| 基础工作区 | 外挂插件空壳与挂载示例 | `dsh-plugin-shell` + `cordis.patch.yml` | 已完成 |
| 重复调用守卫 | 连续相同调用第 3 次拒绝 | `dsh-plugin-repeat-guard` | 已完成（默认启用） |
| 压缩 | 事件溯源压缩投影、预算与重放 | `dsh-plugin-compactor` | 已完成 |
| 前缀冻结 | Turn 内提示词/工具快照与热加载屏蔽 | `dsh-plugin-prefix-freeze` | 已完成 |
| PTC 沙箱 | QuickJS Wasm、紧凑签名、`run_code`、工具回流 | `dsh-plugin-ptc-quickjs` | 已完成 |
| 工具检索 | `toolView` Seam 与按需激活 | `dsh-plugin-tool-search` | 已完成 |
| 异步可选层 | 有界等待、后台监控、事件唤醒 | `dsh-plugin-async` | 已完成（默认不挂载） |
| 自动转后台 | 长耗时 `run_code` deadline 转后台任务 | `dsh-plugin-ptc-quickjs` | 已完成（默认启用） |
| 外挂客户端 seam | 验证 `dsh.client` 与槽位加载/卸载 | `dsh-plugin-ui-spike` | 已完成（可选） |
| maximinke Web UI | maximinke 面板、需要你决定、右栏 Tab、等待台与任务操作 | `dsh-plugin-ui` | 已完成（可选 Web 层） |
| goal 独立评审 | turn 结束且彻底 cold 后的独立完成判定 | `dsh-plugin-goal-review` | 已完成（默认不挂载） |

## 原则

- 不改 dsh 核心源码；全部为外挂 Cordis 包。
- 核心主路径（压缩 → 前缀冻结 → PTC → 工具检索）保持可用，不依赖可选层。
- 卸载即回滚（Cordis 可逆效应），日志可重放。
- 已移除多 agent 对话包及其界面/等待/通知/测试/脚本/夹具/文档，以及旧决策政策、偏好、决策日志与旧政策同意卡。
- 最小当前同意保留在 UI 包：非阻塞登记 → 集中“需要你决定”面板 → 结果回到原会话；原生审批与计划审批仍由 dsh 原生卡片处理。

## 文档索引

- `docs/design.md`：核心架构与边界。
- `docs/integration-study.md`：集成取舍与当前边界。
- `docs/step-0-2-implementation.md`、`docs/step-3-implementation.md`、`docs/step-4-implementation.md`、`docs/step-5a-implementation.md`、`docs/step-5d-implementation.md`、`docs/step-7-u0-spike.md`：核心阶段实施记录。
