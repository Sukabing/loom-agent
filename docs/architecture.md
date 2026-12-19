# 架构：三个包、一个服务端

```
                        ┌──────────────────────────────────────────┐
                        │  Loom 服务端                             │
   HTTP/WS :18080  ◄──► │  /api/*  +  WS 帧协议（cmd 1001…3008）    │
                        │  独立部署的 Loom 服务     │
                        └───────────────┬──────────────────────────┘
                                        │
             ┌──────────────────────────┴───────────────────────────┐
             │                                                      │
   ┌─────────▼──────────┐                              ┌────────────▼─────────┐
   │  loom-bridge       │  工具集（手）                 │  loom-agent          │  常驻链路（耳朵）
   │  ~/.dsh/plugins/…  │  agent 想发才动               │  web profile         │  别人发就动
   │  12 个 loom_im_*   │                               │  10 个 loom_* 工具     │
   └────────────────────┘                               │  + 设置页卡片(client) │
                                                        │  + /api/loom-agent/* │
                                                        └────────────┬─────────┘
                                                                     │ spawn（每轮一个进程）
                                                        ┌────────────▼─────────┐
                                                        │  loom-runner         │
                                                        │  profile: loom-duty  │
                                                        │  一次带预设的会话轮   │
                                                        └──────────────────────┘
```

`loom-bridge` 和 `loom-agent` 分别连接 Loom 服务。两者各自使用访问密钥和设备身份，以免 WebSocket 推送被另一端抢占。`loom-runner` 只执行 DSH 会话轮次，由 `loom-agent` 负责和 Loom 通信。

## 职责边界

| | loom-bridge | loom-agent | loom-runner |
|---|---|---|---|
| 形态 | 工具集 | 常驻链路 + 工具 + HTTP 端点 | 插件（子进程内） |
| 谁触发 | agent 主动调用 | 服务端推送 | loom-agent spawn |
| 装着在哪 | `~/.dsh/plugins/loom-bridge` | `~/.dsh/profiles/web/plugins/loom-agent` | `~/.dsh/profiles/loom-duty/plugins/loom-runner` |
| 走的 profile | web | web | loom-duty |
| 外部依赖 | 无（Node 内置 fetch/WebSocket/FormData） | 无（可选借用 `@deepseek-ai/*`，解析不到就降级） | 无 |
| 配置 | `~/.dsh/loom-bridge.json` | `~/.dsh/loom-agent.json` + 设置命名空间 | 全靠环境变量 |

## 一次「别人发消息 → agent 回话」的完整路径

1. **推送**：WS 收到 `cmd=3001`（NewMessage）。
2. **过滤**：`seen` 集合按 `cid:msg_id` 去重；`allow` 白名单（空 = 谁都不回，fail-closed）；
   群聊按 `groupReply` 决定（`mention` 只在被 @ 时回）。
3. **补拉与恢复**。按会话序号补拉历史。待处理任务记录在持久化收件箱，启动时重放尚未完成的任务；
   超过 1 天还没投递成功的任务会被取消（移进 done），不再重放。
4. **找泳道**：`lanes: Map<cid, {handle, agent, busy, queue}>` —— 一会话一条泳道，
   同一个 DSH 会话的执行还受会话锁保护。队列满时发忙碌提示，任务留在持久化收件箱。
5. **定执行者**：锁文件 `~/.dsh/loom-agent-lock.json`（pid + ts，30s 内有效）决定
   哪个宿主进程当 driver，避免同一把密钥被两个 dsh 进程同时驱动。
6. **选会话**。显式会话绑定保持固定。工作区自动绑定优先使用最近在浏览器打开的未归档会话，未记录过访问时按会话文件最后写入时间排序。工作区无可用会话时在该目录新建。
7. **投递**。活跃会话直接调用 `followup`，其它会话由 `loom-duty` 恢复或创建。入站原文和回复指引作为两个文本块写入同一条用户消息，确认事件并 flush。
8. **回写**。模型调用 `loom_reply` 提交本轮正文。未调用工具时兼容普通助手正文。Loom Agent 用原始 CID 发送，群聊按本轮发信人补 @，等待服务端确认。
9. **记账**：`handled++` / `replied++`，写 `~/.dsh/loom-agent.log`。

关键判据：**连上 ≠ 通**。WS 握手只说明 TCP 活着。25s ping，90s 内一帧都没收到就当
半开连接，主动掐掉重连；重连后按 `cursor` 补一遍历史，收件箱保留待处理任务和最近的完成记录。

## 数据与状态文件

| 路径 | 谁写 | 内容 | 删掉的后果 |
|---|---|---|---|
| `~/.dsh/loom-bridge.json` | 人 | baseUrl / key / 设备三件套 | 插件按环境变量或默认值跑 |
| `~/.dsh/loom-agent.json` | 人 + 设置页 | 同上 + enabled / allow / maxQueue / groupReply… | 设置页回默认 |
| `~/.dsh/loom-agent-state.json` | loom-agent | `cursor`、`bindings` | 相当于从头补一遍历史；绑定丢失 |
| `~/.dsh/loom-agent-inbox.json` | loom-agent | 待处理任务、回复去重标识和近期完成记录 | 丢失本地重放记录 |
| `~/.dsh/loom-agent-lock.json` | loom-agent | driver pid + 时间戳 | 无妨，下轮重选 |
| `~/.dsh/loom-agent.log` | loom-agent | 每轮一行（含失败原因） | 无妨 |
| `~/.dsh/loom-characters/index.json` | loom-agent | 角色包（名字 / 人格 / 语气） | 角色列表清空；绑定里残留的 id 退回旧人格 |
| `~/.dsh/loom-characters/memory/<账号>/<角色>/<cid>.card.json` | loom-agent | 可注入的记忆卡（最近 12 条） | 该会话失忆，档案还在 |
| `~/.dsh/loom-characters/memory/<账号>/<角色>/<cid>.jsonl` | loom-agent | 追加档案（全部往来，带 `kept` 标记，不注入） | 只是查不到历史 |

日志为什么另外落盘：dsh 会把插件 stderr 收进自己的日志，出问题时在终端里翻不到。

## 设置页（client 半）

`packages/loom-agent/lib/client.js` 是手写的 `window.__ModuleLoader__` 工厂格式，
**不带构建链**，只 `require('react')`，样式全用 inline style。

- 命名空间名 `NS = 'loom-agent'` 必须与 loader entry 的 id 完全一致。
- 每个字段是受控输入：编辑时留在本地 draft，**失焦才写穿** —— `scope.set` 每次都走
  revision 栅栏 + Host 校验 + 持久化，逐字符写会触发几十次写。
- 改这个文件之后**必须**跑 `packages/loom-agent/sync.sh`：pnpm 的 `file:` 依赖是硬链接，
  编辑器保存会换 inode，`exports["./client"]` 那条路会静默读到旧内容。

## 四个反复踩到的失效模式

1. **硬链接断裂**（`file:` 依赖）：改了没生效、无报错。→ 用 `link:` 开发模式，或跑 `sync.sh`。
2. **EPIPE 自喂**：dsh 重启/终端关闭后 `console.error` 抛 EPIPE；异常处理里再 `log()` 会自己
   喂自己，实测能刷出 2G 日志、CPU 打满。代码里 `consoleBroken` 就是拦这个的，别删。
3. **HMR 只重载配置，不重载模块**：改源码必须重启 dsh；改 patch 层 insert 新插件才秒级生效。
4. **会话写句柄冲突**：同一 session 被两个进程 resume → `already owned by an active write handle`。
   查残留的 `dsh --profile loom-duty` 进程。
