# Step 3 实现与验证说明

本文记录 maximinke Step 3 的落地实现、与设计的对应关系、dsh 0.3 约束下的实现选择、真实 headless 验证结果与已知边界。所有改动都是外挂 Cordis 插件与仓库内独立模块，未修改 dsh 核心源码或其他仓库。

## 范围与模块

新增插件包 `dsh-mcode-bundle/packages/ptc-quickjs`（包名 `dsh-plugin-mcode-ptc-quickjs`）：

- `src/signature.js`（纯逻辑）：`compileToolSignatures(tools, options)` 与 `jsonSchemaToTs(schema, options)`，把 JSON Schema 编译为紧凑 TypeScript 函数签名与返回类型（支持对象 required/optional、数组、enum/const、oneOf/anyOf/allOf、type 数组、local `$ref` 与循环安全 alias、boolean schema；畸形输入不抛错，降级为 `unknown` / `JsonValue`）。工具按名称字典序输出，保证同一工具集描述字节级稳定。返回类型超过 `maxReturnTypeChars`（插件默认 80）时回退 `Promise<JsonValue>`，保持折叠描述比原始 JSON Schema 更紧凑。
- `src/sandbox.js`（纯逻辑）：基于 `quickjs-emscripten@0.31.0`（MIT）的 QuickJS Wasm 封装。每次运行创建独立 runtime/context，`setMemoryLimit` 限制堆，`setInterruptHandler` 以计算时钟实现超时，工具调用预算与 `store/load` 键值/大小限制在 guest 与宿主两侧校验；宿主异步工具回调通过 QuickJS deferred promise 与 `executePendingJobs()` 驱动；`console.*` / `inspect` 输出有字节上限。`QuickJsSandboxPool` 跟踪活动 run，统计 total/finished/active/disposed，`dispose()` 中止活动运行并阻止后续运行；每次运行结束无论成功、超时、OOM 或取消都在 finally 中释放 context/runtime，teardown 断言异常被捕获并可选上报诊断。
- `src/store-state.js`（纯逻辑）：`reconstructStoreState(events)` 从会话事件流按序重建 key → JSON 文本 map；接受逻辑事件 `mcode/ptc-store` 与 ignorable 记录 `plugin:mcode/ptc-store`；记录携带完整 post-change `entries`（键值全量状态）与去重的 `writes` 元数据。提供 `buildStoreRecordPayload`、`validateStoreWrite`、`validateStoreKey`。
- `index.js`：Cordis 插件。`inject = ['tools', 'mcodePrefixFreeze']`，在单个 `ctx.effect()` 中完成可逆宿主注册、Turn 视图快照、`store` post-execute 持久化与 dispatcher cleanup。
- `index.d.ts`：声明 `SessionEventMap['mcode/ptc-store']` 与 `PluginRecordMap['plugin:mcode/ptc-store']`、插件导出与配置。
- 依赖：`quickjs-emscripten@0.31.0`（MIT，内含 MIT 许可的 QuickJS Wasm 构建，版权归属见根目录 `NOTICE.md`）。工作区安装命令：

```sh
cd dsh-mcode-bundle
npm install --omit=dev --legacy-peer-deps --ignore-scripts
```

（`--legacy-peer-deps` 防止 npm 自动安装 dsh 的 peer 包；dsh 运行时由 dlx 环境提供这些包并解析。）

## 关键实现选择（dsh 0.3 约束）

### 1. `run_code` 保留名与可逆交付

dsh 0.3 的 `RUN_CODE_NAME = 'run_code'` 被保留：`assertToolDefinition()` 拒绝 `ctx.tools.register({ name: 'run_code' })`，`tools.restrict()` 也不接受该名字；0.3 自带 `@deepseek-ai/dsh-tool-registry-ptc` 是通过 `setRoot()` 安装 PTC root 来提供它。外部插件不能修改 dsh 核心，也不能同时安装第二个 root（`setRoot()` 每个 scope 只允许一个）。

本插件使用公开可逆的 `ctx.tools.setHosts()` Seam：安装执行宿主注册表（execution host registry），其 `getAll(scope)` 只返回派生的 `run_code` 定义（description 内嵌当前可见原生工具的紧凑 TS 签名），而 `get(name, scope)` 对非 `run_code` 名字继续解析上游 native root 的原始 `ToolDefinition`。因此：

- 模型可见顶层工具只有 `run_code`（其 JSON Schema 仅含 `code` / `description`，原生工具的 JSON Schema 被隐去并折叠为 TS 签名）；
- 沙箱内子调用可通过 `ctx.tools.execute()` 重新解析并执行原工具；
- 直接模型调用普通工具（未在本次 step 声明）仍被 pipeline 以 `UNKNOWN_TOOL` 拒绝；
- 宿主注册表由 `ctx.tools.setHosts()` 的 disposer 移除，**不改动 `ctx.tools` 原注册表**，卸载后模型立即看到完整的原生 JSON Schema 工具列表；
- 与 dsh 自带 PTC root 不可同时启用（二者共享执行宿主/根注册表语义，最多选择一个）。

### 2. 视图折叠与 prefix-freeze 的 Turn 冻结顺序

dsh 0.3 的请求工具来自 `PromptAssembly.tools`，由 `ToolStep.capture(ctx.tools, agent)`（在 `agent/pre-step` 之前）捕获；因此折叠发生在请求装配阶段，早于 prefix-freeze 的 `system-prompt/assemble` 呈现快照与 `agent/pre-step` 快照。

插件按 `turnBoundaryOf(session).openTurnStartSeq`（回退最后 `turn/start`）缓存每个会话的派生视图：同一 Turn 内 `getAll()` / `get('run_code')` 返回同一对象，因此请求 tools 与 system 消息在 Turn 内逐字节一致；`session/event` 观察到 `turn/start` 或 turnKey 变化时清除缓存并在下个 Turn 重新编译签名。Turn 中途热插拔的原生工具不会进入本 Turn 的 `run_code` 签名，下一 Turn 才进入。

与 Step 2 的配合：`mcodePrefixFreeze` 仍然冻结 System Prompt 呈现与采样控制，并在其快照中记录模型可见工具（此时只有 `run_code`）。dsh 0.3 的保留名使 prefix-freeze 调用 `agent.ctx.tools.restrict({ allow: ['run_code'] })` 被拒绝（prefix-freeze 已捕获并记录 `restrictError`）；由于插件自身的 Turn 缓存已使模型可见工具视图冻结，热加载屏蔽语义并未丢失。真实验证同时覆盖了 prefix-freeze + PTC 的普通 Turn 与中途热加载 Turn。

### 3. 工具管道回流

`run_code` 的 `execute` 中，guest `tools.<name>(args)` 由宿主 `callTool` 桥接：校验工具名属于本 Turn 冻结视图的允许集合、校验 args 为 lossless JSON object，构造 `ToolCallBlock` 调用：

```js
ctx.tools.execute({
  calls: [{ type: 'tool-call', id, name, arguments: argsJson }],
  signal: exec.signal,
  agent: exec.agent,
})
```

这会经过 dsh 完整工具管道：`tools/pre-execute` waterfall → 审批（若 `tools/pre-execute` 返回 ask 则 `ctx.approval.request`，tool-fs 的沙箱升级在工具体内调用 `ctx.approval`）→ 单调守卫 `tools.checkGuards`（含 tool-fs/fs-sandbox 文件守卫）→ `tools/execute` wrapper → 工具 body → `tools/post-execute` → `tools/result` 观察者。桥接不会直接调用底层 fs/approval；成功返回 canonical JSON `value`，失败返回 guest promise rejection（含错误文本）供程序捕获。

### 4. 跨步状态持久化

`run_code` 执行前用 `reconstructStoreState(session.snapshotEvents())` 重建 store；`storeValue` 更新内存 map 并记录本次写入。`tools/post-execute` 监听器在工具结果阶段（调用 `next()` 前后由 try/finally 保证）把本次完成的 store 写入通过 `appendPluginRecord(session, 'plugin:mcode/ptc-store', payload)` 写为 ignorable 插件记录；payload 携带完整 post-change `entries` 全量 map 与去重 `writes`。下一次 `run_code`（包括冷恢复 / replay / fork）从事件流按序重建 store，`load(key)` 读取持久值。

dsh 0.3 的持久化冷读会拒绝未知必需事件，外部插件也不能通过公开 `Session.append` 设置 `ignorable`；沿用 Step 1 compactor 的 `plugin:` 命名空间 + `ignorable: true` 记录载体后，冷恢复/卸载重放都能安全跳过该记录而不报错。逻辑事件名 `mcode/ptc-store` 仍在 `SessionEventMap` 声明并由重建逻辑接受，供测试/内存种子使用。

### 5. 卸载与 instance 释放

插件 disposer 调用 `pool.dispose()`，中止所有活动 run 的 AbortController，清空视图 Map、staged 写入、自有条目与上游 source 引用；每个 run 的 finally 已释放 QuickJS context/runtime。真实验证中 disposer 探针记录 `poolAfter.disposed=true`、`remainingActiveRuns=0`、`remainingViews=0`、`remainingStaged=0`、`poolAfter.finishedRuns=1`。

## 验证方式与结果

### 单元测试

`node --test packages/ptc-quickjs/test/*.test.js`（19 个测试全部通过）：

- `test/signature.test.js`：对象必选/可选参数、多行紧凑签名、描述注释、enum/const/union/array/open object/boolean schema、`$ref` 循环安全 alias、畸形 schema 降级、字典序确定性与字节一致、紧凑性对比、返回类型阈值回退。
- `test/sandbox.test.js`：异步程序与 console/inspect、`tools` 回调与 rejection、`store/load` 同次/跨值读取与大小限制、输出截断、无限循环计算超时、内存上限 OOM、工具调用预算拒绝后程序继续、取消等待中的 host 调用、pool 卸载中止与 runtime dispose 调用计数、超时后 dispose 诊断不抛错。
- `test/store-state.test.js`：逻辑/记录事件重建、完整 entries 覆盖、顺序 writes 合并、畸形事件忽略、payload 构造与去重、key/value 校验。

既有 Step 0–2 单测继续通过。

### 真实 dsh headless（隔离 `DSH_HOME` + 确定性夹具模型）

运行 `node dsh-mcode-bundle/scripts/verify-dsh.mjs`（Step 0–3 全部 PASS）：

| 场景 | 结果 |
| --- | --- |
| Step 0–2 回归 | shell apply/dispose、compactor 压缩/fork/replay/卸载重放、prefix-freeze 前缀一致/热插拔/清理 全部继续 PASS |
| Step 3 PTC 读 5 文件 | 模型仅 1 次 `run_code` 调用、共 2 个主请求，近似请求 token 14253；原生顺序 5 次 `read`、共 6 个主请求，近似 token 45545；程序返回 `perFile=[1,2,3,4,5]`、`totalLines=15`；模型可见顶层工具仅 `run_code`，description 含 `read`/`write`/`bash` 等 TS 签名且比原始 schema JSON 更短 |
| 管道回流 | 5 次嵌套 `read` 全部经 `tools/pre-execute`、`tools/post-execute`、`tools/result` 各 5 次命中，并由 `nested-dispatch`/`nested-result` 记录 |
| prefix-freeze 协作 | Turn 1 Step 1/2 的 tools 与 system 消息逐字节一致；freeze 快照 toolCount=1（`run_code`）；disposer 清零 |
| 保护路径审批 | `run_code` 内 `write` 请求 `sandbox_permissions=danger-full-access`，触发 dsh `approval/asked` + `approval/decided`（headless 无误答器 fail-closed，outcome 为拒绝/不可用）；受保护目标文件不存在；嵌套 write 走完 pre/post/result 管道 |
| store 落盘与 replay | 第一次运行 `store('counter', 41)`：`tools/post-execute` 写入 1 条 ignorable 记录 `plugin:mcode/ptc-store`（`ignorable=true`，keys=[counter]）；同会话续跑 `load('counter')` 得到 41、next 42 |
| 卸载恢复（冷启动） | 去掉 ptc 插件条目后同会话冷重放加载成功（ignorable 记录不阻塞），模型请求恢复 23 个原生 JSON Schema 工具、无 `run_code` |
| 进程内即时卸载 | 夹具在首个 `run_code` 的 `tools/post-execute` 卸载插件；下一步模型请求立即恢复 23 个原生 JSON Schema 工具、无 `run_code`；ptc disposer 记录 pool 已 disposed、活动实例 0、视图 0 |
| 冻结协作（中途热加载） | Turn 1 三步 `run_code` 签名/工具/系统消息逐字节一致且不含 `mcode_hot_tool`；Turn 2 重建签名包含 `mcode_hot_tool`；ptc 与 prefix-freeze 各 2 个 Turn 快照且 dispose 清理 |

## 已知边界与后续缺口

- **嵌套子调用不透传模型历史事件**：沙箱内子调用不写 `tool/call` / `tool/result` 到模型消息事件（避免没有对应 assistant tool-call 的孤立结果破坏消息对偶/重放），外层 `run_code` 结果是模型唯一可见结果；dsh 的 `tools/result` 观察者、审批审计事件仍会收到，且探针可用于观测。需要嵌套可回放 dispatch 记录时可在后续使用专用 `tool/ptc-dispatch` 风格事件。
- **保留名集成约束**：`run_code` 由 dsh 0.3 保留，本插件通过 `ctx.tools.setHosts()` 而非 `ctx.tools.register()` 提供；与 dsh 自带 `dsh-tool-registry-ptc` 不能同时作为模型工具 root 挂载。若未来 dsh 为外部插件开放 program entry/可逆 root 扩展点，可迁移到更直接的注册方式。
- **prefix-freeze 的 restrict 报错**：dsh 0.3 不允许 `tools.restrict()` 命名 `run_code`，prefix-freeze 会记录 `restrictError`；本插件用 Turn 稳定的宿主视图覆盖模型可见工具冻结语义，prefix-freeze 继续负责 System Prompt 呈现与采样控制冻结。
- **store 状态范围**：每次 `run_code` 都是新的 QuickJS runtime/context；跨步变量仅通过 `store/load` 持久值重建，内存 Wasm heap/函数不保留。store 无删除 API，记录携带完整 `entries` 全量 map（数据量随键数增长），值上限按字符数近似字节限制；若进程在 `tools/post-execute` 提交前崩溃，未提交的 store 写入与未提交的 tool result 一样丢失。
- **超时边界**：`timeoutMs` 是 guest 计算预算（由 QuickJS interrupt handler 在同步执行与 job pump 中检查），host 工具/审批等待不计入该计算时钟；外层 dsh `tool-call-timeout-policy` 通过协作 `exec.signal` 取消可中止等待。QuickJS 0.31 强制中断后 teardown 偶发构造期断言，沙箱捕获并上报诊断，不丢弃已产生结果。
- **输出与媒体**：外层 `run_code` 输出为文本（日志 + JSON 返回值），超长按 `maxOutputBytes` 截断；子工具结果中的图片/附件不会像 dsh 原生 PTC 那样附加到外层结果，仅返回 canonical JSON 值供程序处理。
- **大规模工具集**：Step 3 折叠把全部可见工具的紧凑签名放入 `run_code` description；工具数量极大时仍会线性增长，留给 Step 4 `dsh-plugin-mcode-tool-search` 做按需检索与常量级视图。
