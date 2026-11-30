import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const cid = 'test-chat'
const inbound = 'msg-1'
function stableId(value) {
  const hex = createHash('sha256').update(`${cid}\u0000${value}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
const user = id => ({ type: 'user/message', data: { id } })
const say = text => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const end = reason => ({ type: 'turn/end', data: { reason } })
const finish = preserveText => [
  { type: 'tool/call', data: { name: 'loom_reply', callId: 'finish' } },
  { type: 'tool/result', data: { message: {
    toolCallId: 'finish',
    content: [{ type: 'text', text: JSON.stringify({
      ok: true, loomReplyFinished: true, ...(preserveText ? { loomReplyPreserveText: true } : {}),
    }) }],
  } } },
]
const disposed = { kind: 'aborted', reason: { kind: 'disposed' } }
const cases = [
  { name: '宿主关闭', events: [say('第一段'), end(disposed)], expected: ['第一段'] },
  { name: '回合中断', events: [say('第二段'), end({ kind: 'interrupted' })], expected: ['第二段'] },
  { name: '无正文', events: [end(disposed)], expected: [] },
  { name: '静默收尾', events: [...finish(false), say('收尾后正文'), end(disposed)], expected: [] },
  { name: '旧版收尾保留正文', events: [...finish(true), say('可恢复正文'), end(disposed)], expected: ['可恢复正文'] },
  { name: '正常结束', events: [say('正常回复'), end({ kind: 'completed' })], expected: ['正常回复'] },
  {
    name: '旧版补投',
    events: [end(disposed), { type: 'turn/start' }, user(stableId(inbound + ':disposed:0')), say('补投回复'), end(disposed)],
    expected: ['补投回复'],
  },
]
const runner = new URL('./index.js', import.meta.url).href
for (const { name, events, expected } of cases) {
  const timeline = [user(stableId(inbound)), ...events, { type: 'turn/start' }, user('other'), say('下一轮正文')]
  const code = `
    import { apply } from ${JSON.stringify(runner)}
    const events = ${JSON.stringify(timeline)}
    const agent = {
      session: { id: 'fixture', seq: events.length, eventAt: i => events[i] },
      followup() { throw new Error('不应重复投递') },
    }
    const services = {
      agents: { resume: async () => ({ agent, dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({}) },
      sessions: { flush: async () => true },
    }
    apply({ tools: { register() {} }, get: name => services[name] })
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: {
      ...process.env,
      LOOM_SESSION_ID: 'fixture', LOOM_CID: cid, LOOM_MSG_ID: inbound,
      LOOM_PROMPT: 'fixture', LOOM_MESSAGE: '"fixture"', LOOM_WORKSPACE: '',
      LOOM_TOOL_POLICY: 'full', LOOM_PRESET: '', LOOM_IMAGE_ATTACHMENTS: '[]',
    },
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  const frame = result.stdout.split('\n').find(line => line.startsWith('LOOM_RESULT='))
  assert.ok(frame, 'runner 应输出结构化结果')
  const payload = JSON.parse(frame.slice('LOOM_RESULT='.length))
  assert.equal(payload.replayed, true)
  assert.deepEqual(payload.tasks, expected, name)
  console.log(`通过：${name}`)
}
