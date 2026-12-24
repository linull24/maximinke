# Step 7 U0：外挂 Client seam spike（隔离 stock dsh Web 验证）

> 状态：**U0 外挂 seam 核心范围 ✅ 通过**（2026-12-18；stock dsh `0.3.0-rc.4`，隔离 `DSH_HOME` + 无头 Chromium 实测）。  
> 范围：只验证“不改 dsh 核心源码、纯外挂 Host + 浏览器 `/client` half”能否在 stock dsh Web 上加载/贡献/通信/卸载；spike 全部状态为 stub，不接真实 Bunny 数据，**不是 U1 生产 UI**。  
> 约束：不改 dsh 核心源码、不改其他仓库、不读写用户 `$HOME/.dsh` profile；spike 仅作可选层，**默认 `cordis.patch.yml` 不挂载它**，Step 0–4 主路径不受影响。

## 0. 结论摘要

1. **纯外挂路线（A）在 U0 范围被确认可行**：外部包声明 `dsh.client: { platform: 'web' }` 并导出 `./client`，在隔离 profile 中与 stock dsh Web 一起加载成功；无需改 dsh 源码、无需新增 Remote/Typert namespace，也没有构建阻断。现有外挂同款“手写 lazy CJS bundle（`window.__ModuleLoader__.load({ id, factory })`）”直接被 `dsh-client-modules` 接受并完成物化。
2. **目标槽位全部可用**：`sidebar.panellist` + `main` 面板、`sidebarRightTabs` + `sidebar.right.pane.tab`/`.title`、`sidebar.session.row.leading` 行徽标、`contextMenus` Workspace 动作、`commandUi` action、`conversation.chat.turnTail` 均实际渲染并可交互。
3. **Host ↔ Client 通道选定且实测**：
   - Host `ctx.commands.register` 注册人类命令 `/mcode-spike`；浏览器经 `ctx.remote.commands.execute(sessionId, '/mcode-spike', [])` 触发并拿到结果；
   - Host 命令写入 ignorable `plugin:mcode/ui-spike-state` 记录，`ctx.sessionProjections` 的 wire 投影 `mcode.uiSpike` 更新并在浏览器 `useProjection('mcode.uiSpike')`（turnTail / 右栏 Tab）与会话列表摘要 `projectionsBySession`（会话行徽标）上回传；
   - 另提供同源 loopback 路由 `GET /plugins/mcode-ui-spike/info`、`POST /api/mcode-ui-spike/echo`，client 面板/右栏 Tab/Workspace context menu 通过 `fetch` 回传 Host 并拿到 JSON，验证“不经任意 Remote namespace”的可靠回传通道。
4. **卸载零残留**：注释掉 profile patch 中 spike 行并重启同一隔离 profile 后，boot graph 不再包含 client row，Host 路由返回 404，probe 记录 `apply,dispose`，页面重建后 `[data-mcode-ui-spike]` 节点数为 0，原生侧栏/工作区/已持久化的会话行与输入框仍正常，浏览器 console error 为 0。
5. **无阻断点，不需要 A/B/C 拍板**；后续 U1+ 仍需按契约接入 5B/5C/6 数据，且部分结构性缺口仍属“上游 seam / 另建 UI”待决项（见第 6、7 节）。

## 1. Spike 设计

包位置：`dsh-mcode-bundle/packages/ui-spike/`，包名 `dsh-plugin-ui-spike`（`private`，仅 U0 spike）。

| 文件 | 作用 |
| --- | --- |
| `package.json` | `main: host.js`；`exports["."] = ./host.js`、`exports["./client"] = ./client.js`；`dsh.bundle.patch` 指向自身示例 patch；`dsh.client = { platform: "web", immediately: true }` |
| `host.js` | Host half：`inject = ['sessionProjections']`；注册 wire 投影 `mcode.uiSpike`；`ctx.inject(['commands'])` 注册 `/mcode-spike`；`ctx.inject(['webServer'])` 注册 `/plugins/mcode-ui-spike/info` 与 `/api/mcode-ui-spike/echo`；`Config.probeFile` 仅用于隔离验证 |
| `client.js` | 浏览器 half：手写单文件 lazy CJS bundle，`window.__ModuleLoader__.load({ id: 'dsh-plugin-ui-spike', factory })`；factory 返回普通 Cordis 插件（`name/inject/apply`），`apply` 返回显式 disposer 逆序撤回全部槽位/服务注册/样式 |
| `cordis.patch.yml` | 可选挂载示例（单条 `- insert:`）；默认仓库根 `dsh-mcode-bundle/cordis.patch.yml` 中该行保持注释 |
| `README.md` | 包级挂载/卸载与导出说明 |

Stub 状态机（无模型工具、无工具视图/系统提示/请求装配改动）：

```text
浏览器按钮/斜杠命令
  ├─ remote.commands.execute(sessionId, '/mcode-spike', [])
  │     → Host /mcode-spike handler 读取当前 mcode.uiSpike
  │     → appendPluginRecord(session, 'plugin:mcode/ui-spike-state', { count+1, lastAction:'host-command', updatedAt })
  │     → 纯投影 mcode.uiSpike 折叠该 record（wire.view 即状态）
  │     → 浏览器 useProjection / 会话列表摘要刷新徽标与 Turn Tail / 右栏 Tab
  └─ fetch POST /api/mcode-ui-spike/echo
        → Host 内存 echoCount++ 并返回 { ok, plugin, marker:'mcode-ui-spike', received, hostCount, at }
```

客户端 `inject = ['slots','sessions','sidebarRight','sidebarRightTabs','contextMenus','commandUi','remote','remote.commands','layout']`；所有贡献都通过 `ctx.slots.inject(...)` / 服务 disposer 收集在 `apply` 返回的 disposer 中，插件卸载时全部撤回，样式节点也只由本插件创建并移除。

## 2. 隔离验证环境与步骤

验证脚本：`dsh-mcode-bundle/scripts/verify-ui-spike.mjs`（不写任何本机绝对路径或密钥；临时目录运行完自动清理）。

1. **隔离 home/profile**：`mkdtemp` 创建临时 `DSH_HOME`；运行 `dsh --profile u0 --from-default-profile web --dump-config` 从 stock web 模板初始化隔离 profile `u0`（bundles 仍是 stock 的 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）。
2. **仅链接隔离 profile 的 node_modules**：将 `packages/ui-spike` 与测试夹具 `@dsh-fixture/verify-llm` 软链入隔离 profile 的 `node_modules`；不改运行中的 dsh 安装、不改用户 `$HOME/.dsh`。
3. **隔离 profile patch**：覆盖 `agent-default-model` 为 `dsh-fixture / fixture-model`，插入确定性的 `@dsh-fixture/verify-llm`（`scenario: ping`，进程内响应、不发网络请求）与 `dsh-plugin-ui-spike`（`probeFile` 指向临时目录）。首次运行挂载；卸载阶段移除 spike 行、保留夹具行。
4. **启动 stock dsh Web**：`dsh --profile u0 --no-open --port <free-port>`；从日志解析 `dsh web: http://127.0.0.1:<port>/?token=...`，用 token URL 换取 `dsh-auth-*` cookie（stock dsh Web 默认要求 token 登录，无 cookie 时所有路由 401）。
5. **HTTP 断言**：校验 `GET /plugins/mcode-ui-spike/info`、index HTML 的 `window.__DSH_BOOT__` 含 `dsh-plugin-ui-spike`、`POST /api/mcode-ui-spike/echo`。
6. **浏览器断言（Playwright headless Chromium）**：打开 token URL 并等待页面就绪；如有 stock 预览提示则点 `Continue`；随后依次执行第 4 节的槽位/投影/命令/菜单/标签页交互，收集 console error/pageerror。
7. **卸载重建**：停止服务；注释 spike 行后在同一隔离 `DSH_HOME` 重启 stock dsh Web；重新登录并断言 Host 路由撤回、boot graph 无 spike row、probe 出现 `dispose`、页面重建零节点/零 console error 且原生主界面仍正常。

复现命令（在仓库内执行）：

```sh
cd dsh-mcode-bundle

# Host + HTTP 断言（不需要浏览器）
node scripts/verify-ui-spike.mjs --no-browser

# 完整 Web + 浏览器断言（需要本地 Playwright；通过环境变量指向已安装模块，或让 'playwright' 可解析）
PLAYWRIGHT_MODULE=<path-to-playwright/index.mjs> node scripts/verify-ui-spike.mjs
```

脚本默认把核对截图写到 `docs/evidence/step-7-u0/`；`MINKE_KEEP_TMP=1` 可保留临时 `DSH_HOME` 供排查。

## 3. 真实结果与证据

- 实测运行时：stock `dsh` `0.3.0-rc.4`（由 `dsh --version` 读取）；隔离临时 `DSH_HOME` 未触碰 `$HOME/.dsh`。
- 脚本最终结果：**`SUMMARY: 14 checks passed`**，全部断言通过，**console error = 0**（active 与 uninstall 两阶段分别断言）。

实际 PASS 输出（节选，令牌/临时路径已省略）：

```text
PASS Host half loaded in stock dsh web: info route 200, key=mcode.uiSpike
PASS Client row in boot graph: index HTML carries dsh-plugin-ui-spike entry
PASS Host loopback route roundtrip: POST /api/mcode-ui-spike/echo -> hostCount=1
PASS Slot sidebar.panellist icon rendered: data-mcode-ui-spike=panel-icon visible in sidebar
PASS Slot conversation.chat.turnTail + sidebar.session.row.leading rendered: turnTail visible; row badge text=M
PASS Host command roundtrip + Session Projection wire: /mcode-spike -> {"commandId":"cmd-…","result":{"kind":"success","text":"mcode-spike: count=1 (record seq 21)","sourceEventSeq":21}}; turnTail mcode.uiSpike count=1
PASS Wire projection summary reaches session row badge: row badge data-mcode-count=1 text=M1
PASS Slot sidebarRightTabs + sidebar.right.pane.tab(.title) rendered: tab body count=1; echo={"ok":true,"plugin":"dsh-plugin-ui-spike","marker":"mcode-ui-spike",…}
PASS Slot main panel + sidebar.panellist activation + route echo: {"ok":true,…,"received":{"source":"panel","sessions":1},"hostCount":3,…}
PASS commandUi action registered and invocable: /mcode-spike-panel switched layout to the spike main panel
PASS contextMenus workspace action rendered and executed: MCode spike: workspace echo count 4
PASS Host apply probe: events=apply
PASS Uninstall withdraws Host routes + client graph: info=404 echo=404 probe=apply,dispose
PASS Uninstall browser rebuild zero residue: spike nodes=0; base sidebar/workspace/session present; console errors=0
SUMMARY: 14 checks passed
```

核对截图（`docs/evidence/step-7-u0/`）：

| 证据 | 内容 |
| --- | --- |
| `01-initial.png` | 外挂激活的初始 stock Web 页面，侧栏可见 MCode Spike 面板入口（`sidebar.panellist`） |
| `02-session-turn-tail-badge.png` | 真实会话完成 `ping` Turn：`conversation.chat.turnTail` 插件条与会话行 leading 徽标 `M` |
| `03-right-tab.png` | `sidebarRightTabs` 的 MCode Spike Tab 已打开，显示共享 wire 投影 `count: 1` 与路由回传结果 |
| `04-panel.png` | `main` 面板：Host `/api/mcode-ui-spike/echo` 回传 JSON 与会话投影摘要列表 |
| `05-commandui-panel.png` | composer 输入 `/mcode-spike-panel` 触发的 `commandUi` action 切回同一主面板 |
| `06-context-menu-toast.png` | Workspace 右键菜单中的 MCode Spike 动作执行并出现成功 toast（echo 计数） |
| `07-uninstalled.png` | 卸载后重建页面：MCode Spike 入口/Tab/徽标全部消失，原生侧栏/Workspace/会话/输入框仍正常 |

## 4. Seam 可用性清单（U0 实测）

| 目标 Seam / 通道 | 状态 | 实测证据 |
| --- | --- | --- |
| 外部包 `dsh.client { platform:'web' }` + `exports["./client"]` | ✅ 可用 | index HTML 的 `__DSH_BOOT__` 含 `dsh-plugin-ui-spike`；浏览器无控制台错误并物化插件；无需改 dsh 源码或重新构建核心 |
| 外挂 client bundle 形态 | ✅ 可用（手写 lazy CJS） | `window.__ModuleLoader__.load({ id, factory })` 工厂返回 `{ name, inject, apply }`，与现有外挂插件同形；`apply` 返回 disposer 生效，卸载后样式/槽位全退 |
| `sidebar.panellist` + `main` | ✅ 可用 | 侧栏渲染 MCode Spike 图标按钮；点击后 `main` keyed 面板（`key:'mcode-ui-spike'`）显示并列出 `mcode.uiSpike` 摘要 |
| `sidebarRightTabs` + `sidebar.right.pane.tab` / `.title` | ✅ 可用 | 注册 `{ id, kind:'mcodeSpike', priority:'extension', title }`；会话视图点击 Turn Tail 按钮调用 `ctx.sidebarRight.openTab(kind,{params:{sessionId}})`，body/title 键均渲染 |
| `sidebar.session.row.leading` | ✅ 可用 | 非空、空闲、未归档会话行渲染徽标；从会话列表摘要 `projectionsBySession[sessionId].values['mcode.uiSpike']` 读取并随 Host 命令更新为 `M1` |
| `conversation.chat.turnTail` | ✅ 可用 | 完成 Turn 后渲染插件条，`useProjection('mcode.uiSpike')` 读取完整 wire 值；按钮触发 Host 命令与打开右栏 Tab |
| `contextMenus`（Workspace 动作） | ✅ 可用 | `target:'workspace'` 注册成功；右键 Workspace 行出现 `MCode Spike: send workspace echo to Host`；执行调用 loopback echo 并弹出 `notice` toast |
| `commandUi`（客户端斜杠 command） | ✅ 可用 | 注册 action 贡献 `/mcode-spike-panel`；composer 斜杠菜单可见 `Open MCode Spike panel`；执行 `ctx.layout.selectPanel('mcode-ui-spike')` 切到 spike 主面板 |
| Host `ctx.commands` + 浏览器 `ctx.remote.commands.execute` | ✅ 可用 | 外部 client 声明 `exports.inject` 含 `'remote.commands'` 后可直接执行 `/mcode-spike`；返回 `kind:'success'` 与 `sourceEventSeq`（ignorable record seq 21） |
| `ctx.sessionProjections` wire 投影（`mcode.uiSpike`） | ✅ 可用 | 注册带 `wire.view` 的纯投影；会话打开路径（`useProjection`）与会话列表摘要路径（`projectionsBySession`）均收到；无模型可见日志，record 为 ignorable |
| Host loopback 路由 `webServer.register` | ✅ 可用 | `GET /plugins/mcode-ui-spike/info` 200；`POST /api/mcode-ui-spike/echo` 200；同源浏览器 `fetch` 在面板/右栏 Tab/Workspace 菜单均成功；token cookie 由页面会话自带 |
| 卸载 / 页面重建 | ✅ 可用 | 移除 profile patch 行重启后：boot graph 不再含该 row；`/plugins/.../info` 与 `/api/.../echo` 均 404；probe `apply,dispose`；DOM spike 节点 0；原生侧栏/Workspace/已保存会话行仍在；console error 0 |

未在“可用清单”中宣称的能力：任意新 Remote namespace / 自定义 Typert Remote 生成、外部 tsdown 多 chunk/assets 打包、系统强制置顶、WorkspaceRecord 扩展、内置菜单移除/替换。这些在 U0 未被验证或已知不可由纯外挂完成，见第 6 节。

## 5. U0 对照基线清单（保留 / 缺失 / 差异 / 可移植 / 不可移植）

| 类别 | 项目 | U0 结论 |
| --- | --- | --- |
| **保留（stock dsh Web 骨架，未改动）** | 侧栏 Workspace/Session 树、New Session、Plugins/Settings 导航、会话 Chat/Composer、已保存会话重建、原生审批/提问/Plan/Jobs/Subagent/Deliverables 等既有 UI | 保留；卸载重建后侧栏、Workspace 行、持久化会话行与输入框仍正常工作 |
| **缺失（纯外挂无法做到，需上游 seam 或另建 UI）** | “不可取消系统置顶行” / 项目级系统 Pin；`WorkspaceRecord` 扩展元数据；移除/替换 dsh 内置菜单项；全局不可逆动作的强制拦截；任意自定义 Remote namespace/Typert 生成；外部 tsdown 多 chunk/assets 构建链外复制 | 记录为已知缺口；U0 不需要这些能力，未伪造或声称支持 |
| **差异（与 mcode TUI 或两语义不同）** | 原生 Pin 是用户可取消集合，不是系统置顶；`main` 全局面板与 Conversation 互斥，右栏 Tab 属会话作用域（需会话上下文打开）；wire 投影分“完整值（`useProjection`）/列表摘要（`projectionsBySession`）”两条读取路径；新隔离 profile 有 stock Preview 提示需要点 `Continue`；Web 为唯一实际 UI 宿主（无内置 TUI） | 已在 spike 中按 dsh 语义使用，不重造骨架 |
| **可移植/已验证** | Host+Client 外挂包、手写 client bundle、wire 投影、`ctx.commands` + `remote.commands.execute`、`ctx.slots`（panellist/main/right tabs/turnTail/row leading）、`contextMenus`、`commandUi`、`ctx.layout.selectPanel`、同源 loopback route + fetch、插件自有文案/样式 | 全部在本轮隔离 stock dsh Web 实测通过 |
| **不可移植（不靠自己外挂）** | 系统置顶行、Workspace 记录扩展、内置菜单删除/替换、全局 policy 拦截、未经生成工具的新 Remote namespace、mcode TUI 终端原生交互 | 记录限制；如 U1+ 必需则走 B 选项 upstream seam/RFC 或 C 选项另建 UI |

## 6. 阻断点、A/B/C 选项与建议

- **阻断点：无**。U0 七个目标槽位、wire 投影、Host 命令回传、loopback 动作回传、卸载零残留均在 stock `dsh 0.3.0-rc.4` Web 上实测通过。
- **A（纯外挂可绕开，不改 dsh 核心）**：**已确认可行并作为当前选择**。U1–U4 需要的常规面板、右栏 Tab、行徽标、命令/选择器、投影读取、同源 Host 动作、原生审批/提问/Plan/Jobs 复用均可在该路线内实现。
- **B（需要小幅 dsh 上游 seam）**：U0 不需要；以下仅作为后续可选 RFC/用户拍板项，不阻塞当前推进：
  1. 若 U1+ 需要超出 `remote.commands`/projection/loopback 的强类型自定义 Remote stream/RPC（当前未假设任意 namespace 可用）；
  2. 若 U3 用户要求“每个项目必须不可取消的系统置顶行”或 Workspace 级插件元数据/新行槽；
  3. 若 U2/U5 需要全局强制拦截不可逆动作或内置菜单项移除/替换。
- **C（另建独立 UI 层）**：当前不推荐，仅在用户坚持系统级置顶/全局拦截且不接受 upstream seam 时再考虑；会失去保留 dsh Web 骨架与原生审批/提问/Plan/Jobs 复用的优势。
- **提交用户决策的事项**：无（U0 无阻断）；上述 B 类选项留待 U2/U3 相关任务按需提交拍板。

## 7. 已知边界与未验证项

- **live HMR 热切换未单独实测**：卸载验证采用“profile patch 移除行 + 重启同一隔离 profile + 重建页面”，证明冷卸载/重建零残留、无 console error；Web 模板默认 patch reload 的 live 切换（Settings→Plugins 禁用）未在 U0 自动化中单独跑。Cordis 卸载 disposer 与页面重建已验证；U5 或 U1 可补 live 切换用例。
- **Bunny preset 行外部 bundle patch 插入未实测（记录限制）**：外部包可以通过 profile/bundle patch 做 id 定向 insert/override（仓库内现有外挂如 `dsh-ask-one` 通过重述 preset 配置实现禁用冲突工具），但**新建 Bunny preset 行并在 Web 新会话选择器可见**需要重述 preset 声明并验证 Web preset catalog，留待 U1/U3 落地时实测；U0 不以该点作为外挂路线阻断。
- **自定义 Remote/Typert namespace 未验证**：没有假设外部包可自动生成新的 Remote namespace；本轮只用已验证的 `remote.commands.execute` + Session Projection wire + Host `webServer` loopback route（同源 fetch）。如 U1+ 需要更强 RPC，先评估 B 选项。
- **外部 client bundle 形态限制**：采用现有外挂同款单文件手写 lazy CJS 工厂，未使用仓库内部 `tsdown` 多包/多 chunk/assets 构建链；多 chunk、`require.asset`、样式包资源未在本 spike 覆盖；若未来 UI 需要拆包/assets，需单独验证或评估 B。
- **行徽标显示条件由 dsh 决定**：`sidebar.session.row.leading` 只在会话行为空闲且非空白/非归档时挂载；活动/待处理状态点会顶替该槽位；spike 未尝试覆盖该原生规则。
- **右栏 Tab 打开方式**：实测从会话作用域（Turn Tail 注入闭包）调用 `ctx.sidebarRight.openTab(kind, { params: { sessionId } })`；根作用域 `main` 面板与 Conversation 互斥，U1+ 若需从 HQ 面板直达任务标签页，需先选会话/切换布局，届时再验证。
- **Playwright 依赖**：仓库不内嵌 Playwright；`verify-ui-spike.mjs` 完整浏览器模式需要本地可解析的 Playwright（或 `PLAYWRIGHT_MODULE` 环境变量），`--no-browser` 仅需 stock dsh 即可验证 Host/HTTP/卸载路由部分。
- **spike 非生产实现**：仅 stub 投影/计数/echo，不接真实 Bunny 账本/任务/交付数据，不注册模型工具，不改系统提示/请求装配；U1 起需按 5B/5C/6 契约另行实现 `dsh-plugin-ui`。
- **第三方归属**：spike 为原创代码，仅调用 dsh 公开 API/客户端 bundle 契约，无第三方代码复制、无新增运行时依赖；`NOTICE.md` 仅补充说明，无新许可证义务。

## 8. 对 Step 0–4 主路径的影响检查

- 默认 `dsh-mcode-bundle/cordis.patch.yml` 仍只挂 Step 0–4 核心插件；U0 spike 行仅以注释示例保留，不随默认 patch 启用。
- 新增包 `dsh-plugin-ui-spike` 不注册 `run_code` 或任何模型工具，不改 `ctx.tools` / 工具视图 / `prefixFreeze` / 压缩投影 / 系统提示 / 请求装配；不声明 `mcode` 前缀之外的新原生工具名冲突（Host 命令 `/mcode-spike` 与客户端 `commandUi` 名称 `mcode-spike-panel` 不撞现有命令）。
- 卸载后只撤回插件自家槽位/命令/投影/路由，原生 dsh Web 与会话数据保持原样。
