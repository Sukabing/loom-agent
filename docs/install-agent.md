# 从源码接入 DSH

在单独的测试环境里创建 DSH 的 `web` 与 `loom-duty` profile，确保宿主能独立启动。
从仓库根目录执行 `./scripts/dev-check.sh` 和 `./scripts/link-dev.sh`，然后重启相应的 profile。
`link-dev.sh` 会修改当前用户的 DSH 开发配置。配置各插件的 Loom 服务端地址及独立账号凭据，
用测试会话验证消息投递。三个包的配置入口见 [README](../README.md)。

宿主冒烟需要 `DSH_CLI` 指向 DSH CLI，`DSH_SMOKE_FIXTURE` 指向仅含测试 profile 的临时 Home。
从开发链接退回原 profile 依赖时使用 `./scripts/unlink-dev.sh`。
