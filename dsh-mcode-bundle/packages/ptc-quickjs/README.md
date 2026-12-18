# dsh-plugin-mcode-ptc-quickjs

Step 3：程序化工具调用（PTC）外挂插件。把模型可见的普通工具 JSON Schema 折叠为紧凑 TypeScript 签名并注入唯一的 `run_code` 条目，在 QuickJS Wasm 沙箱中运行程序；沙箱中的工具调用回流 dsh 完整工具管道，`store/load` 变量在 tools/post-execute 阶段落盘为会话状态记录。

## 行为

- **可逆注册 `run_code`**：dsh 0.3 把 `run_code` 视为保留名，`ctx.tools.register()` 与 `tools.restrict()` 都会拒绝它。本插件通过公开可逆的 `ctx.tools.setHosts()` 安装执行宿主注册表，向模型只暴露一个派生的 `run_code` 工具定义；卸载 disposer 移除宿主注册表后，原 `ctx.tools` 注册表与原生 JSON Schema 工具列表立即恢复。
- **工具视图折叠**：在请求装配阶段（`ToolStep.capture` / `systemPrompt.assemble` 之前）读取上游 native root 的可见工具，调用独立模块 `src/signature.js` 编译为紧凑 TypeScript 函数签名，注入 `run_code` 的 description。原 `ctx.tools` 注册表不被修改。
- **Turn 快照配合**：派生视图按 `turnBoundaryOf(session).openTurnStartSeq` 缓存；同一 Turn 内返回同一 `run_code` 对象（前缀字节级稳定），新 Turn / `turn/start` 重新编译签名。Turn 中途热加载的工具在本 Turn 的签名中被屏蔽，到下一 Turn 才出现在 `run_code` 签名中；与 `mcodePrefixFreeze` 的 System Prompt 快照、采样控制冻结一起工作。注意：prefix-freeze 的 `tools.restrict({ allow: ['run_code'] })` 在 dsh 0.3 会因保留名被拒绝（被 prefix-freeze 捕获并记录 `restrictError`），但插件自身已按 Turn 冻结模型可见视图，工具热插拔屏蔽语义不丢失。
- **沙箱**：`src/sandbox.js` 基于 `quickjs-emscripten@0.31.0` 的 QuickJS Wasm，每个 `run_code` 调用创建独立 runtime/context，设置 `setMemoryLimit` 与 `setInterruptHandler` 计算超时；提供 `tools.<name>(args)`（异步宿主桥）、`store(key, value, desc?)` / `load(key)`（同步 JSON 键值）、`console.*` / `inspect(...)`（输出受字节上限截断）。`QuickJsSandboxPool` 跟踪活动实例，disposer 调用 `pool.dispose()` 中止活动运行并释放。
- **管道回流**：沙箱中每次工具调用由宿主桥接转换为 `ctx.tools.execute({ calls, signal, agent })`，重新进入 dsh 完整工具管道：`tools/pre-execute` → 守卫（tool-fs / fs 沙箱 / 升级审批在工具体内）→ `ctx.approval` → `tools/execute` → `tools/post-execute` → `tools/result`。桥接只把成功结果的 canonical JSON value 返回给 guest；错误或审批拒绝以 guest Promise rejection 返回，由程序 try/catch。不会绕过守卫或审批直调底层。
- **跨步状态**：`tools/post-execute` 监听器把本次 `run_code` 的 `store` 写入以完整 post-change `entries`（key → JSON 文本）写入 ignorable `plugin:mcode/ptc-store` 会话记录（`appendPluginRecord`）。下一次 `run_code`（含冷恢复 / replay）从会话事件流按序重建 store；重建同时接受逻辑事件名 `mcode/ptc-store`。因为 dsh 0.3 冷读拒绝未知必需事件，生产载体采用 `plugin:` 命名空间的 ignorable 记录，与 Step 1 compactor 同一模式。
- **可逆卸载**：所有监听器、host registry 与 cleanup disposer 属于同一个 `ctx.effect()`；卸载时清空视图缓存、staged 写入与 QuickJS pool，随后移除 host registry。

## 配置

```yaml
- insert:
    - id: mcode-prefix-freeze
      name: dsh-plugin-mcode-prefix-freeze
      config:
        enabled: true
    - id: mcode-ptc-quickjs
      name: dsh-plugin-mcode-ptc-quickjs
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
```

- `inject = ['tools', 'mcodePrefixFreeze']`：依赖已有工具服务与 Step 2 Service。
- `probeFile` 仅用于隔离验证（apply / view-snapshot / nested-dispatch / nested-result / run-result / store-persisted / dispose 的 JSONL 记录），生产保持为空。
- `maxReturnTypeChars`：输出 schema 编译后的返回类型超过阈值时回退为 `Promise<JsonValue>`，保证折叠描述比原始 JSON Schema 更紧凑。

## 依赖与安装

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
```

真实 headless 验证场景（隔离 `$DSH_HOME` + 夹具模型）覆盖：

1. 单次 `run_code` 同时读 5 个文件并统计行数，对比原生逐个调用（调用次数、近似请求 token）；
2. `run_code` 中写受保护路径：`write` 的 `sandbox_permissions` 升级触发 `ctx.approval`，记录 `approval/asked` + `approval/decided`，headless 无误答器时 fail-closed 拒绝且目标文件不存在；
3. 卸载插件后会话冷重放恢复原生 JSON Schema 工具列表；进程内卸载后下一步立即恢复；
4. `store/load` 在 `tools/post-execute` 落盘为 `plugin:mcode/ptc-store`，续跑/replay 重建读取 41 → 42；
5. 与 prefix-freeze 组合下 Turn 内视图字节级一致、热加载工具到下一 Turn 才进入签名。

## 已知边界

- 沙箱内工具子调用不写 `tool/call` / `tool/result` 模型历史事件（dsh 以 `tools/result` 观察者与 approval 审计记录侧路信息；外层 `run_code` 结果承载整理后的程序输出），避免破坏模型消息序列的 assistant/tool 对偶；需要嵌套日志时可在后续接入专用 dispatch 事件。
- 超时由 guest 计算预算中断处理（`maxComputeMs`）与宿主 await 时间分离；宿主审批如果长期等待，外层 dsh tool-call-timeout-policy 可协作取消 `exec.signal`。
- QuickJS 0.31 在超时/取消强制中断后 `runtime.dispose()` 偶发 `list_empty(&rt->gc_obj_list)` 断言；沙箱捕获 teardown 异常并记录 `runtime-dispose-diagnostic`，已产生结果不丢弃（与 MCode 0.31 已知处理一致）。
- `ctx.tools.setHosts()` 是执行宿主视图；与 dsh 自带的 PTC root 同时启用会冲突，二者只应选择其一。
