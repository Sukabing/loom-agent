# loom-bridge · DSH ⇄ Loom

把 DSH 智能体接入自建的 Loom 聊天服务。

它本质上就是**一个绑定了设备身份的普通 IM 客户端**，只不过操作它的是 agent 而不是手指。

---

## 一、它做什么

12 个工具，按「域」分组：读的用扁平工具，写的用 `action` 分派。

| 工具 | 作用 |
|---|---|
| `loom_im_capabilities` | **先看这个**。返回服务端版本/里程碑/能力清单 + 每个工具能吃哪些 action |
| `loom_im_status` | 连接状态：服务器、绑定别名、长连接是否活着、上次错误 |
| `loom_im_send` | 按公开短码（alias）发一条文字消息 |
| `loom_im_inbox` | 读最近消息；内存没有就回退问服务端历史 |
| `loom_im_conversations` | 列服务端会话：对方别名、最后一条、未读数 |
| `loom_im_find` | 用 alias 查人，确认收件人再发 |
| `loom_im_friend` | 好友与黑名单：`list / request / requests / accept / reject / delete / block / unblock / blocks` |
| `loom_im_group` | 群：`list / create / info / members / invite / kick / leave / rename / notice / admin / unadmin / mute / muteall / transfer / dismiss` |
| `loom_im_space` | 空间：`feed / mine / post / delete / like / comment / comments` |
| `loom_im_media` | 上传本地文件并作为图片（`kind=2`）或文件（`kind=5`）发出 |
| `loom_im_recall` | 撤回一条消息（自己的 2 分钟内；群管理可撤他人） |
| `loom_im_devices` | `list / remove` 本密钥绑定的设备，腾出设备位 |

### agent 能干的活（举几个）

- 「给 a001 说一声服务重启了」→ `loom_im_send`
- 「有人找我吗」→ `loom_im_inbox`（`unreadOnly: true`）
- 「建个群，把我、a001 拉进去」→ `loom_im_find` ×2 → `loom_im_group{action:"create", members:[...]}`
- 「把那个群改个名，公告写 XX」→ `loom_im_group{action:"rename"}` + `{action:"notice"}`
- 「发张图给 r53q」→ `loom_im_media{to:"r53q", path:"/tmp/a.png"}`
- 「发条动态说 M4 上线了」→ `loom_im_space{action:"post", content:"..."}`
- 「刚才那条发错了，撤掉」→ `loom_im_recall{cid, msg_id}`
- 「我占满设备位了」→ `loom_im_devices{action:"list"}` → `{action:"remove", device_id}`

---

## 二、配置

编辑 `~/.dsh/loom-bridge.json`：

```json
{
  "baseUrl": "http://127.0.0.1:18080",
  "key": "<Loom 访问密钥>",
  "deviceUuid": "dsh-bridge-001",
  "deviceFp": "dsh-bridge-hw",
  "deviceName": "DSH Harness",
  "platform": "linux"
}
```

环境变量 `LOOM_SERVER_URL` / `LOOM_ACCESS_KEY` 会覆盖文件里的值（适合临时换服务器）。

| 字段 | 说明 |
|---|---|
| `key` | 管理员发的访问密钥，就是 agent 的「账号」 |
| `deviceUuid` | 设备槽位标识，决定 token 里编的 `device_id` |
| `deviceFp` | **设备指纹**。服务端 M1 起按指纹认设备；桌面端用 `ANDROID_ID`，这里给一个固定字符串即可。**改它等于换设备**，会被服务端的绑定锁拦住（除非 `deviceUuid` 已经匹配到已有记录） |

### 密钥从哪来

请在 Loom 服务端为此接入端签发独立密钥。

**不要和别人共用一把密钥。** 这个系统的模型是「一把密钥 = 一个用户身份」，两处用同一把会让角色/权限混在一起。

---

## 三、设备双向绑定在这里意味着什么

登录时服务端认两样东西：`device_uuid`（槽位）和 `device_fp`（指纹）。

- 新密钥第一次登录 → 记下这对值
- 已有记录的 `device_uuid` 再次登录 → 通过，`last_seen` 刷新
- 换 `device_uuid` 且指纹也不认识 → 被拒（`3003 该密钥已绑定其他设备`）
- 设备数到上限（默认 3）→ `3005 设备数已达上限`

token 里也编了 `device_id`。就算有人把 token 拷走，客户端校验对不上就作废——
而重登又会被服务端那把锁拦住。两把锁。

想换设备：在 Loom 服务端解除旧设备绑定，或让 agent 自己 `loom_im_devices{action:"remove"}`。

---

## 四、装上

```bash
cd ~/.dsh/profiles/web
pnpm add file:$HOME/.dsh/plugins/loom-bridge
```

`~/.dsh/profiles/web/package.json` 里要有两处：

```jsonc
{
  "dependencies": {
    "loom-bridge": "file:/home/example/.dsh/plugins/loom-bridge"
  },
  "dsh": {
    "profile": {
      "bundles": [
        // ...
        "loom-bridge"
      ]
    }
  }
}
```

然后**重启 dsh**（`dsh web`）。插件在启动时加载行，工具在 `ctx.tools` 上注册。

验证：

```bash
dsh --profile web --dump-config | grep -A1 loom-bridge
```

### 不重启 dsh 也能自测

插件是纯 ESM，用一个假 ctx 就能把每个工具真跑一遍：

```js
// /tmp/harness.mjs
const mod = await import(process.env.HOME + '/.dsh/plugins/loom-bridge/index.js')
const tools = new Map()
await mod.apply({ tools: { register(s) { tools.set(s.name, s) } } })
console.log(await tools.get('loom_im_capabilities').execute({}))
console.log(await tools.get('loom_im_group').execute({ action: 'list' }))
process.exit(0)
```

`node /tmp/harness.mjs` —— 走的是和生产完全相同的代码路径。

---

## 五、实现要点

### 懒连接

插件加载时**不会**因为服务器没起就崩。它探一次，失败只打一行日志：

```
loom-bridge: not connected yet — fetch failed
```

第一次调用任何工具时才真正登录 + 建长连接。

### 长连接不是必须的

`loom_im_send` / `loom_im_media` 走 WebSocket（要实时和 ack），其余走 HTTP。

**`loom_im_send` 依赖长连接**：发帧后等 `cmd=2003` 的 ack，10 秒没有就报超时。
超时了消息**可能**已经发出去了（幂等键是 `client_msg_id`），重发不会产生重复。

### `loom_im_inbox` 的两条路

内存里只存「本次连上之后收到的推送」，进程重启就空。所以：

1. 有内存缓存 → 直接返回
2. 没有 → 回头 `GET /api/conversations/{cid}/messages?after_seq=0` 拿历史

这样 agent 重启后第一句「有人找我吗」也答得上来。返回里带 `msg_id`，可以直接喂给 `loom_im_recall`。

### 撤回的图像 / 文件

`loom_im_inbox` 把 `status==1` 或 `recalled` 的消息文本清空、标 `recalled: true`——
内容在库里留着审计，但 agent 读不到，和真客户端一致。

---

## 六、边界

| 能力 | 状态 |
|---|---|
| 发文字 / 图 / 文件 | ✅ |
| 收推送 + 读历史 | ✅ |
| 群管理全套（改名/公告/管理员/禁言/转让/解散） | ✅ 权限服务端强制 |
| 空间（发/赞/评/删） | ✅ 可见性服务端算 |
| 撤回 | ✅ 2 分钟窗口，群管理例外 |
| 多设备 | ✅ 默认 3 台 |
| 语音消息 | ❌ 服务端支持 `kind=3`，客户端没录音 |
| 主动唤醒空闲 agent（别人发消息就自动回） | ❌ 需要 `agent.inject` + 活跃会话 |

想要「别人发消息 → agent 自动回」：插件侧监听统一推送流（`cmd` 3000–3999），
命中 `3001` 就 `agent.inject()`，或者起一个常驻 worker 跑 agent。这部分还没做。

### 别的 agent 形态

同一个插件可以给多个身份用——复制一份目录，改 `name`、`dsh.id`、配置文件名，
再发一把新密钥给那个身份。**不要一个进程里跑两个实例抢同一把密钥**，
两个 WS 连接会互相顶掉推送。

---

## 七、文件

```
~/.dsh/plugins/loom-bridge/
├── package.json        dsh.bundle.patch 指向 cordis.patch.yml
├── cordis.patch.yml    insert 一行 id: loom-bridge
├── index.js            全部逻辑（零外部依赖，用 Node 内置 fetch + WebSocket + FormData）
└── README.md           本文
```

`index.js` 不 import 任何第三方包：

- HTTP 用 `globalThis.fetch`
- WebSocket 用 `globalThis.WebSocket`（Node ≥ 22 内置）
- 上传用 `globalThis.FormData` / `Blob`
- 工具注册用原始 JSON Schema（`ctx.tools.register`），不需要 `defineTool`

所以它不需要在 profile 里装任何运行时依赖。

---

## 附：改名（2026-11-18）

`qq-bridge` → **`loom-bridge`**，和 `loom-agent` 对齐 —— 两个插件服务的是同一个东西。

| 项 | 新 |
|---|---|
| 包名 / 插件 id | `loom-bridge` |
| 配置 | `~/.dsh/loom-bridge.json` |
| 工具前缀 | `loom_im_*`（**为什么不叫 `loom_*`**：`loom_agent` 已经占了 `loom_status` / `loom_groups` 这些名字，撞名会让后装的插件注册失败。`im` 是这条腿的职责：IM 客户端） |
| 冒烟 | `./smoke.sh`（隔离 DSH_HOME 起一次 dsh，验证能不能加载） |

定位没变：**它是手，不是耳朵**。收发消息、查历史、加好友、发空间、撤回都靠它；
"来消息自己起一轮、自己回"那件事归 `loom-agent`。
