# dsh-mcode-bundle

maximinke 的外挂 Cordis 插件工作区。所有插件均以独立包形式挂载，不修改 dsh 核心源码，并通过 `ctx.effect()` / `ctx.on()` 保证可逆卸载。

## 目录结构

```text
dsh-mcode-bundle/
  cordis.patch.yml        # 可直接用于 --patch 的挂载示例
  packages/
    shell/                # dsh-plugin-mcode-shell（Step 0 空壳）
    compactor/            # dsh-plugin-mcode-compactor（Step 1 压缩投影）
    prefix-freeze/        # dsh-plugin-mcode-prefix-freeze（Step 2 Turn 前缀冻结）
    ptc-quickjs/          # dsh-plugin-mcode-ptc-quickjs（Step 3 QuickJS PTC 折叠 + run_code）
  tests/fixtures/         # 隔离 headless 验证夹具（非生产插件）
  scripts/                # 验证脚本
```

## 挂接方式

在目标 dsh profile 中安装包（或把包链接进 profile 的 `node_modules`），然后把 `cordis.patch.yml` 中对应行加入 profile 的 `cordis.patch.yml`，或作为额外覆盖层传入：

```sh
dsh --profile headless --patch dsh-mcode-bundle/cordis.patch.yml "ping"
```

移除（注释）对应行或加 `disabled: true` 即可停止挂载；卸载时 Cordis 按 LIFO 逆序触发插件 effect disposer。

示例配置项（Step 0）：

```yaml
- insert:
    - id: mcode-shell
      name: dsh-plugin-mcode-shell
      config:
        probeFile: ''
```

`probeFile` 仅用于隔离验证：非空时在激活与卸载时各写一行 JSONL；生产使用保持为空。

## 已实现插件

- `packages/shell`：Step 0 可逆空壳 `dsh-plugin-mcode-shell`。
- `packages/compactor`：Step 1 `dsh-plugin-mcode-compactor`，详见该包 README 与仓库 `NOTICE.md`。
- `packages/prefix-freeze`：Step 2 `dsh-plugin-mcode-prefix-freeze`，提供 `mcodePrefixFreeze` 服务与 Turn 快照冻结。
- `packages/ptc-quickjs`：Step 3 `dsh-plugin-mcode-ptc-quickjs`，QuickJS Wasm 沙箱 + JSON Schema→TS 紧凑签名折叠 + `run_code` + 完整工具管道回流 + `plugin:mcode/ptc-store` 状态落盘。

完整挂载示例见 `cordis.patch.yml`；使用 compactor 时建议同时关闭 dsh 自带的 `compaction-basic.auto`。Step 3 需要安装工作区依赖（`quickjs-emscripten`）：

```sh
cd dsh-mcode-bundle
npm install --omit=dev --legacy-peer-deps --ignore-scripts
```

## 验证

`dsh` 的启动包装脚本固定使用 `$HOME/.dsh` 作为 runtime 缓存，但 dsh 应用本身遵循 `DSH_HOME`。验证时使用独立临时 `DSH_HOME` 与 `headless` profile，不会改动用户日常 `$HOME/.dsh` 配置。夹具模型 `@mcode-fixture/verify-llm` 在进程内返回确定性响应并记录原始请求，不发网络请求。

```sh
cd dsh-mcode-bundle
npm install --omit=dev --legacy-peer-deps --ignore-scripts
node --test packages/*/test/*.test.js
node scripts/verify-dsh.mjs
```

验证脚本覆盖 Step 0–3：空壳启停、压缩投影/fork/replay/卸载重放、Turn 前缀冻结与热加载屏蔽、Step 3 的单次 `run_code` 读 5 文件对比、受保护路径审批拦截、卸载恢复原生 JSON Schema、进程内即时卸载、`store` 落盘/replay 与 prefix-freeze 协作。
