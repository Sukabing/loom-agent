# 外部来信的工具策略

更新日期：2026-11-26

`loom-agent` 给每一轮 Loom 投递套一个工具策略，避免外部来信直接拿到 shell、写文件或派子代理的能力。`loom-runner` 子进程拿到的 `LOOM_TOOL_POLICY` 是同一套档位，走同一份白名单逻辑。

## 四个档位

| 档位 | 白名单 | 说明 |
| --- | --- | --- |
| `full` | 不收窄 | 私聊默认。会话原本有什么工具就用什么，子代理、skill、web、edit 都在。 |
| `readonly` | `loom_reply` `loom_remember` `read` `read_image` `glob` `grep` | 只读，禁写、禁 shell、禁联网、禁派子代理。 |
| `reply` | `loom_reply` `loom_remember` `loom_media` | 群聊默认。只能对当前聊天回话、记长期记忆，以及在用户明确要求时发送图片/文件。 |

没有 `basic` 档。早期的 `basic` 只给 7 个工具，子代理、skill、web 全不可用，且默认就套这一档；现在已移除，配置校验只接受 `reply` / `readonly` / `full`。

## 默认值

| 配置 | 默认 | 作用范围 |
| --- | --- | --- |
| `toolPolicy` | `full` | 私聊投递 |
| `groupToolPolicy` | `reply` | 群聊投递 |

私聊能用 `full` 的前提是 `allow` 白名单本身 fail-closed：不在名单里的人发消息根本不会驱动 agent。群聊默认仍然只让回话，避免群里任何人都能借 agent 的权限干活。

## 收窄时的日志

策略生效时，如果本轮可用的工具比会话原本少，会记一条：

```
工具策略 readonly 收窄本轮（活会话）：6/12 个工具；缺 bash, write, edit, subagent 等 6 个；白名单未注册 pwsh
```

同一条聊天的同一档策略只记第一次，不会每轮刷屏。runner 子进程把同样的内容写到 stderr。

白名单里的名字在当前 DSH 版本没注册时不会报错，只是被过滤掉，并在日志里列出来 —— `tools.restrict()` 对未知名字会抛错，直接提交会让整轮失败。

## 改策略

设置页 Loom 卡片的对应字段，或直接改 `~/.dsh/loom-agent.json`：

```json
{ "toolPolicy": "readonly", "groupToolPolicy": "reply" }
```

字段是 volatile 的，改完下一轮生效，不用重启 dsh。写坏枚举值会被整批 400 拒掉。
