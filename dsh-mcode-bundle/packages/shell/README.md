# dsh-plugin-mcode-shell

Step 0 空壳插件：`apply(ctx)` 只通过 `ctx.effect()` 注册一个可逆效应，不修改 dsh 共享上下文。配置项 `probeFile` 仅用于隔离验证：激活与卸载时各写一行 JSON，便于在真实 headless 运行中确认 Cordis 生命周期边界。

配置示例：

```yaml
- insert:
    - id: mcode-shell
      name: dsh-plugin-mcode-shell
      config:
        probeFile: ''
```
