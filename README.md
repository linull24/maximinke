# maximinke

**maximinke = max-min + minke**

- **max-min** 是 **minimax** 的对偶（minimax ↔ max-min），指向 MCode（MiniMax Code）与 dsh 之间的互补映射：把 mcode 里已经验证过的能力，以外部插件的方式移植进 dsh。
- **minke** 是须鲸（minke whale）。小而灵活，却能承载长程、深度的任务。

## 目标

在不修改 dsh 核心源码的前提下，以**外挂 Cordis 插件包**（`dsh-mcode-bundle`）的形式，把 mcode 的关键能力**分步骤**移植进 dsh，并且每一步都可独立运行、独立验证、可逆卸载、可重放。

移植遵循三条设计铁律：

1. **Cordis 可逆效应（Revertible Effects）**：插件对共享上下文的所有修改都通过 `ctx.effect()` 或 `ctx.on()` 注册，并返回 disposer；卸载时按 LIFO 逆序回滚。
2. **协同效应偏序（Coeffect DAG）**：按 `inject` 声明的依赖关系确定插件拓扑，从底向上推进，避免不可交换的组件顺序错乱。
3. **Model-visible means logged**：凡是发给模型的上下文，都必须能从 `session/event` 事件流确定性重建；日志可重放、投影纯函数化。

**不阻碍 minimax 化目标**：核心移植链（compactor → prefix-freeze → ptc-quickjs → tool-search → Bunny 核心）保持默认主路径；异步、peer、UI/HCI 是可选增强层，不得成为核心硬前置依赖，不得改写或遮蔽核心工具视图、前缀冻结、压缩与审批；所有新增工具/服务/事件采用 `mcode` 命名空间，不撞 dsh 原生名。详见 [docs/integration-study.md](docs/integration-study.md)。

## 分步骤移植概览

| 步骤 | 目标 | 核心插件/包 | 状态 |
| --- | --- | --- | --- |
| Step 0 | 建立插件工作区与 `cordis.patch.yml` 空壳挂接 | `dsh-mcode-bundle` 空壳 + `dsh-plugin-mcode-shell` | ✅ 已完成 |
| Step 1 | 先落地与工具链正交的上下文压缩投影（态射 B） | `dsh-plugin-mcode-compactor` | ✅ 已完成 |
| Step 2 | 在接入工具前先锁定 Turn 内前缀，护住 KV Cache | `dsh-plugin-mcode-prefix-freeze` | ✅ 已完成 |
| Step 3 | 剥离核心红利：QuickJS Wasm 沙箱 + TS 签名折叠 + `run_code` | `dsh-plugin-mcode-ptc-quickjs` | ✅ 已完成 |
| Step 4 | 补齐链 A 上游：大量工具时的按需检索 | `dsh-plugin-mcode-tool-search` + `mcodeToolView` Seam | 未启动 |
| Step 5A | 正交异步基础层（可选增强）：有界等待/监控/唤醒 | `dsh-plugin-mcode-async` | 未启动 |
| Step 5B | Bunny 核心（主路径）：账本 + 协调器 | `dsh-bundle-mcode-bunny` | 未启动 |
| Step 5C | 决策政策、红线同意门与审计 | bundle 内政策/审计模块 + consent 契约 | 未启动 |
| Step 6 | 可选 peer / 多 agent 对话 | `dsh-plugin-mcode-peer` | 未启动 |
| Step 7 | 可选 UI/HCI 外挂移植（U0–U5） | `dsh-plugin-mcode-ui`（Host + Client） | 未启动 |

每条路线的代数位置、Seam 映射、每步依赖与验收点见：

- [设计文档：docs/design.md](docs/design.md)
- [分步骤路线：docs/roadmap.md](docs/roadmap.md)
- [集成研究：docs/integration-study.md](docs/integration-study.md)（两提案取舍、编号决策、Seam 校准、minimax 化逐项评估与 T1–T14 / U0–U5 下发顺序）

## 当前状态

**Step 0–3 已完成并通过真实 headless 验证；集成研究已完成并写入文档；Step 4 及后续步骤（5A/5B/5C/6/7）均未启动。**

- 已包含：项目说明、设计文档、分步骤路线图、集成研究、MIT 许可证与第三方归属声明 `NOTICE.md`。
- Step 0：`dsh-mcode-bundle/` 工作区、`dsh-plugin-mcode-shell`、`cordis.patch.yml` 挂载示例、隔离 headless 验证夹具。
- Step 1：`dsh-plugin-mcode-compactor`，含 `mcode.compaction` 纯函数投影、`C - O - R - S` 预算、保留死胡同的摘要提示词、可重放压缩事务与 ignorable 事件记录；单测与真实 headless 验证（触发压缩、fork/replay、卸载重放）均通过。
- Step 2：`dsh-plugin-mcode-prefix-freeze`，提供 `mcodePrefixFreeze` 服务，Turn 首个 pre-step 固化 System Prompt 与工具集合，`agent/request` 复用快照采样控制，Turn 中途热加载工具被屏蔽到下一 `turnBoundary`，disposer 清空快照 Map。
- Step 3：`dsh-plugin-mcode-ptc-quickjs`，含独立模块 `src/sandbox.js`（QuickJS Wasm 沙箱：超时/内存上限/store/load）与 `src/signature.js`（JSON Schema→紧凑 TS 函数签名）、`src/store-state.js`（状态重建）；通过 `ctx.tools.setHosts()` 可逆暴露唯一 `run_code` 工具并折叠模型可见工具视图（不污染原 `ctx.tools`），沙箱工具调用经 `ctx.tools.execute()` 回流完整 dsh 管道，`store` 在 `tools/post-execute` 落盘为 ignorable `plugin:mcode/ptc-store` 记录支持 replay；与 prefix-freeze 协作保持 Turn 内视图稳定与热加载屏蔽。
- 集成研究（本轮）：统一编号为 Step 4 / 5A / 5B / 5C / 6 / 7；校准 Seam（dsh 无 `agent/validation`、无 `monitors` 服务、无跨会话原生消息工具；以 `agent/turn-stopping`、自有 `mcodeMonitors`、自有 `dsh-plugin-mcode-peer` 承接）；明确可选层不得成为核心前置依赖及必须避免/允许清单。
- 详细实现与验证记录见 `docs/step-0-2-implementation.md` 与 `docs/step-3-implementation.md`。
- 安装工作区依赖（`quickjs-emscripten`，MIT）：在仓库根目录执行 `cd dsh-mcode-bundle && npm install --omit=dev --legacy-peer-deps --ignore-scripts && npm run test:unit && npm run verify:dsh`。

## 快速开始

`dsh-mcode-bundle/` 是独立外挂插件工作区，不改 dsh 核心源码。其 `cordis.patch.yml` 是可直接传给 `--patch` 的挂载示例，包内说明见 [dsh-mcode-bundle/README.md](dsh-mcode-bundle/README.md)。

## 许可证

本项目以 [MIT License](LICENSE) 开源。如后续需要更换许可证，可直接替换 `LICENSE` 文件并同步更新本说明。
