# dsh-plugin-ptc-quickjs

Step 3：程序化工具调用（PTC）外挂插件。把模型可见的普通 native 工具 JSON Schema 折叠为紧凑 TypeScript 签名并注入 `run_code` 条目，同时按官方 上游 行为把可见控制工具保留为顶层直接调用入口，在 QuickJS Wasm 沙箱中运行程序；沙箱中的工具调用回流 dsh 完整工具管道，`store/load` 变量在 tools/post-execute 阶段落盘为会话状态记录。

## 行为

- **可逆注册 `run_code` + 顶层控制工具**：dsh 0.3 把 `run_code` 视为保留名，`ctx.tools.register()` 与 `tools.restrict()` 都会拒绝它。本插件通过公开可逆的 `ctx.tools.setHosts()` 安装执行宿主注册表，向模型暴露派生的 `run_code` 与可见顶层控制工具（`ask_user_question`、`skill`、`search_tools`、`bunny_ask_user`/`bunny_consent`/`bunny_send_to_user`、goal/request_feature_enable 等，按官方 上游 控制工具角色），普通 native 工具内联进 `run_code`；卸载 disposer 移除宿主注册表后，原 `ctx.tools` 注册表与原生 JSON Schema 工具列表立即恢复。
- **工具视图折叠与 native 保留**：在请求装配阶段（`ToolStep.capture` / `systemPrompt.assemble` 之前）读取上游 native root 的可见工具，经 `src/view-policy.js` 分区：控制工具留顶层，native/非 `native` 普通工具始终保留并调用 `src/signature.js` 编译为紧凑 TypeScript 函数签名注入 `run_code` description；仅未激活的 `native*` 插件工具可被检索层延迟。原 `ctx.tools` 注册表不被修改。
- **入口提示与系统提示对齐**：`src/description.js` 只对实际列出的子工具生成 `run_code` 描述与提示（缺失的 native 工具不宣称可用），并说明未列出工具不可假设可用；`bash` 提示写明官方 bash 参数、stdout/stderr、`[exit code: N]`/`[sandbox: ...]`/`[timed out ...]` 可读标记、前台 300000ms 超时转后台任务及 `job_output`/`wait`/`monitor`（默认 TTL 1800000ms）事件跟进。apply 时通过公开 `systemPrompt.section` 注册 `ptc-guidance` 段，按当前宿主视图实际暴露的子工具/控制工具动态生成可用工具说明，不再无条件宣称 read/bash 等缺失工具可用，并禁止用 `node:fs`/`node:child_process`/`cua_run_code` 等通道绕过 dsh 的 permission/sandbox/pre-execute 拒绝。
- **Turn 视图与固定声明**：派生视图按 turn 边界缓存，`session/event` 观察到 `plugin:tool-search/tool-activation`（或逻辑 `tool-search/tool-activation`）时使当前会话视图失效，在下一个模型 step 重建 allowedNames 让检索命中可在 `run_code` 内调用；被激活的延迟工具带 runtime-only 标记，不进入 `run_code` 的固定描述/TS 签名声明，保持 上游 窗口内固定声明语义。`prefixFreeze` 改为会话/分段级前缀冻结，并用过滤保留名后的官方 `tools.restrict` 真正生效。
- **沙箱**：`src/sandbox.js` 基于 `quickjs-emscripten@0.31.0` 的 QuickJS Wasm，每个 `run_code` 调用创建独立 runtime/context，设置 `setMemoryLimit` 与 `setInterruptHandler` 计算超时；提供 `tools.<name>(args)`（异步宿主桥）、`store(key, value, desc?)` / `load(key)`（同步 JSON 键值）、`console.*` / `inspect(...)`（输出受字节上限截断）。`QuickJsSandboxPool` 跟踪活动实例，disposer 调用 `pool.dispose()` 中止活动运行并释放。
- **管道回流**：沙箱中每次工具调用由宿主桥接转换为 `ctx.tools.execute({ calls, signal, agent })`，重新进入 dsh 完整工具管道：`tools/pre-execute` → 守卫（tool-fs / fs 沙箱 / 升级审批在工具体内）→ `ctx.approval` → `tools/execute` → `tools/post-execute` → `tools/result`。桥接只把成功结果的 canonical JSON value 返回给 guest；错误或审批拒绝以 guest Promise rejection 返回，由程序 try/catch。不会绕过守卫或审批直调底层。
- **跨步状态**：`tools/post-execute` 监听器把本次 `run_code` 的 `store` 写入以完整 post-change `entries`（key → JSON 文本）写入 ignorable `plugin:ptc-quickjs/ptc-store` 会话记录（`appendPluginRecord`）。下一次 `run_code`（含冷恢复 / replay）从会话事件流按序重建 store；重建同时接受逻辑事件名 `ptc-quickjs/ptc-store`。因为 dsh 0.3 冷读拒绝未知必需事件，生产载体采用 `plugin:` 命名空间的 ignorable 记录，与 Step 1 compactor 同一模式。
- **自动转后台（Step 5D）**：`src/background.js` 的 `PtcBackgroundManager` 为每个 `run_code` 创建一次性墙钟 deadline（`autoBackgroundAfterMs` 默认 `300000` ms；`0` 关闭并保留原内联阻塞）。到期仍未返回时立即把仍在运行的沙箱执行转后台并返回句柄（含 monitor/job id、`wait kind "monitor"`/`job_output` 查询、`monitor_cancel`/`job_kill` 取消、单次投递与 Web Jobs UI/`async` 投影说明），当前 Turn 可继续。优先复用可选 Step 5A `monitorRuntime.startTask`（`ctx.jobs` kind `monitor`；`autoBackgroundMonitorTtlMs` 默认 `0`=沿用 5A 默认/上限 30 分钟 TTL），完成/失败/超时(TTL deadline)/取消经一次性事件 + `wakeRuntime` 投递回发起会话并落盘 `plugin:ptc-quickjs/ptc-store`；未挂载 5A 时核心链正常并显式降级到原生 `ctx.jobs`（kind `ptc-background`，`tool-jobs` 单次通知 + Jobs UI，句柄标注降级且不写 `async`）；无任何载体则保持内联并记探针。实现零轮询（仅一次性 deadline 与 dispose guard）、`session/disposed`/显式取消/卸载清理并中止嵌套工具；重放/fork 一致。
- **可逆卸载**：所有监听器、host registry 与 cleanup disposer 属于同一个 `ctx.effect()`；卸载时清空视图缓存、staged 写入与 QuickJS pool，随后移除 host registry；同时取消并清理所有后台运行、一次性计时器与 fallback job 记录。

## 配置

```yaml
- insert:
    - id: prefix-freeze
      name: dsh-plugin-prefix-freeze
      config:
        enabled: true
    - id: ptc-quickjs
      name: dsh-plugin-ptc-quickjs
      config:
        enabled: true
        probeFile: ''
        timeoutMs: 5000
        memoryLimitBytes: 33554432
        maxToolCalls: 100
        maxStoreKeyLength: 128
        maxStoreBytes: 65536
        maxOutputBytes: 65536
        maxProgramChars: 65536
        maxReturnTypeChars: 80
        autoBackgroundAfterMs: 300000   # 0 关闭自动转后台，保留原内联阻塞路径
        autoBackgroundMonitorTtlMs: 0   # 0 沿用 5A monitor 默认 30 分钟 TTL；显式范围 1..1800000
```

- `inject = ['tools', 'prefixFreeze']`：依赖已有工具服务与 Step 2 Service。
- `probeFile` 仅用于隔离验证（apply / view-snapshot / nested-dispatch / nested-result / run-result / store-persisted / 以及 Step 5D 的 background-monitor-seam-attached / auto-background-started / run-backgrounded / run-background-result / store-persisted-background / dispose 等 JSONL 记录），生产保持为空。
- `maxReturnTypeChars`：输出 schema 编译后的返回类型超过阈值时，生成名为 `R_<tool>_Result` 的完整结果别名并以 `Promise<R_<tool>_Result>` 引用；不会退化为 `JsonValue`。工具参数/输出 schema 无法解析时输出带原因和原始 JSON Schema 文本的 `SchemaDiagnostic`，不以 `unknown` 带过。

## 依赖与安装

### dsh 0.4 对齐

- 宿主视图仍通过公开可逆的 `ctx.tools.setHosts()` 安装；0.4 的 `setHosts` 会把各 scope 当前 root 的 entries 以 `include()` 交给宿主注册表，因此本插件不读取 `ctx.tools`（0.4 禁止 host registry 回读 `ctx.tools`，会报 `INVALID_TOOL_COMPOSITION`）。`ctx.tools.getRegistration(name, scope)` 是 0.4 新公开的 scope 注册解析入口；本插件通过 `include()` 注入的 source 已解析 scope 注册与 inclusion，无需再读 `ctx.tools`。
- `ToolStep` 在 0.4 用严格对象身份匹配声明：本插件按 Turn 缓存 `run_code` 派生 entry，并在 `step/end` 后的下一次装配重建，使 `ToolStep.capture()` 捕获的 entry 与模型调用时解析的 entry 一致。嵌套程序调用经 `ctx.tools.execute()` 进入完整管线，不携带 `toolStep`（子工具是折叠绑定而非顶层声明）；0.4 官方 PTC root 自带 `ToolExecutionPipeline` 与 `parent`/远端 host target，本插件保留 `ctx.tools.execute()` 路径，不转发 `parent` 或远端 host target。
- `AssembleContext` 新增 `session` 与 `toolStep`；`ptc-guidance` 优先读取 `toolStep.agent` 的 Turn 视图，与实际模型步一致。
- 工具参数/输出工具概况严格高信息量：对象成员保留 requiredness、嵌套结构、描述与约束；enum/const 输出字面量联合；本地 `$ref` 输出命名别名；无法解析的 schema 输出带原因和原始 JSON Schema 文本的 `SchemaDiagnostic`（不再退化为 `unknown`）；超长输出类型生成完整 `Promise<R_<tool>_Result>` 别名（不再退化为 `JsonValue`）。
- `ToolFailure` 的结构化错误码位于 `error.info.code`；嵌套失败探针读取该字段并兼容旧 result double 的扁平字段。

依赖 `quickjs-emscripten@0.31.0`（MIT，内含 MIT 许可的 QuickJS Wasm 构建）。在工作区安装：

```sh
cd dsh-mcode-bundle
npm install --omit=dev --legacy-peer-deps --ignore-scripts
```

`--legacy-peer-deps` 避免 npm 自动拉取 dsh 的 peer 包（它们由 dsh 运行时提供并解析）。依赖与上游归属见仓库根目录 `NOTICE.md`。

## 验证

```sh
node --test packages/ptc-quickjs/test/*.test.js
node scripts/verify-dsh.mjs
node scripts/verify-step5d.mjs        # Step 5D 隔离 headless（8 项）
node scripts/verify-step5d-web.mjs --no-browser   # Web Host/HTTP/投影（4 项，无需浏览器）
```

真实 headless 验证场景（隔离 `$DSH_HOME` + 夹具模型）覆盖：

1. 单次 `run_code` 同时读 5 个文件并统计行数，对比原生逐个调用（调用次数、近似请求 token）；
2. `run_code` 中写受保护路径：`write` 的 `sandbox_permissions` 升级触发 `ctx.approval`，记录 `approval/asked` + `approval/decided`，headless 无误答器时 fail-closed 拒绝且目标文件不存在；
3. 卸载插件后会话冷重放恢复原生 JSON Schema 工具列表；进程内卸载后下一步立即恢复；
4. `store/load` 在 `tools/post-execute` 落盘为 `plugin:ptc-quickjs/ptc-store`，续跑/replay 重建读取 41 → 42；
5. 与 prefix-freeze 组合下 Turn 内视图字节级一致、普通工具热加载到下一 Turn 才进入签名（检索激活记录例外：下一模型 step 即刷新）；

Step 5D 验证（`verify-step5d.mjs` + `verify-step5d-web.mjs --no-browser`）覆盖：默认 300000ms/0 关闭配置；一次性 deadline 与无轮询静态检查；5A monitor 自动转后台完成（句柄立即返回、当前 Turn 继续、一次 closed 事件/wake/投影、原生 job 记录、后台 store、fork/冷重放一致）；5A 取消与嵌套工具 abort；无 5A 的 `ptc-background` 原生 jobs fallback 与 `job_kill` 取消；进程内卸载清理；Web Host `async` wire 投影与 boot graph 原生 Jobs UI client。详见仓库 `docs/step-5d-implementation.md`。

## 已知边界

- 沙箱内工具子调用不写 `tool/call` / `tool/result` 模型历史事件（dsh 以 `tools/result` 观察者与 approval 审计记录侧路信息；外层 `run_code` 结果承载整理后的程序输出），避免破坏模型消息序列的 assistant/tool 对偶；需要嵌套日志时可在后续接入专用 dispatch 事件。
- 超时由 guest 计算预算中断处理（`maxComputeMs`）与宿主 await 时间分离；启用自动转后台时 `run_code` 工具定义不声明 dsh `timeoutMs`，墙钟由一次性 auto-background deadline 接管（沙箱计算超时仍生效）；关闭时保留原工具超时声明，外层 dsh tool-call-timeout-policy 可协作取消 `exec.signal`。
- 后台运行生命周期是进程内结构，进程退出不恢复已转入后台的执行（会话日志与投影可重放）；无 5A 的 fallback job 不应用 monitor TTL。
- QuickJS 0.31 在超时/取消强制中断后 `runtime.dispose()` 偶发 `list_empty(&rt->gc_obj_list)` 断言；沙箱捕获 teardown 异常并记录 `runtime-dispose-diagnostic`，已产生结果不丢弃（与 上游 0.31 已知处理一致）。
- `ctx.tools.setHosts()` 是执行宿主视图；与 dsh 自带的 PTC root 同时启用会冲突，二者只应选择其一。
