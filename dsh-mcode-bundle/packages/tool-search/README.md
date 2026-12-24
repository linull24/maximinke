# dsh-plugin-tool-search (Step 4)

链 A 上游的按需工具检索插件与 `toolView` Seam 实现，按官方 上游 PTC/披露语义对齐。

- `src/view-policy.js`：候选判定——native/内置工具与顶层控制工具（`ask_user_question`、`skill`、`search_tools`、Bunny 直接交互/目标控制等）永远不是候选；候选是显式 on-demand/deferred 或配置型插件工具（maximinke `native*` 插件工具，排除网关）。激活的延迟命中带 runtime-only 标记，供 PTC 在当前 Turn 可调用而不改固定声明。
- `src/threshold.js`：候选集合按 上游 披露预算判定——候选数 > 64 或候选定义估算 tokens 超过 `min(27,500 固定 defer 预算, thresholdPct × contextWindow)`（未知窗口使用固定预算；`deferBudgetTokens: 0` 关闭固定预算只留比例）；混合 CJK/Latin 估算按 ASCII/4 + 非 ASCII 每码点 1 token。
- `src/window.js`：会话级 prefix window——从会话开始或压缩/分支边界冻结内联声明顺序与延迟目录；后续 Turn 复用同一窗口；options/model 指纹变化、内联候选定义/loading 变化、已提交压缩或分支切换重置窗口；窗口期内新增候选不改变声明与冻结目录，激活后仍可作为 runtime-only 工具调用。
- `src/catalog.js`：目录注入渲染器——将窗口冻结的延迟候选渲染为 `<system-reminder><deferred-tool-catalog>`，每条完整给出精确名称、完整描述与完整参数 schema，不截短描述；超出预算时分组标题内联列出全部名称并明确标注超出原因，不再用无信息量的 built-in/unlisted 占位。
- `src/search-index.js`：确定性 BM25 风格词汇检索（只索引候选定义，不含 native 工具），支持 `query` / `regex` / `top_k`。
- `src/activation-state.js`：激活状态纯投影与重放，接受逻辑事件 `tool-search/tool-activation` 与 ignorable 记录 `plugin:tool-search/tool-activation`，投影键 `toolActivations`。
- `index.js` / `src/plugin.js`：Provider 插件。通过 `ctx.provide('toolView', ...)` 提供服务、通过 `ctx.tools.register()` 注册网关工具 `search_tools`、通过 `systemPrompt.section` 注入冻结目录段、在 `tools/post-execute` 落盘激活记录；PTC 消费方在同 Turn 下一模型 step 重建视图并让命中进入 `run_code` allowedNames，同时保持 `run_code` 固定描述/签名不变。搜索结果在预算内保留完整命中定义（name/description/parameters），超出预算时裁剪尾部并给出 `omitted` 与精确查询/缩小 `top_k` 提示。

与 `ptc-quickjs` 协作：`ptc-quickjs` 通过动态 `ctx.inject(['toolView'], ...)` 成为 Consumer，Provider 存在时先过滤再折叠，Provider 缺失/卸载时保持 Step 3 原折叠视图不变。插件不安装第二个 PTC root、不注册 `run_code`、不修改其他工具的 `ctx.tools` 注册。

### dsh 0.4 对齐

- 激活投影 `toolActivations` 注册后持有 `ProjectionHandle`：同步读取用 `handle.stateOf(session)`（带 `snapshotEvents` 回退兼容轻量测试 Session），卸载时 `await handle.dispose()`，避免 0.4 thenable/handle 生命周期泄漏；注册本身在发布 `toolView` 与 `search_tools` 前 await。
- `systemPrompt.section` 的 `assembly` 在 0.4 直接携带 `session` 与 `toolStep`；目录注入与 providerTransform 优先读取 `assembly.session` / `toolStep`，并保留 scope/agent 回退。
- `ctx.tools.getRegistration(name, scope)` 为 0.4 公开的 scope 注册解析入口；本插件仍只通过 `tools.getAll`/`tools.register` 做普通工具与网关操作，不替换其他工具执行。
- 工具概况严格输出：目录条目保留完整描述与完整参数 schema（不截短），超预算分组把全部名称内联列出并明确原因；搜索结果预算只限制完整命中的数量，不截短描述或丢弃参数，单个超大命中返回完整定义并附 `budget_exceeded` 标记。
- 已确认 0.4 `appendPluginRecord` 仍是实验性插件记录写入；文档提示外部插件不要依赖它，本插件保留 `plugin:tool-search/tool-activation` ignorable 载体（冷读不拒绝可忽略记录），并在测试中注入兼容 writer。

验证：轻量单点检查 `node --test packages/tool-search/test/tool-search.test.js`。
