/**
 * loom-duty 的一次性 runner：接一条**带预设**的会话，投一条消息，把回复正文打到 stdout。
 *
 * 为什么不用自带的 headless：`dsh-headless` 里有一句硬断言
 *   if (preset !== void 0) throw new Error(`session ... runs under agent preset ...`)
 * 它不会去组装预设名册，所以任何记着 rainbow 的会话都进不去。
 * 这里换成普通 profile + 自己的 runner：resume 本身不管预设，只按会话头恢复，
 * 于是既能续上会话，又跑在独立进程里 —— 崩也只崩这一轮，宿主不受影响。
 */
import { realpathSync, writeSync, statSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { join, sep } from 'node:path'
import { homedir } from 'node:os'

export const name = 'loom-runner'
export const inject = ['agents', 'agentDefaultModel', 'sessions', 'tools']

const DSH_HOME = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
const MEDIA_MAX_BYTES = 64 * 1024 * 1024

/**
 * 先替模型挡住明显不能发的东西：不存在、不是文件、太大、超出允许范围。
 *
 * 父进程发送前还会按绑定关系再校验一遍 —— 这里是让模型在回合里就拿到
 * 可读的错误，而不是生成完正文、到发送口才整轮失败。
 * @param raw - 模型给的路径
 * @returns { ok: true } 或 { ok: false, error }
 */
function checkMediaPath(raw) {
  let real
  try {
    real = realpathSync(raw)
  } catch {
    return { ok: false, error: `file not found: ${raw}` }
  }
  let info
  try {
    info = statSync(real)
  } catch (e) {
    return { ok: false, error: `cannot read file: ${e?.message || String(e)}` }
  }
  if (!info.isFile()) return { ok: false, error: 'only regular files can be sent' }
  if (info.size <= 0) return { ok: false, error: 'file is empty' }
  if (info.size > MEDIA_MAX_BYTES) return { ok: false, error: 'file exceeds 64 MiB' }
  const allowed = [join(DSH_HOME, 'loom-attachments'), process.cwd()].some((root) => {
    try {
      const base = realpathSync(root)
      return real === base || real.startsWith(base + sep)
    } catch {
      return false
    }
  })
  if (!allowed) return { ok: false, error: 'only files inside the bound workspace or the Loom attachment directory can be sent' }
  return { ok: true }
}

/** 和 dsh-llm 的 createUserMessage 同构。 */
/**
 * 由 CID + Loom 消息 ID 推出稳定 UUID。
 *
 * 上一个进程可能已经把这条消息写进会话，只是没来得及回 ACK。用同一个
 * id 扫一遍事件就能判定「已经进过 DSH」，避免重放时再投一遍。
 * @param cid - 会话 id
 * @param msgId - Loom 消息 id
 */
function stableMessageId(cid, msgId) {
  const hex = createHash('sha256').update(`${cid}\u0000${msgId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function userMessage(text, id, images = []) {
  const content = [{ type: 'text', text }, ...images.map((attachment) => ({ type: 'image', attachment }))]
  return {
    id: id || randomUUID(),
    role: 'user',
    content,
    source: { kind: 'user' },
  }
}

function loomInboundPosition(session, cid, inboundId) {
  if (inboundId == null || inboundId === '') return { stableId: null, alreadyAt: -1 }
  let stableId = stableMessageId(cid, inboundId)
  let alreadyAt = -1
  let nextId = stableId
  for (let seq = 0; seq < session.seq; seq++) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' || event.data?.id !== nextId) continue
    stableId = nextId
    alreadyAt = seq
    // 兼容旧版在 disposed 后已经补投的回合，继续使用实际存在的回复。
    nextId = stableMessageId(cid, `${inboundId}:disposed:${seq}`)
  }
  return { stableId, alreadyAt }
}

function loomReplyParts(session, fromSeq, messageId, requireEnd = true, replay = false) {
  const parts = []
  let matched = false
  let finished = false
  const replyCalls = new Set()
  for (let seq = fromSeq; seq < session.seq; seq++) {
    const event = session.eventAt(seq)
    if (event?.type === 'turn/start' && matched) break
    if (event?.type === 'user/message' && event.data?.id === messageId) matched = true
    if (!matched) continue
    // 保持旧回合的发送边界，避免重放时补发当时有意省略的正文。
    if (event.type === 'tool/call' && event.data?.name === 'loom_reply') replyCalls.add(event.data.callId)
    if (event.type === 'tool/result' && !event.data?.message?.isError &&
        replyCalls.has(event.data?.message?.toolCallId)) {
      const block = event.data?.message?.content?.[0]
      if (block?.type === 'text') {
        try {
          const result = JSON.parse(block.text)
          if (result?.ok === true && result.loomReplyFinished === true && result.loomReplyPreserveText !== true) {
            finished = true
          }
          // 保留原始段落下标，重复记录同一退稿也不会删错下一段。
          const rejected = result?.loomRejectedParagraph
          if (result?.ok === false && Number.isSafeInteger(rejected) && rejected >= 0 && rejected < parts.length) {
            parts[rejected] = null
          }
        } catch {
          // 其他工具的输出可以是普通文本。
        }
      }
    }
    if (event.type === 'assistant/message' && !finished) {
      const text = (event.data?.message?.content || [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
      for (const paragraph of text.split(/\r?\n[ \t]*\r?\n+/u)) {
        if (paragraph.trim()) parts.push(paragraph)
      }
    }
    if (event.type === 'turn/end') {
      const reason = event.data?.reason?.kind
      if (reason === 'completed' || reason === 'max-tokens' ||
          (replay && (reason === 'aborted' || reason === 'interrupted'))) {
        return parts.filter((part) => part !== null)
      }
      break
    }
  }
  if (!requireEnd) return parts.filter((part) => part !== null)
  throw new Error(matched ? 'Loom 对应的 DSH 回合未正常结束' : 'DSH 会话未收到这条 Loom 消息')
}

export function apply(ctx) {
  const sessionId = String(process.env.LOOM_SESSION_ID || '').trim()
  const cid = String(process.env.LOOM_CID || '')
  const workspace = String(process.env.LOOM_WORKSPACE || '')
  const prompt = String(process.env.LOOM_PROMPT || '')
  const timeoutMs = Math.max(Number(process.env.LOOM_TIMEOUT_MS) || 180000, 5000)
  // 只用于排查「这一轮是谁在说」：人格与记忆已经全部在 LOOM_PROMPT 里，
  // runner 不读角色目录 —— 读了就会拿到下一轮改过的卡，等于换了个人。
  const characterId = String(process.env.LOOM_CHARACTER || '').trim()

  const die = (msg) => {
    writeSync(2, 'loom-runner: ' + msg + '\n')
    process.exit(2)
  }

  // 外部来信能碰到的工具面。
  //
  // 以前用「拒绝名单」列危险工具，结果在别的 DSH 版本上直接炸：名单里
  // 只要有一个名字没注册（pwsh / todo / goal / plugin_manager …），
  // tools.restrict() 就抛「unknown global tool name」，整轮被拒。
  // 名单永远追不上版本差异，所以改成**能力白名单**，并且先问注册表
  // 这一作用域里实际有哪些名字，只把存在的交上去。
  const READONLY_TOOLS = ['loom_reply', 'loom_remember', 'read', 'read_image', 'glob', 'grep']
  const toolPolicy = String(process.env.LOOM_TOOL_POLICY || '').trim()

  /** 策略对应的候选白名单；full 返回 null。 */
  function policyAllow(policy) {
    if (!policy || policy === 'full') return null
    if (policy === 'reply') return ['loom_reply', 'loom_remember', 'loom_media']
    return READONLY_TOOLS
  }

  /**
   * 把这一轮的工具面收窄成白名单。
   *
   * 只认注册表里真实存在的名字：restrict 对未知名字是抛错的，而各版本
   * 的工具集并不一样。注册表读不到、名字全不存在、restrict 抛错 —— 都
   * 按失败处理，由调用方拒绝这一轮。
   * @param agent - 这一轮要跑的 agent
   * @returns 是否成功收窄（full 策略恒为 true）
   */
  function applyToolPolicy(agent) {
    const allow = policyAllow(toolPolicy)
    if (!allow) return true
    const tools = agent.ctx?.tools
    if (!tools || typeof tools.restrict !== 'function') {
      writeSync(2, 'loom-runner: 没有 tools.restrict，拒绝本轮（' + toolPolicy + '）\n')
      return false
    }
    let present
    try {
      const schemas = tools.schemas ? tools.schemas(agent.ctx) : null
      if (!Array.isArray(schemas)) {
        writeSync(2, 'loom-runner: 读不到工具注册表，拒绝本轮（' + toolPolicy + '）\n')
        return false
      }
      present = new Set(schemas.map((s) => s && s.name).filter(Boolean))
    } catch (e) {
      writeSync(2, 'loom-runner: 读工具注册表失败，拒绝本轮：' + (e?.message || String(e)) + '\n')
      return false
    }
    const effective = allow.filter((name) => present.has(name))
    const missing = allow.filter((name) => !present.has(name))
    const dropped = [...present].filter((name) => !effective.includes(name))
    if (missing.length || dropped.length) {
      const bits = [`${effective.length}/${present.size} 个工具`]
      if (dropped.length) bits.push(`缺 ${dropped.slice(0, 8).join(', ')}${dropped.length > 8 ? ` 等 ${dropped.length} 个` : ''}`)
      if (missing.length) bits.push(`白名单未注册 ${missing.join(', ')}`)
      writeSync(2, `loom-runner: 工具策略 ${toolPolicy} 收窄本轮：${bits.join('；')}\n`)
    }
    try {
      tools.restrict({ allow: effective })
      return true
    } catch (e) {
      writeSync(2, 'loom-runner: 应用工具策略失败，拒绝本轮：' + (e?.message || String(e)) + '\n')
      return false
    }
  }

  let activeTurn
  const tasks = []
  let replyTarget = 0
  ctx.tools.register({
    name: 'loom_reply',
    description: 'Queue the next visible DSH response paragraph for Loom. Write the paragraph first, then call with empty arguments. Call once per paragraph. Pass replyTo only to quote a different earlier message than the automatic choice.',
    parameters: {
      type: 'object',
      properties: {
        finish: {
          type: 'boolean',
          description: 'Set true by itself to finish the active Loom reply. Text written before this call is kept. Call without writing text to send nothing.',
        },
        replyTo: {
          type: 'integer',
          description: 'Optional Loom sequence number of an earlier message in this conversation to quote.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args, exec) {
      if (!activeTurn) return { ok: false, error: 'No active Loom turn' }
      if (args?.finish === true) {
        if (args.replyTo != null) return { ok: false, error: 'Use finish without replyTo' }
        activeTurn.finished = true
        exec?.concludeTurn?.()
        return { ok: true, queued: true, finished: true, loomReplyFinished: true }
      }
      if (activeTurn.finished) return { ok: false, error: 'This Loom reply is already finished' }
      if (args?.replyTo !== undefined && args.replyTo !== null) {
        const seq = Number(args.replyTo)
        if (!Number.isSafeInteger(seq) || seq <= 0) return { ok: false, error: 'replyTo must be a positive sequence number' }
        if (activeTurn.seq > 0 && seq >= activeTurn.seq) {
          return { ok: false, error: 'replyTo must point at an earlier message in this conversation' }
        }
        // 只认第一段给的引用：后续段落不再建立第二条引用关系。
        if (!replyTarget) replyTarget = seq
      }
      const { session, from, messageId } = activeTurn
      const text = loomReplyParts(session, from, messageId, false)[tasks.length]
      if (!text) return { ok: false, error: 'Write the next visible DSH paragraph first' }
      if (Array.from(text).length > 600) return { ok: false, error: 'Each DSH paragraph must be at most 600 characters' }
      tasks.push(text)
      return { ok: true, queued: true, segment: tasks.length }
    },
  })

  // 回合内只登记「要发哪个文件」，真正的上传和发送交给父进程：
  // 子进程没有 Loom 登录态，而且发送口只能有一个，重试与去重才不会分叉。
  const media = []
  ctx.tools.register({
    name: 'loom_media',
    description: 'Request that one local file be sent to this Loom conversation as an image (kind 2) or file (kind 5). Use only when the user explicitly asks to send that file. The path must be inside the bound workspace or the Loom attachment directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute local file path (or ~/…).' },
        kind: { type: 'integer', enum: [2, 5], description: '2 image, 5 file. Inferred from the extension when omitted.' },
        text: { type: 'string', description: 'Optional caption sent with the attachment.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args) {
      if (!activeTurn) return { ok: false, error: 'No active Loom turn' }
      const path = typeof args?.path === 'string' ? args.path.trim() : ''
      if (!path) return { ok: false, error: 'path is required' }
      if (args.kind !== undefined && args.kind !== null && args.kind !== 2 && args.kind !== 5) {
        return { ok: false, error: 'kind must be 2 (image) or 5 (file)' }
      }
      if (media.length >= 4) return { ok: false, error: 'At most 4 attachments per turn' }
      const check = checkMediaPath(path)
      if (!check.ok) return check
      media.push({
        path,
        ...(args.kind ? { kind: Number(args.kind) } : {}),
        ...(typeof args.text === 'string' && args.text.trim() ? { text: args.text.trim().slice(0, 600) } : {}),
      })
      return { ok: true, queued: true, count: media.length }
    },
  })

  let memory
  if (characterId && cid.startsWith('c2c_')) ctx.tools.register({
    name: 'loom_remember',
    description: 'Queue one durable, user-confirmed fact from this Loom private chat. Skip small talk and secrets. To correct a fact, supply its memory ID.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Concise factual summary, at most 300 characters' },
        kind: { type: 'string', enum: ['explicit', 'preference', 'promise', 'event'] },
        replaces: {
          type: 'array',
          items: { type: 'string' },
          description: 'IDs of the memories the user explicitly corrected (all synonyms of the same fact)',
        },
      },
      required: ['summary', 'kind'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args) {
      if (!activeTurn || memory) return { ok: false, error: 'Memory unavailable or already queued' }
      const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
      if (!summary || Array.from(summary).length > 300) return { ok: false, error: 'Memory summary must be 1–300 characters' }
      memory = { summary, kind: args.kind, replaces: args.replaces }
      return { ok: true, queued: true }
    },
  })

  // 等整棵树装完再动手：resume 需要 agent 工厂已经就位。
  setTimeout(() => {
    void main()
  }, 400)

  async function main() {
    setTimeout(() => die('超过 ' + String(timeoutMs) + 'ms 还没跑完'), timeoutMs).unref()
    try {
      if (!prompt) return die('LOOM_PROMPT 为空')

      const agents = ctx.get('agents')
      const defaultModel = ctx.get('agentDefaultModel')
      const selection = defaultModel.currentSelection()
      const agentOptions = { provider: selection.provider, model: selection.model }

      // 没给会话 id = 这个工作区还没有绑过会话：当场新建一条，
      // 再把 id 打给 loom，让它记下来，下一轮就能续了。
      // 预设身份记在会话头上：新建时就得写进 meta，之后 resume 会自动沿用。
      const preset = String(process.env.LOOM_PRESET || '').trim()
      const presets = !sessionId && preset ? ctx.get('agentPresets') : null
      if (!sessionId && preset && typeof presets?.select !== 'function') {
        return die('无法加载所配置的 agent preset')
      }
      const handle = sessionId
        ? await agents.resume({ resumeSessionId: sessionId, agentOptions })
        : await agents.create({
            sessionId: 'session-loom-' + randomUUID(),
            meta: {
              cwd: process.cwd(),
              ...(preset ? { agentPreset: preset } : {}),
            },
            agentOptions,
          })
      const agent = handle.agent
      if (workspace && (!agent.session.header?.cwd || realpathSync(agent.session.header.cwd) !== workspace)) {
        return die('会话的 cwd 与绑定工作区不一致')
      }

      // 新建的会话只是头上记了个名字，预设的插件树还没挂上去。
      // 官方给的路子就是首轮之前 select 一次：它会组装 roster 并写
      // agent-preset/selected 事件，之后再 resume 就自动沿用了。
      if (presets) await presets.select(agent, preset)
      if (sessionId && preset) {
        const current = ctx.get('sessionProjections')?.stateOf?.(agent.session, 'agentPreset') ??
          agent.session.header?.agentPreset
        if (current !== preset) return die('DSH 会话与 Loom 账号预设不一致，请选择使用相同预设的会话')
      }
      if (!applyToolPolicy(agent)) return die('工具策略不可用，已拒绝本轮')
      if (characterId) process.stderr.write('loom-runner: 角色 ' + characterId + '\n')
      const from = agent.session.seq
      const original = process.env.LOOM_MESSAGE === undefined ? undefined : JSON.parse(process.env.LOOM_MESSAGE)
      if (typeof original !== 'string') return die('LOOM_MESSAGE 必须是原始文本')
      const inboundId = String(process.env.LOOM_MSG_ID || '').trim()
      const { stableId, alreadyAt } = loomInboundPosition(agent.session, cid, inboundId)
      const images = JSON.parse(process.env.LOOM_IMAGE_ATTACHMENTS || '[]')
      const message = userMessage(original, stableId || undefined, Array.isArray(images) ? images : [])
      if (alreadyAt >= 0) {
        process.stderr.write('loom-runner: 消息已存在（seq=' + String(alreadyAt) + '），跳过重复投递\n')
      } else {
        const disposePrompt = agent.ctx?.systemPrompt?.section?.({
          name: 'loom-runner/reply-turn', order: 90, text: prompt,
        })
        activeTurn = { session: agent.session, from, messageId: message.id, seq: Number(process.env.LOOM_SEQ) || 0 }
        try {
          await agent.followup(message)
          await agent.whenIdle()
        } finally {
          activeTurn = null
          disposePrompt?.()
        }
      }

      if (process.env.LOOM_DEBUG) {
        const types = []
        for (let seq = from; seq < agent.session.seq; seq++) {
          const ev = agent.session.eventAt(seq)
          if (ev && (ev.type === 'assistant/attempt' || ev.type === 'step/end' || ev.type === 'turn/end')) {
            process.stderr.write('loom-runner: ' + ev.type + ' => ' + JSON.stringify(ev.data).slice(0, 900) + '\n')
          }
          types.push(ev ? ev.type : 'missing')
        }
        process.stderr.write('loom-runner: 事件序列 ' + JSON.stringify(types) + '\n')
      }
      const parts = loomReplyParts(agent.session, alreadyAt >= 0 ? alreadyAt : from, message.id, true, alreadyAt >= 0)
      const remaining = parts.slice(tasks.length)
      if (remaining.length) writeSync(2, `loom-runner: ${remaining.length} 段未调用 loom_reply，交给桥接补发\n`)
      const outgoing = [...tasks, ...remaining]
      const text = outgoing.join('\n\n')
      if (!await ctx.get('sessions').flush(agent.session)) return die('DSH 未启用会话持久化')

      const result = {
        sessionId: agent.session.id,
        ...(alreadyAt >= 0 ? { replayed: true } : {}),
        text,
        tasks: outgoing,
        memory,
        ...(media.length ? { media } : {}),
        ...(replyTarget ? { replyTo: replyTarget } : {}),
      }
      await handle.dispose()
      writeSync(1, 'LOOM_RESULT=' + JSON.stringify(result) + '\n')
      process.exit(0)
    } catch (e) {
      die(e && e.message ? e.message : String(e))
    }
  }
}
