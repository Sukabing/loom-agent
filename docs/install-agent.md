# 从源码接入 DSH

准备可连接的 Loom Server、Node.js 22.19 或以上、Python 3、pnpm，以及能独立启动的 DSH。先用两个测试客户端确认 Loom 可以双向收发。[Loom 首次联调指南](https://github.com/Sukabing/loom-project/blob/main/docs/quickstart.md)

## 安装

1. 在独立的 DSH 运行目录配置 `web` 与 `loom-duty` profile，使宿主能启动且测试模型可用。将 `DSH_HOME` 指向这个测试目录的绝对路径。
2. 从本仓库根目录运行 `./scripts/dev-check.sh` 和 `./scripts/link-dev.sh`。链接脚本会修改该目录里的 profile 依赖并运行 pnpm。Agent 和 Bridge 装在 `web`，Runner 装在 `loom-duty`。链接模式需要保留本仓库工作区。
3. 用同一个 `DSH_HOME` 重启 `dsh --profile web`。在 DSH 的「设置 → Loom Agent」填入 Loom 服务端地址和专用访问密钥，先关闭自动回话。如果使用 Bridge，请为它另发一把密钥，并在单独的配置文件里填写。避免用进程级密钥覆盖两个插件各自的配置。[Agent 配置](../packages/loom-agent/README.md) · [Bridge 配置](../packages/loom-bridge/README.md)

## 首次使用

1. 给发消息的测试用户设置账号 ID，把该 ID 加到 Agent 的允许列表。通过客户端建立测试用户和 Agent 账号之间的私聊。
2. 在「设置 → Loom Agent → 绑定」选中该测试私聊，填入测试工作区，按需选择已有 DSH 会话。确认服务端连接和绑定正常后开启自动回话。
3. 从客户端发一条测试消息。确认 DSH 收到，回复回到原 Loom 私聊。再用未加入允许列表的测试账号发一次，确认它不会触发自动回复。
4. 如需让绑定会话中的 AI 按 Loom 通道回话，把仓库中的 `skills/loom-channel` 装入对应 DSH 环境的技能目录，并在测试会话中确认可用。[运行时用法](../skills/loom-channel/SKILL.md)

若插件未加载，检查 `DSH_HOME`、profile 依赖和宿主日志。若能连接但不回复，检查自动回话开关、允许列表、会话绑定和模型可用性。临时停用可关闭自动回话。需要恢复开发链接前的 profile 依赖时，在同一个 `DSH_HOME` 下运行 `./scripts/unlink-dev.sh` 并重启宿主。

维护者可运行 `./scripts/smoke-all.sh`。设 `DSH_CLI` 为 CLI 入口，`DSH_SMOKE_FIXTURE` 为仅含测试 `.dsh` profile 的临时 Home，避免使用日常 profile。[维护与验证约定](../AGENTS.md)
