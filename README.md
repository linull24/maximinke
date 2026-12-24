# maximinke

**maximinke = max-min + minke**

- **max-min** 是 **minimax** 的对偶，指向 MCode（MiniMax Code）与 dsh 之间的能力映射：把 mcode 已验证的能力以外部插件方式移植进 dsh。
- **minke** 是须鲸（minke whale）：小而灵活，却能承载长程、深度任务。

## 目标与原则

在不修改 dsh 核心源码的前提下，以**外挂 Cordis 插件包**（`dsh-mcode-bundle`）形式分步骤把能力移植进 dsh，每一步可独立运行、可逆卸载、可重放。

1. **Cordis 可逆效应**：所有共享上下文修改都通过 `ctx.effect()` / `ctx.on()` 注册并返回 disposer，卸载按 LIFO 逆序回滚。
2. **协同效应偏序**：按 `inject` 依赖从底向上推进，避免不可交换组件错序。
3. **Model-visible means logged**：模型可见上下文必须能从 `session/event` 确定性重建。

核心主路径为 compactor → prefix-freeze → ptc-quickjs → tool-search；异步与 UI 是可选增强层，不成为核心硬前置，不改写或遮蔽核心工具视图、前缀冻结、压缩与审批。详见 [docs/integration-study.md](docs/integration-study.md)。

## 当前实现

| 阶段 | 目标 | 包 | 状态 |
| --- | --- | --- | --- |
| 基础工作区 | 外挂挂载示例 | `dsh-plugin-shell` | 已完成 |
| 重复调用守卫 | 连续相同调用第 3 次系统拒绝 | `dsh-plugin-repeat-guard` | 已完成（默认启用） |
| 上下文压缩投影 | 压缩、fork/replay | `dsh-plugin-compactor` | 已完成 |
| Turn 前缀冻结 | 护住 KV Cache | `dsh-plugin-prefix-freeze` | 已完成 |
| QuickJS PTC 与 `run_code` | 沙箱、签名折叠、工具回流、超时自动转后台 | `dsh-plugin-ptc-quickjs` | 已完成 |
| 按需工具检索 | `toolView` Seam | `dsh-plugin-tool-search` | 已完成 |
| 异步等待/监控/唤醒（可选） | 有界等待图、后台监控 | `dsh-plugin-async` | 已完成（默认不启用） |
| goal 冷态独立评审（可选） | turn 结束且会话彻底 cold 后独立评审 | `dsh-plugin-goal-review` | 已完成（默认不启用） |
| maximinke dsh Web UI（可选） | maximinke 面板、需要你决定、右栏 Tab、客户端 seam | `dsh-plugin-ui` / `dsh-plugin-ui-spike` | 已完成 |

## 与私有仓库的差异

本仓库只包含不涉及 ICSM 的插件包与文档。ICSM 原语（`dsh-plugin-icsm`）、Bunny 核心（`dsh-bundle-bunny`）及其工程本体 `.icsm/`、`spec/` 属于私有仓库 [linull24/maximinke-private](https://github.com/linull24/maximinke-private)，不在本仓库发布。因此 `dsh-plugin-ui` 中依赖 Bunny 服务的内置 Bunny 会话、Bunny 投影等能力在单独挂载本仓库时按可选降级处理（`UI_COORDINATOR_UNAVAILABLE`），其余面板、需要你决定、右栏 Tab 等能力不受影响。`dsh-plugin-ui` 与 `dsh-plugin-ui-spike` 的清单已由 `private: true` 调整为可由公开仓库独立安装。

## 文档

- [docs/design.md](docs/design.md)：三条设计约束、核心链与可选层。
- [docs/integration-study.md](docs/integration-study.md)：集成取舍与当前边界。
- [docs/roadmap.md](docs/roadmap.md)：当前阶段路线与状态。
- [docs/step-0-2-implementation.md](docs/step-0-2-implementation.md)、[docs/step-3-implementation.md](docs/step-3-implementation.md)、[docs/step-4-implementation.md](docs/step-4-implementation.md)、[docs/step-5a-implementation.md](docs/step-5a-implementation.md)、[docs/step-5d-implementation.md](docs/step-5d-implementation.md)、[docs/step-7-u0-spike.md](docs/step-7-u0-spike.md)：核心步骤与客户端 seam 记录。
- [dsh-mcode-bundle/README.md](dsh-mcode-bundle/README.md)：工作区、挂载与包级说明。

## 快速开始

`dsh-mcode-bundle/` 是独立外挂插件工作区，不改 dsh 核心源码。其 `cordis.patch.yml` 是可直接传给 `--patch` 的核心挂载示例；Web UI 挂载示例见 `dsh-mcode-bundle/packages/ui/cordis.patch.yml`。

```sh
cd dsh-mcode-bundle
npm install --omit=dev --legacy-peer-deps --ignore-scripts
```

## 许可证

本项目以 [MIT License](LICENSE) 开源；第三方归属与许可见 [NOTICE.md](NOTICE.md)。
