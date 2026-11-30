# Loom-DSH

Loom-DSH 是自用聊天程序 Loom 的 DSH 桥接。它让 DSH 智能体在 Loom 中收发群聊和私聊消息，也能把 Loom 会话绑定到指定的 DSH 会话或工作区。

```
Loom 服务端（默认端口 18080）
   ├── loom-bridge    工具集：agent 想发消息才动（12 个 loom_im_*）
   ├── loom-agent     常驻链路：别人发过来就起一轮（10 个 loom_* + 设置页卡片）
   └── loom-runner    loom-agent 的子进程执行体（profile: loom-duty）
```

一个 `loom-channel` skill 教运行中的 agent 怎么在这个链路里说话（谁在说话、群里怎么 @、哪些工具别碰）。

细节：`docs/architecture.md`（拓扑 + 一次回话的完整路径 + 失效模式）。

## 安装与开发

从源码接入 DSH 见 [安装与首次使用](docs/install-agent.md)。以下命令从仓库根目录执行，用于本地开发。

```bash
./scripts/hygiene.sh        # 权限、shell/python 语法、CRLF
./scripts/dev-check.sh      # node --check + 动态 import + 元数据一致性
./scripts/smoke-all.sh      # 各起一个隔离 dsh，验证插件真能加载

./scripts/link-dev.sh       # 让 ~/.dsh 直接读这个仓库（link: 符号链接）
# 重启 dsh
dsh --profile web
```

`link-dev.sh` 之后改代码就是改运行时；不重启 dsh 不会生效（HMR 只重载配置，不重载模块）。

[AI 维护入口](AGENTS.md) · [运行时 AI 使用指南](skills/loom-channel/SKILL.md)

## 目录

```
.
├── packages/
│   ├── loom-bridge/        0.2.0  工具集。零依赖纯 ESM，README 里是完整的设计说明
│   ├── loom-agent/         0.3.2  常驻链路。index.js（传输/路由/一轮对话）
│   │   └── lib/client.js          设置页卡片（手写 __ModuleLoader__ 工厂，无构建链）
│   └── loom-runner/        0.1.0  一次性 runner，环境变量 + stdout 契约见包内 README
├── skills/loom-channel/                SKILL.md（装到 ~/.dsh/skills/loom-channel）
├── scripts/
│   ├── dev-check.sh     语法 / 导出 / 元数据 / 卫生
│   ├── smoke-all.sh     跑两个包的隔离冒烟
│   ├── link-dev.sh      profile 依赖指向仓库（开发模式）
│   ├── unlink-dev.sh    还原
│   ├── sync-from-live.sh 运行时 → 仓库（收编历史上直接改运行时的改动）
│   ├── sync-to-live.sh   仓库 → 运行时副本（发布模式）
│   ├── profile-link.py  link/unlink/status 的实现
│   ├── fake-ctx.mjs     不启 dsh，用假 ctx 直接跑 loom-bridge 的工具
│   └── hygiene.sh       权限 + 脚本语法 + CRLF
├── docs/
│   ├── architecture.md        拓扑、数据流、状态文件、四个失效模式
│   ├── loom-protocol.md        登录 / WS 帧 / REST 端点 / 工具映射
│   └── install-agent.md       从源码安装
└── AGENTS.md                   给 AI agent 的仓库守则（先读这个再动手）
```

## 三个包的分工（别混）

| | loom-bridge | loom-agent | loom-runner |
|---|---|---|---|
| 类比 | 手 | 耳朵 + 嘴 | 那口气 |
| 谁触发 | agent 主动调工具 | 服务端 WS 推送 | loom-agent `spawn` |
| 装着位置 | `~/.dsh/plugins/loom-bridge` | `~/.dsh/profiles/web/plugins/loom-agent` | `~/.dsh/profiles/loom-duty/plugins/loom-runner` |
| 配置文件 | `~/.dsh/loom-bridge.json` | `~/.dsh/loom-agent.json` + 设置命名空间 | 全是环境变量 |
| 详细文档 | [packages/loom-bridge/README.md](packages/loom-bridge/README.md) | [packages/loom-agent/README.md](packages/loom-agent/README.md) | [packages/loom-runner/README.md](packages/loom-runner/README.md) |

**每个包一把密钥。** 一把密钥 = 一台设备身份；共用会把 WS 推送互相顶掉。

## 两种模式

| | 开发（`link:`） | 发布（`file:`） |
|---|---|---|
| 切换 | `./scripts/link-dev.sh` | `./scripts/unlink-dev.sh` |
| node_modules 里 | 符号链接 → 仓库 | 硬链接/复制 |
| 改源码 | 立刻生效（重启 dsh 后） | 要 `sync.sh` / 重装 |

为什么默认用 `link:`：`file:` 被 pnpm 处理成**硬链接**，编辑器保存会换 inode，链接断掉而
`exports` 照样指过去 —— 表现是「改了没生效」且零报错。这个坑在 `packages/loom-agent/sync.sh`
的注释里记着。

`link-dev.sh` 会备份 profile 的 `package.json`（`.bak-loom-dsh-<时间戳>`），`unlink-dev.sh`
从最近一份还原。`~/.dsh/plugins/loom-bridge`、`~/.dsh/profiles/web/plugins/loom-agent` 这些
旧副本**没有删** —— 它们只是不再被依赖引用，留着当回滚点。

## 固定的开发循环

```bash
# ① 改 packages/…
./scripts/dev-check.sh        # 语法过了，但查不出「引用了不存在的标识符」
./scripts/smoke-all.sh        # ← 这个才查得出。失败了会让整个 dsh 起不来
packages/loom-agent/sync.sh   # 只在改过 lib/client.js 时需要
dsh --profile web             # 重启
```

## 不在这个仓库里的东西

| 东西 | 在哪 | 为什么没进来 |
|---|---|---|
| Loom 服务端（Go） | 独立的 Loom 服务端仓库 | 独立产品，有自己的 git 与设计文档；协议速查见 `docs/loom-protocol.md` |
| 客户端（Flutter / Linux / APK） | 独立的 Loom 客户端目录 | 同上 |
| 运行时状态与密钥 | `~/.dsh/loom-*.json`、`~/.dsh/loom-agent.log` | 含密钥与游标，`.gitignore` 已挡 |
| 历史快照 `*.bak-*` | 原运行时目录 | 十几个中间版本，属于噪音；真实历史交给 git |

## 版本与改动

| 包 | 版本 | 来源 |
|---|---|---|
| loom-bridge | 0.2.0 | `~/.dsh/plugins/loom-bridge` |
| loom-agent | 0.3.2 | `~/.dsh/profiles/web/plugins/loom-agent` |
| loom-runner | 0.1.0 | `~/.dsh/profiles/loom-duty/plugins/loom-runner` |
| loom-channel (skill) | — | `skills/loom-channel` |

## 桥接配置

- 两个插件均可用 `LOOM_SERVER_URL` 指定服务地址，用 `LOOM_ACCESS_KEY` 指定访问密钥。非空环境变量优先于对应插件的配置，旧版环境变量 `QQM0_URL` 和 `QQM0_KEY` 作为迁移兼容入口。
- 同一 DSH 进程里的两个插件需要各自的设备密钥时，请分别写入各自的配置文件。进程环境里的 `LOOM_ACCESS_KEY` 会同时覆盖两边。
- 冒烟脚本接受 `DSH_CLI` 和 `SMOKE_LOOM_SERVER_URL`。默认使用回环地址 `http://127.0.0.1:9`，避免测试连到日常使用的服务。
- 通道说明现用 `loom-channel`。已安装旧名称的 DSH 环境需要更新技能引用，并停用旧的技能副本，避免重复加载。

## 五个坑，先记住

1. **连上 ≠ 通**：WS 握手只说明 TCP 活着。25s ping，90s 无任何帧就重连，重连按游标补历史。
2. **HMR 只重载配置**：改源码必须重启 dsh；只有「往 patch 层插一个新插件」是秒级。
3. **`dsh.id` 必须等于目录名**：否则设置命名空间挂不上，卡片全灰且没有报错。
4. **EPIPE 会自喂**：`console.error` 抛错后异常处理里再写日志，实测能刷 2G 日志、吃满 CPU。
   `loom-agent/index.js` 里的 `consoleBroken` 就是拦这个的，别删。
5. **一个会话只能有一个写句柄**：残留的 `dsh --profile loom-duty` 进程会让下一轮报
   `already owned by an active write handle`。

## 许可

各包 package.json 声明 MIT（loom-runner 是 private 内部包）。
