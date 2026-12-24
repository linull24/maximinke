# Step 4 实现与验证说明

本文记录 maximinke Step 4 的落地实现、与设计的对应关系、dsh 0.3 约束下的实现选择、真实 headless 验证结果与已知边界。所有改动都是外挂 Cordis 插件、仓库内独立模块与文档，未修改 dsh 核心源码、其他仓库或用户 `$HOME/.dsh` 配置。

## 范围与模块

新增插件包 `dsh-mcode-bundle/packages/tool-search`（包名 `dsh-plugin-tool-search`）：

- `src/tool-view.js`（纯逻辑）：`toolView` Service Definition 与串行变换链 `McodeToolView`。Provider 按 priority 升序再注册顺序执行，逐个校验输出（数组、合法工具定义、禁止重复名与保留名 `run_code`），提供可逆 `registerProvider()`、订阅变更、幂等 `dispose()`。
- `src/threshold.js`（纯逻辑）：`evaluateToolSearchNeed()`。默认阈值沿用设计：可见工具数 **> 64**（严格大于）或 schema 文本估算 tokens **≥ 上下文窗口的 15%**；`schemaCharsOf` / `estimateSchemaTokens` 使用与 Step 1 一致的确定性 `chars/4` 近似，不依赖外部 tokenizer。
- `src/search-index.js`（纯逻辑）：确定性 BM25 风格词汇索引（名称/描述/参数），支持 `query` 关键词（含中文单字 token）、大小写不敏感 `regex` 与 `top_k`（默认 5、上限 20），同名精确匹配获得 boost；输出 `{ name, description, parameters, score }`。
- `src/activation-state.js`（纯逻辑）：激活状态投影与重放。逻辑事件名 `mcode/tool-activation`，dsh 0.3 持久化载体为 ignorable `plugin:mcode/tool-activation` 记录；投影键 `mcode.toolActivations`，纯同步 `apply`，无关事件返回原状态引用，尊重 `inheritedEventCount`，记录携带完整 post-change `activeTools` 与新增 `added`。
- `src/plugin.js`（纯运行时）：可被单测直接注入 `defineTool` / `appendPluginRecord` 的插件主体；`index.js` 仅做 dsh 公开依赖接线与常量再导出。
- `index.js` / `index.d.ts`：Cordis 插件入口与类型声明。`inject = ['tools', 'sessionProjections']`；通过 `ctx.provide('toolView', service)` 提供 Seam 服务，通过 `ctx.tools.register()` 注册唯一模型工具 `mcode_search_tools`，在 `ctx.effect()` 内注册/释放 Provider、监听、投影与 disposer。
- 依赖：无新增第三方依赖（仅使用 dsh 公开 peer 接口与仓库内模块）。

## 关键实现选择（dsh 0.3 约束）

### 1. 三角色 `toolView` Seam 与 `inject` 顺序

角色划分：

- **Service Definition**：`src/tool-view.js` 的 `McodeToolView`，规定 Provider 注册、串行变换与输出校验；
- **Provider**：`dsh-plugin-tool-search` 注册 `mcode-tool-search` 变换，在 PTC 折叠之前把完整目录过滤为“`mcode_search_tools` + 当前会话已激活工具”；
- **Consumer**：`dsh-plugin-ptc-quickjs` 在 `buildView()` 中先调用 `toolView.resolve(rawDefinitions, context)`，再编译紧凑 TS 签名。

顺序锁定方式：dsh 0.3 的 Cordis `inject` 只支持必需依赖；为了让 Step 3 在未安装 Step 4 时仍可独立运行（满足“Step 4 不得成为 Step 0–3 默认启用前提”），`ptc-quickjs` 没有被改成强依赖 `toolView`，而是保留 `inject = ['tools', 'prefixFreeze']`，在主 effect 内通过动态 `ctx.inject(['toolView'], ...)` 绑定 Consumer 子 fiber。该子 fiber 在 `toolView` 服务提供者（tool-search Provider）就绪后才运行，因此 Provider 始终位于 Consumer 视图变换上游；Provider 缺失或卸载时 Consumer 子 fiber 不运行/被卸载，PTC 回退到 Step 3 的直接 `ctx.tools` 折叠路径。真实 headless 验证故意将 `ptc-quickjs` patch 行放在 `tool-search` 行之前，仍得到相同的 Seam 过滤视图，证明顺序不依赖 patch 行顺序而由 `inject` 绑定锁定。

### 2. 阈值触发与默认视图

Provider 在每次 PTC Turn 视图构建时同步运行：

- 对完整可见目录（`ctx.tools` 根视图的原始定义，不含 `run_code`）计算工具数与 schema 估算 tokens；上下文窗口优先取 `session.requestContext().contextWindow`、`session.requestHeader()` 配置，最后回退 `contextWindowFallback`（默认 128000）。
- **未触发**：原样返回完整目录（步骤 3 行为等价；已静态注册的 `mcode_search_tools` 会作为普通工具随目录透传，但不隐藏任何工具）。
- **触发**：保留 native/非 `mcode_` 普通工具（`read`/`bash`/`grep`/`glob` 等）与 `mcode_search_tools`，再加当前会话事件流重建出的已激活 `mcode_*` 插件工具；其余未激活 `mcode_*` 插件工具不进入 `run_code` allowedNames。PTC 再将控制工具（`ask_user_question`/`skill`/`mcode_search_tools` 等）暴露为顶层直接工具、把普通 native 工具与激活插件工具折叠进 `run_code`。
- 网关工具静态注册在启动时，搜索执行时使用该 Turn 视图构建时缓存的完整目录索引（runtime-only），因此不需要修改 `ctx.tools` 注册表或安装第二个 PTC root，也不注册 `run_code`。

### 3. 检索命中、日志记录与同 Turn 下一模型 step 生效

- `mcode_search_tools` 作为顶层控制工具暴露（与官方 MCode `tool_search` 对齐），校验至少提供 `query` 或 `regex`；正则错误明确报错；结果预算内保留完整命中定义（name/description/parameters），超出 `maxResultChars` 时按排序裁剪尾部并返回 `omitted`/明确提示，不再退化成只有名字的列表；返回 `activatedForNextStep` 与 `activation` 提示“下一 `run_code` 调用/本 Turn 下一模型 step 生效”。
- 命中在工具 `execute` 时按 `callId` 暂存，在 `tools/post-execute` 的 finally 中通过 `appendPluginRecord(session, 'plugin:mcode/tool-activation', payload)` 落盘。payload 携带完整 post-change `activeTools`、新增 `added`、`callId`、`turnKey` 与搜索摘要；只有返回的完整命中进入本批激活，重复命中记 `activation-noop` 探针不重复写日志。
- 沿用 Step 1/3 的 dsh 0.3 冷读约束：不写未知必需事件；生产使用 `plugin:` 命名空间 + ignorable 记录，投影与重建同时接受逻辑 `mcode/tool-activation` 与记录 `plugin:mcode/tool-activation`，冷恢复/卸载重放安全跳过或重建。
- 当前 Turn 内激活刷新：`ptc-quickjs` 的 `session/event` 监听器观察到 `plugin:mcode/tool-activation`（或逻辑事件）立即使当前会话视图失效；下一个模型 step / 下一次 `run_code` 调用重建视图，Provider 从会话事件重建 `activeTools`，激活的 `mcode_*` 工具进入 `run_code` 折叠签名与 allowedNames。普通工具中途热加载仍按 Turn 冻结到下一 Turn；`turn/start` 仍整体刷新。
- 与 Step 2 的 prefix-freeze 协作：System Prompt 呈现、采样控制与普通工具声明在 Turn 内保持稳定；PTC 同时通过公开 `systemPrompt.section` 注入 `mcode:ptc-guidance` 段，使 system prompt 中“直接调用 read/bash”等措辞与实际 PTC 顶层控制工具/内联 native 工具一致。prefix-freeze 快照记录 `toolNames=['run_code', <顶层控制工具>...]`；检索激活只刷新 PTC 折叠视图与工具声明。

### 4. 卸载、热插拔与可逆清理

- `ctx.effect()` 统一拥有：Provider 注册 disposer、`toolView` 服务提供、`ctx.tools.register()` 网关注册、`tools/post-execute` 与 `session/disposed` 监听、`sessionProjections.register()` 句柄释放与最终 disposer。
- disposer 调用 `service.dispose()`、清空每会话目录缓存与待提交阶段、释放投影句柄，探针记录 `remainingProviders=0 / remainingCatalogs=0 / remainingPending=0`。`ptc-quickjs` 的 Consumer 子 fiber 随服务移除自动卸载，清除 `seamRef` 并清空 Turn 视图缓存。
- 热卸载后（进程内）PTC 立即脱离 Seam，下一 Turn 重建为 Step 3 折叠视图：包含全部原工具签名、无 `mcode_search_tools`；仅移除网关工具，其他 `ctx.tools` 注册保持原样。冷卸载同会话重放成功，ignorable 激活记录不阻塞会话加载。

## 验证方式与结果

### 单元测试

`cd dsh-mcode-bundle && npm run test:unit`（36 个测试全部通过；新增 `packages/tool-search/test/tool-search.test.js` 9 项）：

- 阈值：64 工具不触发、65 工具触发 `tool-count`；schema 149 tokens（窗口 15% 以下）不触发，150/151 tokens（窗口 1000、比例 0.15 的边界及以上）触发 `schema-window`。
- 搜索索引：80 工具中精确名称、关键词、正则命中，top_k 边界与非法正则。
- 激活状态：完整 payload、逻辑事件/ignorable 记录重放、投影无关事件返回原引用、`inheritedEventCount` 保留、重复应用一致、畸形事件忽略。
- 三角色 Seam：priority + 注册顺序串行执行、providerIds 传递、输出校验拒绝 `run_code`/重复名、订阅变更、Provider disposer 幂等、`dispose` 清空。
- 插件热插拔与卸载清理：通过注入 `defineTool` / `appendPluginRecord` 的纯运行时验证阈值过滤、`mcode_search_tools` 执行、post-execute 写 `plugin:mcode/tool-activation`、下一 Turn 激活集合合并、卸载后服务/网关/投影/监听/provider 清空且原 80 个工具注册不变、重复 apply 可热插拔；禁用配置不注册工具/服务/投影；低于阈值原样透传；空过滤与非法正则报错。

既有 Step 0–3 单测继续全部通过。

### 真实 dsh headless（隔离 `DSH_HOME` + 确定性夹具模型）

运行 `cd dsh-mcode-bundle && node scripts/verify-dsh.mjs`（Step 0–4 全部 PASS）：

| 场景 | 结果 |
| --- | --- |
| Step 0–3 回归 | shell apply/dispose、compactor 压缩/fork/replay/卸载重放、prefix-freeze 前缀一致/热插拔/清理、Step 3 PTC 读 5 文件对比（14253 vs 45545 approx tokens）、受保护路径审批 fail-closed、store 落盘/replay/冷卸载与进程内卸载恢复原生 JSON Schema、prefix-freeze 协作 全部继续 PASS |
| Step 4 80 工具常量级折叠 | 挂载 80 模拟工具（原始可见目录 >64）后首轮 `run_code` 描述 **1716 字符**，未启用 tool-search 的同工具集基线 **38207 字符**；80 与 160 模拟工具首轮发给模型的 tools 字节完全一致（常量级，与工具数无关） |
| 修复前历史记录：当前 Turn 冻结 + 下一 Turn 生效 | 故意将 `ptc-quickjs` patch 行置于 `tool-search` 之前仍由 `inject` 绑定生效；Turn 1 三步 tools 与 system 首消息逐字节一致；命中 `mcode_fixture_tool_42` 后 Step 2 仍不可调用（`availableInCurrentTurn=false`）；Turn 2 重建签名包含该工具且调用返回 `activated=true`；prefix-freeze 每 Turn 快照 `toolNames=['run_code']`、disposer 清零（2026-12-19 修复后改为顶层控制工具 + 同 Turn 下一模型 step 激活，旧断言脚本未运行） |
| 激活记录与探针 | `plugin:mcode/tool-activation` 在 post-execute 落盘 1 条（`activeTools=['mcode_fixture_tool_42']`, `added=['mcode_fixture_tool_42']`, `recordSeq>0`），作为 ignorable 记录出现在 `session/event`；Provider 视图变换探针记录首 Turn 仅暴露 `mcode_search_tools`，次 Turn 为网关 + 命中工具；tool-search disposer 记录 provider=0/catalog=0/pending=0 |
| 冷卸载恢复 Step 3 视图 | 同会话去掉 tool-search 冷重放成功（ignorable 记录不阻塞）；新请求的 `run_code` 折叠视图恢复 104 个工具签名（含 `mcode_fixture_tool_42`）、不含 `mcode_search_tools`，PTC `seamApplied=false` |
| 进程内热卸载恢复 Step 3 视图 | 夹具在 Turn 1 结束后 dispose tool-search 子 fiber；PTC Consumer 记录 `tool-view-seam-detached`，Turn 2 `run_code` 视图恢复 104 个折叠工具、无搜索网关；命中工具在 Turn 2 可调用；prefix-freeze 与 PTC disposer 清零 |

## 已知边界与后续缺口

- **目录索引仅 runtime 缓存**：`mcode_search_tools` 搜索的是当前 Turn 视图构建时捕获的完整可见目录；目录本身不写入会话日志（工具注册是 registry 状态）。模型可见的命中/激活集合通过 `plugin:mcode/tool-activation` 与工具结果日志化并可重放；若未来需要在无 Turn 视图构建时直接检索，可增加显式目录记录或从 registry 快照重建。
- **检索能力范围**：当前支持 `query`（BM25 风格词汇，精确名称 boost）、`regex`、`top_k`；未实现 MCode 的 `select:<name>` 沿革语法、namespace/MCP server 列举、分页/offset；结果超 `maxResultChars`（默认 16384 字符）时保留排序靠前的完整定义至预算上限，返回 `omitted` 与精确名称/缩小 `top_k` 提示。
- **阈值估算与上下文窗口**：schema tokens 使用 `chars/4` 近似；上下文窗口优先从 session requestContext/header 读取，缺失时使用配置 `contextWindowFallback`（默认 128000），可能不同于实际模型窗口；阈值与工具数可通过配置调整。
- **低于阈值透传**：插件启用且工具数/schema 未达阈值时，Provider 原样透传完整目录（其中包含已注册的 `mcode_search_tools` 网关），不会隐藏工具；如需在低于阈值时完全隐藏网关，可在后续增加配置开关。
- **激活集合增长**：已激活工具列表当前不设上限，会随检索命中的新工具累积进入后续模型 step 的 `run_code` 视图；大规模长期使用可按需增加上限/淘汰策略，并记录到激活事件中保证可重放。
- **Turn 中途热卸载**：进程内卸载 tool-search 会立即清除 PTC 视图缓存并恢复 Step 3 视图；若卸载发生在多步 Turn 中途，当前 Turn 内 `run_code` 签名可能变化（属于显式卸载事件，非搜索命中路径）。搜索命中路径按激活事件主动刷新当前 Turn 视图。
- **Consumer 绑定方式**：为保持 Step 3 单挂可用，`ptc-quickjs` 使用动态 `ctx.inject(['toolView'])` 而非静态必需 `inject`；若未来 dsh/Cordis 支持可选注入，可迁移为可选注入并在上游清单中记录。
- **网关工具调用形态**：PTC 挂载时 `mcode_search_tools` 按官方 MCode `tool_search` 行为作为顶层控制工具暴露，模型直接顶层调用；未挂载 PTC 时 Provider 不改变原生 root 视图，网关同样作为普通工具直接调用（但此时不会过滤其他工具）。
- **旧验证脚本语义**：`scripts/verify-dsh.mjs` 与 `tests/fixtures/verify-llm/index.js` 中 Step 4 相关断言仍描述修复前“当前 Turn 不可调用、下一用户 Turn 才生效”的语义，本次按约束未运行整套验证、也未重写该集成脚本；后续如需恢复 `verify:dsh` 需同步更新这些断言。
