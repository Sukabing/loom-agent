/**
 * 角色记忆的「第二个进程」harness。
 *
 * 由 角色记忆.selftest.mjs 用同一份 DSH_HOME 拉起：不重新布置现场，
 * 只加载插件、喂一条真实推送、等它回出去，用来证明「重启后人格与记忆还在」。
 */
import { readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

const HOME = process.env.DSH_HOME
if (!HOME) {
  console.error('缺 DSH_HOME')
  process.exit(2)
}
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
const pushSpec = process.env.LOOM_TEST_CHAR_PUSH
if (!pushSpec) {
  console.error('缺 LOOM_TEST_CHAR_PUSH')
  process.exit(2)
}
const spec = JSON.parse(pushSpec)
await sleep(1200)
FakeWS.all[0]?.push({
  cmd: 3001,
  data: {
    id: spec.id,
    cid: spec.cid,
    seq: spec.id,
    from_uid: 9,
    from_alias: 'zqnf',
    kind: 1,
    content: JSON.stringify({ text: spec.text, at: [] }),
  },
})

const sent = () => FakeWS.all[0]?.sent.filter((f) => f.cmd === 1003).map((f) => String(f.data.content)) || []
const end = Date.now() + 25000
while (Date.now() < end && sent().length < 1) await sleep(100)
if (sent().length < 1) {
  console.error('第二个进程没有发出回复')
  process.exit(1)
}
writeSync(1, 'CHILD_SEND ' + JSON.stringify(sent()) + '\n')
writeSync(1, 'CHILD_CALLS ' + readFileSync(FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean).length + '\n')
process.exit(0)
