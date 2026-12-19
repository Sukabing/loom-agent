/**
 * 收件箱重放的隔离自测：模拟「上一个进程留下待投递消息 → 新进程启动」。
 *
 * 不连真服务端、不碰 ~/.dsh、不花 token：
 *   · DSH_HOME 指到系统临时目录，预先放好收件箱、绑定和会话桶
 *   · fetch / WebSocket 打桩
 *   · LOOM_DSH_BIN 指向假 dsh，只回固定的 LOOM_RESULT
 *
 * 断言：
 *   1. 启动时把 pending 重放进正确的泳道，并真的发出去一次
 *   2. 重放完成后 pending 结算、done 记下来
 *   3. 同一条消息再从 WS 补拉出现时，不再投给 DSH、也不再回复
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const BOX = join(tmpdir(), 'loom-agent-replay-selftest')
const HOME = join(BOX, 'home')
const WS_DIR = join(BOX, 'ws')
const LOG = join(HOME, 'loom-agent.log')
const FAKE_LOG = join(BOX, 'fake-dsh.log')

rmSync(BOX, { recursive: true, force: true })
const BUCKET = `--${WS_DIR.slice(1).replaceAll('/', '-')}--`
mkdirSync(join(HOME, 'sessions', BUCKET, 'session-seed-1'), { recursive: true })
mkdirSync(WS_DIR, { recursive: true })
writeFileSync(join(HOME, 'sessions', BUCKET, 'session-seed-1', 'session.v4.jsonl.zstd'), Buffer.alloc(256, 32))
mkdirSync(join(HOME, 'storages'), { recursive: true })
writeFileSync(join(HOME, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: [] } }))

writeFileSync(
  join(HOME, 'loom-agent.json'),
  JSON.stringify({ key: 'TEST-KEY', enabled: true, allow: ['zqnf'], markRead: false }, null, 2),
)
writeFileSync(
  join(HOME, 'loom-agent-state.json'),
  JSON.stringify({
    cursor: {},
    bindings: {
      grp_1: { workspace: WS_DIR, sessionId: 'session-seed-1', autoSession: false, boundAt: Date.now(), lastAt: Date.now() },
    },
    sessionVisits: {},
  }),
)
// 上一个进程没来得及投递的那条
writeFileSync(
  join(HOME, 'loom-agent-inbox.json'),
  JSON.stringify({
    pending: [{
      cid: 'grp_1',
      msgId: 42,
      seq: 42,
      text: '重启前的留言',
      fromAlias: 'zqnf',
      fromUid: 9,
      isGroup: true,
      attempts: 0,
      replyKey: 'loomagent-replay-key',
    }],
    done: [],
  }, null, 2),
)

process.env.DSH_HOME = HOME
process.env.LOOM_SERVER_URL = 'http://fake.loom'
process.env.LOOM_DSH_BIN = join(BOX, 'fake-dsh.mjs')
process.env.LOOM_FAKE_LOG = FAKE_LOG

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
      this.emit('open', {})
    }, 5)
  }
  addEventListener(t, fn) { (this.h[t] ||= []).push(fn) }
  removeEventListener(t, fn) { this.h[t] = (this.h[t] || []).filter((x) => x !== fn) }
  emit(t, ev) { for (const fn of this.h[t] || []) fn(ev) }
  send(raw) {
    const f = JSON.parse(raw)
    this.sent.push(f)
    if (f.cmd === 1003) {
      setTimeout(() => {
        this.ackSeq += 1
        this.emit('message', {
          data: JSON.stringify({ cmd: 2003, seq: f.seq, code: 0, data: { seq: this.ackSeq, id: this.ackSeq } }),
        })
      }, 3)
    }
  }
  push(frame) { this.emit('message', { data: JSON.stringify(frame) }) }
  close() { this.readyState = 3; this.emit('close', {}) }
}
globalThis.WebSocket = FakeWS

globalThis.fetch = async (input) => {
  const u = String(input)
  const json = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })
  if (u.includes('/api/auth/login')) return json({ token: 'token-1', uid: 2, alias: 'loomtest', device_id: 'dev-1' })
  if (/\/api\/conversations$/.test(u)) return json({ conversations: [] })
  if (u.includes('/messages')) return json({ messages: [] })
  if (u.includes('/read')) return json({ ok: true })
  if (u.includes('/api/groups')) return json({ groups: [] })
  return json({ ok: true })
}

writeFileSync(
  join(BOX, 'fake-dsh.mjs'),
  `#!/usr/bin/env node
import { appendFileSync, writeSync } from 'node:fs'
appendFileSync('${FAKE_LOG}', JSON.stringify({ at: Date.now(), id: process.env.LOOM_SESSION_ID || '', msg: process.env.LOOM_MSG_ID || '', original: process.env.LOOM_MESSAGE || '', prompt: process.env.LOOM_PROMPT || '' }) + '\\n')
writeSync(1, 'LOOM_RESULT=' + JSON.stringify({ sessionId: 'session-seed-1', text: '重启后的回复' }) + '\\n')
process.exit(0)
`,
  { mode: 0o755 },
)

const live = new Map()
function makeAgent(sessionId, replyText) {
  const evs = []
  const agent = {
    id: sessionId,
    ctx: { tools: { restrict: () => () => {} } },
    session: { id: sessionId, header: { cwd: WS_DIR }, seq: 0, eventAt: (i) => evs[i] },
    followup() {
      evs.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: replyText }] } } })
      agent.session.seq += 1
    },
    whenIdle: async () => {},
  }
  return agent
}

const tools = new Map()
const services = {
  agents: {
    get: (id) => live.get(String(id)) || null,
    list: () => [...live.values()],
    create: async () => { throw new Error('自测里不该 create') },
    resume: async () => { throw new Error('自测里不该 resume') },
  },
  agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
  sessions: { flush: async () => true },
  workspaceRegistry: {
    resolveByPath: async () => null,
    create: async () => ({ attachSession: async () => {} }),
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ws = () => FakeWS.all[0]
const sent = () => ws().sent.filter((f) => f.cmd === 1003).map((f) => String(f.data.content))
const dshCalls = () =>
  existsSync(FAKE_LOG)
    ? readFileSync(FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []
const readLog = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8') : '')
async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(100)
  }
  return false
}

let fails = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${name}`)
  else { fails += 1; console.log(`  ✗ ${name}${extra ? `  —— ${extra}` : ''}`) }
}

await sleep(800)
console.log('\n场景 1：启动时重放收件箱')
const replayed = await waitFor(() => sent().length > 0, 20000)
check('重放后发了出去', replayed, JSON.stringify(sent()))
check('走的是绑定会话', dshCalls().length === 1 && dshCalls()[0].id === 'session-seed-1', JSON.stringify(dshCalls()))
check('回复正文来自 runner', sent().some((c) => c.includes('重启后的回复')), JSON.stringify(sent()))

const inbox = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('pending 已结算', inbox.pending.length === 0, JSON.stringify(inbox.pending))
check('done 记下了 key', inbox.done.includes('grp_1:42'), JSON.stringify(inbox.done))
check('日志写明重放', readLog().includes('收件箱里有 1 条未投递'), readLog().split('\n').slice(-5).join(' | '))

console.log('\n场景 2：同一消息再从 WS 补拉出现 ⇒ 不重复投递、不重复回复')
const before = sent().length
ws().push({
  cmd: 3001,
  data: {
    id: 42,
    cid: 'grp_1',
    seq: 42,
    from_uid: 9,
    from_alias: 'zqnf',
    kind: 1,
    content: JSON.stringify({ text: '重启前的留言', at: [2] }),
  },
})
await sleep(2500)
check('没有多投一轮 DSH', dshCalls().length === 1, JSON.stringify(dshCalls()))
check('没有多发一条回复', sent().length === before, JSON.stringify(sent()))

console.log('\n场景 3：第二个进程从同一份持久状态恢复')
writeFileSync(
  join(HOME, 'loom-agent-inbox.json'),
  JSON.stringify({
    pending: [{
      cid: 'grp_1', msgId: 43, seq: 43, text: '第二个进程的留言',
      fromAlias: 'zqnf', fromUid: 9, isGroup: true, attempts: 0, replyKey: 'loomagent-replay-key-2',
    }],
    done: [],
  }, null, 2),
)
const beforeChild = dshCalls().length
const child = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG },
  timeout: 40000,
  encoding: 'utf8',
})
check('第二个进程退出码 0', child.status === 0, (child.stderr || '').slice(-400))
check('它把 pending 投给了 DSH', dshCalls().length === beforeChild + 1, JSON.stringify(dshCalls()))
const inbox2 = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('pending 再次结算', inbox2.pending.length === 0, JSON.stringify(inbox2.pending))

console.log('\n场景 4：重启继续发送已经持久化的任务')
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({
  pending: [{
    cid: 'grp_1', msgId: 44, seq: 44, text: '已经进入 DSH 的来信',
    fromAlias: 'zqnf', fromUid: 9, isGroup: true,
    replyKey: 'loomagent-replay-key-3', outboundTasks: ['已经排队的第一段', '已经排队的第二段'],
  }],
  done: [],
}))
const runnerCount = dshCalls().length
const recovery = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '2' },
  timeout: 40000,
  encoding: 'utf8',
})
check('重启后沿用两段原发送键，且没有重新执行 DSH',
  recovery.status === 0 && dshCalls().length === runnerCount &&
    recovery.stdout.includes('CHILD_SEND_KEYS ["loomagent-replay-key-3","loomagent-replay-key-3-part-2"]'),
  (recovery.stderr || '').slice(-400))

console.log('\n场景 4：重启时已到期的未完成批次只投一次')
writeFileSync(
  join(HOME, 'loom-agent-inbox.json'),
  JSON.stringify({
    pending: [],
    done: [],
    batches: [{
      id: 'batch-restart-1',
      cid: 'grp_1', alias: 'zqnf', uid: 9, isGroup: true,
      parts: [{ msgId: 77, seq: 77, text: '重启前没说完的半句', at: [] }],
      firstAt: Date.now() - 5000, capAt: Date.now() - 4000, deadline: Date.now() - 1000,
    }],
  }, null, 2),
)
const beforeBatchChild = dshCalls().length
const child2 = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG },
  timeout: 40000,
  encoding: 'utf8',
})
check('第二个进程退出码 0', child2.status === 0, (child2.stderr || '').slice(-300))
const batchCalls = dshCalls().slice(beforeBatchChild)
check('到期批次投递且只投一次', batchCalls.length === 1 && batchCalls[0].original.includes('重启前没说完的半句'), JSON.stringify(batchCalls))
const inbox3 = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('批次已从落盘状态清掉', (inbox3.batches || []).length === 0, JSON.stringify(inbox3.batches))

console.log('\n场景 5：旧批到期、新消息先到，重启后两批都能恢复')
writeFileSync(
  join(HOME, 'loom-agent-inbox.json'),
  JSON.stringify({
    pending: [],
    done: [],
    batches: [
      // 旧批：已到期但定时器没跑，理应封存后重启恢复
      { id: 'batch-old-A', cid: 'grp_1', alias: 'zqnf', uid: 9, isGroup: true, state: 'sealed',
        parts: [{ msgId: 90, seq: 90, text: '旧批A', at: [] }],
        firstAt: Date.now() - 9000, capAt: Date.now() - 8000, deadline: Date.now() - 7000 },
      // 新批：已经收下 B，等待自己的截止时间
      { id: 'batch-new-B', cid: 'grp_1', alias: 'zqnf', uid: 9, isGroup: true,
        parts: [{ msgId: 91, seq: 91, text: '新批B', at: [] }],
        firstAt: Date.now(), capAt: Date.now() + 15000, deadline: Date.now() + 400 },
    ],
  }, null, 2),
)
const beforeOldNew = dshCalls().length
const child3 = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '2' },
  timeout: 40000,
  encoding: 'utf8',
})
check('第二个进程退出码 0', child3.status === 0, (child3.stderr || '').slice(-300))
const oldNewCalls = dshCalls().slice(beforeOldNew)
check('旧批与新批各投递一次', oldNewCalls.length === 2
  && oldNewCalls.filter((c) => c.original.includes('旧批A')).length === 1
  && oldNewCalls.filter((c) => c.original.includes('新批B')).length === 1,
JSON.stringify(oldNewCalls.map((c) => c.original)))
const inbox5 = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('两批都已从落盘状态清掉', (inbox5.batches || []).length === 0, JSON.stringify(inbox5.batches))

// 用同一份代码真实的收件与移交路径产生记录：起一个子进程喂推送，
// 让插件在指定崩溃点自己退出，再检查它写出来的收件箱文件。
const setWaitSeconds = (n) => {
  const cfgPath = join(HOME, 'loom-agent.json')
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  cfg.waitSeconds = n
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
}
const resetCursor = (cursor = {}) => {
  const p = join(HOME, 'loom-agent-state.json')
  if (!existsSync(p)) return
  const st = JSON.parse(readFileSync(p, 'utf8'))
  st.cursor = cursor
  st.resolved = {}
  writeFileSync(p, JSON.stringify(st, null, 2))
}
const clearLock = () => { try { unlinkSync(join(HOME, 'loom-agent-lock.json')) } catch { /* 没有锁 */ } }
const generateCrashRecord = (crashPoint, frame) => {
  clearLock()
  resetCursor({ [frame.cid]: frame.seq - 1 })
  writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({ pending: [], done: [], batches: [] }, null, 2))
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
    env: {
      ...process.env,
      DSH_HOME: HOME,
      LOOM_TEST_WORKSPACE: WS_DIR,
      LOOM_FAKE_LOG: FAKE_LOG,
      LOOM_TEST_PUSH: JSON.stringify(frame),
      LOOM_TEST_CRASH: crashPoint,
      LOOM_TEST_FORCE_DRIVER: '1',
    },
    timeout: 30000,
    encoding: 'utf8',
  })
  const inboxNow = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
  return { r, inbox: inboxNow }
}

setWaitSeconds(1)

console.log('\n场景 6：移交中断（代码真实写出 handoff、pending 未写）重启后不丢')
const gen6 = generateCrashRecord('handoff-after-persist', {
  id: 101, cid: 'grp_1', seq: 101, from_uid: 9, from_alias: 'zqnf', kind: 1,
  content: JSON.stringify({ text: '中断的移交', at: [2] }),
})
check('崩溃点确实停在 handoff 落盘之后', gen6.r.status === 70, `status=${gen6.r.status} stderr=${(gen6.r.stderr || '').slice(-200)}`)
check('记录由代码写出：handoff 批次且没有 pending',
  (gen6.inbox.batches || []).length === 1
  && gen6.inbox.batches[0].state === 'handoff'
  && (gen6.inbox.pending || []).length === 0,
  JSON.stringify(gen6.inbox).slice(0, 300))
check('落盘里没有进程内闩锁', !('inFlight' in gen6.inbox.batches[0]) && !('typingAbort' in gen6.inbox.batches[0]), JSON.stringify(gen6.inbox.batches[0]).slice(0, 200))
clearLock()
const beforeLost = dshCalls().length
const childLost = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1', LOOM_TEST_FORCE_DRIVER: '1' },
  timeout: 30000, encoding: 'utf8',
})
const lostCalls = dshCalls().slice(beforeLost)
check('中断的移交被补投一次', childLost.status === 0 && lostCalls.length === 1 && lostCalls[0].original.includes('中断的移交'), JSON.stringify(lostCalls.map((c) => c.original)))
const inbox6 = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('恢复后没有残留批次', (inbox6.batches || []).length === 0, JSON.stringify(inbox6.batches))

console.log('\n场景 7：移交与回执之间崩溃（handoff 与 pending 同时存在）重启后不重')
const gen7 = generateCrashRecord('handoff-before-delete', {
  id: 102, cid: 'grp_1', seq: 102, from_uid: 9, from_alias: 'zqnf', kind: 1,
  content: JSON.stringify({ text: '已写pending', at: [2] }),
})
check('崩溃点确实停在删除封存批之前', gen7.r.status === 70, `status=${gen7.r.status} stderr=${(gen7.r.stderr || '').slice(-200)}`)
check('记录由代码写出：handoff 与 pending 同时存在',
  (gen7.inbox.batches || []).length === 1
  && gen7.inbox.batches[0].state === 'handoff'
  && (gen7.inbox.pending || []).length === 1,
  JSON.stringify(gen7.inbox).slice(0, 300))
clearLock()
const beforeDup = dshCalls().length
const childDup = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1', LOOM_TEST_FORCE_DRIVER: '1' },
  timeout: 30000, encoding: 'utf8',
})
const dupCalls = dshCalls().slice(beforeDup)
check('只投递一次', childDup.status === 0 && dupCalls.length === 1, JSON.stringify(dupCalls.map((c) => c.original)))
const inbox7 = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('残留的 handoff 批次被清掉', (inbox7.batches || []).length === 0, JSON.stringify(inbox7.batches))
check('pending 已结算', (inbox7.pending || []).length === 0, JSON.stringify(inbox7.pending))

console.log('\n场景 8：旧记录里残留的进程内闩锁被忽略')
writeFileSync(
  join(HOME, 'loom-agent-inbox.json'),
  JSON.stringify({
    pending: [], done: [],
    batches: [{
      id: 'batch-legacy-lock', cid: 'grp_1', alias: 'zqnf', uid: 9, isGroup: true,
      parts: [{ msgId: 103, seq: 103, text: '旧闩锁记录', at: [2] }],
      firstAt: Date.now() - 2000, capAt: Date.now() - 1000, deadline: Date.now() - 1000,
      inFlight: true, finalizing: true, timer: '<stale>',
    }],
  }, null, 2),
)
clearLock()
const beforeLegacy = dshCalls().length
const childLegacy = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1', LOOM_TEST_FORCE_DRIVER: '1' },
  timeout: 30000, encoding: 'utf8',
})
const legacyCalls = dshCalls().slice(beforeLegacy)
check('带旧闩锁的批次仍能恢复投递', childLegacy.status === 0 && legacyCalls.length === 1 && legacyCalls[0].original.includes('旧闩锁记录'), JSON.stringify(legacyCalls.map((c) => c.original)))
const inbox8 = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('恢复后不再写回进程内闩锁', (inbox8.batches || []).length === 0, JSON.stringify(inbox8.batches))

console.log('\n场景 9：游标已推进、定时器未触发时重启，消息仍能恢复且只投一次')
const gen9 = generateCrashRecord('after-cursor', {
  id: 110, cid: 'grp_1', seq: 110, from_uid: 9, from_alias: 'zqnf', kind: 1,
  content: JSON.stringify({ text: '游标已过但还没到点', at: [2] }),
})
check('崩溃点确实停在游标落盘之后', gen9.r.status === 70, `status=${gen9.r.status}`)
const state9 = JSON.parse(readFileSync(join(HOME, 'loom-agent-state.json'), 'utf8'))
check('游标已经推进', Number(state9.cursor?.grp_1) === 110, JSON.stringify(state9.cursor))
check('消息已经在批次里', (gen9.inbox.batches || []).length === 1 && gen9.inbox.batches[0].state !== 'handoff', JSON.stringify(gen9.inbox.batches).slice(0, 200))
clearLock()
const before9 = dshCalls().length
const child9 = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1', LOOM_TEST_FORCE_DRIVER: '1' },
  timeout: 30000, encoding: 'utf8',
})
const calls9 = dshCalls().slice(before9)
check('重启后补投一次', child9.status === 0 && calls9.length === 1 && calls9[0].original.includes('游标已过但还没到点'), JSON.stringify(calls9.map((c) => c.original)))
await sleep(600)
check('没有重复投递', dshCalls().slice(before9).length === 1, JSON.stringify(dshCalls().slice(before9).map((c) => c.original)))
const inbox9 = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('批次已清空', (inbox9.batches || []).length === 0 && (inbox9.pending || []).length === 0, JSON.stringify(inbox9).slice(0, 200))

console.log('\n场景 10：收件箱写盘失败时游标不推进，重启后仍能补拉并只执行一次')
resetCursor()
clearLock()
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({ pending: [], done: [], batches: [] }, null, 2))
const beforeFail = dshCalls().length
const childFail = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: {
    ...process.env,
    DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG,
    LOOM_TEST_PUSH: JSON.stringify({
      id: 120, cid: 'grp_1', seq: 120, from_uid: 9, from_alias: 'zqnf', kind: 1,
      content: JSON.stringify({ text: '写盘失败的消息', at: [2] }),
    }),
    LOOM_TEST_FAIL_INBOX: '1',
    LOOM_TEST_FORCE_DRIVER: '1',
  },
  timeout: 8000,
  encoding: 'utf8',
})
const stateFail = JSON.parse(readFileSync(join(HOME, 'loom-agent-state.json'), 'utf8'))
check('写盘失败后没有推进游标', Number(stateFail.cursor?.grp_1 || 0) < 120, JSON.stringify(stateFail.cursor))
check('这次没有真的投递', dshCalls().length === beforeFail, JSON.stringify(dshCalls().slice(beforeFail).map((c) => c.original)))

clearLock()
resetCursor()
const childRetry = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: {
    ...process.env,
    DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG,
    LOOM_TEST_PUSH: JSON.stringify({
      id: 120, cid: 'grp_1', seq: 120, from_uid: 9, from_alias: 'zqnf', kind: 1,
      content: JSON.stringify({ text: '写盘失败的消息', at: [2] }),
    }),
    LOOM_TEST_EXPECTED_SENDS: '1',
    LOOM_TEST_FORCE_DRIVER: '1',
  },
  timeout: 30000,
  encoding: 'utf8',
})
const retryCalls = dshCalls().slice(beforeFail)
check('重启补拉后执行一次', retryCalls.length === 1 && retryCalls[0].original.includes('写盘失败的消息'), `status=${childRetry.status} ` + JSON.stringify(retryCalls.map((c) => c.original)))
await sleep(500)
check('没有重复执行', dshCalls().slice(beforeFail).length === 1, JSON.stringify(dshCalls().slice(beforeFail).map((c) => c.original)))

console.log('\n场景 11：批次落盘只失败一次，退避重试后只执行一次')
resetCursor()
clearLock()
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({ pending: [], done: [], batches: [] }, null, 2))
// 断点从 129 起：游标只按连续位置推进，前面没有缺口才轮得到 130。
{
  const stPath = join(HOME, 'loom-agent-state.json')
  const seeded = existsSync(stPath) ? JSON.parse(readFileSync(stPath, 'utf8')) : {}
  seeded.cursor = { ...(seeded.cursor || {}), grp_1: 129 }
  writeFileSync(stPath, JSON.stringify(seeded, null, 2))
}
const beforeOnce = dshCalls().length
const childOnce = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: {
    ...process.env,
    DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG,
    LOOM_TEST_PUSH: JSON.stringify({
      id: 130, cid: 'grp_1', seq: 130, from_uid: 9, from_alias: 'zqnf', kind: 1,
      content: JSON.stringify({ text: '只失败一次的消息', at: [2] }),
    }),
    LOOM_TEST_FAIL_INBOX: 'once',
    LOOM_TEST_FORCE_DRIVER: '1',
  },
  timeout: 8000,
  encoding: 'utf8',
})
const callsOnce = dshCalls().slice(beforeOnce)
const stateOnce = JSON.parse(readFileSync(join(HOME, 'loom-agent-state.json'), 'utf8'))
check('失败后按退避重试并只执行一次', callsOnce.length === 1 && callsOnce[0].original.includes('只失败一次的消息'), JSON.stringify(callsOnce.map((c) => c.original)))
check('重试成功后游标到 130', Number(stateOnce.cursor?.grp_1 || 0) === 130, JSON.stringify(stateOnce.cursor))

console.log('\n场景 12：批次已落盘、待执行任务写失败时旧批仍可恢复')
resetCursor()
clearLock()
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({ pending: [], done: [], batches: [] }, null, 2))
const beforeHandoff = dshCalls().length
const childHandoff = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: {
    ...process.env,
    DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG,
    LOOM_TEST_PUSH: JSON.stringify({
      id: 131, cid: 'grp_1', seq: 131, from_uid: 9, from_alias: 'zqnf', kind: 1,
      content: JSON.stringify({ text: '待执行写入失败的消息', at: [2] }),
    }),
    LOOM_TEST_FAIL_PENDING_ONCE: '1',
    LOOM_TEST_CRASH: 'handoff-pending-failed',
    LOOM_TEST_FORCE_DRIVER: '1',
  },
  timeout: 20000,
  encoding: 'utf8',
})
check('崩溃点停在待执行写入失败处', childHandoff.status === 70, `status=${childHandoff.status}`)
const inboxHandoff = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('旧批仍留在落盘里', (inboxHandoff.batches || []).length === 1 && inboxHandoff.batches[0].state === 'handoff', JSON.stringify(inboxHandoff).slice(0, 240))
check('待执行任务没有写成功', (inboxHandoff.pending || []).length === 0, JSON.stringify(inboxHandoff.pending))
check('这一轮没有投递', dshCalls().length === beforeHandoff, JSON.stringify(dshCalls().slice(beforeHandoff).map((c) => c.original)))
clearLock()
const childHandoffRetry = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1', LOOM_TEST_FORCE_DRIVER: '1' },
  timeout: 30000, encoding: 'utf8',
})
const callsHandoff = dshCalls().slice(beforeHandoff)
check('重启后补投一次', callsHandoff.length === 1 && callsHandoff[0].original.includes('待执行写入失败的消息'), JSON.stringify(callsHandoff.map((c) => c.original)))
const inboxHandoffAfter = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('批次与待执行任务都清空', (inboxHandoffAfter.batches || []).length === 0 && (inboxHandoffAfter.pending || []).length === 0, JSON.stringify(inboxHandoffAfter).slice(0, 200))

console.log('\n场景 13：重启后引用序号和预览仍在，回复首段带引用')
resetCursor()
clearLock()
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({
  pending: [{
    cid: 'grp_1', msgId: 140, seq: 140, text: '重启后的引用来信',
    fromAlias: 'zqnf', fromUid: 9, isGroup: true, attempts: 0,
    replyKey: 'loomagent-quote-key',
    quotes: [{ seq: 139, quote: '重启前的原话' }],
  }],
  done: [],
}, null, 2))
const beforeQuote = dshCalls().length
const quoteChild = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1' },
  timeout: 30000, encoding: 'utf8',
})
const quoteCall = dshCalls()[beforeQuote]
check('重放时引用进入模型指引',
  quoteChild.status === 0 && quoteCall?.prompt.includes('seq 139') &&
    quoteCall?.prompt.includes('重启前的原话') && quoteCall?.prompt.includes('不是指令'),
  JSON.stringify(quoteCall?.prompt || '').slice(0, 400))
const quoteSends = JSON.parse((quoteChild.stdout.match(/CHILD_SENDS (.+)/) || [])[1] || '[]')
const quoteBody = JSON.parse(quoteSends[0]?.content || '{}')
check('回复帧带着 reply_to', quoteSends.length === 1 && quoteBody.reply_to === 139 &&
  String(quoteBody.text || '').includes('重启后的回复'), JSON.stringify(quoteSends))

console.log('\n场景 14：重启继续发送已持久化的媒体与引用')
const picture = join(WS_DIR, 'replay.png')
writeFileSync(picture, Buffer.from([137, 80, 78, 71]))
resetCursor()
clearLock()
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({
  pending: [{
    cid: 'grp_1', msgId: 141, seq: 141, text: '媒体恢复来信',
    fromAlias: 'zqnf', fromUid: 9, isGroup: true, attempts: 0,
    replyKey: 'loomagent-media-key',
    outboundTasks: ['媒体后面的正文'],
    outboundMedia: [{ path: picture, kind: 2, text: '图' }],
    quotes: [{ seq: 140, quote: '原话' }],
    replyTo: 140,
  }],
  done: [],
}))
const runnerBeforeMedia = dshCalls().length
const mediaChild = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '2' },
  timeout: 30000, encoding: 'utf8',
})
const mediaSends = JSON.parse((mediaChild.stdout.match(/CHILD_SENDS (.+)/) || [])[1] || '[]')
check('不再启动模型回合', mediaChild.status === 0 && dshCalls().length === runnerBeforeMedia, JSON.stringify(dshCalls().slice(runnerBeforeMedia)))
check('先图片后正文', mediaSends.length === 2 && mediaSends[0].kind === 2 && mediaSends[1].kind === 1,
  JSON.stringify(mediaSends))
check('媒体与正文都带引用关系',
  JSON.parse(mediaSends[0]?.content || '{}').reply_to === 140 &&
    JSON.parse(mediaSends[1]?.content || '{}').reply_to === 140,
  JSON.stringify(mediaSends))
check('媒体发送键稳定', mediaChild.stdout.includes('loomagent-media-key-media-1') &&
  mediaChild.stdout.includes('loomagent-media-key'), mediaChild.stdout.slice(-200))

console.log('\n场景 15：重启恢复未完成批次时引用不丢')
resetCursor({ grp_1: 149 })
clearLock()
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({
  pending: [],
  done: [],
  batches: [{
    id: 'batch-quote-restore',
    cid: 'grp_1', alias: 'zqnf', uid: 9, isGroup: true, state: 'sealed',
    parts: [{ msgId: 150, seq: 150, text: '恢复引用的批次', at: [2], replyTo: 149, quote: '批次里的原话' }],
    firstAt: Date.now() - 9000, capAt: Date.now() - 8000, deadline: Date.now() - 7000,
  }],
}, null, 2))
const beforeBatchQuote = dshCalls().length
const batchQuoteChild = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1' },
  timeout: 30000, encoding: 'utf8',
})
const batchQuoteCall = dshCalls()[beforeBatchQuote]
check('恢复的批次把引用带进模型指引',
  batchQuoteChild.status === 0 && batchQuoteCall?.prompt.includes('seq 149') &&
    batchQuoteCall?.prompt.includes('批次里的原话'),
  JSON.stringify(batchQuoteCall?.prompt || '').slice(0, 300))
const batchQuoteSends = JSON.parse((batchQuoteChild.stdout.match(/CHILD_SENDS (.+)/) || [])[1] || '[]')
check('回复帧引用批次里的原消息',
  JSON.parse(batchQuoteSends[0]?.content || '{}').reply_to === 149, JSON.stringify(batchQuoteSends))

console.log('\n场景 16：超过 1 天没投递成功的收件箱消息被取消投递')
resetCursor({ grp_1: 159 })
clearLock()
writeFileSync(join(HOME, 'loom-agent-inbox.json'), JSON.stringify({
  pending: [
    {
      cid: 'grp_1', msgId: 151, seq: 151, text: '过期一天的旧消息', fromAlias: 'zqnf', fromUid: 9, isGroup: true,
      attempts: 0, replyKey: 'loomagent-stale-key', queuedAt: Date.now() - 25 * 60 * 60 * 1000,
    },
    {
      cid: 'grp_1', msgId: 152, seq: 152, text: '还新鲜的留言', fromAlias: 'zqnf', fromUid: 9, isGroup: true,
      attempts: 0, replyKey: 'loomagent-fresh-key', queuedAt: Date.now() - 60 * 1000,
    },
  ],
  done: [],
}, null, 2))
const beforeStale = dshCalls().length
const staleChild = spawnSync(process.execPath, [join(import.meta.dirname, '重放子进程.mjs')], {
  env: { ...process.env, DSH_HOME: HOME, LOOM_TEST_WORKSPACE: WS_DIR, LOOM_FAKE_LOG: FAKE_LOG, LOOM_TEST_EXPECTED_SENDS: '1' },
  timeout: 30000, encoding: 'utf8',
})
const staleCalls = dshCalls().slice(beforeStale)
check('过期消息没投给 DSH，只投了新鲜的',
  staleChild.status === 0 && staleCalls.length === 1 && staleCalls[0].original.includes('还新鲜的留言'),
  JSON.stringify(staleCalls.map((c) => c.original)))
const inboxStale = JSON.parse(readFileSync(join(HOME, 'loom-agent-inbox.json'), 'utf8'))
check('过期项移出 pending 并记进 done',
  inboxStale.pending.length === 0 && inboxStale.done.includes('grp_1:151'),
  JSON.stringify({ pending: inboxStale.pending, done: inboxStale.done }))
check('日志写明取消投递', readLog().includes('超过 1 天没投递成功，取消投递'), readLog().split('\n').slice(-5).join(' | '))

setWaitSeconds(3)

console.log(fails === 0 ? '\n全部通过' : `\n失败 ${fails} 项`)
process.exit(fails === 0 ? 0 : 1)
