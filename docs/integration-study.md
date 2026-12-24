# 集成取舍与当前边界

## 结论

- 采用**纯外挂路线**：外部包通过 `dsh.client` + `./client` 手写 lazy CJS bundle、原生 `ctx.slots` 槽位、`ctx.workspaces`/`workspaceRegistry`/`sessionController`/`sessionQuery` 公开 API 与同源 loopback 路由接入 dsh Web，不改 dsh 核心源码。
- 核心主路径保持精简：压缩 → 前缀冻结 → PTC → 工具检索；异步与 UI 为可选层，不得成为硬前置。
- 已删除多 agent 对话层（包、面板、徽标、等待与通知消费、测试、脚本、夹具、文档）。
- 已移除决策政策界面与审计投影消费；最小当前同意改在 UI 包内以集中“需要你决定”面板实现。

## 仍需注意的边界

- 原生工具审批与计划审批始终由用户操作；插件不代答。
- 集中决定列表在进程内存中保存，重启后未回答请求丢弃（不授权）。
- 最小同意登记工具由 UI 包注册，未挂载 UI 时不提供。
- 本仓库按公开版裁剪，不包含 ICSM 与 Bunny 核心包；UI 中依赖 Bunny 服务的能力（内置 Bunny 会话、Bunny 工具与投影）在仅挂载公开包时按可选降级处理。
