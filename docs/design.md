# maximinke 设计概要

## 三条设计约束

1. Cordis 可逆效应：插件使用 `ctx.effect()` 与 `ctx.on()` 注册副作用并返回 disposer，热卸载按 LIFO 回滚。
2. 协同效应偏序：按 `inject` 声明的依赖决定插件拓扑，避免不可交换顺序。
3. Model-visible means logged：模型可见内容由事件日志确定性重建；投影纯函数化，支持 fork/replay。

## 核心链

- 压缩（`dsh-plugin-compactor`）：事件溯源压缩投影 `mcode.compaction`，预算 C − O − R − S，保留死胡同摘要提示词，只写 ignorable 记录，不遮蔽原日志。
- 前缀冻结（`dsh-plugin-prefix-freeze`）：Turn 首个 pre-step 固化提示词与工具快照，Turn 中途热加载延迟到下一 `turnBoundary`。
- PTC 工具视图（`dsh-plugin-ptc-quickjs`）：QuickJS Wasm 沙箱、JSON Schema→TS 紧凑签名、`run_code`、工具调用回流 dsh 完整管线、`store` 投影落盘与超时自动转后台。
- 工具检索（`dsh-plugin-tool-search`）：`toolView` 三角色 Seam；超阈值时保留 native 普通工具与顶层控制工具（`ask_user_question`/`skill`/`search_tools`），仅延迟插件工具并激活；命中记录为 ignorable，PTC 视图在下一模型 step 重建、同 Turn 可用。

## 可选层

- 异步等待/监控/唤醒（`dsh-plugin-async`）：有界等待图、`ctx.jobs` 监控与事件驱动唤醒；不依赖多 agent 对话能力。
- 自动转后台（集成在 PTC 包）：一次性 deadline 转 5A monitor 或原生 jobs。
- maximinke Web UI（`dsh-plugin-ui`）：外挂 Host+Client；maximinke 面板、集中“需要你决定”面板（最小当前同意）、右栏 Tab、等待台、任务操作、会话行中文标识与工作区项目面板。

## 边界与不含项

- 不改 dsh 核心源码；不依赖已卸载的 dsh-await；不接管原生审批与计划审批（由用户本人操作）。
- 已移除决策政策/偏好/审计界面与多 agent 对话层；最小当前同意只保留对象/动作/后果、仅当前确认、关闭不授权、Always Allow/高自主不豁免。
- 验证与边界详见各步骤文档与包内测试说明。
