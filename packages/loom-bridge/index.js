/**
 * loom-bridge — 把 DSH agent 接到自建 Loom 服务。
 *
 * 它不是什么复杂的东西：一个绑定了设备身份的普通 IM 客户端，
 * 只不过操作它的是 agent 而不是人。
 *
 * 配置（按优先级）：
 *   1. 环境变量 LOOM_SERVER_URL / LOOM_ACCESS_KEY
 *   2. $DSH_HOME/loom-bridge.json, or ~/.dsh/loom-bridge.json by default
 *
 * 认证模型和服务端一致：密钥 + 设备双向绑定。
 * 第一次成功登录后，这把密钥就锁到了 deviceUuid 上，
 * 换设备（改 deviceUuid）会被服务端拒绝 —— 这是设计，不是 bug。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'loom-bridge'
export const inject = ['tools']

const DSH_ROOT = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
const CONFIG_PATH = join(DSH_ROOT, 'loom-bridge.json')

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:18080',
  key: '',
  deviceUuid: 'dsh-bridge-001',
  deviceFp: 'dsh-bridge-hw',
  deviceName: 'DSH Harness',
  platform: 'linux',
  // 登录格子。和 loom-agent 一样报 agent：两个插件共用一台机器的同一个位置，
  // 不会去抢主人桌面端（linux）那一格。
  deviceClass: 'agent',
}

function loadConfig() {
  let file = {}
  try {
    file = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
  } catch {
    // 配置文件不存在是正常情况，用环境变量或默认值
  }
  return {
    ...DEFAULTS,
    ...file,
    baseUrl: process.env.LOOM_SERVER_URL || process.env.QQM0_URL || file.baseUrl || DEFAULTS.baseUrl,
    key: process.env.LOOM_ACCESS_KEY || process.env.QQM0_KEY || file.key || DEFAULTS.key,
  }
}

/** 每个插件实例一份运行状态。懒初始化：第一次用工具才连。 */
function createBridge(config) {
  const st = {
    token: null,
    /** 服务端分配的 device_id。WS 握手与 X-Device-Id 都必须用它 ——
     *  配置里的 deviceUuid 只是「登录时报的槽位名」，M1 起新设备的
     *  device_id 由服务端生成（d_XXXXXXXXXXXX），两者不一定相同。 */
    deviceId: '',
    uid: 0,
    alias: '',
    customId: '',
    displayName: '',
    displayName: '',
    ws: null,
    wsOpen: false,
    connecting: null,
    /** cid -> Map<clientMsgId, message> */
    store: new Map(),
    /** 未读数：cid -> count */
    unread: new Map(),
    lastError: null,
    lastSync: 0,
    reqSeq: 0,
  }

  const url = (p) => `${config.baseUrl.replace(/\/$/, '')}${p}`

  async function login() {
    if (!config.key) {
      throw new Error(
        `未配置密钥。请在 ${CONFIG_PATH} 写入 {"baseUrl":"...","key":"<Loom 访问密钥>"}，或设置环境变量 LOOM_ACCESS_KEY。`,
      )
    }
    const res = await fetch(url('/api/auth/login'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: config.key,
        device_uuid: config.deviceUuid,
        device_fp: config.deviceFp,
        device_name: config.deviceName,
        platform: config.platform,
        device_class: config.deviceClass,
      }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || !body.token) {
      throw new Error(body.message || `登录失败 HTTP ${res.status}`)
    }
    st.token = body.token
    st.uid = body.uid
    st.alias = body.alias
    st.customId = String(body.custom_id || '')
    st.displayName = String(body.display_name || '')
    st.displayName = body.display_name
    st.deviceId = body.device_id || config.deviceUuid
    return body
  }

  function connectWs() {
    if (st.ws || st.connecting) return st.connecting
    st.connecting = new Promise((resolve, reject) => {
      const wsUrl =
        `${config.baseUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/ws` +
        `?token=${encodeURIComponent(st.token)}` +
        `&device_id=${encodeURIComponent(st.deviceId)}`
      let settled = false
      let ws
      try {
        ws = new WebSocket(wsUrl)
      } catch (e) {
        settled = true
        st.connecting = null
        reject(e)
        return
      }
      st.ws = ws

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          st.connecting = null
          reject(new Error('WebSocket 连接超时'))
        }
      }, 8000)

      ws.addEventListener('open', () => {
        clearTimeout(timer)
        st.wsOpen = true
        st.connecting = null
        if (!settled) {
          settled = true
          resolve(ws)
        }
      })

      ws.addEventListener('message', (ev) => {
        let frame
        try {
          frame = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
        } catch {
          return
        }
        if (frame.cmd === 3001 && frame.data) {
          const m = frame.data
          const cid = m.cid
          if (!cid) return
          if (!st.store.has(cid)) st.store.set(cid, new Map())
          const bucket = st.store.get(cid)
          if (bucket.has(m.client_msg_id)) return // 幂等：自己的回显不重复计
          bucket.set(m.client_msg_id, m)
          if (m.from_uid !== st.uid) {
            st.unread.set(cid, (st.unread.get(cid) || 0) + 1)
          }
          st.lastSync = Date.now()
        }
      })

      ws.addEventListener('close', () => {
        st.wsOpen = false
        st.ws = null
        if (!settled) {
          settled = true
          st.connecting = null
          clearTimeout(timer)
          reject(new Error('WebSocket 被关闭'))
        }
      })

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true
          st.connecting = null
          clearTimeout(timer)
          reject(new Error('WebSocket 连接错误'))
        }
      })
    })
    return st.connecting
  }

  /** 确保已登录并已连上长连接。失败时抛出可读的错误。 */
  async function ready() {
    try {
      if (!st.token) await login()
      if (!st.wsOpen) await connectWs()
      return true
    } catch (e) {
      st.lastError = e.message
      throw e
    }
  }

  async function api(path, init = {}) {
    const res = await fetch(url(path), {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${st.token}`,
        'X-Device-Id': st.deviceId || config.deviceUuid,
        ...(init.headers || {}),
      },
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(body.message || `HTTP ${res.status}`)
    }
    return body
  }

  /** 用账号 ID（或兼容期旧短码）找人。显示名不参与寻址。 */
  async function resolve(alias) {
    const clean = String(alias).trim().replace(/^@/, '')
    const peer = await api('/api/peers/resolve', {
      method: 'POST',
      body: JSON.stringify({ alias: clean }),
    })
    return peer
  }

  function cidOf(a, b) {
    const x = Math.min(a, b)
    const y = Math.max(a, b)
    return `c2c_${x}_${y}`
  }

  /** 通过 WebSocket 发消息，等 ack。 */
  function sendFrame(clientMsgId, cid, content, kind = 1) {
    return new Promise((resolve, reject) => {
      const ws = st.ws
      if (!ws || ws.readyState !== 1) {
        reject(new Error('长连接未就绪'))
        return
      }
      const reqSeq = ++st.reqSeq
      const timer = setTimeout(() => {
        ws.removeEventListener('message', onMsg)
        reject(new Error('发送超时（10s 未收到 ack）'))
      }, 10000)

      function onMsg(ev) {
        let f
        try {
          f = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
        } catch {
          return
        }
        if (f.cmd !== 2003 || f.seq !== reqSeq) return
        clearTimeout(timer)
        ws.removeEventListener('message', onMsg)
        // code 缺省视为 0（协议要求必填，但兼容老服务端的 omitempty）
        const code = f.code ?? 0
        if (code === 0) resolve(f.data)
        else reject(new Error(f.data?.message || `发送失败 code=${code}`))
      }

      ws.addEventListener('message', onMsg)
      ws.send(
        JSON.stringify({
          cmd: 1003,
          seq: reqSeq,
          data: { client_msg_id: clientMsgId, cid, content, kind },
        }),
      )
    })
  }

  return { st, config, ready, api, resolve, cidOf, sendFrame }
}

// ─── 工具定义 ────────────────────────────────────────────

const textRender = (v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }]

const objOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_a, v) => textRender(v),
}

// 主动搭话只走 loom-agent 的已绑定私聊出口，由它检查对方是否在线。
function isSpeakUpTurn(exec) {
  const session = exec?.agent?.session
  if (!session) return false
  for (let i = session.seq - 1; i >= 0; i--) {
    const event = session.eventAt(i)
    if (event?.type === 'user/message') return event.data?.source?.kind === 'speak-up'
  }
  return false
}

async function requireOnlinePeer(bridge, uid) {
  let online = false
  try {
    const presence = await bridge.api(`/api/users/${uid}/online`, { signal: AbortSignal.timeout(1000) })
    online = presence?.state === 'online'
  } catch {
    // 与 Agent 私聊使用相同的失败处理。
  }
  if (!online) throw new Error('目标当前离线或在线状态未知，消息未发送')
}

export function apply(ctx) {
  const config = loadConfig()
  const bridge = createBridge(config)

  // ── 状态 ─────────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_status',
    description:
      'Report the Loom bridge connection state: configured server, bound alias, whether the long connection is live, and the last error if any.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: objOutput,
    async execute() {
      const { st } = bridge
      return {
        configured: Boolean(config.key),
        baseUrl: config.baseUrl,
        deviceUuid: config.deviceUuid,
      deviceId: st.deviceId,
        loggedIn: Boolean(st.token),
        uid: st.uid,
        alias: st.alias,
        customId: st.customId,
        displayName: st.displayName,
        displayName: st.displayName,
        wsOpen: st.wsOpen,
        conversations: st.store.size,
        unreadTotal: [...st.unread.values()].reduce((a, b) => a + b, 0),
        lastSync: st.lastSync ? new Date(st.lastSync).toISOString() : null,
        lastError: st.lastError,
      }
    },
  })

  // ── 发消息 ───────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_send',
    description:
      'Send a text message through the self-hosted Loom server. The recipient is addressed by its account ID (or the legacy 4-character alias; NOT the display name, which carries no identity). Returns the assigned conversation id and sequence number.',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Recipient account ID (preferred) or legacy alias, e.g. "alice" / "a001". A leading @ is accepted.',
        },
        text: { type: 'string', description: 'Message body, 1 to 5000 characters.' },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(args, exec) {
      if (isSpeakUpTurn(exec)) {
        return { ok: false, error: '主动搭话请用 loom_reply，由 Loom Agent 检查绑定与在线状态' }
      }
      const text = String(args.text ?? '').trim()
      if (text.length === 0 || text.length > 5000) {
        return { ok: false, error: '消息长度需要 1~5000 字符' }
      }
      try {
        await bridge.ready()
        const peer = await bridge.resolve(args.to)
        if (args.deliverOffline !== true) await requireOnlinePeer(bridge, peer.uid)
        const cid = bridge.cidOf(bridge.st.uid, peer.uid)
        const clientMsgId = `dsh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const ack = await bridge.sendFrame(clientMsgId, cid, text)
        // 自己也记一份，方便 inbox 里看到上下文
        if (!bridge.st.store.has(cid)) bridge.st.store.set(cid, new Map())
        bridge.st.store.get(cid).set(clientMsgId, {
          client_msg_id: clientMsgId,
          cid,
          seq: ack?.seq ?? 0,
          from_uid: bridge.st.uid,
          content: text,
          created_at: ack?.created_at ?? Date.now(),
        })
        return {
          ok: true,
          to: peer.alias,
          toName: peer.display_name,
          cid,
          seq: ack?.seq ?? null,
          msgId: ack?.msg_id ?? null,
        }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 读收件箱 ─────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_inbox',
    description:
      'Read recent messages (newest last). With no conversation id it returns the latest messages across every conversation; pass `cid` to focus one thread.',
    parameters: {
      type: 'object',
      properties: {
        cid: {
          type: 'string',
          description: 'Optional conversation id such as "c2c_1_2".',
        },
        limit: { type: 'number', description: 'Max messages to return, default 20, max 200.' },
        unreadOnly: {
          type: 'boolean',
          description: 'Only include conversations that have unread inbound messages.',
        },
      },
      additionalProperties: false,
    },
    output: objOutput,
    async execute(args) {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 200)
      try {
        await bridge.ready()
        const { st } = bridge
        const shape = (cid, m) => ({
          cid,
          seq: m.seq,
          msg_id: m.id ?? m.server_id ?? null,
          from: m.from_uid === st.uid ? 'me' : m.from_uid,
          kind: m.kind ?? 1,
          text: m.recalled || m.status === 1 ? '' : m.content,
          recalled: !!(m.recalled || m.status === 1),
          at: new Date(m.created_at).toISOString(),
        })

        // 内存里只有"本次连上之后"收到的推送。要读历史得回头问服务端，
        // 否则 agent 重启后 inbox 永远是空的。
        let cids = [...new Set([...st.store.keys(), ...st.unread.keys()])]
        if (args.cid) cids = cids.includes(args.cid) ? [args.cid] : []
        if (args.unreadOnly) cids = cids.filter((c) => (st.unread.get(c) || 0) > 0)
        if (cids.length === 0 && !args.cid && !args.unreadOnly) {
          const convs = await bridge.api('/api/conversations')
          cids = (convs.conversations || []).map((c) => c.cid ?? c.id)
          if (args.unreadOnly) cids = cids.filter((c) => (st.unread.get(c) || 0) > 0)
        }

        const rows = []
        for (const cid of cids) {
          const live = st.store.get(cid)
          if (live && live.size > 0) {
            for (const m of live.values()) rows.push(shape(cid, m))
            continue
          }
          const hist = await bridge.api(
            `/api/conversations/${encodeURIComponent(cid)}/messages?after_seq=0`,
          )
          for (const m of hist.messages || []) rows.push(shape(cid, m))
        }
        rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
        return {
          ok: true,
          myAlias: st.alias,
          total: rows.length,
          messages: rows.slice(-limit),
        }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 会话列表 ─────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_conversations',
    description:
      'List server-side conversations for the bound identity: peer alias, display name, last message preview and unread count.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: objOutput,
    async execute() {
      try {
        await bridge.ready()
        const body = await bridge.api('/api/conversations')
        const list = (body.conversations || []).map((c) => ({
          cid: c.id,
          peerAlias: c.peer_alias,
          peerCustomId: c.peer_custom_id || '',
          peerName: c.peer_name,
          peerUid: c.peer_uid,
          lastText: c.last_text,
          lastAt: c.last_time ? new Date(c.last_time).toISOString() : null,
          lastSeq: c.last_seq,
          unread: bridge.st.unread.get(c.id) || 0,
        }))
        return { ok: true, myAlias: bridge.st.alias, count: list.length, conversations: list }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 找人 ─────────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_find',
    description:
      'Look up a person by their account ID (or legacy alias). Returns uid, custom_id, alias and current display name. Use this to confirm a recipient before sending.',
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Account ID or legacy alias, e.g. "alice".' },
      },
      required: ['alias'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(args) {
      try {
        await bridge.ready()
        const peer = await bridge.resolve(args.alias)
        return {
          ok: true,
          uid: peer.uid,
          alias: peer.alias,
          custom_id: peer.custom_id || '',
          displayName: peer.display_name,
          cid: bridge.cidOf(bridge.st.uid, peer.uid),
        }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 能力清单 ─────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_capabilities',
    description:
      'Describe what this Loom server supports right now (it may be an older milestone) and list every action each bridge tool accepts. Call this FIRST when you need to do something beyond plain text messages.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: objOutput,
    async execute() {
      try {
        await bridge.ready()
        const r = await fetch(`${config.baseUrl}/api/version`)
        const ver = await r.json()
        return {
          connected: true,
          myAlias: bridge.st.alias,
          myCustomId: bridge.st.customId,
          server: ver,
          tools: {
            loom_im_send: ['send text to an alias'],
            loom_im_inbox: ['read recent messages'],
            loom_im_conversations: ['list conversations'],
            loom_im_find: ['resolve alias to uid'],
            loom_im_status: ['connection state'],
            loom_im_friend: ['list', 'request', 'requests', 'accept', 'reject', 'delete', 'block', 'unblock', 'blocks'],
            loom_im_group: ['list', 'create', 'info', 'members', 'invite', 'kick', 'leave', 'rename', 'notice', 'admin', 'unadmin', 'mute', 'muteall', 'transfer', 'dismiss'],
            loom_im_space: ['feed', 'mine', 'post', 'delete', 'like', 'comment', 'comments'],
            loom_im_media: ['send an image or file from a local path'],
            loom_im_recall: ['recall a message by cid+msg_id'],
            loom_im_devices: ['list devices', 'remove a device'],
          },
        }
      } catch (e) {
        return { connected: false, error: e.message }
      }
    },
  })

  // ── 好友与黑名单 ─────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_friend',
    description:
      'Manage the contact list. action=list returns friends; request sends a friend request by alias; requests lists pending; accept/reject take request_id; delete removes a friend; block/unblock take uid or alias; blocks lists the blacklist.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'list | request | requests | accept | reject | delete | block | unblock | blocks',
        },
        alias: { type: 'string', description: 'Public alias, e.g. "a001"' },
        uid: { type: 'number', description: 'User id, alternative to alias' },
        request_id: { type: 'number', description: 'Friend request id for accept/reject' },
        message: { type: 'string', description: 'Verification message when sending a request' },
        remark: { type: 'string', description: 'Remark name when patching a friend' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(a) {
      try {
        await bridge.ready()
        const q = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString()
        switch (a.action) {
          case 'list':
            return { ok: true, ...(await bridge.api('/api/friends')) }
          case 'requests':
            return { ok: true, ...(await bridge.api('/api/friends/requests')) }
          case 'request': {
            const body = { message: a.message || '' }
            if (a.alias) body.alias = a.alias
            if (a.uid) body.to_uid = a.uid
            return { ok: true, ...(await bridge.api('/api/friends/requests', { method: 'POST', body: JSON.stringify(body) })) }
          }
          case 'accept':
          case 'reject':
            return { ok: true, ...(await bridge.api(`/api/friends/requests/${a.request_id}/${a.action}`, { method: 'POST' })) }
          case 'delete': {
            const peer = a.uid || (await bridge.resolve(a.alias)).uid
            return { ok: true, ...(await bridge.api(`/api/friends/${peer}`, { method: 'DELETE' })) }
          }
          case 'block': {
            const body = {}
            if (a.uid) body.uid = a.uid
            if (a.alias) body.alias = a.alias
            return { ok: true, ...(await bridge.api('/api/blocks', { method: 'POST', body: JSON.stringify(body) })) }
          }
          case 'unblock': {
            const peer = a.uid || (await bridge.resolve(a.alias)).uid
            return { ok: true, ...(await bridge.api(`/api/blocks/${peer}`, { method: 'DELETE' })) }
          }
          case 'blocks':
            return { ok: true, ...(await bridge.api('/api/blocks')) }
          default:
            return { ok: false, error: `未知 action: ${a.action}` }
        }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 群 ───────────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_group',
    description:
      'Manage groups. action=list my groups; create needs name (+ members uids); info gid; members gid; invite gid + (uids or aliases); kick gid+uid; leave gid; rename gid+name; notice gid+notice; admin/unadmin gid+uid; mute gid+uid+duration_sec (0 unmutes); muteall gid+on; transfer gid+uid; dismiss gid. Permissions are enforced server-side: only owners can admin/transfer/dismiss, admins cannot touch admins.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description:
            'list | create | info | members | invite | kick | leave | rename | notice | admin | unadmin | mute | muteall | transfer | dismiss',
        },
        gid: { type: 'number', description: 'Group id (the number after "grp_")' },
        name: { type: 'string', description: 'Group name for create/rename' },
        notice: { type: 'string', description: 'Announcement text' },
        uid: { type: 'number', description: 'Target member uid' },
        members: { type: 'array', items: { type: 'number' }, description: 'Member uids for create/invite' },
        aliases: { type: 'array', items: { type: 'string' }, description: 'Member aliases for invite' },
        duration_sec: { type: 'number', description: 'Mute duration in seconds, 0 to unmute' },
        on: { type: 'boolean', description: 'Toggle for muteall' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(a) {
      try {
        await bridge.ready()
        const g = a.gid
        switch (a.action) {
          case 'list':
            return { ok: true, ...(await bridge.api('/api/groups')) }
          case 'create': {
            const r = await bridge.api('/api/groups', { method: 'POST', body: JSON.stringify({ name: a.name, members: a.members || [] }) })
            const g2 = r.group || r
            return { ok: true, gid: g2.id, group_no: g2.group_no, name: g2.name, group: g2 }
          }
          case 'info':
            return { ok: true, group: await bridge.api(`/api/groups/${g}`) }
          case 'members':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/members`)) }
          case 'invite':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/members`, { method: 'POST', body: JSON.stringify({ members: a.members || [], aliases: a.aliases || [] }) })) }
          case 'kick':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/members/${a.uid}`, { method: 'DELETE' })) }
          case 'leave':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/leave`, { method: 'POST' })) }
          case 'rename':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}`, { method: 'PATCH', body: JSON.stringify({ name: a.name }) })) }
          case 'notice':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}`, { method: 'PATCH', body: JSON.stringify({ notice: a.notice ?? '' }) })) }
          case 'admin':
          case 'unadmin':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/admins`, { method: 'POST', body: JSON.stringify({ uid: a.uid, on: a.action === 'admin' }) })) }
          case 'mute':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/mute`, { method: 'POST', body: JSON.stringify({ uid: a.uid, duration_sec: a.duration_sec ?? 0 }) })) }
          case 'muteall':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/mute-all`, { method: 'POST', body: JSON.stringify({ on: a.on !== false }) })) }
          case 'transfer':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}/transfer`, { method: 'POST', body: JSON.stringify({ uid: a.uid }) })) }
          case 'dismiss':
            return { ok: true, ...(await bridge.api(`/api/groups/${g}`, { method: 'DELETE' })) }
          default:
            return { ok: false, error: `未知 action: ${a.action}` }
        }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 空间 ─────────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_space',
    description:
      'The Qzone-like feed. action=feed reads everyone-you-can-see; mine reads only your own; post publishes (content + optional image file_ids + visibility 0 friends / 1 public / 2 private); like toggles; comment adds one; comments lists them; delete removes your own post.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'feed | mine | post | delete | like | comment | comments' },
        post_id: { type: 'number', description: 'Target post id' },
        content: { type: 'string', description: 'Post or comment body' },
        images: { type: 'array', items: { type: 'string' }, description: 'file_id list (max 9), from loom_im_media' },
        visibility: { type: 'number', description: '0 friends (default) / 1 public / 2 private' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(a) {
      try {
        await bridge.ready()
        switch (a.action) {
          case 'feed':
            return { ok: true, ...(await bridge.api('/api/posts?scope=all')) }
          case 'mine':
            return { ok: true, ...(await bridge.api('/api/posts?scope=mine')) }
          case 'post': {
            const r = await bridge.api('/api/posts', { method: 'POST', body: JSON.stringify({ content: a.content || '', images: a.images || [], visibility: a.visibility ?? 0 }) })
            return { ok: true, post_id: r.post?.id, post: r.post }
          }
          case 'delete':
            return { ok: true, ...(await bridge.api(`/api/posts/${a.post_id}`, { method: 'DELETE' })) }
          case 'like':
            return { ok: true, ...(await bridge.api(`/api/posts/${a.post_id}/like`, { method: 'POST' })) }
          case 'comment':
            return { ok: true, ...(await bridge.api(`/api/posts/${a.post_id}/comments`, { method: 'POST', body: JSON.stringify({ content: a.content || '' }) })) }
          case 'comments':
            return { ok: true, ...(await bridge.api(`/api/posts/${a.post_id}/comments`)) }
          default:
            return { ok: false, error: `未知 action: ${a.action}` }
        }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 富媒体 ───────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_media',
    description:
      'Upload a local file and send it as an image (kind=2) or file (kind=5) message to a conversation. Use this when the user wants to send a picture or attachment. Returns the file_id which can also be reused as a space post image.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient alias (single chat)' },
        gid: { type: 'number', description: 'Group id instead of `to` for group chats' },
        path: { type: 'string', description: 'Absolute local file path' },
        deliverOffline: { type: 'boolean', description: 'Set only when the operator explicitly asks to leave an offline attachment.' },
        kind: { type: 'number', description: '2 image (default) or 5 file' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(a, exec) {
      if (isSpeakUpTurn(exec)) {
        return { ok: false, error: '主动搭话只支持通过 loom_reply 发送文字' }
      }
      try {
        await bridge.ready()
        const fs = await import('node:fs')
        const { basename } = await import('node:path')
        const kind = a.kind || 2

        let cid
        if (a.gid) {
          cid = `grp_${a.gid}`
        } else if (a.to) {
          const peer = await bridge.resolve(a.to)
          if (a.deliverOffline !== true) await requireOnlinePeer(bridge, peer.uid)
          cid = bridge.cidOf(bridge.st.uid, peer.uid)
        } else {
          return { ok: false, error: '需要 to 或 gid' }
        }

        // 走 multipart 上传
        const buf = fs.readFileSync(a.path)
        const form = new FormData()
        form.append('file', new Blob([buf]), basename(a.path))
        const up = await fetch(`${config.baseUrl}/api/files`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bridge.st.token}`,
            'X-Device-Id': bridge.st.deviceId || config.deviceUuid,
          },
          body: form,
        })
        const upJson = await up.json()
        if (!upJson.file) return { ok: false, error: upJson.message || '上传失败' }

        const f = upJson.file
        const content = kind === 2
          ? JSON.stringify({ file_id: f.id, size: f.size, name: basename(a.path), width: f.width || 0, height: f.height || 0 })
          : JSON.stringify({ file_id: f.id, size: f.size, name: basename(a.path) })

        const clientMsgId = `dsh-media-${Date.now()}`
        const ack = await bridge.sendFrame(clientMsgId, cid, content, kind)
        return { ok: true, cid, file_id: f.id, size: f.size, kind, seq: ack?.seq ?? null }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 撤回 ─────────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_recall',
    description:
      'Recall a message. Only your own messages within 2 minutes; group admins can recall others without the time limit. Needs the conversation id and the server msg_id.',
    parameters: {
      type: 'object',
      properties: {
        cid: { type: 'string', description: 'Conversation id, e.g. "c2c_1_3" or "grp_5"' },
        msg_id: { type: 'number', description: 'Server message id' },
      },
      required: ['cid', 'msg_id'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(a) {
      try {
        await bridge.ready()
        return { ok: true, ...(await bridge.api(`/api/messages/${a.msg_id}/recall?cid=${encodeURIComponent(a.cid)}`, { method: 'POST' })) }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // ── 设备 ─────────────────────────────────────────────
  ctx.tools.register({
    name: 'loom_im_devices',
    description:
      'List the devices bound to this key, or remove one by device_id. Removing a device is how you free up a slot (default limit is 3 per key).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list | remove' },
        device_id: { type: 'string', description: 'Device id for remove' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: objOutput,
    async execute(a) {
      try {
        await bridge.ready()
        if (a.action === 'list') return { ok: true, ...(await bridge.api('/api/devices')) }
        return { ok: true, ...(await bridge.api(`/api/devices/${a.device_id}`, { method: 'DELETE' })) }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    },
  })

  // 插件加载时探一次，方便在日志里看到是否连上；失败不阻塞启动
  bridge
    .ready()
    .then(() => {
      console.log(
        `loom-bridge: connected as ${bridge.st.displayName} (${bridge.st.customId ? '@' + bridge.st.customId : bridge.st.alias}) @ ${config.baseUrl}`,
      )
    })
    .catch((e) => {
      console.log(`loom-bridge: not connected yet — ${e.message}`)
    })

  // 插件卸载时断开
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try {
        bridge.st.ws?.close()
      } catch {}
    })
  }
}
