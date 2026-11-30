/**
 * 收件箱重放的「第二个进程」harness。
 *
 * 由 收件箱重放.selftest.mjs 用已落盘的 DSH_HOME 拉起：不重新布置现场，
 * 只加载插件、等它把 pending 投出去，然后按结果退出。
 */
import { existsSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

const HOME = process.env.DSH_HOME
if (!HOME) {
  console.error('缺 DSH_HOME')
  process.exit(2)
}
const WS_DIR = process.env.LOOM_TEST_WORKSPACE || ''
const FAKE_LOG = process.env.LOOM_FAKE_LOG || join(HOME, 'fake-dsh.log')

class FakeWS {
  static all = []
  constructor() {
    this.readyState = 0
    this.sent = []
    this.h = {}
    this.ackSeq = 0
    FakeWS.all.push(this)
    setTimeout(() => {
      this.readyState = 1
      for (const fn of this.h.open || []) fn({})
    }, 5)
  }
  addEventListener(t, fn) { (this.h[t] ||= []).push(fn) }
  removeEventListener(t, fn) { this.h[t] = (this.h[t] || []).filter((x) => x !== fn) }
  send(raw) {
    const f = JSON.parse(raw)
    this.sent.push(f)
    if (f.cmd === 1003) {
      setTimeout(() => {
        this.ackSeq += 1
        for (const fn of this.h.message || []) {
          fn({ data: JSON.stringify({ cmd: 2003, seq: f.seq, code: 0, data: { seq: this.ackSeq, id: this.ackSeq } }) })
        }
      }, 3)
    }
  }
  push(frame) {
    for (const fn of this.h.message || []) fn({ data: JSON.stringify(frame) })
  }
  close() { this.readyState = 3 }
}
globalThis.WebSocket = FakeWS

globalThis.fetch = async (input) => {
  const u = String(input)
  const json = (body) => ({ ok: true, status: 200, json: async () => body })
  if (u.includes('/api/auth/login')) return json({ token: 'token-1', uid: 2, alias: 'loomtest', device_id: 'dev-1' })
  // 发送媒体时先上传：给一个固定的 file_id，重放路径就能走到 WS 发送口。
  if (u.endsWith('/api/files')) return json({ file: { id: 'f_00000000000000cd', size: 4, width: 1, height: 1 } })
  if (/\/api\/conversations$/.test(u)) return json({ conversations: [] })
  if (u.includes('/messages')) return json({ messages: [] })
  if (u.includes('/read')) return json({ ok: true })
  if (u.includes('/api/groups')) return json({ groups: [] })
  return json({ ok: true })
}

const tools = new Map()
const services = {
  agents: {
    get: () => null,
    list: () => [],
    create: async () => { throw new Error('不该 create') },
    resume: async () => { throw new Error('不该 resume') },
  },
  agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
  sessions: { flush: async () => true },
  workspaceRegistry: { resolveByPath: async () => null, create: async () => ({ attachSession: async () => {} }), list: () => [] },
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sent = () => FakeWS.all[0]?.sent.filter((f) => f.cmd === 1003).map((f) => String(f.data.content)) || []

// 崩溃注入模式：喂一条真实推送，让插件在指定点自己退出。
const pushSpec = process.env.LOOM_TEST_PUSH
if (pushSpec) {
  await sleep(1200)
  FakeWS.all[0]?.push({ cmd: 3001, data: JSON.parse(pushSpec) })
  await sleep(8000)
  process.exit(3) // 没等到崩溃点，交给父测试判定失败
}

const expected = Number(process.env.LOOM_TEST_EXPECTED_SENDS || 1)
const end = Date.now() + 20000
while (Date.now() < end && sent().length < expected) await sleep(100)

if (sent().length < expected) {
  console.error('第二个进程没有发出重放消息')
  process.exit(1)
}
if (!existsSync(FAKE_LOG)) {
  console.error('假 dsh 没有收到调用')
  process.exit(1)
}
const keys = FakeWS.all[0].sent.filter((frame) => frame.cmd === 1003).map((frame) => frame.data.client_msg_id)
const sends = FakeWS.all[0].sent.filter((frame) => frame.cmd === 1003)
  .map((frame) => ({ kind: Number(frame.data.kind) || 1, content: frame.data.content }))
writeSync(1, 'CHILD_SEND_KEYS ' + JSON.stringify(keys) + '\n')
writeSync(1, 'CHILD_SENDS ' + JSON.stringify(sends) + '\n')
console.log('CHILD_OK ' + readFileSync(FAKE_LOG, 'utf8').trim().split('\n').length)
process.exit(0)
