# dsh-plugin-ui-spike (Step 7 U0)

最小可卸载的外挂 Host + 浏览器 `/client` half 插件，只用于 U0 证伪/确认 stock dsh Web 的外挂 UI 路线。**仅作可选 spike 层，不属于 Step 0–4 核心主路径，也不随默认 `cordis.patch.yml` 挂载。**

## 它验证什么

- `dsh.client`（`platform: 'web'`）+ `exports["./client"]` 的加载与卸载；
- 浏览器槽位：`sidebar.panellist` + `main`、`sidebarRightTabs` + `sidebar.right.pane.tab(.title)`、`sidebar.session.row.leading`、`conversation.chat.turnTail`；`contextMenus` Workspace 动作；`commandUi` action；
- Host `Session Projection` wire 视图（`ui.spike`）→ 浏览器 `useProjection` / 会话列表摘要；
- 浏览器触发 Host 命令 `/ui-spike`（经 `remote.commands.execute`）并追加 ignorable `plugin:ui/spike-state` 记录，投影回传 UI；
- Host loopback 路由 `GET /plugins/ui-spike/info` 与 `POST /api/ui-spike/echo`（客户端 fetch 回传）；
- 卸载后命令/投影/路由/槽位/菜单/命令面板全部撤回，页面重建正常、零残留。

全部状态是 stub，不接真实 Bunny 数据；不注册模型工具、不改 `ctx.tools` / 工具视图 / 系统提示 / 请求装配，不改 dsh 核心源码。

## 挂载（隔离 profile）

```sh
# 在目标 profile 的 node_modules 中链接包（或 dsh plugin --profile <p> add link:<path>）
# 然后把 cordis.patch.yml 的 insert 行加入 profile patch：
# - insert:
#     - id: ui-spike
#       name: dsh-plugin-ui-spike
#       config: { probeFile: '' }
```

注释掉该行或 `disabled: true` 即卸载；Cordis 按 LIFO 逆序释放 effect。

## Host / Client 导出

- `.` → `host.js`：`name`、`inject = ['sessionProjections']`、`Config`、`apply(ctx, config)`；通过 `ctx.inject(['commands']) / ctx.inject(['webServer'])` 可选接入 Host 命令与 loopback 路由。
- `./client` → `client.js`：手写 lazy CJS bundle（`window.__ModuleLoader__.load({ id, factory })`），factory 返回普通 Cordis 插件（`name` / `inject` / `apply`），`apply` 返回显式 disposer 撤回全部槽位/服务注册/样式。

## 验证

见仓库 `docs/step-7-u0-spike.md` 与 `scripts/verify-ui-spike.mjs`（隔离 `DSH_HOME`、stock dsh Web + 无头 Chromium）。
