/**
 * 角色包 + 私聊记忆的隔离自测（P0 验收）。
 *
 * 不连真服务端、不碰 ~/.dsh、不花 token：
 *   · DSH_HOME 指到系统临时目录，预置两个角色、两个私聊绑定、两个工作区
 *   · fetch / WebSocket 打桩；LOOM_DSH_BIN 指向假 dsh，它把 LOOM_PROMPT 原样记下来
 *   · 设置页的路由用假 connection 注册，直接 fetch() 调用
 *
 * 覆盖：
 *   1. 两个私聊用同一个角色，各自只能回忆本会话
 *   2. A/B 角色切换：人格换、会话换；切回来人格和历史都对得上
 *   3. 跨进程重启后人格与记忆仍在
 *   4. 断线重放（同一 msg_id 再来一次）只产生一份记忆、一次投递
 *   5. 记忆的查看 / 手动记 / 整体替换 / 清空入口
 *   6. 关掉角色功能后回到回话人格，聊天照常
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const BOX = join(tmpdir(), 'loom-agent-character-selftest')
const HOME = join(BOX, 'home')
const WS_A = join(BOX, 'ws-a')
const WS_B = join(BOX, 'ws-b')
const FAKE_LOG = join(BOX, 'fake-dsh.log')
const CHAR_ROOT = join(HOME, 'loom-characters')
const ACCOUNT = 'acct-2'

rmSync(BOX, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
mkdirSync(WS_A, { recursive: true })
mkdirSync(WS_B, { recursive: true })
mkdirSync(join(HOME, 'storages'), { recursive: true })
writeFileSync(join(HOME, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: [] } }))

// 两个角色：人格里各带一个只有自己知道的词，方便断言「换的是人，不是措辞」。
mkdirSync(CHAR_ROOT, { recursive: true })
writeFileSync(join(CHAR_ROOT, 'index.json'), JSON.stringify({
  version: 1,
  characters: [
    {
      id: 'xiaomi', name: '小咪', tone: '温和、简短',
      persona: '你是小咪。你说话轻声，喜欢在窗边看雨。', createdAt: 1, updatedAt: 1,
    },
    {
      id: 'ah-qing', name: '阿青', tone: '直接、爱开玩笑',
      persona: '你是阿青。你爱看科幻，讨厌拖泥带水。', createdAt: 1, updatedAt: 1,
    },
  ],
}, null, 2))

const binding = (workspace, character) => ({
  workspace, sessionId: '', autoSession: false, character, charSessions: {}, boundAt: 1, lastAt: 1,
})
writeFileSync(join(HOME, 'loom-agent-state.json'), JSON.stringify({
  cursor: {},
  bindings: {
    c2c_1_10: binding(WS_A, 'xiaomi'),
    c2c_1_11: binding(WS_B, 'xiaomi'),
    // 专门给「记忆写盘失败仍要回话」那一轮用
    c2c_1_12: binding(WS_A, 'xiaomi'),
    // 给「旧卡里的偏好被更正」那一轮用
    c2c_1_14: binding(WS_A, 'xiaomi'),
  },
  sessionVisits: {},
}, null, 2))

writeFileSync(join(HOME, 'loom-agent.json'), JSON.stringify({
  key: 'TEST-KEY',
  enabled: true,
  allow: ['zqnf'],
  markRead: false,
  waitSeconds: 0,
  charactersEnabled: true,
  characterMemoryMaxChars: 1200,
  personaPrompt: '（未启用角色时应使用这段回话人格）',
}, null, 2))

process.env.DSH_HOME = HOME
process.env.LOOM_SERVER_URL = 'http://fake.loom'
process.env.LOOM_DSH_BIN = join(BOX, 'fake-dsh.mjs')
process.env.LOOM_FAKE_LOG = FAKE_LOG
process.env.LOOM_TEST_FORCE_DRIVER = '1'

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
      // 用一个特殊正文模拟「服务端拒绝确认」：回复发不出去，就不该记账
      const fail = String(f.data?.content || '').includes('ACKFAIL')
      setTimeout(() => {
        this.ackSeq += 1
        this.emit('message', {
          data: JSON.stringify({
            cmd: 2003,
            seq: f.seq,
            code: fail ? 1 : 0,
            data: fail ? { message: '测试：ACK 失败' } : { seq: this.ackSeq, id: this.ackSeq },
          }),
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
  const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  if (u.includes('/api/auth/login')) return json({ token: 'token-1', uid: 2, alias: 'loomtest', device_id: 'dev-1' })
  if (/\/api\/conversations$/.test(u)) return json({ conversations: [] })
  if (u.includes('/messages')) return json({ messages: [] })
  if (u.includes('/read')) return json({ ok: true })
  if (u.includes('/api/groups')) return json({ groups: [] })
  if (u.includes('/api/users/')) return json({ state: 'online' })
  return json({ ok: true })
}

// 假 dsh：记下这一轮的 prompt / 角色 / 会话，回一个按「工作区 + 角色」命名的会话 id。
writeFileSync(join(BOX, 'fake-dsh.mjs'), `#!/usr/bin/env node
import { appendFileSync, writeSync } from 'node:fs'
import { basename } from 'node:path'
const character = process.env.LOOM_CHARACTER || ''
const ws = basename(process.env.LOOM_WORKSPACE || 'none')
const sessionId = process.env.LOOM_SESSION_ID || ('session-' + ws + (character ? '-' + character : '') + '-' + (process.env.LOOM_MSG_ID || 'x'))
appendFileSync('${FAKE_LOG}', JSON.stringify({
  at: Date.now(),
  sessionId,
  resumed: Boolean(process.env.LOOM_SESSION_ID),
  character,
  msgId: process.env.LOOM_MSG_ID || '',
  prompt: process.env.LOOM_PROMPT || '',
  original: process.env.LOOM_MESSAGE || '',
}) + '\\n')
// 540 这一轮故意返回带 ACKFAIL 的正文：假服务端会给这次发送回一个失败确认，
// 用来验证「没确认的回复不记账」。
const replyText = process.env.LOOM_MSG_ID === '540'
  ? 'ACKFAIL（测试用失败确认）'
  : '（来自假 runner 的回复 ' + (process.env.LOOM_MSG_ID || '') + '）'
// 模拟模型的工具结果，故意不复用生产正则。
const choices = {
  101: ['preference', '用户最喜欢乌龙茶'],
  201: ['event', '用户的猫叫团子'],
  103: ['explicit', '角色叫阿青'],
  520: ['explicit', '用户对花生过敏'],
  521: ['promise', '周六下午三点在图书馆见'],
  540: ['explicit', '用户的生日是5月3日'],
  541: ['preference', '用户喜欢乌龙茶'],
  542: ['preference', '用户喜欢乌龙茶'],
  543: ['preference', '用户喜欢普洱', '乌龙茶'],
  550: ['preference', '用户最喜欢桂花'],
  610: ['explicit', '周六下午三点去医院'],
  611: ['preference', '用户对芒果过敏'],
  612: ['preference', '用户喜欢菊花茶'],
  613: ['preference', '用户喜欢龙井', '菊花茶'],
  620: ['preference', '用户喜欢红茶', '白茶'],
  700: ['preference', '用户喜欢喝乌龙茶'],
  701: ['preference', '用户最喜欢乌龙茶'],
  703: ['promise', '用户约定周六一起去喝乌龙茶'],
  702: ['preference', '用户现在不喜欢乌龙茶，喜欢普洱', ['乌龙茶'], '偏好'],
}
const choice = choices[process.env.LOOM_MSG_ID]
let memory
if (choice && character) {
  const [kind, summary, old, tag] = choice
  const olds = Array.isArray(old) ? old : (old ? [old] : [])
  const ids = []
  for (const part of (process.env.LOOM_PROMPT || '').split('\\n')) {
    if (!part.startsWith('- (m-')) continue
    if (!olds.some((needle) => part.includes(needle))) continue
    if (tag && !part.includes('[' + tag + ']')) continue
    ids.push(part.slice(3, part.indexOf(')')))
  }
  memory = { kind, summary, replaces: ids }
}
writeSync(1, 'LOOM_RESULT=' + JSON.stringify({ sessionId, text: replyText, memory }) + '\\n')
process.exit(0)
`, { mode: 0o755 })

const live = new Map()
function makeLiveAgent(sessionId) {
  const evs = []
  return {
    id: sessionId,
    ctx: {
      tools: {
        restrict: () => () => {},
        schemas: () => [{ name: 'loom_reply' }, { name: 'loom_remember' }],
      },
    },
    session: { id: sessionId, header: { cwd: WS_A }, seq: 0, eventAt: (i) => evs[i] },
    async followup(message) {
      evs.push({ type: 'turn/start' })
      evs.push({ type: 'user/message', data: { id: message.id } })
      this.session.seq = evs.length
      this.memoryResult = await tools.get('loom_remember').execute(
        { kind: 'event', summary: '用户的作品在星期五展出' }, { agent: this },
      )
      this.duplicateResult = await tools.get('loom_remember').execute(
        { kind: 'event', summary: '本轮的第二条提交' }, { agent: this },
      )
      evs.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '宿主内回复' }] } } })
      evs.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      this.session.seq = evs.length
    },
    whenIdle: async () => {},
  }
}

const tools = new Map()
const routes = new Map()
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
  connection: {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  },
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
const dshCalls = () =>
  existsSync(FAKE_LOG)
    ? readFileSync(FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []
const sent = () => FakeWS.all[0].sent.filter((f) => f.cmd === 1003).map((f) => String(f.data.content))
async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(50)
  }
  return false
}
const cardPath = (cid, character) => join(CHAR_ROOT, 'memory', ACCOUNT, character, `${cid}.card.json`)
const cidA = 'c2c_1_10'
const cidB = 'c2c_1_11'
// 发送帧出现后，桥接还要等 ACK、写记忆并完成收件箱任务。
const inboxPath = join(HOME, 'loom-agent-inbox.json')
const settled = (cid, id) =>
  existsSync(inboxPath) && JSON.parse(readFileSync(inboxPath, 'utf8')).done.includes(`${cid}:${id}`)
const readCard = (cid, character) =>
  existsSync(cardPath(cid, character)) ? JSON.parse(readFileSync(cardPath(cid, character), 'utf8')) : null
const cardEntries = (cid, character) => (readCard(cid, character)?.entries || []).length
const entriesOf = (cid, character = 'xiaomi') => readCard(cid, character)?.entries || []
const readLog = () => {
  try { return readFileSync(join(HOME, 'loom-agent.log'), 'utf8') } catch { return '' }
}
async function waitCard(cid, character, want, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cardEntries(cid, character) === want) return true
    await sleep(250)
  }
  return cardEntries(cid, character) === want
}
const archivePath = (cid, character) => join(CHAR_ROOT, 'memory', ACCOUNT, character, `${cid}.jsonl`)
const readArchive = (cid, character) =>
  existsSync(archivePath(cid, character))
    ? readFileSync(archivePath(cid, character), 'utf8').trim().split('\n').filter(Boolean)
      .flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
    : []

let fails = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${name}`)
  else { fails += 1; console.log(`  ✗ ${name}${extra ? `  —— ${extra}` : ''}`) }
}

const pushMessage = (cid, id, text) => {
  FakeWS.all[0].push({
    cmd: 3001,
    data: {
      id, cid, seq: id, from_uid: 9, from_alias: 'zqnf', kind: 1,
      content: JSON.stringify({ text, at: [] }),
    },
  })
}

const callRoute = async (path, body) => {
  const route = routes.get(String(path).split('?')[0])
  if (!route) throw new Error(`路由没注册：${path}`)
  const init = body === undefined
    ? { method: 'GET' }
    : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }
  const res = await route.fetch(new Request(`http://localhost${path}`, init))
  return res.json()
}

await sleep(900)

const outsideTurn = await tools.get('loom_remember').execute({ kind: 'event', summary: '不应保存' }, {})
check('记忆工具拒绝普通 DSH 轮次', outsideTurn.ok === false, JSON.stringify(outsideTurn))

console.log('\n场景 1：两个私聊、同一个角色，各说各的')
pushMessage('c2c_1_10', 101, '我最喜欢乌龙茶')
let ok = await waitFor(() => dshCalls().length >= 1)
check('A 这一轮跑起来了', ok, JSON.stringify(dshCalls()))
const firstA = dshCalls()[0] || {}
check('注入的是角色人格', firstA.prompt.includes('小咪') && firstA.prompt.includes('窗边看雨'), firstA.prompt?.slice(0, 120))
check('角色私聊提示会让模型调用记忆工具', firstA.prompt.includes('loom_remember'), firstA.prompt)
check('第一轮还没有记忆块', !firstA.prompt.includes('【这段会话的回忆】'), firstA.prompt?.slice(0, 200))
check('走的是 A 工作区新建的会话', firstA.sessionId.startsWith('session-ws-a-'), firstA.sessionId)
check('角色 id 传给子进程', firstA.character === 'xiaomi', firstA.character)
ok = await waitFor(() => settled(cidA, 101) && sent().some((c) => c.includes('假 runner 的回复 101')))
check('A 的回复发出去了', ok, JSON.stringify(sent()))

pushMessage('c2c_1_11', 201, '我养了一只叫团子的猫')
ok = await waitFor(() => dshCalls().length >= 2 && settled(cidB, 201) && sent().some((c) => c.includes('回复 201')))
check('B 这一轮跑起来了并回复', ok, JSON.stringify(dshCalls().map((c) => c.msgId)))
const firstB = dshCalls()[1] || {}
check('B 第一轮用同一个人格、但记忆是空的',
  firstB.prompt.includes('小咪') && !firstB.prompt.includes('乌龙茶'), firstB.prompt?.slice(0, 160))
check('两个私聊的会话不共享', firstA.sessionId !== firstB.sessionId, `${firstA.sessionId} / ${firstB.sessionId}`)
const memoryA = JSON.stringify(readCard(cidA, 'xiaomi')?.entries ?? [])
const memoryB = JSON.stringify(readCard(cidB, 'xiaomi')?.entries ?? [])
check('A 的记忆只有 A 的事', memoryA.includes('乌龙茶') && !memoryA.includes('团子'), memoryA)
check('B 的记忆只有 B 的事', memoryB.includes('团子') && !memoryB.includes('乌龙茶'), memoryB)

console.log('\n场景 2：第二轮回话带上了本会话的记忆')
pushMessage('c2c_1_10', 102, '我刚才说我爱喝什么？')
ok = await waitFor(() => dshCalls().length >= 3 && settled(cidA, 102), 15000)
const secondA = dshCalls()[2] || {}
check('A 第二轮带上 A 的记忆', ok && secondA.prompt.includes('【这段会话的回忆】')
  && secondA.prompt.includes('乌龙茶'), secondA.prompt?.slice(0, 400))
check('A 第二轮不会看到 B 的秘密', !secondA.prompt.includes('团子'), secondA.prompt?.slice(0, 400))

console.log('\n场景 3：断线重放同一 msg_id ⇒ 只投一次、只记一次')
const beforeCalls = dshCalls().length
const beforeSends = sent().length
const beforeEntries = (readCard('c2c_1_10', 'xiaomi')?.entries || []).length
// 清掉游标，模拟重连后按游标补历史把同一条又拉了一遍
pushMessage('c2c_1_10', 101, '我最喜欢乌龙茶')
await sleep(2500)
check('没有多跑一轮 DSH', dshCalls().length === beforeCalls, JSON.stringify(dshCalls().map((c) => c.msgId)))
check('没有多发一条回复', sent().length === beforeSends, JSON.stringify(sent()))
check('记忆条数没变', (readCard('c2c_1_10', 'xiaomi')?.entries || []).length === beforeEntries, '')

console.log('\n场景 4：A/B 角色切换')
const assign = await callRoute('/api/loom-agent/characters', { action: 'assign', cid: 'c2c_1_10', character: 'ah-qing' })
check('切换成功并要求新建会话', assign.ok && assign.character === 'ah-qing' && assign.willCreateSession === true, JSON.stringify(assign))
pushMessage('c2c_1_10', 103, '记住：你叫阿青，别改口')
ok = await waitFor(() => dshCalls().length >= 4 && settled(cidA, 103) && sent().some((c) => c.includes('回复 103')))
const switched = dshCalls()[3] || {}
check('人格换成了阿青', ok && switched.prompt.includes('阿青') && switched.prompt.includes('爱看科幻'), switched.prompt?.slice(0, 200))
check('小咪的记忆没有进阿青的上下文', !switched.prompt.includes('乌龙茶'), switched.prompt?.slice(0, 400))
check('阿青走的是另一条会话', switched.sessionId.startsWith('session-ws-a-ah-qing'), switched.sessionId)

const back = await callRoute('/api/loom-agent/characters', { action: 'assign', cid: 'c2c_1_10', character: 'xiaomi' })
check('切回小咪会接回原来的会话', back.ok && back.sessionId === firstA.sessionId, JSON.stringify(back))
pushMessage('c2c_1_10', 104, '我们之前聊过什么？')
ok = await waitFor(() => dshCalls().length >= 5 && settled(cidA, 104) && sent().some((c) => c.includes('回复 104')))
const backCall = dshCalls()[4] || {}
check('切回来人格与历史都对得上', ok && backCall.prompt.includes('小咪')
  && backCall.prompt.includes('乌龙茶'), backCall.prompt?.slice(0, 300))
check('阿青那句话没有污染小咪的记忆', !backCall.prompt.includes('别改口'), backCall.prompt?.slice(0, 300))

console.log('\n场景 5：记忆的查看 / 手动记 / 整体替换 / 清空')
const memView = await callRoute(`/api/loom-agent/characters/memory?cid=c2c_1_10&character=xiaomi`)
check('能按会话查看记忆', memView.ok && Array.isArray(memView.entries) && memView.entries.length >= 1, JSON.stringify(memView).slice(0, 300))
check('查看结果带账号与角色隔离键', memView.character === 'xiaomi' && memView.account === ACCOUNT, `${memView.account}/${memView.character}`)
const noted = await callRoute('/api/loom-agent/characters/memory', {
  action: 'note', cid: 'c2c_1_10', character: 'xiaomi', text: '她答应下次讲乌龙茶的来历',
})
check('手动记一条能进注入卡', noted.ok && noted.entries.some((row) => String(row.note || '').includes('乌龙茶')), JSON.stringify(noted).slice(0, 300))
const replaced = await callRoute('/api/loom-agent/characters/memory', {
  action: 'set-entries', cid: 'c2c_1_10', character: 'xiaomi', entries: ['只留这一条'],
})
check('整体替换生效', replaced.ok && replaced.entries.length === 1 && replaced.entries[0].note === '只留这一条', JSON.stringify(replaced).slice(0, 200))
const cleared = await callRoute('/api/loom-agent/characters/memory', { action: 'clear', cid: 'c2c_1_10', character: 'xiaomi' })
check('清空注入卡', cleared.ok && (await callRoute('/api/loom-agent/characters/memory?cid=c2c_1_10&character=xiaomi')).entries.length === 0)
const afterClear = await callRoute(`/api/loom-agent/characters/memory?cid=c2c_1_10&character=xiaomi&archive=5`)
check('档案默认留着（只清注入卡）', Array.isArray(afterClear.archive) && afterClear.archive.length > 0, JSON.stringify(afterClear.archive))

console.log('\n场景 6：跨进程重启后人格与记忆仍在')
// 重启前给小咪重新种一条记忆（上一段刚清空过）
await callRoute('/api/loom-agent/characters/memory', {
  action: 'note', cid: 'c2c_1_10', character: 'xiaomi', text: '重启前约好周末一起看星星',
})
const beforeRestartCalls = dshCalls().length
const child = spawnSync(process.execPath, [join(import.meta.dirname, '角色重启子进程.mjs')], {
  env: {
    ...process.env,
    DSH_HOME: HOME,
    LOOM_FAKE_LOG: FAKE_LOG,
    LOOM_TEST_CHAR_PUSH: JSON.stringify({ cid: 'c2c_1_10', id: 301, text: '重启之后还认得我吗' }),
  },
  timeout: 40000,
  encoding: 'utf8',
})
check('第二个进程退出码 0', child.status === 0, (child.stderr || '').slice(-500))
const restartCalls = dshCalls().slice(beforeRestartCalls)
check('重启后仍然用同一条角色会话', restartCalls[0]?.sessionId === firstA.sessionId, JSON.stringify(restartCalls.map((c) => c.sessionId)))
check('重启后人格和记忆都在', Boolean(restartCalls[0]?.prompt.includes('小咪')
  && restartCalls[0]?.prompt.includes('一起看星星')), restartCalls[0]?.prompt?.slice(0, 400))

console.log('\n场景 7：关掉角色功能 ⇒ 回到回话人格，聊天照常')
const off = await callRoute('/api/loom-agent/config', { charactersEnabled: false })
check('配置已关闭角色', off.ok && off.config.charactersEnabled === false, JSON.stringify(off).slice(0, 200))
const beforeOff = dshCalls().length
pushMessage('c2c_1_10', 105, '现在是谁在说话？')
ok = await waitFor(() => dshCalls().length > beforeOff && settled(cidA, 105) && sent().some((c) => c.includes('回复 105')))
const offCall = dshCalls()[beforeOff] || {}
check('聊天照常回', ok, JSON.stringify(sent()))
check('人格回到 personaPrompt', offCall.prompt.includes('未启用角色时应使用这段回话人格'), offCall.prompt?.slice(0, 200))
check('角色记忆不再注入', !offCall.prompt.includes('一起看星星'), offCall.prompt?.slice(0, 300))

const onAgain = await callRoute('/api/loom-agent/config', { charactersEnabled: true })
check('可以再打开', onAgain.ok && onAgain.config.charactersEnabled === true, JSON.stringify(onAgain).slice(0, 120))

console.log('\n场景 8：连续闲聊不占长期记忆，也不挤掉已有记忆')
await waitCard(cidB, 'xiaomi', 1)
const beforeChat = cardEntries(cidB, 'xiaomi')
const chatBeforeCalls = dshCalls().length
const chatTexts = ['你好', '哈哈', '嗯嗯', '在吗', '早上好', '谢谢', '好的', '哦哦', '笑死', '晚安', '收到', '嘿嘿']
chatTexts.forEach((text, index) => pushMessage(cidB, 500 + index, text))
// 记账发生在回复确认之后，所以等「档案里出现这 12 行」而不是等 dsh 调用次数 ——
// 后者在最后一轮刚开跑时就满足了，会在记账之前就去断言。
ok = await waitFor(() => readArchive(cidB, 'xiaomi')
  .filter((row) => chatTexts.includes(String(row.inbound))).length === chatTexts.length, 40000)
check('12 轮闲聊都跑完了', ok,
  `${readArchive(cidB, 'xiaomi').filter((row) => chatTexts.includes(String(row.inbound))).length}/${chatTexts.length}`)
check('闲聊没有进注入卡', cardEntries(cidB, 'xiaomi') === beforeChat,
  JSON.stringify(readCard(cidB, 'xiaomi')?.entries?.map((e) => e.inbound)))
const chatArchive = readArchive(cidB, 'xiaomi').filter((row) => chatTexts.includes(String(row.inbound)))
check('闲聊都写进了档案，且标成未进卡', chatArchive.length === chatTexts.length
  && chatArchive.every((row) => row.kept === false), JSON.stringify(chatArchive.slice(-2)))
const lastChatPrompt = dshCalls().at(-1)?.prompt || ''
check('闲聊那一轮的上下文里仍有重要记忆', lastChatPrompt.includes('团子'), lastChatPrompt.slice(0, 300))
check('闲聊本身没有出现在记忆块里', !lastChatPrompt.includes('对方：你好') && !lastChatPrompt.includes('对方：哈哈'),
  lastChatPrompt.slice(lastChatPrompt.indexOf('【这段会话的回忆】'), lastChatPrompt.indexOf('【这段会话的回忆】') + 300))

console.log('\n场景 9：短偏好与有具体内容的约定')
const beforeImportant = cardEntries(cidB, 'xiaomi')
const importantBeforeCalls = dshCalls().length
pushMessage(cidB, 520, '记住，我对花生过敏')
ok = await waitFor(() => cardEntries(cidB, 'xiaomi') === beforeImportant + 1, 20000)
check('短句「记住，我对花生过敏」进了长期记忆', ok,
  JSON.stringify(readCard(cidB, 'xiaomi')?.entries?.map((e) => [e.kind, e.inbound])))
pushMessage(cidB, 521, '周六下午三点我们在图书馆见')
ok = await waitFor(() => cardEntries(cidB, 'xiaomi') === beforeImportant + 2, 20000)
check('有具体时间地点的约定进了长期记忆', ok,
  JSON.stringify(readCard(cidB, 'xiaomi')?.entries?.map((e) => [e.kind, e.inbound])))
pushMessage(cidB, 522, '我对什么过敏？一句话。')
await waitFor(() => dshCalls().length >= importantBeforeCalls + 3, 20000)
const importantPrompt = dshCalls().at(-1)?.prompt || ''
check('后续轮次能用上这条偏好', importantPrompt.includes('花生'), importantPrompt.slice(0, 400))
check('约定也在后续轮次里', importantPrompt.includes('图书馆'), importantPrompt.slice(0, 400))

console.log('\n场景 10：闲聊里的关键词不算约定，他人的偏好不算我的')
const beforeKeyword = cardEntries(cidB, 'xiaomi')
const keywordBeforeCalls = dshCalls().length
pushMessage(cidB, 530, '哈哈，下次再说')
pushMessage(cidB, 531, '小王特别喜欢吃辣')
await waitFor(() => dshCalls().length >= keywordBeforeCalls + 2, 20000)
await sleep(1200)
check('「下次再说」没有因为「下次」被当成约定', cardEntries(cidB, 'xiaomi') === beforeKeyword,
  JSON.stringify(readCard(cidB, 'xiaomi')?.entries?.map((e) => [e.kind, e.inbound])))
const otherPrefLines = readArchive(cidB, 'xiaomi').filter((row) => String(row.inbound || '').includes('小王'))
check('他人的偏好只进档案、不进注入卡', otherPrefLines.length === 1 && otherPrefLines[0].kept === false,
  JSON.stringify(otherPrefLines))
check('他人的偏好没有被写成「我的」',
  (readCard(cidB, 'xiaomi')?.entries || []).every((row) => !String(row.inbound).includes('小王')),
  JSON.stringify(readCard(cidB, 'xiaomi')?.entries?.map((e) => e.inbound)))

console.log('\n场景 11：同一偏好重复提及合并，用户更正后以新说法为准')
const beforePref = cardEntries(cidB, 'xiaomi')
pushMessage(cidB, 541, '我喜欢喝乌龙茶')
await waitCard(cidB, 'xiaomi', beforePref + 1)
const afterFirstPref = cardEntries(cidB, 'xiaomi')
pushMessage(cidB, 542, '我最喜欢喝乌龙茶了')
await waitFor(() => dshCalls().some((c) => c.msgId === '542'), 20000)
await sleep(1200)
check('重复提同一条偏好不新增条目', cardEntries(cidB, 'xiaomi') === afterFirstPref,
  JSON.stringify(readCard(cidB, 'xiaomi')?.entries?.map((e) => [e.kind, e.topic, e.inbound])))
pushMessage(cidB, 543, '更正：我其实不喜欢乌龙茶，喜欢普洱')
await waitFor(() => dshCalls().some((c) => c.msgId === '543'), 20000)
await sleep(1200)
const prefRows = (readCard(cidB, 'xiaomi')?.entries || []).filter((row) => row.kind === 'preference')
const teaRows = prefRows.filter((row) => String(row.inbound).includes('乌龙茶'))
const puRows = prefRows.filter((row) => String(row.inbound).includes('普洱'))
check('更正后只留最新的说法', teaRows.length === 0 && puRows.length === 1,
  JSON.stringify(prefRows.map((row) => [row.topic, row.inbound])))
pushMessage(cidB, 544, '我喜欢喝什么？一句话。')
await waitFor(() => dshCalls().some((c) => c.msgId === '544'), 20000)
const correctedPrompt = dshCalls().find((c) => c.msgId === '544')?.prompt || ''
check('后续注入用的是更正后的偏好', correctedPrompt.includes('普洱'), correctedPrompt.slice(0, 400))
check('旧说法不再作为「我的偏好」注入', !correctedPrompt.includes('乌龙茶'),
  correctedPrompt.slice(0, 400))

console.log('\n场景 12：旧格式卡可读，手工与置顶保留，重筛只摘闲聊')
const legacyCid = 'c2c_1_13'
const legacyDir = join(CHAR_ROOT, 'memory', ACCOUNT, 'ah-qing')
mkdirSync(legacyDir, { recursive: true })
writeFileSync(join(legacyDir, `${legacyCid}.card.json`), JSON.stringify({
  version: 1,
  account: ACCOUNT,
  character: 'ah-qing',
  cid: legacyCid,
  entries: [
    { at: 1, msgIds: ['1'], inbound: '你好呀', outbound: '你好' },
    { at: 2, msgIds: ['2'], inbound: '我最喜欢乌龙茶', outbound: '记住了' },
    { at: 3, msgIds: [], inbound: '', outbound: '', note: '手写的备忘' },
  ],
  seen: ['1', '2'],
  updatedAt: 1,
}, null, 2))
const legacyView = await callRoute(`/api/loom-agent/characters/memory?cid=${legacyCid}&character=ah-qing`)
check('旧卡能读出来，条目不丢', legacyView.ok && legacyView.entries.length === 3,
  JSON.stringify(legacyView.entries?.map((row) => row.kind)))
check('旧条目被标成 legacy / manual', legacyView.stats?.legacy === 2 && legacyView.stats?.manual === 1,
  JSON.stringify(legacyView.stats))
const pinTarget = legacyView.entries.find((row) => row.inbound === '我最喜欢乌龙茶')
const pinnedView = await callRoute('/api/loom-agent/characters/memory', {
  action: 'pin', cid: legacyCid, character: 'ah-qing', id: pinTarget.id, pinned: true,
})
check('置顶生效', pinnedView.ok && pinnedView.entries.some((row) => row.id === pinTarget.id && row.pinned === true),
  JSON.stringify(pinnedView.entries?.map((row) => [row.kind, row.pinned])))
const refiltered = await callRoute('/api/loom-agent/characters/memory', {
  action: 'refilter', cid: legacyCid, character: 'ah-qing',
})
check('重筛摘掉了闲聊条目', refiltered.ok && refiltered.removed === 1,
  JSON.stringify({ removed: refiltered.removed, entries: refiltered.entries?.map((row) => row.inbound) }))
check('重筛不碰手工与置顶条目', refiltered.entries.some((row) => row.note === '手写的备忘')
  && refiltered.entries.some((row) => row.id === pinTarget.id), JSON.stringify(refiltered.entries?.map((row) => row.inbound)))

console.log('\n场景 13：出站没拿到确认 ⇒ 不记账')
const beforeAckFail = cardEntries(cidB, 'xiaomi')
const ackFailBeforeCalls = dshCalls().length
pushMessage(cidB, 540, '记住，我的生日是5月3日')
await waitFor(() => dshCalls().length >= ackFailBeforeCalls + 1, 20000)
await sleep(1500)
check('失败确认的回复没有进记忆', cardEntries(cidB, 'xiaomi') === beforeAckFail,
  JSON.stringify(readCard(cidB, 'xiaomi')?.entries?.map((e) => e.inbound)))
check('失败原因写进了日志', readLog().includes('ACK 失败') || readLog().includes('发送失败'),
  readLog().split('\n').slice(-4).join(' | '))

console.log('\n场景 14：记忆卡写不进去时，普通回复照常')
const brokenCid = 'c2c_1_12'
mkdirSync(cardPath(brokenCid, 'xiaomi'), { recursive: true })
const brokenBefore = sent().length
pushMessage(brokenCid, 550, '我最喜欢桂花')
ok = await waitFor(() => sent().length > brokenBefore, 25000)
check('写盘失败时回复照常发出', ok, JSON.stringify(sent().slice(-2)))
check('日志写明记忆卡写入失败', readLog().includes('记忆卡写入失败'), readLog().split('\n').slice(-4).join(' | '))
rmSync(cardPath(brokenCid, 'xiaomi'), { recursive: true, force: true })

console.log('\n场景 15：闲聊不误收、问号不丢明确要求、更正换掉旧说法')
const beforeStrict = cardEntries(cidA, 'xiaomi')
const casual = ['我们今天玩得真开心', '我记住了', '我今天看到一只猫好可爱', '这电影真好看', '记住，我喜欢雪糕']
casual.forEach((text, index) => pushMessage(cidA, 600 + index, text))
await waitFor(() => readArchive(cidA, 'xiaomi')
  .filter((row) => casual.includes(String(row.inbound))).length === casual.length, 40000)
check('普通闲聊不再进长期记忆', cardEntries(cidA, 'xiaomi') === beforeStrict,
  JSON.stringify(entriesOf(cidA)))
const casualLines = readArchive(cidA, 'xiaomi').filter((row) => casual.includes(String(row.inbound || '')))
check('这些闲聊只留在档案里', casualLines.length === casual.length && casualLines.every((row) => row.kept === false),
  JSON.stringify(casualLines.map((row) => [row.inbound, row.kept])))

pushMessage(cidA, 610, '帮我记住周六下午三点去医院，好吗？')
await waitCard(cidA, 'xiaomi', beforeStrict + 1)
check('带问号的「帮我记住…」仍然进卡', entriesOf(cidA).some((row) => row.kind === 'explicit'
  && String(row.inbound).includes('医院')), JSON.stringify(entriesOf(cidA)))
pushMessage(cidA, 611, '我对芒果过敏，你记住了吗？')
await waitCard(cidA, 'xiaomi', beforeStrict + 2)
check('陈述+追问的同一句仍然提取出偏好', entriesOf(cidA).some((row) => row.kind === 'preference'
  && String(row.inbound).includes('芒果')), JSON.stringify(entriesOf(cidA)))

pushMessage(cidA, 612, '我喜欢喝菊花茶')
await waitCard(cidA, 'xiaomi', beforeStrict + 3)
pushMessage(cidA, 613, '更正一下，菊花茶我不喜欢了，现在喜欢龙井')
await waitFor(() => entriesOf(cidA).some((row) => row.kind === 'preference' && String(row.inbound).includes('龙井')), 20000)
const teaEntries = entriesOf(cidA).filter((row) => ['菊花茶', '龙井'].some((tea) => String(row.inbound).includes(tea)))
check('语序相反的更正也能换掉旧偏好', teaEntries.length === 1 && String(teaEntries[0].inbound).includes('龙井'),
  JSON.stringify(teaEntries.map((row) => [row.topic, row.inbound])))
pushMessage(cidA, 614, '我喜欢喝什么茶？只答茶名。')
await waitFor(() => dshCalls().some((c) => c.msgId === '614'), 20000)
const strictPrompt = dshCalls().find((c) => c.msgId === '614')?.prompt || ''
check('注入里用的是更正后的茶', strictPrompt.includes('龙井') && !strictPrompt.includes('菊花茶'),
  strictPrompt.slice(0, 400))

// 旧卡里的偏好同样要被更正掉
const legacyCid2 = 'c2c_1_14'
mkdirSync(join(CHAR_ROOT, 'memory', ACCOUNT, 'xiaomi'), { recursive: true })
writeFileSync(cardPath(legacyCid2, 'xiaomi'), JSON.stringify({
  version: 1,
  entries: [{ at: 1, inbound: '我最喜欢喝白茶', outbound: '记住了' }],
}, null, 2))
pushMessage(legacyCid2, 620, '更正：其实我不喜欢白茶了，现在喜欢红茶')
await waitFor(() => cardEntries(legacyCid2, 'xiaomi') === 1
  && entriesOf(legacyCid2).every((row) => row.kind === 'preference' && String(row.inbound).includes('红茶')), 20000)
const legacyAfter = entriesOf(legacyCid2)
check('旧格式记忆同样会被更正替换', legacyAfter.length === 1 && String(legacyAfter[0].inbound).includes('红茶'),
  JSON.stringify(legacyAfter.map((row) => [row.kind, row.topic, row.inbound])))

console.log('\n场景 16：宿主内实际调用记忆工具')
const liveAgent = makeLiveAgent(firstA.sessionId)
live.set(firstA.sessionId, liveAgent)
pushMessage(cidA, 630, '我的作品周五展出。')
ok = await waitFor(() => entriesOf(cidA).some((row) => row.inbound === '用户的作品在星期五展出'))
check('宿主内工具把模型提炼的内容写入记忆', ok && liveAgent.memoryResult?.queued, JSON.stringify(liveAgent.memoryResult))
check('同一轮重复提交会被拒绝', liveAgent.duplicateResult?.ok === false, JSON.stringify(liveAgent.duplicateResult))
live.delete(firstA.sessionId)

console.log('\n场景 17：同义偏好两条 + 更正一次，约定不受影响')
const synCid = 'c2c_1_14'
const synBefore = cardEntries(synCid, 'xiaomi')
for (const [id, text] of [[700, '我喜欢喝乌龙茶。'], [701, '我最喜欢乌龙茶了。'], [703, '周六我们一起去喝乌龙茶。']]) {
  pushMessage(synCid, id, text)
  await waitFor(() => readArchive(synCid, 'xiaomi').some((row) => String(row.inbound || '').includes(text.replace(/[。]/g, '').slice(0, 6))), 20000)
}
await sleep(800)
const synMid = entriesOf(synCid)
const synPrefs = synMid.filter((row) => row.kind === 'preference' && String(row.inbound).includes('乌龙茶'))
check('两条同义偏好都已入卡（用于验证合并）', synPrefs.length === 2,
  JSON.stringify(synMid.map((row) => [row.kind, row.inbound])))
check('提到乌龙茶的约定也在', synMid.some((row) => row.kind === 'promise' && String(row.inbound).includes('乌龙茶')))
pushMessage(synCid, 702, '更正一下，我不喜欢乌龙茶了，现在喜欢普洱。')
await waitFor(() => entriesOf(synCid).some((row) => row.kind === 'preference' && String(row.inbound).includes('普洱')), 25000)
const synAfter = entriesOf(synCid)
const afterPrefs = synAfter.filter((row) => row.kind === 'preference')
check('两条同义偏好合并成一条', afterPrefs.filter((row) => String(row.inbound).includes('普洱')).length === 1
  && afterPrefs.filter((row) => String(row.inbound).includes('乌龙茶') && !String(row.inbound).includes('普洱')).length === 0,
  JSON.stringify(afterPrefs.map((row) => row.inbound)))
check('条目数比更正前少一条', synAfter.length === synMid.length - 1, `${synMid.length} -> ${synAfter.length}`)
check('约定（提到乌龙茶）没有被合并掉',
  synAfter.some((row) => row.kind === 'promise' && String(row.inbound).includes('乌龙茶')),
  JSON.stringify(synAfter.map((row) => [row.kind, row.inbound])))
pushMessage(synCid, 704, '我现在喜欢喝什么茶？只答茶名。')
await waitFor(() => dshCalls().some((c) => c.msgId === '704'), 20000)
const synPrompt = dshCalls().find((c) => c.msgId === '704')?.prompt || ''
const injected = synPrompt.slice(synPrompt.indexOf('【这段会话的回忆】'))
check('下一轮注入只保留当前偏好', injected.includes('普洱') && !injected.includes('[偏好] 用户喜欢喝乌龙茶')
  && !injected.includes('[偏好] 用户最喜欢乌龙茶'),
  injected.slice(0, 500))
check('约定仍在注入内容里', injected.includes('[约定]') && injected.includes('乌龙茶'), injected.slice(0, 500))

console.log(fails === 0 ? '\n全部通过' : `\n失败 ${fails} 项`)
process.exit(fails === 0 ? 0 : 1)
