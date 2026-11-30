# loom-agent · 让 agent 常驻在线

将 Loom 账号接入 DSH，接收消息并回复：
别人发过来 → 起一轮 agent → 回复自动写回去。

---

## 一、和 loom-bridge 的区别

两个插件都在同一个 Loom 服务上，但定位完全相反：

| | `loom-bridge` | `loom-agent` |
|---|---|---|
| 形态 | **工具集** | **常驻链路** |
| 谁发起 | agent 想发消息才动 | 别人发过来就动 |
| 有没有人问 | 没人问就永远不看 | 一直挂着 |
| 适合 | 「帮我给谁发句话」 | 「这个号有人守着」 |

`loom-bridge` 是手，`loom-agent` 是耳朵。

两者**不能共用一把密钥** —— 各是各的设备身份，会把推送抢掉。

---

## 二、传输设计

传输设计包括连接复用、重连、补拉和去重：

| 纪律 | 那边的做法 | 这里的做法 |
|---|---|---|
| 常驻进程 | `node src/bridge.js` 一直跑 | `apply()` 里起 WS 循环，`ctx.effect` 负责卸载 |
| 单飞连接 | 一个 `connecting` promise | `st.connecting`，并发调用只连一次 |
| 退避重连 | 指数 + 抖动 | 500ms × 2ⁿ，封顶 30s，抖动一半 |
| 健康度 | 心跳 `status.good` + `lastPacketAt` | 25s ping；90s 无任何帧视为半开连接，主动掐掉重连 |
| 补历史 | `after_seq` 游标 | 重连后遍历会话，`?after_seq=<游标>` 补一遍 |
| 去重 | `message_id` | `cid:msg_id` 集合 + `client_msg_id` 幂等键 |
| 每会话路由 | `session-router.mjs` 纯函数查表 | `lanes: Map<cid, 泳道>`，一会话一 agent |
| 绑定单位 | （无） | `bindings: cid → 工作区目录`，会话按"最新"自动接 |
| 回写幂等 | 记 `message_id` 再核对 | ack + `client_msg_id`，超时重发不产生重复 |

两条**不那么显然**的：

- **连上 ≠ 通。** WS 握手成功只说明 TCP 活着。真正的判据是「多久没收到任何帧」——
  ping 的 pong、推送、ack 都算。90 秒什么都没有就当半开连接处理。
- **不只信推送。** 断线期间的消息永远不会重发，所以每次（重）连都要按游标补一遍历史。
  游标落盘在 `~/.dsh/loom-agent-state.json`，进程重启也接得上。

---

## 三、配置

`~/.dsh/loom-agent.json`：

```json
{
  "baseUrl": "http://127.0.0.1:18080",
  "key": "<Loom 访问密钥>",
  "deviceUuid": "dsh-agent-001",
  "deviceFp": "dsh-agent-hw",
  "deviceName": "DSH Agent",
  "platform": "linux",
  "enabled": false,
  "allow": [],
  "maxReplyChars": 3500,
  "maxQueue": 4,
  "replyPrefix": "",
  "markRead": true
}
```

| 字段 | 说明 |
|---|---|
| `enabled` | **自动回话总开关**。`false` 时照样连、照样维护健康度，只是不驱动 agent |
| `allow` | 谁能触发 agent。**空数组 = 谁都不行**（fail-closed）。填账号 ID，如 `["alice"]`；兼容期也可填旧短码 |
| `allowLegacyAlias` | 默认 `true`。旧 alias 正式停用后设为 `false`，白名单只按 `from_custom_id` 匹配 |
| `maxQueue` | 单会话排队上限，超了直接回「忙」 |
| `maxReplyChars` | 回复截断长度（服务端上限 5000） |
| `markRead` | 收到就标记已读 |
| `charactersEnabled` | 角色包总开关（默认 `false`）。关掉时人格只认 `personaPrompt` / `AGENTS.md` |
| `characterMemoryMaxChars` | 每轮注入的角色记忆字数上限（默认 1200，200–6000） |

### 密钥

**必须单独发一把**，不要和手机 或其他接入端 共用：

请在 Loom 服务端为此接入端签发独立密钥。

拿到密钥后填进配置，`enabled` 先留 `false`。

---

## 四、装上

```bash
cd ~/.dsh/profiles/web/plugins/loom-agent
# 已经装好了，重装时用：
cd ~/.dsh/profiles/web && pnpm add file:./plugins/loom-agent
```

`~/.dsh/profiles/web/package.json` 里要有两处：

```jsonc
{
  "dependencies": { "loom-agent": "file:./plugins/loom-agent" },
  "dsh": { "profile": { "bundles": [ /* ... */ "loom-agent" ] } }
}
```

然后**重启 dsh**。验证：

```bash
dsh --profile web --dump-config | grep -A2 "id: loom-agent"
# - id: loom-agent
#   name: loom-agent
```

### 为什么不能靠热重载

`dsh --profile web` 的 patch 层（`~/.dsh/profiles/web/cordis.patch.yml`）是**热监听**的，
往里面加一条 `insert` 能在 200ms 内挂上新插件。

但 `dsh-base` 把 HMR 挂成了 `root: []` —— **只重载配置，不重载模块源码**。
所以：

| 动作 | 需要重启？ |
|---|---|
| 改 patch 层，插入一个**新**插件 | 不用，秒级 |
| 改一个已加载插件的**源码** | 要 |
| 改 `dsh.profile.bundles` | 要 |
| 改 `config`（本插件的 json） | 不用，但本插件在 `apply()` 时读一次，所以实际上要重挂 |

---

## 五、验证

```bash
# 1. 链路通不通
loom_status  →  { wsOpen: true, silentMs: < 30000, myAlias: "a004" }

# 2. 手动问一句（绕过白名单，走同一条泳道）
loom_ask { to: "a001", text: "在吗" }
   → { ok: true, cid: "c2c_1_4", reply: "在。" }
```

`silentMs` 是最有用的一个数字：它不是「连接了多久」，而是「多久没收到帧」。
小于 30s 说明链路真的活；超过 90s 插件会自己掐掉重连。

---

## 六、工作区绑定（联系上下文）

未绑定的私聊可使用临时 Agent。群聊须先绑定工作区，未绑定时会在群里提示。

要把某一路 Loom 会话绑到某个项目上，**在设置页里操作**：

> 设置 → 侧栏「Loom Agent」→ 分组「绑定」

1. 左边填私聊短码、群短码或会话 ID，也可以直接从列表选择 Agent 已加入的群。
2. 右边填**工作区目录**（`/home/you/project` 或 `~/project`）——
   下面会把本机出现过的工作区列成小药丸，点一下就填
3. 若要固定到已有会话，点击「选择 DSH 会话」，选中的会话会带入它的工作区。然后点「绑定」。

绑完之后这一路的每条消息都在那个目录里跑：接着它**最新的那条会话**，那儿还没有会话就在里面新建一条。
绑成功会显示 `已绑定 c2c_1_2 → /home/…（接着用 session-…）`，下面列出所有绑定，每条右边有「解绑」。

同一 Loom 账号的私聊与群聊共用「回话人格」。未填写时，旧版的工作区人格从唯一的私聊绑定工作区的 `AGENTS.md` 读取。如果人格来自 DSH 预设，在「回话」填写该预设 ID，并分别选择使用该预设的私聊和群聊会话。已开始的 DSH 会话不能更换预设，遇到预设不一致时请选择一条匹配的会话。群聊与私聊可分别固定到各自的 DSH 会话。

### 为什么绑工作区，不绑会话

老做法是绑一条具体会话（`session-<uuid>`）。三个问题：

1. **会话会老**。用户把那条会话归档、换个话题重开，Loom 那头就断在一条死会话上。
2. **每换一个项目就要重绑一次**。绑定关系跟着项目走才对，跟着某一次对话走是错的。
3. **绑会话要"试开一次"来验证**。`resume` 在同进程里跟浏览器正开着的会话抢写权时会卡死
   （既不返回也不抛错，连 `withTimeout` 的定时器都等不到），表现是「一点绑定就死机」。

绑目录之后：目录写了 `~` 会展开、绑定时校验存在性；目录被删了会明确报
「绑定的工作区不存在」而不是静默退回临时会话（那会让人以为还连着那个项目）。

### 绑定会话与投递

- 工作区绑定每轮优先选择浏览器最近打开的未归档会话。没有访问记录时，使用会话内容的最后写入时间。
- 显式绑定会话时固定使用该会话。工作区无候选时，在其规范化目录新建并登记会话。
- 如果宿主已经打开目标会话，直接投递。否则由 `loom-duty` 恢复会话。写句柄冲突只重试相同的会话。
- 原文和 `loom_reply` 指引作为两个文本块进入 DSH。Loom Agent 确认消息写入并完成持久化后，再向原 Loom 会话发送回复。

### 为什么要有这个面板

浏览器调不到 host 的 tool（`loom_bind` 那些只有 agent 能调），
所以插件自己挂了几个 HTTP 端点给页面用：

| 端点 | 作用 |
|---|---|
| `GET /api/loom-agent/state` | 当前绑定（`bindings` 结构 + `bindingsText` 人话）、每条泳道状态、连接情况 |
| `GET /api/loom-agent/workspaces` | 本机工作区：路径 / 会话条数 / 目录还在不在 / 是否已登记 |
| `GET /api/loom-agent/sessions` | 磁盘上的 DSH 会话（最多 40 条，带 `title` / `cwdExists`） |
| `POST /api/loom-agent/bind` | `{ alias \| cid, workspace, session? }` |
| `POST /api/loom-agent/unbind` | `{ cid }` |

HTTP 接口注册在 DSH 共享 `/api` 下，由 DSH 校验浏览器会话和来源。浏览器切换会话时，客户端通过 `POST /api/loom-agent/visit` 记录最近访问的会话。

### 会话标题从哪来

标题不在会话文件的 header 里，而是事件流里的 `session/title`：

```json
{"type":"session/title","data":{"title":"帮我总结Loom 的使用方法","source":{"kind":"fallback"}}}
```

日志是 **zstd 压缩的 jsonl**，所以 `readSessionTitle` 边上边解压、读到那一行就 `break`
—— 整份解压一个 1MB 日志要几百毫秒，读一行只要十几毫秒（实测 11ms）。
40 条分 6 个一组并发读，并按 `路径|mtime` 缓存，列表刷新不会重复解压。

没有标题的老会话退回 uuid 片段（`725be463`）。

### 绑定后的消息投递

宿主里已经打开的会话直接接收 `followup`。会话未打开时，由 `loom-runner`
在独立的 `loom-duty` profile 中恢复或创建会话。这两条路径都将回复交回
`loom-agent`，再发送到原来的 Loom 会话。

回复由 `loom_reply` 提交。模型只输出普通助手正文时，桥接端可代发正文。
同一 DSH 会话的轮次串行执行，避免并发争用会话日志的写句柄。

### 两个必须知道的坑

**① `render` 必须返回内容块数组**

```js
// 对：直接返回数组
const objOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
}

// 错：多包一层 { content: [...] }
render: (_a, v) => ({ content: [{ type: 'text', text: ... }] }),
```

包一层之后宿主会对返回值本身做迭代，**每个工具**都报
`Error: content is not iterable` —— agent 拿不到任何工具结果，
只能把"我试了、失败了"写进对话，于是看起来像「只思考不输出」。

**② 一个 dsh 只该有一个身份**

多个接入端 各用一把钥匙时，对方列表里会看到三个人
（`a003` / `a004` / `a002`），因为每把钥匙都是一个独立用户。

现在两个插件共用 `a003`，各占一个**设备位**（`dsh-bridge-001` / `dsh-agent-003`）：

```json
{ "key": "<Loom 访问密钥>", "deviceUuid": "dsh-agent-003", "deviceFp": "dsh-agent-hw-3" }
```

服务端一账号多设备（默认 3），所以两个 WS 连接可以同时在同一个 uid 上，
对外只有一个人。换身份时记得清 `bindings` —— cid 是两端 uid 拼的，会跟着变。

### 行为细节

- **绑之前先看它活没活**：`agents.get(id)` 有值就是活会话 → **直接借用，不 resume**
- **活会话不 resume**：resume 一个正被占用的 session 必然 `SessionAlreadyOwnedError`，
  那不是错误，是"不用抢"。借来的 agent **不由我们 dispose**（`lane.handle = null`）
- 没在跑才 `agents.resume` 一次，成功才算绑上；失败当场报错，不留假绑定
- 绑定记在 `~/.dsh/loom-agent-state.json` 的 `bindings`，进程重启后自动恢复
- 换绑会先 `dispose()` 这一路**自己创建**的旧 agent，避免同一个 session 被两个 agent 抢
- 绑上后 resume 失败（会话被删/被别的进程占着）→ 标记 `bindFailed`，这一路先退回新会话照常收发，
  面板上会显示「接不上」，但绑定不删

### 为什么绑"正开着的会话"以前会报错（已修）

dsh 的会话写句柄是**跨进程内核锁**（`session.lock` 上的 `flock`）+ 进程内 claim。
同一个 session 再起一个 agent 就是两个 driver 抢一份日志，所以 dsh 拒绝 —— 拒绝得没错。

问题在于**我们的处理错了**：把它当失败抛给用户，而用户要的其实只是
「Loom 的消息进这个会话」。而现在这个会话里**本来就有一个活的 agent**（浏览器正开着它），
`agents.get()` 拿到的就是它 —— 直接 `followup` 投递即可，根本不需要 resume。

所以现在：

```js
const live = agents.get(sessionId)
if (live) return adoptLive(lane, cid, sessionId, live)   // 借用，handle 记 null
await releaseLane(lane)                                  // 只拆自己的
handle = await agents.resume(...)                         // 只有真的没人用才 resume
```

万一刚好在这一瞬被别人抢走（resume 与 get 之间），catch 里**再查一次** `agents.get` ——
拿到就借，拿不到才报错，而且报错文案直接告诉用户怎么办（把那一页切走再绑）。

### 群聊：怎么被 @ 才回，回话怎么带 @

loom-agent 不只是单聊机器人。群里的规矩和单聊不一样，默认策略是**只在被 @ 时回**：

```json
{ "groupReply": "mention" }   // mention（默认）| all | off
```

为什么不默认 `all`：一个热闹的群会把 agent 逼成刷屏机 —— 每条都回一轮，
既烧 token 又招人烦。`mention` 是唯一"有人真的在叫它"的信号。

群消息的内容格式（服务端约定，见 `recall.go`）是结构化的：

```json
{"text":"@代理 帮我看下这个","at":[2]}
```

所以插件收到后先解析出 `text` 和 `at`：

```js
const { text, at } = parseContent(m.content)
if (isGroup && config.groupReply === 'mention' && !at.includes(st.myUid)) return
```

绑定的群聊每轮从 Loom 拉取当前消息之前的文本作为上下文，与写入 DSH 的当条原文分开。每轮最多提供 20 条历史文本；带引用的历史样本会额外带上 `reply_to` 和截短的 `quote` 预览，同样只当数据。统计包含触发本轮的消息，每条可见且未撤回的结构化 `@` 只计一次，跳过 Agent 自己发的消息。历史读取最多扫描十页，未读到触发消息时会明确告知本轮无法核实总数。

**回话必须带 @**，不只是礼貌问题 —— Loom 的「被 @」提醒（推送 3006）就是靠这个字段，
不带就没人收到提醒：

```js
content = groupContent(text, fromUid)   // {"text":"...","at":[1]}
```

实测（隔离实例 + 临时服务端）：

| 场景 | 结果 |
|---|---|
| 群主 `@代理 一句话回答：收到没` | agent 回 `{"text":"收到。","at":[1]}` —— 带 @ 回发起人 |
| 群主（在 allow 里）**不 @** 随便说一句 | 不回 |
| 路人（不在 allow）闲聊 | 不回，且日志每组只记一次「没 @ 我」 |

### 群也有自己的 id（短码）

`grp_<自增id>` 是内部坐标，换库就变；外部接入方（插件、口头传播）需要一个稳定、短、
能复制的标识。所以群也有 4 字符短码，和用户 alias 同一套字符集：

```
群 1  →  短码 8dgm  群号 48020142  cid grp_1
```

三种叫法都能定位到同一个群，插件用 `/api/group-ref/{ref}` 换内部坐标：

```
GET /api/group-ref/8dgm        → { "cid": "grp_1", "group": {...} }
GET /api/group-ref/48020142    → { "cid": "grp_1", ... }     # 群号
GET /api/group-ref/grp_1       → { "cid": "grp_1", ... }     # 内部坐标
```

新增工具 `loom_groups`：列出我在的群（cid / 短码 / 群号 / 名称 / 人数 / 我的身份）。
`loom_reply` 的 `to` 现在也吃群短码和群号，还能用 `at` 指定 @ 谁。

客户端群设置页顶部会显示「短码 xxxx」，点一下复制 —— 这就是给人拿去配插件的那个值。

### 一个自己踩到的坑：agent 别自己调 bind

群里被 @ 之后，agent 有时会"热心"地调 `loom_bind` 把群绑到它自己正在用的会话上。
结果就是：`releaseLane()` 去拆那个正在跑这一轮的 handle → dispose 等到 20s 超时 →
这一轮白跑（日志里是「agent 这一轮没有产出文本」）。

两道防线：

1. `bindSession` 在 `lane.busy` 时直接拒绝（"正在处理一条消息，等它说完再绑"）
2. 投递给 agent 的提示词里明确写「不要调用 loom_bind / loom_unbind」

### 防卡死纪律（每次改这个插件都要守）

插件跑在 dsh 的**同一个事件循环**里。一处 `await` 永不落地，用户看到的
就是「整个 dsh 死机」—— 不是插件挂了，是宿主被一个不返回的 Promise 拖着。所以：

| 位置 | 上限 | 超时后 |
|---|---|---|
| `agents.resume` / `dispose` | `BIND_TIMEOUT_MS` = 20s | 抛出可读错误（`XX 超时：20000ms 没有返回`） |
| `agent.whenIdle()`（绑定时顺手等） | `IDLE_TIMEOUT_MS` = 15s | 记一条日志，**不阻塞**调用方 |
| 一轮 agent（`runTurn` 取回复） | `TURN_TIMEOUT_MS` = 10min | 抛错 → drain 的 catch 回一句「出错了」 |
| HTTP `/bind` 整体 | 30s | 400 + 超时说明，绝不吊着 fetch |
| HTTP `/sessions` 扫描 | 20s | 400 |
| WS 帧处理 | 不设上限，但**必须** `.catch()` | 记 `处理帧失败 cmd=…` |

配套的三样东西：

**① 绝不裸 `void promise`**。`void onFrame(frame)` 改成
`void onFrame(frame).catch(...)` —— 一个没人接的 rejection 在宿主里就是
「插件把整个 dsh 带走了」。`drain` / `releaseLane` 同理。

**② 飞行记录**。重活都走 `tracked(label, fn)`，正在跑的操作记在
`inflight` 数组里；卡住时能说出"卡在哪一步、卡了多久"。

**③ 卡顿看门狗**。每 5s 自检事件循环漂移，超过 1.5s 就写一行：
`卡顿 3200ms；当时在跑：bind.resume 3100ms、http.bind 3200ms`。
下次再"死机"，`~/.dsh/loom-agent.log` 里就有证据，而不是只有最后一条正常日志。

### 绑定为什么会把整个会话卡死（已修，本插件最严重的一个设计错误）

dsh 的会话写权是**排他的**：跨进程 `flock(session.lock)` + 进程内 claim，
一个 session 同时只能有一个 writer。

早期版本把「绑定」实现成「resume 成功就把 handle 一直留着」。于是：

> 绑上之后，你在浏览器里就再也打不开那个会话了。

页面要建 agent 时会撞上 `SessionAlreadyOwnedError`，而页面没有处理它的路径 ——
表现出来不是一句报错，而是**整页卡住、终端也不动**，看起来像 dsh 崩了。

**绑定只是记一条映射，不该夺取会话的使用权。** 现在是：

```js
// ① 会话正开着 → 只记映射。投递时 agents.get() 拿到那个活 agent，followup 即可，不上锁
// ② 没开着   → 试开一次验证「这个 id 真能打开」，然后**立刻 dispose 归还**
const handle = await agents.resume({ resumeSessionId: id, ... })   // 验证
await withTimeout(handle.dispose(), PROBE_TIMEOUT_MS, `归还 ${id}`)  // 马上还
```

真正占锁的时间被压到最短：**只有「正在往这个会话里写这一条」的那一段**。
`ensureAgent` 临时借来的 handle 会打上 `lane.ephemeral = true`，
`runTurn` 投递完就调用 `returnWhenDone()` —— 等这一轮写完（`whenIdle`），
确认泳道不再忙，然后 dispose 把锁交回去。日志里会看到：

```
会话 c2c_2_3 临时接上 session-8b7f…（写完即归还）
已投递到绑定会话 session-8b7f…（r53q → c2c_2_3），由它自己回
已归还 session-8b7f…（不再占着它，浏览器随时能打开）
```

**A/B 实测（同一台机器、同一个会话目录的副本）：**

| 版本 | bind 后 `flock -n session.lock` |
|---|---|
| 旧版（resume 后留 handle） | **被占** ← 浏览器打不开这个会话 |
| 现在（试开即归还） | **空闲** ← 随时能用，bind 耗时 71ms |

### 解绑为什么也会卡死（已修）

旧版 `unbindSession` 里是这么写的：

```js
if (lane.handle) {
  try { await lane.handle.dispose() } catch {}
}
```

`dispose()` 一个**正在跑一轮**的 agent，要等那一轮真正收尾（模型慢的时候几十秒起步，
模型卡住就是无限等）。HTTP 请求跟着一起吊着，页面上就是「点了解绑，转圈不动」。

现在**只有改映射在响应里做**，拆 agent 交给后台并带超时：

```js
lane.handle = null            // 映射立刻改掉
persistState()
if (handle) {
  void withTimeout(handle.dispose(), BIND_TIMEOUT_MS, `拆 ${cid} 的 agent`).catch(...)
}
return { cid, wasBound }      // 立刻回话
```

顺带处理了**借用关系**：如果别的泳道正借着这个 agent（`grp_1` 借 `c2c_1_2` 的），
主 handle 一拆它指向的就是死 agent —— 现在会把借用者一起清空，下一轮自动重建。

### 重启不再重放历史（重要）

`replayBacklog` 以前对每个会话都按 `cursor[cid] || 0` 补历史。第一次运行、
换了 home、迁移、重装 —— 只要 state 文件是新的，游标就是 0，
于是**把这个人所有会话的历史消息全回一遍**。一次重启就是一场群发事故。

现在第一次见到某个会话时只记基线，不补历史：

```js
if (!Object.prototype.hasOwnProperty.call(st.cursor, cid)) {
  st.cursor[cid] = Number(c.last_seq) || 0   // 只对齐到最新，不回历史
  continue
}
```

漏掉的那几条旧消息代价很小（站内未读还在）；反过来群发的代价是收不回来的。

### 状态和日志跟着 `DSH_HOME`

以前 `LOG_PATH` / `STATE_PATH` 写死 `~/.dsh`。后果很具体：用 `DSH_HOME=/tmp/x`
起一个隔离实例做测试，它会**往真实 home 的 state 文件里写绑定**，
生产实例重启后带着一堆测试留下的假绑定（`c2c_9_1…c2c_9_10` 就是这么来的）。

现在：

```js
const DSH_ROOT = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
const LOG_PATH = join(DSH_ROOT, 'loom-agent.log')
const STATE_PATH = join(DSH_ROOT, 'loom-agent-state.json')
const SESSIONS_ROOT = join(DSH_ROOT, 'sessions')
```

隔离测试彻底隔离，一个字节都不碰生产。

### 改完必须跑的两个脚本

**`./smoke.sh`** —— 起一个最小 dsh（只带核心 bundles + loom-agent）验证插件能不能加载。

为什么需要：`node --check` 只查语法，查不出「引用了不存在的标识符」。
这类错会让 dsh **整个起不来**（`plugin tree failed to load`），而且只有下次重启才炸。
本插件就踩过一次：改 `unbindSession` 时把 `registrySnapshot` 的定义一起删了，
门面里还在 `return`，于是重启即挂。

```sh
cd ~/.dsh/profiles/web/plugins/loom-agent
./sync.sh && ./smoke.sh      # 通过：4 秒；失败：把错误贴出来
```

**`dsh-freeze-report`** —— dsh 卡住不动时，在另一个终端跑，先抓现场再决定重启。

```sh
dsh-freeze-report            # 只抓：进程 STAT、每线程 CPU、连接、插件 state、日志尾
dsh-freeze-report --restart  # 抓完顺手重启
```

三个字读法：`STAT=R` 说明有循环在烧 CPU（同步死循环），`STAT=S` 说明在等一个不会来的信号（死锁），
`STAT=D` 说明在等磁盘/内核。`node-MainThread` 那一行 CPU 接近 100% 就是事件循环被占住了。

### 排查「明明是活会话却借不到」

`GET /api/loom-agent/state` 里多了两个字段：

```json
{
  "registry": { "hasList": true, "ids": ["session-…"], "getWorks": { "session-…": true } },
  "inflight": "（没有记录到在跑的操作）"
}
```

- `ids` 里有目标、`getWorks` 是 `true` → 能借到，绑不上是别的原因
- `ids` 里没有 → 那个 agent 不在**这个进程**里活着（被回收了，或属于另一个 dsh 实例）
- `inflight` 里有东西且数字很大 → 就是这一步在拖

### 也可以用工具

同样的事 agent 也能做：

```
loom_sessions
loom_bind  { alias: "a001", session: "session-…" }
loom_unbind { cid: "c2c_2_4" }
loom_debug
```

## 七、设置命名空间

插件导出了 `Config`（schemastery），所以它有一个设置命名空间 `loom-agent`：

| 条件 | 要求 | 这里 |
|---|---|---|
| ① | loader entry 的 **id 等于**命名空间名 | `cordis.patch.yml` 里 `id: loom-agent` |
| ② | 模块导出 `Config` | ✅ |
| ③ | 至少一个字段带 `volatile` 标记 | 全部字段都标了 |

字段：`enabled` / `allow` / `baseUrl` / `key` / `deviceUuid` / `maxQueue` /
`maxReplyChars` / `replyPrefix` / `markRead`。

**注意用 `.extra('volatile', true)` 而不是 `.volatile()`** —— 后者只存在于 DSH 自带那份
schemastery，pnpm 解析出来的 `^3.18.1` 没有这个方法，写上去直接 `TypeError`。

### 当前身份（设置页顶部）

卡片最上面一块显示这个插件在服务端**分配到的身份**：

```
@alice  （点账号 ID 复制；未领取时显示旧短码 a002）
密钥  ABCD-****-****-WXYZ   [显示] [复制]
device d_26ZJ299A4B0F · 槽位 dsh-agent-002
```

- **账号 ID** 是别人找你的主要方式，点一下复制；老账号未领取时继续显示旧短码
- **密钥**默认只给掩码，点「显示」才拉完整的那把（`GET /api/loom-agent/secret`），
  免得每次刷新状态都把它送进浏览器
- 换密钥就是**换身份**（新 uid / 新短码），对方要重新用新短码找你

### 设备三件套的坑

`deviceUuid` / `deviceFp` / `deviceName` / `platform` 在 Config schema 里都有默认值，
而 schema 默认永远"非空" —— 用「settings 优先」的合并逻辑，会让 json 里写的槽位被默认值压掉，
表现成"怎么改都没生效"。所以这四个字段单独走 **json 优先**：

```js
const pickFileFirst = (k) => nonEmpty(file[k]) ?? nonEmpty(cfg[k]) ?? DEFAULTS[k]
```

### 设置页上的卡片

`lib/client.js` 是一个手写的 client bundle，用 `window.__ModuleLoader__.load({ id, factory })`
格式（就是 DSH 自己打包出来的那份形状），**不需要 tsdown，也没有构建链**。

挂载方式（`apply()`）：

```js
// 1. 延迟注册：settings.section 这个 slot 要等设置外壳声明出来，
//    启动时直接 register 会抛 "slot is not declared"，整个插件加载失败
ctx.slots.inject("settings.section", () =>
  ctx.slots.register(
    { name: "settings.section", id: NS, order: 12, label: "Loom Agent" },
    makeCard(scope),
  ),
);
```

`settings.section` 是分节级（和「通用」「模型」「插件」同级，列在设置侧栏），
比埋两层进去的 `settings.plugin.item` 好找。

**字段全部可编辑**（「角色」分组里还有角色包和记忆的编辑面板）：

| 字段 | 控件 |
|---|---|
| 自动回话 / 收到即标记已读 | 勾选 |
| 允许触发的人 | 逗号分隔（alias） |
| 服务端地址 / 设备槽位名 / 设备指纹 / 设备显示名 / 平台标识 / 回复前缀 | 文本 |
| 访问密钥 | 密码框 |
| 单会话排队上限 / 回复截断字数 / 空闲回收（毫秒） | 数字 |
| 启用角色包 | 勾选（「角色」分组） |
| 每轮注入的记忆字数 | 数字（「角色」分组） |

#### 失焦保存

输入时值留在本地 draft（输入框边框变黄，右侧显示「未保存（失焦即存）」），
**光标移开才写穿**。不用找保存按钮。

| 操作 | 行为 |
|---|---|
| 点别处 / Tab 走 | 提交 |
| 回车 | 提交并失焦 |
| Esc | 丢掉这次输入，回到已保存值 |
| 勾选框 / 取消勾选 | 立即提交（没有 blur 语义） |
| 每项右边的「默认」 | `scope.unset(field)`，清掉该项的用户覆盖，落回 schema 默认 |

几个刻意做的细节：

- **提交前现取快照比对**，不用渲染时闭包里的旧值 —— 否则失焦那一刻组件还没为上一次写入重渲染，会把「其实没变」判成「变了」，白写一遍。
- **保存失败不清草稿**：错误显示在字段右侧，输入留着让用户改，不吞。
- **列表做归一化**：`a, @b, , c` → `["a","b","c"]`；数字清空视为不提交，而不是写 0。
- 顶部状态行：`N 项未保存 · 失焦自动保存` / `只读` / `不可用（Host 未 serve 该命名空间）`。

### ⚠ 0.1.5 必须显式注册命名空间

**光导出 `Config` 不够。** 那是 0.2.0 的行为（0.2.0 从 `entry.options.id` +
`fiber.runtime.Config` 反推命名空间）。当前 dsh 是 **0.1.5-rc.2**，必须在 `apply()` 里：

```js
export const inject = ['agents', 'agentDefaultModel', 'settings', 'tools']

settingsScope = ctx.settings.register('loom-agent', Config, { applies: 'live' })
```

不注册的后果，**没有任何报错**：

1. `settings/describe` 里没有 `loom-agent`
2. 浏览器侧 `settingsScope.bind({ namespace: 'loom-agent' })` 拿到 `status: 'unavailable'`
3. 卡片所有字段 `disabled` —— 表现就是「打开了、点了、改不了」

自查一行：

```bash
node ~/.dsh/profiles/web/dsh-settings.mjs list | grep loom-agent
# 有 → 命名空间已 serve；没有 → 就是没注册（或没重启）
```

注册后还要订阅变化，否则改完得重启才生效：

```js
settingsScope.watch(() => { Object.assign(config, readConfig()) })
```

配置落盘在 `~/.dsh/settings.yaml` 的同名分节里（用户覆盖层）；
删掉整个 `loom-agent:` 分节等于把一切恢复默认。

状态和会话绑定**不在卡片里** —— client 端拿不到 host 工具的结果，
要看连接/绑定用 `loom_debug` / `loom_sessions`。

> **踩坑：改完 client 半必须同步 node_modules，还要重启。**
>
> pnpm 的 `file:` 依赖用 **hardlink**，只硬链接安装那一刻已存在的文件；而且 用编辑器/工具
> 重写文件会创建新 inode，硬链接直接断掉 —— `node_modules/loom-agent/lib/client.js` 留在旧内容，
> `exports["./client"]` 照样指过去，host 侧静默拿到旧 bundle。
>
> ```bash
> ~/.dsh/profiles/web/plugins/loom-agent/sync.sh
> # 5721516 …/plugins/loom-agent/lib/client.js
> # 5721516 …/node_modules/loom-agent/lib/client.js   ← 同 inode 才算同步
> ```
>
> 然后**重启 dsh**。验证进了 graph 不用开浏览器：
> ```bash
> C=$(node ~/.dsh/profiles/web/plugin-mint.mjs)
> curl -sH "Cookie: $C" http://127.0.0.1:3080/ | grep -o '"id":"loom-agent"'
> ```

### 现在怎么改配置

命令行，走同一套 settings RPC：

```bash
node ~/.dsh/profiles/web/dsh-settings.mjs list
node ~/.dsh/profiles/web/dsh-settings.mjs get loom-agent
node ~/.dsh/profiles/web/dsh-settings.mjs set loom-agent enabled=true allow=a001,a003
```

或者直接改 `~/.dsh/loom-agent.json`（设置层优先，但 `enabled` 是「任一处为真」）。

## 八、边界

| 能力 | 状态 |
|---|---|
| 文本消息 → agent → 回写 | ✅ |
| 白名单 + 每会话串行 + 队列上限 | ✅ |
| 断线补历史 + 幂等去重 | ✅ |
| Agent 接收图片 | ✅ PNG / JPEG / WebP / GIF 下载到隔离目录，作为 DSH 原生图片输入；超限或图片服务不可用时降级为本地只读路径 + 说明 |
| Agent 接收普通文件 | ✅ 64 MiB 上限；`.txt` 给有限长度的 UTF-8 预览，其他类型只给安全路径，不伪装成文字 |
| Agent 接收语音 / 视频 | ❌ 按普通文件保存，不转写、不内联 |
| Agent 发送图片 / 文件 | ✅ 用户明确要求时用 `loom_media`；先上传、成功后才发消息，带稳定去重键 |
| 引用消息（入站） | ✅ 解析 `reply_to` 与 `quote`，预览按用户数据处理，合批、落盘、补拉都保留 |
| 引用消息（出站） | ✅ 回复第一段带 `reply_to`，后续段落不重复引用 |
| 群聊 @ 我 | ❌ 群消息会触发，但没有「只回 @ 我的」过滤 |
| 跨进程会话持久 | ❌ agent 存在内存里，进程重启后对话上下文丢掉（游标不丢） |
| 无 `@deepseek-ai/*` 依赖 | ✅ 拿不到官方 helper 就退回手写同构消息 |

### 媒体与引用的规则

- **接收**：附件先落到 `~/.dsh/loom-attachments/`（目录 0700、文件 0600），下载上限 64 MiB。图片交给 DSH 图片附件服务；服务缺失或超过单轮上限时只给路径。文本预览最多 8 KiB，且标注为来信数据。
- **发送**：`loom_media` 走 loom-agent 自己的设备身份（`POST /api/files` + WS `kind=2/5`），不借用 `loom-bridge` 的 `loom_im_media` —— 那把密钥是另一个账号身份。只允许发绑定工作区或 Loom 收件目录里的普通文件，单文件 64 MiB，每次最多 4 个。上传失败不产生消息；同一文件 5 分钟内重复请求按一个发送键处理，崩溃恢复复用 `replyKey-media-N`。
- **引用选择**：合批时取最后一条带有效 `reply_to` 的来信，且序号必须小于本轮最新序号；无引用的普通消息不附加引用。群聊保留 @ 规则，引用只指向群内序号。
- **引用回复**：分段发送时只有第一段带 `reply_to`。模型可以在 `loom_reply` 里传 `replyTo` 改引别的序号；非法或指向本轮/未来的序号直接报错，不会被静默丢掉。没有预览时只给序号，不编造原文。
- **工具策略**：`full` 与 `reply` 档都含 `loom_media`（群聊默认 `reply` 也能发媒体）；`readonly` 档保持只读，不含发送入口。

### 一个必须知道的坑

`ctx.tools` / `ctx.agents` 这些服务**必须在 `inject` 里声明**。
没声明的服务在 `apply` 里是 `undefined`，`ctx.tools.register` 会抛 `TypeError`，
而外层 HMR 只把错误记进自己的日志 —— 表现出来就是「插件加载了但什么都不做」，
没有任何报错。这个坑踩过一次。

---

## 九、文件

```
~/.dsh/plugins/loom-agent/
├── package.json        dsh.bundle.patch → cordis.patch.yml
├── cordis.patch.yml    insert 一行 id: loom-agent
├── index.js            传输 + 路由 + 一轮对话
├── lib/characters.js   角色包与叙事记忆的本地存储（纯函数 + 原子写）
├── lib/client.js       设置页卡片（手写 client bundle，无构建链）
└── README.md           本文
```

状态文件：

- `~/.dsh/loom-agent-state.json`：`cursor` / `resolved` / `bindings`（含 `character`、`charSessions`）/ `sessionVisits`
- `~/.dsh/loom-characters/`：角色包与记忆（见下一节）

---

## 十、角色包与私聊记忆（P0）

一句话：**同一个 Loom 账号可以按绑定扮演不同角色，每个角色、每个私聊各自记得自己的事。**

- 角色包 = 名字 + 核心人格 + 语气。放在 `~/.dsh/loom-characters/index.json`。
- 记忆 = 可注入的**记忆卡** + 只追加的**档案**，按「账号 · 角色 · CID」隔离。
- 角色私聊由本轮回复模型决定是否调用 `loom_remember`。工具提交一条简短事实、分类和可选的更正条目 ID。
  回复送达后才更新记忆卡。未调用工具的往来只进档案。「重筛旧记忆」继续用于整理过去按规则保存的条目。
- 不同角色走**不同的 DSH 会话**（第一次用在工作区里新建，切回来接着那条）。
- 角色与记忆在**每一轮开始时**固定成快照；切换角色会被拒绝在「这一路正在回话 / 还有没发出去的回复」时。
- 回复只有拿到服务端 ACK 之后才记账；断线重放按 Loom 消息 id 去重。
- 关掉 `charactersEnabled` 之后完全回到 `personaPrompt` / `AGENTS.md`，现有聊天不受影响。

设计、状态目录、HTTP 端点、验收与回滚见 [`docs/loom-character-memory.md`](../../docs/loom-character-memory.md)。
自测：

```bash
node packages/loom-agent/tests/角色记忆.selftest.mjs
```

---

## 附：0.3.2 —— 消息收发设计

消息接收、重试和回写遵循以下规则：

- 通过带进程 ID 和过期时间的租约，确保同一时间只有一个宿主驱动自动回复。
- 每 90 秒按游标补拉。第一次发现的会话记录基线，从后续新消息开始回复。
- 入站按会话 ID 和消息 ID 去重。出站使用独立发送任务和幂等键。
- 白名单限制触发者，群聊策略决定是否需要结构化提及。

消息内容也彻底回到原文：

```
你是谁
```

以前那行 `[Loom 私聊 c2c_1_2｜a005｜回话必须调 loom_reply…]` 属于**又一层数据** ——
会话历史里每条都顶着它，翻记录看不出谁说了什么；而且和 system prompt 里的
同一套规则重复。契约现在只在两处：agent 的 system prompt 分节 + skill `loom-channel`。

## 附：0.3.1 —— 原文直投，规则进 skill

以前每轮投给会话的内容长这样：

```
[来自 Loom] a005 发来一条消息：（这一轮跑在工作区 /home/…）

你是谁

（这是 Loom 客户端发来的，不是你本地对话里打字的。
  按平时说话的样子正常回复……
  然后用 loom_reply 工具把这段话发给 a005……
  注意：这个会话里可能挂着别的接入插件……
  不要调用 loom_bind / loom_unbind……）
```

三个坏处：会话历史被这些套话灌满、翻记录看不出谁说了什么、而且这些话术
本来是**通道规则**，不该混进"对方说的话"里。

现在：

| 东西 | 去哪了 |
|---|---|
| 用户那句话 | **原样投递**，一个字都不加（群里也不加 `[来自 Loom 群 …]` 前缀） |
| 通道规则 | ① loom-agent 建的 agent 的 **system prompt 分节**（`loom-agent/loom-channel`，随 agent 销毁一起撤掉，不污染主人自己的会话）；② 详细版 skill `loom-channel` |
| 群里 @ 谁 | 插件记这一路最近的来信人，回话没显式给 `at` 时自动 @ 他 |

日志能对上：

```
已给这个 agent 挂上 Loom 通道提示词（回话规则进 system prompt，不进消息）
已投递到绑定会话 session-…（私聊 c2c_1_2｜a005｜原文 3 字）
```

## 附：0.3.0 改动（2026-11-18）

- **改名**：`qq-agent` → `loom-agent`（插件 id / 包名 / 设置命名空间 / 工具前缀 `loom_*` /
  配置 `~/.dsh/loom-agent.json` / 状态 `~/.dsh/loom-agent-state.json` / 日志 `~/.dsh/loom-agent.log`）。
- **绑定升级成工作区**：`bindings[cid]` 从字符串（会话 id）变成
  `{ workspace, sessionId, boundAt, lastAt }`；老状态自动升级，读到字符串也能用（行为不变）。
- **设置页改成四组**：账号 / 绑定 / 回话 / 高级（顶部页签、
  组内小标题、说明统一次要色）。
- **新工具** `loom_workspaces`：本机有哪些工作区、各有多少会话、目录还在不在、被哪些 cid 绑着。
- **绑定不再"试开一次"**：只记映射。接不上等第一条消息自然见分晓 —— 试开会跟浏览器抢写权、卡死整个事件循环。
- **日志里带工作区**：`绑定 c2c_1_2 → 工作区 /home/…`、`为 c2c_1_2 在 /home/… 建了新会话 …`、
  投递给那个会话时也带 `（这一轮跑在工作区 …）` 一起进 prompt，agent 知道自己在哪个项目里说话。

## 附：绑定链路修复（2026-11-18 晚）

起因：绑定测试工作区后，第一条能回（`session-example…`），第二条报
`session "…" is already owned by an active write handle`。查下来不是残留进程 ——
留在 `~/.dsh/loom-agent.log` 的那两次失败对应的是「那条会话正被浏览器开着」。
`loom_bind` 之后会话进了侧栏，用户自然会点开看一眼，一开就持有写句柄了。

这次调整参考了 `dsh-qq-link` 的入站会话调度。

- **`bindWorkspace()` 绑定时就认下工作区里最新那条会话**（只记 id，不 resume）。
  以前要到第一条消息才现猜，猜输就每轮开新会话（历史日志里那串 `session-loom-*`）。
- **起子进程前先 `findLiveAgent(sessionId)`**：宿主里活着 ⇒ 直接 followup，
  避免子进程抢同一会话的写句柄。用 `agents.list()` 兜底
  （不同版本 `agents.get()` 行为不一致）。
- **宿主内投递要对账**：借来的会话没有 loom 通道提示词，模型不一定会调 `loom_reply`。
  等这一轮落定后看 `lane.lastReplyAt` 有没有动；没动就由宿主把正文代发出去。
  没有这一步的表现是「消息进去了、对方一个字没收到」。
- **写句柄冲突历史记录**：旧版重试后会另开会话。当前行为以「绑定会话与投递」为准。
- **`withSessionLock`**：同一 session 的轮次排队。两个聊天绑到同一个工作区时，
  并行 spawn 会互相顶掉写句柄。
- **`adoptLive()` 修格式 bug**：它以前写的是 `st.bindings[cid] = sessionId`（老格式字符串），
  借一次活会话就把工作区绑定弄丢。现在走 `setBinding()`。
- **`scanSessions()` 用 `decodeProjectKey()` 反解桶名**：含中文 / `~XXXX` 转义的路径
  以前列不出来（`loom_sessions` 和设置页的会话列表）。

自测（假 ctx + 假服务端 + 假 dsh，不连线上、不花 token、不碰 `~/.dsh`）：

```bash
node "tests/绑定链路.selftest.mjs"     # 绑定、投递、合批、引用、媒体、策略
node "tests/收件箱重放.selftest.mjs"   # pending / 批次 / 引用 / 媒体的重启恢复
```

需要验证真实服务端协议时，另跑可选的隔离联调（要隔离服务端与两个测试账号）：

```bash
E2E_BASE_URL=... E2E_KEY_A=... E2E_KEY_B=... node "tests/隔离真机联调.mjs"
```
