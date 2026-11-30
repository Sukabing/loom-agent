# Loom 协议速查（插件视角）

本文覆盖插件使用的协议。独立部署的 Loom 服务端用 `ws.go` 定义 WebSocket 帧，用 `http*.go` 定义 REST 端点。

## 1. 登录

```http
POST /api/auth/login
Content-Type: application/json

{
  "key": "<Loom 访问密钥>",
  "device_uuid": "dsh-001",
  "device_fp": "dsh-hw-1",
  "device_name": "DSH Agent",
  "platform": "linux",
  "device_class": "agent"
}
```

响应里插件只用这几项：

| 字段 | 用途 |
|---|---|
| `token` | 之后所有 HTTP 的 `Authorization: Bearer`，以及 WS `?token=` |
| `uid` / `alias` / `custom_id` / `display_name` | 记进 `st`，工具返回里给人看；`custom_id` 为空表示老账号还没领取 |
| `device_id` | **服务端生成的**设备 id。WS 握手与 `X-Device-Id` 都必须用它 —— 配置里的 `device_uuid` 只是登录时报的槽位名，两者不一定相同 |

密钥 + 设备是**双向绑定**：第一次成功登录后这把密钥就锁到那个设备上，换设备会被拒。
这是设计不是 bug。腾位置：`loom_im_devices{action:"list"}` → `{action:"remove", device_id}`。

## 2. 长连接

```
ws://<baseUrl>/ws?token=<token>&device_id=<device_id>
```

帧格式：`{ "cmd": <int>, "seq": <int?>, "code": <int?>, "data": {…} }`

| cmd | 名字 | 方向 | 插件里做什么 |
|---|---|---|---|
| 1001 | Handshake | → | 建连后握手 |
| 1002 | Ping | → | 25s 一次；pong 也刷新 `lastPacketAt` |
| 1003 | Send | → | 发消息（带 `client_msg_id` 幂等键） |
| 1004 | Pull | → | 按游标拉 |
| 2003 | Ack | ← | 与 `seq` 配对；`code` 缺省视为 0（兼容老服务端 omitempty）。10s 无 ack 报超时 |
| 3001 | NewMessage | ← | loom-agent 的触发源 |
| 3002 | ReadSync | ← | 已读同步 |
| 3003 | FriendReq | ← | 好友请求 |
| 3004 | Events | ← | 群/空间事件 |
| 3005 | Recall | ← | 撤回 |
| 3006 | Mention | ← | 群内被 @ |
| 3008 | Kick | ← | 被踢 |

判活不看握手，看**多久没收到任何帧**（ping 的 pong、推送、ack 都算）：90s 无帧 = 半开连接，
主动掐掉重连。

## 3. REST 端点（loom-bridge 用到的全集）

| 端点 | 工具 |
|---|---|
| `POST /api/auth/login` | 全部（懒连接时先登录） |
| `GET /api/conversations`、`GET /api/conversations/{cid}/messages?after_seq=N` | `loom_im_conversations`、`loom_im_inbox` |
| `GET /api/conversations/{cid}/messages` + `POST …/read` | `loom_im_inbox{markRead}` |
| `GET /api/peers/resolve`（值可以是账号 ID 或旧短码） | `loom_im_find` |
| `GET/POST/DELETE /api/friends*`、`/api/blocks` | `loom_im_friend` |
| `GET/POST/PATCH/DELETE /api/groups*`（`members`、`admins`、`mute`、`mute-all`、`transfer`、`leave`） | `loom_im_group` |
| `GET/POST/DELETE /api/posts*`（`like`、`comments`、`?scope=all\|mine`） | `loom_im_space` |
| `POST /api/messages/{msg_id}/recall?cid=…` | `loom_im_recall` |
| `GET /api/devices`、`DELETE /api/devices/{id}` | `loom_im_devices` |
| `PATCH /api/me`（`custom_id` / `display_name`） | `loom_agent` 设置页 |
| `GET /api/ids/check?value=…` | 账号 ID 可用性 |
| `POST /api/upload`（走 FormData/Blob） | `loom_im_media` |

发文字/图片/文件走 **WS 1003**（要实时与 ack），其余走 HTTP。

## 4. loom-agent 自己的 HTTP 端点

面向前端设置面板与会话绑定，不做 IM 协议：

```
GET  /api/loom-agent/state     → { bindings, lanes, connected, myAlias }
GET  /api/loom-agent/sessions  → 可绑定的 DSH 会话（最多 40 条）
POST /api/loom-agent/bind      → { alias | cid, session }
POST /api/loom-agent/unbind    → { cid }
```

## 5. 工具 → 能干什么

**loom-bridge（12）**：`loom_im_status` / `send` / `inbox` / `conversations` / `find` /
`capabilities` / `friend` / `group` / `space` / `media` / `recall` / `devices`。

**loom-agent（10）**：`loom_status`（链路状态）/ `ask`（绕过白名单问一句）/ `debug`
（链路快照）/ `sessions`（可绑会话）/ `bind` / `unbind` / `workspaces` / `groups` / `reply` /
`media`（上传并按图片或文件发送，用户明确要求时才用）。

`loom-agent` 的发送身份是它自己的设备密钥，所以图片/文件用 agent 自己的
`loom_media`，而不是 `loom-bridge` 的 `loom_im_media` —— 两把密钥是两个账号身份。
协议仍是同一套：`POST /api/files` 上传，再用 WS 1003 播 `kind=2/5`。

注意：**agent 不要自己调 `loom_bind`** —— 绑定时机会把会话卡住（README 里记过，
已修但别再从 agent 侧触发），绑定交给设置面板或 `/api/loom-agent/bind`。

## 6. 本地自测（不启 dsh）

```bash
cd packages/loom-bridge
node ../../scripts/fake-ctx.mjs bridge list                 # 12 个工具
node ../../scripts/fake-ctx.mjs bridge call loom_im_capabilities '{}'
node ../../scripts/fake-ctx.mjs bridge call loom_im_status '{}' --live
```

走的是 `apply()` + `execute()`，和生产同一条代码路径。
