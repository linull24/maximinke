# maximinke dsh plugin bundle

maximinke 的外挂 Cordis 插件工作区。所有插件以独立包挂载，不修改 dsh 核心源码，并通过 `ctx.effect()` / `ctx.on()` 保证可逆卸载。

## 目录结构

```text
dsh-mcode-bundle/
  cordis.patch.yml        # 默认核心链挂载示例（无政策/多 agent 配置）
  packages/
    shell/                # dsh-plugin-shell（可逆空壳）
    repeat-guard/         # dsh-plugin-repeat-guard（连续重复调用守卫）
    compactor/            # dsh-plugin-compactor（压缩投影）
    prefix-freeze/        # dsh-plugin-prefix-freeze（Turn 前缀冻结）
    ptc-quickjs/          # dsh-plugin-ptc-quickjs（PTC 折叠 + run_code + 超时转后台）
    async/                # dsh-plugin-async（可选等待/监控/唤醒层）
    tool-search/          # dsh-plugin-tool-search（工具按需检索）
    ui-spike/             # dsh-plugin-ui-spike（可选客户端 seam spike）
    ui/                   # dsh-plugin-ui（maximinke 面板、需要你决定、右栏 Tab）
    goal-review/          # dsh-plugin-goal-review（可选：turn 结束且彻底 cold 后的独立 goal 评审）
  tests/fixtures/         # 隔离验证夹具
  scripts/                # 验证脚本
```

ICSM 原语（`dsh-plugin-icsm`）与 Bunny 核心（`dsh-bundle-bunny`）属于私有仓库，不包含在本公开工作区。

## 挂接方式

在目标 dsh profile 中安装包（或把包链接进 profile 的 `node_modules`），把 `cordis.patch.yml` 对应行加入 profile 的 `cordis.patch.yml`，或作为额外覆盖层传入：

```sh
dsh --profile web --patch dsh-mcode-bundle/cordis.patch.yml
```

Web UI 挂载示例见 `packages/ui/cordis.patch.yml`（见 `packages/ui/README.md`）。

移除（注释）对应行或加 `disabled: true` 即可停止挂载；卸载时 Cordis 按 LIFO 逆序触发插件 effect disposer。

## 已实现插件

- `packages/shell`：可逆空壳。
- `packages/repeat-guard`（默认挂载启用）：在 `tools/pre-execute` seam 上记录同一 agent/session 的连续相同调用；默认 `maxRepeats: 2`，前两次放行，第 3 次及之后直接系统拒绝且不执行工具，不同工具/参数重置计数。只存内存，无定时器/轮询。
- `packages/compactor`：上下文压缩投影、预算与可重放压缩事务。
- `packages/prefix-freeze`：Turn 内提示词与工具快照冻结。
- `packages/ptc-quickjs`：QuickJS Wasm 沙箱、紧凑签名、`run_code`、工具管道回流、超时自动转后台；300000ms 前台超时转后台与 1800000ms monitor 事件跟进，并明确禁止用 `cua_run_code`/`node:fs`/`node:child_process` 绕过 permission/sandbox/pre-execute 拒绝。
- `packages/tool-search`：`toolView` Seam 与按需工具检索。
- `packages/async`（可选，默认不挂载）：有界等待图、基于 `ctx.jobs` 的监控与事件驱动唤醒。
- `packages/ui-spike`（可选）：客户端外挂 seam 验证用 spike，默认不挂载。
- `packages/goal-review`（可选，默认不挂载）：`turn/end` 后等会话彻底 cold 再发独立无工具评审请求；支持 met/not_met/impossible 与最多 3 次 idle check-in；无轮询、不改 PTC 工具视图。
- `packages/ui`（可选 Web 层）：`dsh-plugin-ui`。maximinke 工作台、集中“需要你决定”面板与最小当前同意登记工具、右栏 Tab、中文会话行标识与悬停说明、命令选择器。需要 Bunny 服务的内置 Bunny 相关能力在未挂载私有 Bunny 包时按可选降级。

## 默认配置

`cordis.patch.yml` 默认挂载核心链与重复调用守卫（`enabled: true`），不含旧决策政策配置，也不含多 agent 插件。

## 无浏览器调试管线

直接读取 zstd 会话日志和服务端日志，不依赖 Playwright/DOM 轮询：

```sh
node scripts/debug-session.mjs inspect <sessionId|session.v4.jsonl.zstd> --tail 20
node scripts/debug-session.mjs inspect <sessionId|session.v4.jsonl.zstd> --errors --json
node scripts/debug-session.mjs watch <sessionId> --server-log /tmp/dsh.log --interval-ms 3000
```

## 验证说明

```sh
npm install --omit=dev --legacy-peer-deps --ignore-scripts
npm run test:unit
npm run verify:dsh
```
