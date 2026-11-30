# AGENTS.md · 在这个仓库里干活

给 AI agent（和三个月后的自己）的守则。动手前先读完这页，再读
`docs/architecture.md` 和 `docs/install-agent.md`。

## 部署与联调

遵循 [安装与首次使用](docs/install-agent.md)。部署到独立测试 profile，先用允许列表中的测试账号验证回复回到原会话，再验证未授权账号不会触发。运行中的 AI 遵循 [Loom 通道 Skill](skills/loom-channel/SKILL.md)，维护代码时按下文运行检查。

执行宿主冒烟前准备只含测试 profile 的 `DSH_SMOKE_FIXTURE`，并指向相应的 `DSH_CLI`。把真实账号、会话、凭据和原始日志留在运行环境。

## 这是什么东西

Loom 系列 DSH 插件的开发源，共三个包：

- `packages/loom-bridge` — 工具集（12 个 `loom_im_*`）。零依赖纯 ESM，`apply(ctx)` 里
  `ctx.tools.register`。
- `packages/loom-agent` — 常驻链路（WS 循环 + 每会话泳道 + `spawn` 子进程 + 设置页卡片）。
- `packages/loom-runner` — loom-agent 子进程里跑的一轮（环境变量进、stdout 出）。

它们连的是自建 Loom 服务（`http://127.0.0.1:18080`），服务端源码不在本仓库。

## 三条硬规则

1. **改完必须跑检查。**
   ```bash
   ./scripts/dev-check.sh && ./scripts/smoke-all.sh
   ```
   `node --check` 只查语法，查不出「引用了不存在的标识符」。那类错会让**整个 dsh 起不来**
   （`plugin tree failed to load`），而且只有下次重启才炸 —— 用户会以为是你把环境搞坏了。

2. **不要改 `package.json` 的 `name` / `dsh.id` / `version`。**
   `dsh.id` 是运行时的加载键和设置命名空间名，必须等于目录名；改了要连目录一起改。
   `dev-check.sh` 会拦这一条。

3. **不要碰 `~/.dsh/**/*.json`。** 里面是密钥、游标、绑定关系。
   不要读、不要复制进仓库、不要放进示例。要配置就在文档里写占位。

## 改哪里 → 怎么生效

| 改了什么 | 生效方式 |
|---|---|
| 已加载插件的 `index.js` | **重启 dsh**（HMR 只重载配置，不重载模块） |
| `cordis.patch.yml` 里**新增**一行 | 热监听，秒级 |
| `lib/client.js`（设置卡片） | `packages/loom-agent/sync.sh` + 重启／刷新 |
| `dsh.profile.bundles` | 重启 |

## 代码约定（跟现有代码保持一致，别引新风格）

- **零运行时依赖**：只用 Node 内置（`fetch` / `WebSocket` / `FormData` / `node:fs`）。
  `loom-agent` 里那三行 `await import('@deepseek-ai/…').catch(() => null)` 是**可选借用**，
  解析不到就降级 —— 不要让它们变成硬依赖。
- **工具返回错误不抛异常**：统一 `{ ok: false, error: e.message }`；成功是 `{ ok: true, ... }`。
- **注释写「为什么」，不写「做了什么」**。现有大段注释都是为了拦住下一个人重复踩坑
  （硬链接、EPIPE、写句柄、半开连接）。改动时保留它们，别顺手清理。
- **日志要落盘一份**：`appendFileSync(LOG_PATH, …)`。dsh 会把插件 stderr 收进自己的日志，
  出问题时终端里翻不到。
- **中文注释、英文工具描述**。工具 `description` 是给模型看的，用英文；注释和文档用中文。

## 五个已知坑（改代码时别踩回去）

1. **硬链接断裂**：`file:` 依赖是硬链接，编辑器保存换 inode → 运行时读旧内容，零报错。
   开发用 `link:`（`./scripts/link-dev.sh`），改 client 半跑 `sync.sh`。
2. **EPIPE 自喂**：`console.error` 抛错后，异常处理里再 `log()` 会自己喂自己，能刷出 GB 级
   日志并吃满 CPU。`consoleBroken` 那段别删。
3. **一会话一写句柄**：残留的 `dsh --profile loom-duty` 会让下一轮报
   `already owned by an active write handle`。
4. **连上 ≠ 通**：判活看「多久没收到任何帧」，不是看握手。90s 无帧就掐掉重连。
5. **agent 别自己调 `loom_bind`**：绑定时机会把会话卡住（已修，但别从 agent 侧触发）。
   绑定走设置面板或 `/api/loom-agent/bind`。

## 不启动 dsh 也能测

```bash
node scripts/fake-ctx.mjs bridge list                      # 12 个工具 + 参数
node scripts/fake-ctx.mjs bridge call loom_im_status '{}'   # 离线，LOOM_SERVER_URL 被顶到 127.0.0.1:9
LOOM_SERVER_URL=http://127.0.0.1:18080 node scripts/fake-ctx.mjs bridge call loom_im_capabilities '{}'
```

走的是 `apply()` + `execute()`，和生产同一条代码路径。`loom-agent` 用不了这招
（它需要 `agents` / `settings` 这些真 service），但有两条替代：

```bash
node "packages/loom-agent/tests/绑定链路.selftest.mjs"   # 假 ctx + 假服务端 + 假 dsh，不花 token
packages/loom-agent/smoke.sh                             # 真起一个隔离 dsh，验证插件能加载
```

自测覆盖的是「绑定工作区 → 一轮消息 → 回到 Loom」这条链：绑定时认下会话、
会话在宿主里活着就直接投递、写句柄被占时只重试目标会话、同一会话两路串行。
它在系统临时目录里跑（`DSH_HOME` 指过去），不碰 `~/.dsh`，也不连真服务端。

## 提交前清单

- [ ] `./scripts/hygiene.sh`（权限 / shell 语法 / python 编译 / CRLF）
- [ ] `./scripts/dev-check.sh`
- [ ] `./scripts/smoke-all.sh`
- [ ] 改过 `lib/client.js` → `packages/loom-agent/sync.sh`
- [ ] 没有 `*.bak-*`、没有 `~/.dsh` 的 json/log
- [ ] 文档里提到的路径与实际一致（改文件名时一起改 README / docs）

## 别做的事

- 别把 `~/.dsh` 整个复制进仓库（含密钥、含会话）。
- 别为了「统一风格」重排 `index.js`。它刻意是单文件、按「配置 → 传输 → 路由 → 工具」分段，
  重排会让 `git diff` 失去意义，也容易在搬代码时漏掉闭包变量。
- 别在 `loom-bridge` 里加第三方依赖。它的卖点之一就是「装到哪个 profile 都不用装依赖」。
- 别把 Loom 服务端的代码搬进来。它是独立产品，有自己的 git。
