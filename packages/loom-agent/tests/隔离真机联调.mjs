/**
 * 对隔离 Loom 服务端的协议级联调（可选，不进默认回归）。
 *
 * 和 *.selftest.mjs 的区别：这里真的连一个独立的 Loom 服务端，用两个测试账号
 * 走真实 HTTP/WS —— 用来确认服务端接受 `reply_to`、接受 `/api/files` 上传、
 * 以及图片消息的 kind 与内容格式。仍然不碰 ~/.dsh、不连线上环境。
 *
 * 需要三个环境变量（缺一个就只提示，不跑）：
 *   E2E_BASE_URL   例如 http://127.0.0.1:18082
 *   E2E_KEY_A      Device-A 的访问密钥（发送方）
 *   E2E_KEY_B      Device-B 的访问密钥（Agent）
 *
 * 用法：
 *   E2E_BASE_URL=... E2E_KEY_A=... E2E_KEY_B=... node "packages/loom-agent/tests/隔离真机联调.mjs"
 *
 * 全程只写系统临时目录（默认 /tmp/loom-agent-e2e）。
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const BASE = String(process.env.E2E_BASE_URL || '').trim()
const KEY_A = String(process.env.E2E_KEY_A || '').trim()
const KEY_B = String(process.env.E2E_KEY_B || '').trim()
// 可选：让发送方先领一个账号 ID，同时验证 allow 白名单按 custom_id 命中。
const CUSTOM_ID_A = String(process.env.E2E_CUSTOM_ID_A || '').trim().toLowerCase()
// 密钥和首个设备绑定：换测试服务端时用这两个变量对齐已绑定的设备。
const DEV_A = String(process.env.E2E_DEVICE_A || 'e2e-a').trim()
const DEV_B = String(process.env.E2E_DEVICE_B || 'e2e-agent').trim()
if (!BASE || !KEY_A || !KEY_B) {
  console.log('跳过：需要 E2E_BASE_URL / E2E_KEY_A / E2E_KEY_B')
  process.exit(0)
}

const BOX = process.env.E2E_BOX || join(tmpdir(), 'loom-agent-e2e')
const HOME = join(BOX, 'home')
const WS_DIR = join(BOX, 'ws')
const RUNNER_LOG = join(BOX, 'runner.log')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  —— ${extra}`}`)
}
async function waitFor(fn, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await sleep(100)
  }
  return null
}

rmSync(BOX, { recursive: true, force: true })
mkdirSync(WS_DIR, { recursive: true })
mkdirSync(HOME, { recursive: true })

/* ── 先登录发送方：只为拿 alias，Agent 的 allow 需要它 ── */
async function login(key, uuid, name) {
  const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      key, device_uuid: uuid, device_fp: uuid + '-hw',
      device_name: name, platform: 'linux', device_class: 'agent',
    }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.message || `登录失败 HTTP ${res.status}`)
  return body
}
let a = await login(KEY_A, DEV_A, 'E2E Client A')
if (CUSTOM_ID_A) {
  const res = await fetch(BASE + '/api/me', {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${a.token}`,
      'X-Device-Id': a.device_id,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ custom_id: CUSTOM_ID_A }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`领取测试账号 ID 失败: ${body.message || res.status}`)
  a = { ...a, ...body }
}

writeFileSync(join(HOME, 'loom-agent.json'), JSON.stringify({
  baseUrl: BASE,
  key: KEY_B,
  deviceUuid: DEV_B,
  deviceFp: DEV_B + '-hw',
  deviceName: 'Loom E2E Agent',
  platform: 'linux',
  enabled: true,
  allow: [CUSTOM_ID_A || a.alias],
  markRead: false,
  waitSeconds: 0,
  groupReply: 'mention',
  groupToolPolicy: 'reply',
  toolPolicy: 'full',
}, null, 2))

/* ── 假 runner：真跑 loom-runner，把提示词和图片数写日志 ── */
const fakeDsh = join(BOX, 'fake-dsh.mjs')
writeFileSync(fakeDsh, `#!/usr/bin/env node
import { appendFileSync, writeSync } from 'node:fs'
import { apply } from ${JSON.stringify(new URL('../../loom-runner/index.js', import.meta.url).href)}

const LOG = ${JSON.stringify(RUNNER_LOG)}
const id = String(process.env.LOOM_SESSION_ID || '')
const images = JSON.parse(process.env.LOOM_IMAGE_ATTACHMENTS || '[]')
let original = ''
try { original = JSON.parse(process.env.LOOM_MESSAGE) } catch { original = String(process.env.LOOM_MESSAGE || '') }
appendFileSync(LOG, JSON.stringify({
  at: Date.now(), id, seq: process.env.LOOM_SEQ, policy: process.env.LOOM_TOOL_POLICY,
  original, prompt: process.env.LOOM_PROMPT || '', images: images.length,
}) + '\\n')

const events = []
let replyTool
let mediaTool
const session = {
  id: id || 'session-e2e',
  header: { cwd: process.cwd() },
  get seq() { return events.length },
  eventAt: (i) => events[i],
}
const handle = {
  agent: {
    ctx: {
      tools: { restrict: () => () => {}, schemas: () => [{ name: 'loom_reply' }, { name: 'loom_media' }] },
      systemPrompt: { section() { return () => {} } },
    },
    session,
    async followup(message) {
      const text = message.content[0]?.text || ''
      events.push({ type: 'turn/start', data: { turn: 1 } })
      events.push({ type: 'user/message', data: message })
      if (text.includes('把工作区里的图发我')) {
        const sent = await mediaTool.execute({ path: process.env.E2E_MEDIA_PATH, kind: 2, text: '图来了' })
        if (!sent.ok) throw new Error(sent.error)
      }
      for (const part of [\`E2E 第一段：\${text.slice(0, 40)}\`, \`E2E 第二段：\${text.slice(0, 40)}\`]) {
        events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: part }] } } })
        const task = await replyTool.execute({})
        if (!task.ok) throw new Error(task.error)
        events.push({ type: 'tool/result', data: { meta: { loomReplySegment: task.segment } } })
      }
      events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    },
    whenIdle: async () => {},
  },
  dispose: async () => {},
}
const services = {
  agents: { resume: async () => handle, create: async () => handle },
  agentDefaultModel: { currentSelection: () => ({ provider: 'e2e', model: 'e2e' }) },
  sessions: { flush: async () => true },
}
apply({
  get: (n) => services[n],
  tools: {
    register(tool) {
      if (tool.name === 'loom_reply') replyTool = tool
      if (tool.name === 'loom_media') mediaTool = tool
    },
    restrict() { return () => {} },
    schemas() { return [{ name: 'loom_reply' }, { name: 'loom_media' }] },
  },
})
writeSync(1, 'fake runner boot\\n')
`, { mode: 0o755 })

process.env.DSH_HOME = HOME
process.env.LOOM_SERVER_URL = BASE
process.env.LOOM_ACCESS_KEY = KEY_B
process.env.LOOM_DSH_BIN = fakeDsh
process.env.E2E_RUNNER_LOG = RUNNER_LOG
process.env.E2E_MEDIA_PATH = join(WS_DIR, 'out.png')

/* ── 假宿主：让 loom-agent 以为自己在 dsh 里 ── */
const tools = new Map()
const savedImages = []
const workspaces = new Map()
const services = {
  agents: {
    get: () => null,
    list: () => [],
    create: async () => { throw new Error('不应 create') },
    resume: async () => { throw new Error('不应 resume') },
  },
  agentDefaultModel: { currentSelection: () => ({ provider: 'e2e', model: 'e2e' }) },
  sessions: { flush: async () => true },
  attachments: {
    imageLimits: { maxImageBytes: 1024 * 1024, maxImagesPerMessage: 4, maxMessageImageBytes: 4 * 1024 * 1024 },
    async saveImage({ data, mediaType, name }) {
      savedImages.push({ mediaType, name, bytes: data.length })
      return { attachmentId: `e2e-image-${savedImages.length}`, mediaType, name, bytes: data.length, width: 1, height: 1 }
    },
  },
  workspaceRegistry: {
    resolveByPath: async (path) => workspaces.get(path),
    create: async (path) => {
      const entity = { sessionIds: [], async attachSession(id) { if (!entity.sessionIds.includes(id)) entity.sessionIds.push(id) } }
      workspaces.set(path, entity)
      return entity
    },
    list: () => [],
  },
  connection: { fetch: { register: () => () => {} } },
}
const ctx = {
  tools: { register: (t) => tools.set(t.name, t) },
  settings: { register: () => ({ get: () => ({}), watch: () => {} }) },
  get: (n) => services[n],
  inject: () => {},
  effect: (fn) => { try { return fn() } catch { return () => {} } },
  logger: { info: () => {} },
}

const mod = await import(new URL('../index.js', import.meta.url).href)
mod.apply(ctx, {})

const status = tools.get('loom_status')
const connected = await waitFor(async () => {
  const s = await status.execute({}).catch(() => null)
  return s && s.wsOpen ? s : null
}, 15000)
check('Agent 连上隔离服务端', Boolean(connected), JSON.stringify(connected))
if (!connected) {
  console.log(`\n失败 ${results.length} 项`)
  process.exit(1)
}

/* ── 发送方客户端 ── */
const ws = await new Promise((resolve, reject) => {
  const socket = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(a.token)}&device_id=${encodeURIComponent(a.device_id)}`)
  socket.frames = []
  socket.onmessage = (ev) => socket.frames.push(JSON.parse(ev.data))
  socket.onopen = () => resolve(socket)
  socket.onerror = () => reject(new Error('WebSocket 连接失败'))
})
const http = async (path, init = {}) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${a.token}`,
      'X-Device-Id': a.device_id,
      ...(init.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    },
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${path} HTTP ${res.status} ${JSON.stringify(body)}`)
  return body
}
function sendFrame(cid, content, kind = 1) {
  return new Promise((resolve, reject) => {
    const seq = Math.floor(Math.random() * 1e9)
    const timer = setTimeout(() => reject(new Error('发送超时')), 8000)
    const onMsg = (ev) => {
      const f = JSON.parse(ev.data)
      if (f.cmd !== 2003 || f.seq !== seq) return
      ws.removeEventListener('message', onMsg)
      clearTimeout(timer)
      if ((f.code ?? 0) !== 0) reject(new Error(f.data?.message || `ack ${f.code}`))
      else resolve(f.data)
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ cmd: 1003, seq, data: { client_msg_id: `e2e-${Date.now()}-${seq}`, cid, content, kind } }))
  })
}
const runnerCalls = () => (existsSync(RUNNER_LOG)
  ? readFileSync(RUNNER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : [])
const frameSince = (mark, pred) => ws.frames.slice(mark).find(pred)
const asJson = (frame) => { try { return JSON.parse(frame.data.content) } catch { return null } }
// 密钥和首个设备绑定，不能再登录一次去查 uid；状态里已经有 Agent 自己的 uid。
const B_UID = Number(connected.myUid)
const cid = `c2c_${Math.min(a.uid, B_UID)}_${Math.max(a.uid, B_UID)}`

const bound = await tools.get('loom_bind').execute({ cid, workspace: WS_DIR })
check('私聊绑定到隔离工作区', bound.ok === true, JSON.stringify(bound))
await sleep(400)
const history = await http(`/api/conversations/${cid}/messages?after_seq=0`)
const lastSeq = Math.max(0, ...(history.messages || []).map((m) => Number(m.seq) || 0))

console.log('\n场景 1：单条引用')
let mark = ws.frames.length
let logMark = runnerCalls().length
const needle1 = 'E2E 单条引用测试'
const quoteText = 'E2E 被引用的原话'
await sendFrame(cid, JSON.stringify({ text: needle1, at: [], reply_to: lastSeq, quote: quoteText }))
const reply1 = await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.cid === cid && f.data.from_uid === B_UID && String(f.data.content).includes(needle1)))
const body1 = reply1 && asJson(reply1)
check('回复第一段带 reply_to', Boolean(body1) && body1.reply_to === lastSeq, JSON.stringify(body1))
await waitFor(() => runnerCalls()[logMark])
check('引用序号与预览进入模型指引', Boolean(runnerCalls()[logMark]) &&
  runnerCalls()[logMark].prompt.includes(`seq ${lastSeq}`) &&
  runnerCalls()[logMark].prompt.includes(quoteText))
const second1 = await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.cid === cid &&
  String(f.data.content).includes(`E2E 第二段：${needle1}`)))
check('后续段落不带引用', Boolean(second1) && !String(second1.data.content).startsWith('{'), String(second1?.data.content))

console.log('\n场景 2：图片来信')
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const form = new FormData()
form.append('file', new Blob([png]), 'from-a.png')
const up = await http('/api/files', { method: 'POST', body: form })
check('客户端上传测试图片', Boolean(up.file?.id), JSON.stringify(up))
mark = ws.frames.length
logMark = runnerCalls().length
const needle2 = 'E2E 看这张图'
await sendFrame(cid, JSON.stringify({ file_id: up.file?.id, size: png.length, name: 'from-a.png', text: needle2, reply_to: lastSeq, quote: quoteText }), 2)
const call2 = await waitFor(() => runnerCalls()[logMark], 25000)
const reply2 = await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.cid === cid && f.data.from_uid === B_UID && String(f.data.content).includes(needle2)))
check('图片作为原生输入交给 DSH', Boolean(call2) && call2.images === 1 && savedImages.length === 1, JSON.stringify({ call2, savedImages }))
check('附件路径进入模型消息', Boolean(call2) && String(call2.original).includes('[Loom 来信附件]'))
check('回复仍带引用', Boolean(reply2) && asJson(reply2).reply_to === lastSeq, String(reply2?.data.content))
await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.from_uid === B_UID && String(f.data.content).includes(`E2E 第二段：${needle2}`)))

console.log('\n场景 3：Agent 发送图片')
writeFileSync(process.env.E2E_MEDIA_PATH, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]))
mark = ws.frames.length
const needle3 = '把工作区里的图发我'
await sendFrame(cid, JSON.stringify({ text: needle3, at: [] }))
const mediaFrame = await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.cid === cid && f.data.from_uid === B_UID && Number(f.data.kind) === 2), 25000)
const mediaBody = mediaFrame && asJson(mediaFrame)
check('以 kind=2 发出', Boolean(mediaBody) && Boolean(mediaBody.file_id), JSON.stringify(mediaBody))
if (mediaBody?.file_id) {
  const res = await fetch(`${BASE}/api/files/${mediaBody.file_id}`, {
    headers: { Authorization: `Bearer ${a.token}`, 'X-Device-Id': a.device_id },
  })
  const bytes = Buffer.from(await res.arrayBuffer())
  check('客户端能下载到同一文件', bytes.equals(readFileSync(process.env.E2E_MEDIA_PATH)), `${bytes.length} 字节`)
} else {
  check('客户端能下载到同一文件', false, '没有 file_id')
}
check('先附件后正文', Boolean(await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.from_uid === B_UID && f.data.kind === 1 && String(f.data.content).includes(needle3)))))
await waitFor(() => frameSince(mark, (f) => String(f.data.content).includes(`E2E 第二段：${needle3}`)))

console.log('\n场景 4：群聊 @ + 引用')
const group = await http('/api/groups', { method: 'POST', body: JSON.stringify({ name: `E2E 群 ${Date.now()}`, members: [B_UID] }) })
const gid = group.group?.id ?? group.id
const gcid = `grp_${gid}`
check('测试群创建成功', Boolean(gid), JSON.stringify(group))
check('群聊绑定到隔离工作区', (await tools.get('loom_bind').execute({ cid: gcid, workspace: WS_DIR })).ok === true)
const plain = await sendFrame(gcid, JSON.stringify({ text: '群里的第一条', at: [] }))
await sleep(300)
mark = ws.frames.length
logMark = runnerCalls().length
const needle4 = 'E2E 群引用 @B'
await sendFrame(gcid, JSON.stringify({ text: needle4, at: [B_UID], reply_to: plain.seq, quote: '群里的第一条' }))
const groupReply = await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.cid === gcid && f.data.from_uid === B_UID && String(f.data.content).includes(needle4)))
await waitFor(() => runnerCalls()[logMark], 25000)
const groupBody = groupReply && asJson(groupReply)
check('群回复带 @ 与群内引用', Boolean(groupBody) && groupBody.at?.includes(a.uid) && groupBody.reply_to === plain.seq, JSON.stringify(groupBody))
check('群聊按 reply 策略投递', Boolean(runnerCalls()[logMark]) && runnerCalls()[logMark].policy === 'reply',
  JSON.stringify(runnerCalls()[logMark] && { policy: runnerCalls()[logMark].policy }))
await waitFor(() => frameSince(mark, (f) => String(f.data.content).includes(`E2E 第二段：${needle4}`)))

console.log('\n场景 5：没有预览的引用')
mark = ws.frames.length
logMark = runnerCalls().length
const needle5 = 'E2E 没有预览的引用'
await sendFrame(cid, JSON.stringify({ text: needle5, at: [], reply_to: lastSeq }))
await waitFor(() => runnerCalls()[logMark])
check('缺预览时只给序号', Boolean(runnerCalls()[logMark]) && runnerCalls()[logMark].prompt.includes('客户端没带预览'))
const reply5 = await waitFor(() => frameSince(mark, (f) => f.cmd === 3001 && f.data.cid === cid && f.data.from_uid === B_UID && String(f.data.content).includes(needle5)))
check('仍然建立引用关系', Boolean(reply5) && asJson(reply5).reply_to === lastSeq, String(reply5?.data.content))

const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length ? `失败 ${failed.length} 项` : '全部通过'}（${results.length} 项）`)
ws.close()
process.exit(failed.length ? 1 : 0)
