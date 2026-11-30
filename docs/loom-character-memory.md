# 角色包与私聊叙事记忆（P0）

> 对应工单：`docs/surfcore-arch-loom-alice-plan.md` 第一张工单。
> 改动只落在 `packages/loom-agent`（含 `lib/characters.js`、`lib/client.js`）和
> `packages/loom-runner` 的一行日志；Loom 协议、服务端、绑定链路都没有变。

## 1. 做了什么

给 Loom 的每一路绑定挂上「角色包」：名字、核心人格、语气，以及**只属于这一路**的叙事记忆。
打开开关后，每一轮走到 DSH 的人格提示从「账号共用一段 `personaPrompt`」变成：

```
你正在扮演「小咪」，并且只在本 Loom 会话里扮演她/他。

<角色包 persona>

语气：<角色包 tone>

【这段会话的回忆】下面是你和对方在本会话里的往来，只用于本会话；不要把它们说成别处发生的事。
- 11-25 对方：我最喜欢乌龙茶 → 你：记住了

不要把其他会话里的内容说成本会话的往事；本会话没发生过的，就是不记得。
```

开关关掉、这一路没选角色、角色被删、没有工作区绑定 —— 都**原样退回旧行为**
（`personaPrompt` 或唯一私聊工作区的 `AGENTS.md`）。这是结构上的退回，不是额外兜底分支。

## 2. 三个关键决定

### 2.1 记忆分「卡」和「档案」

| | 记忆卡 `*.card.json` | 追加档案 `*.jsonl` |
|---|---|---|
| 内容 | 最近 12 条往来（可注入） | 同样内容的完整流水 |
| 是否进提示词 | ✅ 每轮注入，按字数预算裁剪 | ❌ 永不注入 |
| 写方式 | 整份原子写（tmp + rename） | 只 append |
| 用途 | 让她记得最近聊过什么 | 以后查看 / 取证 / 迁移 |

分开的原因很直接：卡要每条消息都塞进上下文，必须小；档案要能长。混在一份 JSON 里，
迟早会出现「为了塞进提示词而删历史」或者「历史太大，每轮重写把文件写坏」。

### 2.2 隔离键是「账号 + 角色 + CID」

```
<DSH_HOME>/loom-characters/memory/<acct-uid>/<角色 id>/<cid>.card.json
<DSH_HOME>/loom-characters/memory/<acct-uid>/<角色 id>/<cid>.jsonl
```

- **账号**用服务端分配的 uid：换一把访问密钥还是同一个人，记忆不该断。
- **角色**用角色 id：A/B 切换时互不可见。
- **CID** 是 Loom 私聊/群聊 id：两个私聊即使用同一个角色，也各自只记得自己的事。

路径的每一段都做正则校验，挡掉 `../` 之类的目录穿越。

### 2.3 不同角色 → 不同的 DSH 会话

角色包里没有会话 id 时，`charSessions[角色]` 为空，这一轮会让 `loom-duty` 子进程
**在工作区里新建一条会话**；跑完把 id 记进 `charSessions[角色]`。切走再切回，
接着用那条会话 —— 人格、历史、游标都对得上。

有角色时**不**走「接工作区里最新的会话」那条路：那条会话可能属于上一个角色，
或者属于用户在浏览器里自己开的对话。

## 3. 一轮的时序（快照与记账）

1. **选会话之前**固定人格与记忆：`personaSnapshot(cid)` 读角色包 + 记忆卡，
   拼成这一轮的提示词。之后改角色/改记忆都不会影响正在跑的这一轮。
2. 按角色取 `charSessions[角色]`，决定续哪条会话；空则新建。
3. 子进程跑完（或宿主内投递完），`sendTurnTasks()` 发出回复并等 ACK。
4. **只有 ACK 之后**才 `recordTurn()` 记账：追加卡 + 档案，按 Loom 消息 id 去重。
5. 发送失败/超时 → 不记账；断线重放同一条 → 消息 id 已记过，不重复记账、也不重复投递。

两种“重试”都只产生一份记录：

- **入站重放**：`seen`/`resolved` 挡在入口，`recordTurn` 的 `seen` 再挡一道。
- **出站重试**：`client_msg_id` 幂等由服务端保证，本地记忆按 msgId 去重。

## 4. 状态目录

| 路径 | 内容 | 删掉的后果 |
|---|---|---|
| `<DSH_HOME>/loom-characters/index.json` | 角色包列表（名字/人格/语气） | 角色列表清空，绑定里残留的角色 id 会退回旧人格 |
| `<DSH_HOME>/loom-characters/memory/<账号>/<角色>/<cid>.card.json` | 可注入记忆卡 | 该会话失忆，档案还在 |
| `<DSH_HOME>/loom-characters/memory/<账号>/<角色>/<cid>.jsonl` | 追加档案 | 只是查不到历史，卡里的记忆还在 |
| `<DSH_HOME>/loom-characters/_deleted/…` | 删角色时挪走的记忆目录 | 无妨 |

全部跟着 `DSH_HOME` 走，隔离测试不会碰到真实 home。
`loom-agent-state.json` 的 `bindings[cid]` 多了两个字段：`character`、`charSessions`。

**读写失败的处理**：角色/记忆的读写全部包在 try 里，失败只写 `loom-agent.log`，
回复照常发出（`记忆记账失败…（回复已发出，不影响本轮）`）。卡写成功、档案没写成时，
记录留在卡里的 `archivePending`，下次写入一起补 append —— 补写前会先读档案尾巴按
稳定键去重，所以不会补出两份。

## 5. 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `charactersEnabled` | `false` | 角色包总开关。关掉 = 完全回到旧行为 |
| `characterMemoryMaxChars` | `1200` | 每轮注入记忆的字数上限（200–6000） |

两处都能改：设置页「角色」分组，或 `POST /api/loom-agent/config`。

## 6. HTTP 端点（设置页用）

全部挂在 `connection.fetch` 的共享路由下，由 DSH 统一做鉴权（`/api/loom-agent/*`）。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/loom-agent/characters` | 角色列表（摘要）、开关、每路的角色、有记忆的范围 |
| POST | `/api/loom-agent/characters` `{action:'get', id}` | 只读详情（人格全文） |
| POST | 同上 `{action:'create', name, persona, tone}` | 新建 |
| POST | 同上 `{action:'update', id, name?, persona?, tone?}` | 修改 |
| POST | 同上 `{action:'delete', id}` | 删除（记忆挪进 `_deleted`，相关绑定自动摘掉） |
| POST | 同上 `{action:'assign', cid, character?}` | 给一路选角色；空 = 取消 |
| GET | `/api/loom-agent/characters/memory?cid=&character=&archive=` | 查看记忆卡 + 档案尾巴 |
| POST | `/api/loom-agent/characters/memory` `{action:'note', text}` | 手动记一条 |
| POST | 同上 `{action:'set-entries', entries:[…]}` | 整体替换注入卡（档案不动） |
| POST | 同上 `{action:'clear', purge?}` | 清空注入卡；`purge:true` 连档案一起删 |

`assign` 在三种情况下拒绝：这一路正在跑一轮、还有没发出去的回复、角色不存在。
前两条是为了守住「旧轮次和出站任务处理完之后角色才生效」。

## 7. 验收（P0）

自测（不连服务端、不花 token、不碰 `~/.dsh`）：

```bash
node packages/loom-agent/tests/角色记忆.selftest.mjs
```

| 验收项 | 做法 | 结果 |
|---|---|---|
| 两个私聊同一角色，各自只回忆本会话 | 两个 cid、两个工作区，第二轮提示词只带自己的历史 | ✅ |
| A/B 角色切换 | 切到阿青：人格换、会话换、小咪记忆不进上下文；切回小咪：会话与历史恢复 | ✅ |
| 重启后人设与历史对应 | 第二个进程（`角色重启子进程.mjs`）用同一份 DSH_HOME 续跑 | ✅ |
| 断线重放只产生一份记录、一次投递 | 同一 msg_id 再推一遍：DSH 不多跑、Loom 不多发、记忆条数不变 | ✅ |
| 发送重试不重复记账 | 出站沿用 `replyKey` 幂等键，记忆按 msgId 去重 | ✅ |
| 记忆查看 / 编辑 / 清除入口 | `GET/POST characters/memory` 逐项断言 | ✅ |
| 关闭角色功能后现有聊天可用 | 关开关后人格回到 `personaPrompt`、回复照常 | ✅ |

真实链路（隔离 DSH_HOME + 两个测试 Loom 账号）的跑法与结果见
`docs/loom-character-memory-acceptance.md`。

## 8. 回滚

角色功能是**增量**的，最小回滚只需要一步：

```bash
# ① 关掉开关（立刻生效，重启后也保持）
POST /api/loom-agent/config  {"charactersEnabled": false}
# 或直接在 ~/.dsh/loom-agent.json 里写 "charactersEnabled": false 后重启 dsh
```

关掉之后，绑定里的 `character` 字段只是被忽略：仍然用工作区绑定、仍然走原来的
`personaPrompt` / `AGENTS.md`。记忆文件留在原处，不会再被读写。

要连代码一起回滚：

```bash
cd ~/Code/loom-project/dsh-plugin
git checkout -- packages/loom-agent/index.js \
                packages/loom-agent/lib/client.js \
                packages/loom-runner/index.js
rm -f packages/loom-agent/lib/characters.js
# 重启 dsh（HMR 不重载模块）
```

旧的状态文件仍然能读：`normalizeBindings()` 对多出来的 `character` / `charSessions`
字段是**忽略**的，不会因为回滚而报错或丢绑定。`loom-characters/` 目录可以直接留着，
也可以整目录删掉（只影响角色功能）。

## 9. 已知边界

- 记忆是**叙事、启发式**的：记原文 + 最近 12 条，不做重要度评分、不做遗忘曲线、
  不做向量检索。需要时再按 SurfCore 的记忆卡规则另开一单。
- 主动搭话（`speak-up`）和 `loom_ask` 这类**非“来信→回复”**的出站不记账：
  它们没有对应的入站消息 id，记进来会让“她记得自己突然说过什么”变得可疑。
- 一个角色绑定只认工作区（要有目录才能给每个角色新建会话）；只有裸会话 id 的绑定
  不能选角色。
- 角色删掉后，指向它的绑定会被清空，会话回到 `personaPrompt`；`_deleted/` 里的记忆
  不会自动恢复。
- 群聊记忆和私聊走同一套隔离键（`grp_*` 是独立 CID），P1 的“群聊拟人化”可以直接复用。
