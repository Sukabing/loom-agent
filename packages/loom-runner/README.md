# loom-runner · loom-agent 的一次性执行体

这个包不是给人用的工具，是 **loom-agent 的子进程轮子**。

`loom-agent` 收到一条该回的消息后，会 `spawn` 一个 dsh 子进程，把「这一轮要说什么」
交给它，等它把回复正文打到 stdout。`loom-runner` 就是这个子进程里挂的插件。

```
loom-agent（常驻，跑在 web profile）
   └─ spawn: dsh --profile loom-duty
        └─ loom-runner.apply()
             ├─ resume 会话（或新建）
             ├─ followup(LOOM_PROMPT)
             ├─ whenIdle()
             └─ stdout: LOOM_RESULT={"sessionId":"…","text":"…"}
```

## 为什么不用自带的 headless

`@deepseek-ai/dsh-headless` 里有一句硬断言：

```js
if (preset !== void 0) throw new Error(`session ... runs under agent preset ...`)
```

它不组装预设名册，所以任何记着 `rainbow`（或任何命名预设）的会话都进不去。
`resume` 本身并不管预设 —— 预设名对它只是会话头里的一个字段。于是这里换成普通
profile + 自己的 runner：既能续上带预设的会话，又保留进程隔离（崩只崩这一轮）。

## 环境变量契约

| 变量 | 必需 | 说明 |
|---|---|---|
| `LOOM_PROMPT` | 是 | DSH 系统提示词中的回复指引。空则退出码 2 |
| `LOOM_MESSAGE` | 是 | JSON 编码的 Loom 原文，写入唯一的用户文本块 |
| `LOOM_WORKSPACE` | 是 | 工作区的规范路径，用于核对会话头的 cwd |
| `LOOM_CID` | 是 | 原始 Loom 会话 ID，用于生成稳定的来信消息 ID |
| `LOOM_SESSION_ID` | 否 | 空值会在绑定的工作区新建会话。有值会恢复指定会话 |
| `LOOM_PRESET` | 否 | 新建会话时写进 `meta.agentPreset`。之后 resume 自动沿用 |
| `LOOM_TIMEOUT_MS` | 否 | 默认 180000，最小 5000 |
| `LOOM_DEBUG` | 否 | 置 1 时把 `assistant/attempt` / `step/end` / `turn/end` 打到 stderr |

## stdout 契约（loom-agent 依赖它，改动等于改协议）

```
LOOM_RESULT={"sessionId":"session-loom-…","text":"第一段\n\n第二段"}
```

Runner 确认 `user/message` 事件并完成 `sessions.flush` 后输出结果。Runner 匹配来信的用户消息 ID。每次空参数 `loom_reply()` 按顺序登记一段已写入 DSH 的助手正文。对应回合结束并落盘后，Runner 返回登记的 `tasks`，桥接保存后逐条发送并等服务端确认。退出码 `0` 表示会话落盘成功，`2` 表示未能完成。

## 两个实现细节

**400ms 延迟**：`setTimeout(main, 400)` —— resume 需要 agent 工厂已经就位。整棵树装完
才动手，否则拿到的是半装配的 service。

**预设要 select 一次**：新建会话只在 `meta` 里记了名字，插件树还没挂。官方路径是首轮
之前 `agentPresets.select(agent, preset)`，它会组装 roster 并写入 `agent-preset/selected`
事件。代码里已经这么做了；配置了预设但服务未就绪时，本轮报错并退出。

## 已知故障

| 现象（stderr / loom-agent.log） | 原因 | 处置 |
|---|---|---|
| `runner 没有返回有效的会话结果` | runner 版本或结果协议不匹配 | 看 `LOOM_DEBUG=1` 的事件序列 |
| `session "..." is already owned by an active write handle` | 上一轮子进程没退干净，同一会话被两个写句柄占 | 确认没有残留 `dsh --profile loom-duty` 进程；必要时换一个 workspace 绑定 |
| `超过 180000ms 还没跑完` | 模型/网络卡住 | 提高 `LOOM_TIMEOUT_MS`，或先查 web profile 那侧是否也卡 |

手工复现一轮：

```bash
cd packages/loom-runner
LOOM_MESSAGE='"你好"' LOOM_PROMPT='直接在 DSH 回复当前聊天'  LOOM_DEBUG=1 LOOM_TIMEOUT_MS=60000 \
  dsh --profile loom-duty
```
