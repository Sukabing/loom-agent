/**
 * 回归：服务端作废 token 之后，插件必须自己能重新登录，而不是永远「连接失败」。
 *
 * 真实事故：解绑设备 / 强制下线 / 收回密钥都会把 `users.session_epoch +1`，
 * 已签发的 token 立刻作废。插件把 token 缓存在内存里，重连时拿废票去握手，
 * 日志里刷满「连接失败」，只有重启 dsh 才能恢复。
 *
 * 这里用假证书：第一次 WS 握手直接失败，第二次成功；断言插件登录了两次、
 * 拨号了两次，并且最终连上。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const BOX = join(tmpdir(), 'loom-agent-relogin-selftest')
const HOME = join(BOX, 'home')
rmSync(BOX, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })

process.env.DSH_HOME = HOME
process.env.LOOM_SERVER_URL = 'http://fake.loom'

writeFileSync(join(HOME, 'loom-agent.json'), JSON.stringify({
  key: 'TEST-KEY', enabled: false, allow: [], markRead: false,
}))

let logins = 0
globalThis.fetch = async (input) => {
  const u = String(input)
  const json = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  if (u.includes('/api/auth/login')) {
    logins += 1
    return json({ token: `token-${logins}`, uid: 4, alias: 'loomtest', device_id: `dev-${logins}` })
  }
  if (/\/api\/conversations$/.test(u)) return json({ conversations: [] })
  if (u.includes('/messages')) return json({ messages: [] })
  return json({ ok: true })
}

let dials = 0
class FakeWS {
  static all = []
  constructor() {
    dials += 1
    this.readyState = 0
    this.sent = []
    this.h = {}
    FakeWS.all.push(this)
    const fail = dials === 1
    setTimeout(() => {
      if (fail) {
        // 和 Node 的 WebSocket 一样：只给 error，拿不到 401
        this.emit('error', {})
        this.emit('close', {})
        return
      }
      this.readyState = 1
      this.emit('open', {})
    }, 10)
  }
  addEventListener(t, fn) { (this.h[t] ||= []).push(fn) }
  removeEventListener(t, fn) { this.h[t] = (this.h[t] || []).filter((x) => x !== fn) }
  emit(t, ev) { for (const fn of this.h[t] || []) fn(ev) }
  send() { /* 自测不关心帧内容 */ }
  close() { this.readyState = 3; this.emit('close', {}) }
}
globalThis.WebSocket = FakeWS

const tools = new Map()
const services = {
  agents: { get: () => null, list: () => [] },
  agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
  sessions: { flush: async () => true },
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
const logText = () => {
  try { return readFileSync(join(HOME, 'loom-agent.log'), 'utf8') } catch { return '' }
}

let fails = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${name}`)
  else { fails += 1; console.log(`  ✗ ${name}${extra ? `  —— ${extra}` : ''}`) }
}

const end = Date.now() + 15000
while (Date.now() < end && dials < 2) await sleep(100)
await sleep(1500)

check('长连接被拒后重新登录了一次', logins === 2, `logins=${logins}`)
check('拨号两次（第一次失败、第二次成功）', dials === 2, `dials=${dials}`)
check('日志写明了重新登录', logText().includes('清掉缓存的 token 重新登录'), logText().slice(-300))
check('最终连上', logText().includes('已连上'), logText().slice(-300))

console.log(fails === 0 ? '\n全部通过' : `\n失败 ${fails} 项`)
process.exit(fails === 0 ? 0 : 1)
