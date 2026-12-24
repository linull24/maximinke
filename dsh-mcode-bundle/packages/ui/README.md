# dsh-plugin-ui（maximinke dsh Web UI）

maximinke 在 dsh Web 中的完整交互界面：独立的 **maximinke** 面板、集中式 **“需要你决定”** 面板、右栏 Tab、中文会话行标识与悬停说明，以及每个工作区默认内置并置顶的 Bunny 会话。包分为 Host half（`.` → `host.js`）与浏览器 half（`./client` → `client.js`），基于外部 `dsh.client` + 手写 lazy CJS bundle seam 实现；不改 dsh 核心源码。

## 界面能力

- **maximinke 面板**（`sidebar.panellist` + `main`）：
  - **工作区与内置 Bunny**：列出每个已注册工作区及其内置 Bunny 状态（已置顶/待置顶/已停用等），可打开/创建、停用/重新启用、打开项目设置。
  - **等你处理**：需要你确认、回答或介入的任务（`waiting_approval`、`waiting_answer`、子智能体回报 `blocked` 的受阻任务，状态标签“受阻”）与任务提问。
  - **进行中**：已拉起子会话、正在工作的任务单独列出，提供“查看任务”和“打开任务会话”，可直接进入子会话实时过程；不再混在“等待中”里。
  - **等待中**：排队、核对与等待记录，不进入“等你处理”。
  - **事项**：标题、状态、工作区/空间、任务数、简报入口。
  - **任务**：全部任务及状态，可查看详情或打开任务会话。
  - **交付物**：最近的交付物与证据，可预览或打开来源会话。
  - 普通中文文案；直接呈现用户状态与操作，不解释面板自身结构；不显示内部代号、原始 ID、字母编码或中点分隔符；对齐原生 dsh Web 视觉与 640px 窄屏/键盘/ARIA。
- **官方控件复用**：按钮使用 `Button`，状态/计数/行徽标使用 `Tag`，悬停说明使用 `Tooltip`，确认选择使用 `Checkbox`，任务回复使用 `InlineEditor`，面板与图标使用官方图标组件；布局与颜色使用 `--dsw-*` token，仅官方没有的表格/卡片容器保留最小布局样式。
- **“需要你决定”面板**（`sidebar.panellist` 动态计数 + `main`）：
  - 最小当前同意 mailbox 的非阻塞登记（模型工具 `bunny_consent`）→ SSE 推送 → 集中表格展示“来源会话 / 操作 / 对象 / 后果 / 你的选择”。
  - 每项可单条提交或全部提交；使用官方复选框选择“确认本次操作”或“拒绝（不授权）”；“关闭（不授权）”直接关闭该项。
  - 只有明确“确认本次操作”才授权当前这一项；拒绝、关闭、未选择/未回答都不授权；不提供“始终允许”；输入中的 `always_allow` / `high_autonomy` 仅忽略，不豁免。
  - 回答通过 Host 以当前用户消息送回原会话（优先 steer，空闲则 followup）；若原会话不在线会尝试恢复；无法送达时面板显示未送达数量。
  - 不消费旧审计投影，不含决策日志、偏好面板或政策设置；原生工具审批与计划审批仍由 dsh 原生卡片处理。
- **右栏 Tab**（`sidebarRightTabs` + `sidebar.right.pane.tab`/`.title`）：
  - **事项简报**：简报文本、状态、工作区/空间、关联任务（详情/任务会话）、跨项目关联。
  - **任务详情**：状态、所属事项/工作区/空间、任务说明、最近报告、任务提问、关联交付物、打开任务会话、右侧聊天、补充说明（回复任务）与停止任务。
  - **交付物**：交付物优先、证据分区、分页、刷新、预览与来源会话。
  - **等待台**：进行中任务、正在等待的任务、等待分组、后台任务与最近结果；进行中任务提供“打开任务会话”以观察子智能体实时过程，后台任务流式输出与停止仍走原生列表。
- **会话行与摘要**：
  - 普通 Bunny 记录行：中文 SVG 图标 + “进行中 n / 等你处理 n / 等待中 n”文字徽标与中文悬停统计（无单字母码）。
  - 工作区内置 Bunny 行：特殊 Bunny 标识、 “已置顶/待置顶/已停用” 中文标签与中文悬停说明（项目约定、关联事项、置顶语义）。
  - Turn Tail 摘要：进行中 / 等你处理 / 等待中 / 任务 / 交付物，可展开查看进行中任务并直接打开子任务会话，或跳转 maximinke 面板、等待台与交付物。
  - 任务会话头部上下文标签：以独立字段显示任务标题、所属事项与状态（不使用中点分隔符）。
- **命令与工作区菜单**：
  - `/bunny` 打开 maximinke 面板；`/space`、`/library`、`/tasks` 为中文弹窗选择器。
  - Workspace 右键 / 省略号菜单：打开内置 Bunny、停用内置 Bunny（或重新启用）、项目设置。

## 每个工作区内置 Bunny

- 每个已注册工作区默认启用；Host 在启动/同步时自动创建关联该工作区的 Bunny preset 会话，重命名为 `内置 Bunny：<工作区标题>`，并调用原生 `workspaceRegistry.pinSession` 保持置顶。
- **空白会话可见性**：dsh session v4 校验要求 `turn` 序列连续且唯一。内置 Bunny 会话创建后保持原生空白状态，首次用户消息由核心从 turn 1 正常开启；Host 不再通过 `session.append` 合成 `turn/start`/`turn/end` 占位回合，因为外部占位回合会被核心的首次真实 turn 1 撞号，导致该会话历史加载报 `turn/start does not open the expected turn`。
- **取消置顶恢复**：同步时若会话未被停用、未归档但已不在 pinned 集合，会重新调用 `pinSession` 恢复；用户手动 Unpin 不再长期生效。需要退出时使用工作区菜单或面板的“停用内置 Bunny”：仅解除插件管理的置顶并保留会话与数据；再次启用/打开会重新接入并置顶。
- **项目设置**：仅接受 `rules`（项目约定）及跨项目事项关联；不提供审批、授权或置顶策略设置。
- **卸载**：仅移除插件管理的原生 Pin，保留项目 JSON 数据、普通会话与会话记录。

## Host / Client 接口

- Host（`host.js`）：
  - 纯投影 `ui`；人类命令 `/space`、`/library`、`/tasks`；同源路由 `GET /plugins/dsh-plugin-ui/info`、`GET /api/dsh-ui/library`、`GET /api/dsh-ui/overview`、`GET /api/dsh-ui/runtime`、`GET /api/dsh-ui/runtime-stream`、`POST /api/dsh-ui/task-reply`、`POST /api/dsh-ui/task-stop`、项目路由 `/api/dsh-ui/projects`、`/projects/sync`、`/projects/action`。
  - 最小同意：`GET /api/dsh-ui/decisions`、`GET /api/dsh-ui/decisions/stream`（SSE）、`POST /api/dsh-ui/decisions/answer`；模型工具 `bunny_consent`（登记后立即返回，不阻塞；任务子会话拒绝调用，应由根会话登记）。
  - 集中提问：Host 以 `prepend` 接管 `user-questions/request` 的普通提问（原生 `ask_user_question` 与 `bunny_ask_user`），写入同一份代办列表并停止向原生弹窗转发；面板提交结构化答案直接回传等待中的工具调用，关闭按跳过处理且不授权。原生审批与计划审阅意图仍交给 dsh。
  - 项目编排：`createHostProjectAdapter` 使用公开 `workspaceRegistry`、`sessionController`、`sessionQuery.getListMetadata`、`session.append`、`sessions.flush`。
- Client（`client.js`）：手写 lazy CJS bundle，`apply` 返回 LIFO disposer 撤回所有槽位/Tab/命令/样式/订阅/SSE。
- 纯模块导出：`./consent`（mailbox 与回答渲染）、`./questions`（集中提问 mailbox 与答案结算）、`./waits`（等待标签与读模型）、`./projection`、`./library`。

## 无轮询

产品代码中无 `setInterval` 与 `setTimeout`；等待/决定/运行时状态来自事件订阅、SSE（EventSource）与显式用户刷新，不轮询状态。

## 挂载

参考包内 `cordis.patch.yml`：包含 `preset-bunny`（`@deepseek-ai/dsh-agent-preset`）与 `ui` 行。`preset-bunny` 挂载官方 native 工具（`tool-bash`、`tool-pwsh`、`tool-fs`、`tool-fs-search`、`tool-jobs`、`tool-schedule`、`tool-skill`、`tool-goal`、`tool-ask-user`、`tool-todo`、`tool-web`、`tool-document` 等）以便 bunny 会话的 bash/文件/搜索调用完全走 dsh 官方权限、沙箱与 `tools/pre-execute` 管线；不挂载 `@deepseek-ai/dsh-tool-registry-ptc`（maximinke PTC 以 `ctx.tools.setHosts` 提供唯一宿主视图）。同时通过 `bash-sandbox` 配置将 bash 默认前台超时设为 300000ms，超时后由 dsh jobs 转后台任务并由事件驱动 `job_output`/`wait`/`monitor`（默认 TTL 1800000ms）跟进。默认仓库 `dsh-mcode-bundle/cordis.patch.yml` 中 UI 行保持注释；核心链与 Bunny 核心不依赖它。配置字段：`enabled`（默认 true）、`probeFile`、`projectStateFile`（空则 `$DSH_HOME/ui/project-bunny.json`）、`libraryDefaultLimit`（50）、`libraryMaxLimit`（200）。

## 已知边界

- 新建且尚未发送首条消息的内置 Bunny 会话在原生列表里按 dsh 自身的空白会话规则处理；Host 不伪造回合事件，避免破坏 session v4 的唯一递增 turn 序列。
- 模型工具 `bunny_consent` 由本 UI 包注册；未挂载 UI 包时不提供该登记入口。原生工具审批与计划审阅仍由 dsh 原生机制负责；普通用户提问由本 UI 包接管进代办面板，原生弹窗不再重复显示。
- 决定列表保存在进程内存（globalThis，热重载保留）；进程重启后未回答请求会丢弃，不会被当作授权。
- 本轮重构按要求未运行单元测试、verify 脚本或浏览器自动化；详见仓库提交记录与包内测试。
