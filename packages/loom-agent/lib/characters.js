/**
 * 角色包与叙事记忆的本地存储。
 *
 * 为什么单独一个文件：index.js 刻意是单文件、按「配置 → 传输 → 路由 → 工具」分段，
 * 把「怎么存、怎么脱敏、怎么渲染」塞进去会把那条主线挤没。这里只放纯函数 + 文件读写，
 * 不碰 dsh 的 service，也不发网络请求 —— 所以能直接单测，出问题也不会拖垮链路。
 *
 * 目录（跟着 DSH_HOME 走，隔离测试不碰真实 home）：
 *   <root>/index.json                         角色包列表（名字 / 人格 / 语气）
 *   <root>/memory/<account>/<角色>/<cid>.card.json   可注入上下文的有限容量记忆卡
 *   <root>/memory/<account>/<角色>/<cid>.jsonl       追加档案（只增不删，不注入）
 *
 * 为什么卡和档案分开：卡要每条消息都塞进提示词，必须小、必须有上限；
 * 档案是「以后要查」的完整流水，写坏一份卡不能把历史一起带走。
 *
 * 隔离键是「账号 + 角色 + CID」：同一个角色的两个私聊互相看不到记忆，
 * 切换角色也不会串到上一个人的往事里（SurfCore 的隔离矩阵同样按角色分目录）。
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync, existsSync, readdirSync, statSync, rmSync, openSync, readSync, closeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

/** 角色 id 会直接变成目录名：只放行 ASCII slug，挡掉 `..` 和斜杠。 */
export const CHARACTER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
/** 记忆的会话键：Loom 的私聊 / 群聊 cid 就是这两种形状。 */
const SCOPE_CID_RE = /^(?:c2c_\d+_\d+|grp_\d+)$/
/** 账号键由 uid 推出，形如 acct-1。 */
const ACCOUNT_RE = /^acct-(?:\d+|anon)$/

/** 记忆卡最多留多少条往来。渲染时还会按字数再裁一次。 */
const CARD_MAX_ENTRIES = 12
/** 卡上记的「已记账消息 id」上限：重放靠它去重，不需要无限长。 */
const SEEN_MAX = 400
/** 单条卡内容上限：防止一次贴几千字把后面的记忆挤掉。 */
const ENTRY_TEXT_MAX = 600
/** 达到这个重要度才进「注入卡」。没到的只写档案，不进上下文。 */
export const KEEP_THRESHOLD = 55

function text(value, max = ENTRY_TEXT_MAX) {
  const s = String(value ?? '').replace(/\r\n?/g, '\n').trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * 入库前脱敏。
 *
 * 记忆会被写进**提示词**，所以它比日志更敏感：访问密钥、Bearer、手机号这类
 * 一旦被抄进卡里，每一轮都会跟着上下文发给模型。宁可多遮一点。
 * @param value - 原始文本
 */
export function redactForMemory(value) {
  return String(value ?? '')
    .replace(/\bLOOM-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/gi, '[已隐藏的密钥]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [已隐藏]')
    .replace(/\bsk-[A-Za-z0-9]{16,}\b/g, '[已隐藏的密钥]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号已隐藏]')
}

// 旧记忆卡的兼容与手动重筛规则。新一轮的入卡决定由 loom_remember 提交。
const EXPLICIT_RE = /(?:请|帮我|替我)?(?:记住|记一下|记下来|记着|别忘了|不要忘了?)(.*)$/
/** 「你还记得吗」这类是在提问，不是在要求记住。 */
const REMEMBER_ASK_RE = /(还记得|记不记得|记住了吗|记住了没|记住没|记住啦?[?？])/
/** 第一人称的偏好 / 忌口。捕获的是偏好对象，用来识别「同一条」和「更正」。 */
const PREF_RE = /我(?:最|很|特别|真的|平时|一直|比较|其实|现在|也|还|最近|已经|从来)*\s*(?:喜欢|爱|讨厌|不喜欢|不爱|偏好|习惯)([^，。,.!?！？\s]{1,12})/g
/**
 * 「我不喜欢X，喜欢Y」这种后半句没有主语的偏好。
 * 必须按分句扫：同一个分句里先出现的往往是旧说法（「不喜欢乌龙茶」），
 * 真正的新偏好通常在后一个分句（「喜欢普洱」）。
 */
const CLAUSE_PREF_RE = /(?:^|[，,；;])\s*(?:我)?(?:喜欢|偏好|爱吃?|爱喝?|讨厌|不爱|不吃|不喝)([^，。,.!?！？\s]{1,12})/g
const ALLERGY_RE = /我对([^，。,.!?！？\s]{1,12})过敏/g
/** 别人（第三人称）的偏好。 */
const OTHER_PREF_RE = /(?:他|她|他们|她们|朋友|同事|同学|室友|家人|别人|对方|我妈|我爸|我弟|我妹)[^，。,.!?！？]{0,10}(?:喜欢|爱|讨厌|不喜欢|过敏)/
/** 明确的约定动词。只有「我们/一起」不算约定 —— 那是闲聊里最常见的说法。 */
const PROMISE_VERB_RE = /(约定|说好|约好|答应|保证|决定要|打算要)/
/**
 * 没有约定动词时，用「具体时间 + 具体动作」兜住「周六下午三点我们在图书馆见」。
 * 不能把「要 / 会 / 打算」这种泛化词算进来 ——「我明天要上班」只是陈述，
 * 不是约定；这条规则要把那类日常话挡在外面。
 */
const FUTURE_RE = /(见面|见|一起|约|来接|去找|来找|陪你|带你|给你|过去|过来|吃饭|看电影|逛街|出发|碰面|去|来)/
/** 已经发生的事（「今天玩得真开心」）不是约定。 */
const PAST_RE = /(玩得|过得|聊得|吃了|喝了|看了|看到|看见|去了|刚才|昨天|上次|已经|真开心|真累|好累)/
/** 有具体时间/地点的才算约定，光说「下次」不算。 */
const CONCRETE_RE = /(明天|后天|今天|今晚|明早|周[一二三四五六日天]|星期[一二三四五六日天]|下周|下个月|下下|月底|周末|[0-9]{1,2}[点时]|[0-9]{1,2}月[0-9]{1,2}[日号])/
const VAGUE_RE = /(下次再说|改天再说|回头再说|以后再说|到时候再说|再说吧|看情况|有空再说)/
/** 事件只认「人生节点 / 身体相关 / 养宠物」，且必须说的是自己。 */
const EVENT_RE = /(生日|纪念日|考试|面试|搬家|手术|住院|复查|旅行|出差|结婚|婚礼|毕业|入职|离职|辞职|分手|吵架|生病|发烧|感冒|怀孕|生娃|养了|养着|收养)/
/** 更正信号。只在「确实在改口」时才算，避免把「不是吧」当更正。 */
const CORRECTION_RE = /(更正|纠正|搞错|说错|记错|改成|改为|改喝|改吃|换成|不再|现在不|以后不|其实我(?:不|现在|更)|说反了)/
/** 「改喝普洱」「现在喜欢普洱」这类改口后的新说法（只在 correction 时启用）。 */
const CORRECTION_NEW_RE = /(?:改成|改为|改喝|改吃|换成|现在是|现在|以后|只)(?:喜欢|偏好|爱喝|爱吃|喝|吃)?([^，。,.!?！？\s]{1,12})/g
const EMOTION_RE = /(难过|委屈|开心|高兴|害怕|焦虑|孤单|想你|抱抱|哭|失眠|压力|累|担心|生气)/g
/** 说的必须是「我」自己：别人的考试、别人的病痛不进我的长期记忆。 */
const SELF_RE = /我/

/**
 * 把一段话切成小句，并记住「这一句是不是提问」。
 *
 * 这一步是修「一句话里有问号就丢掉整句记忆」的关键：
 * 「我对花生过敏，你记住了吗？」里只有第二句是提问，第一句是陈述。
 * 按整句判问号会把两件事一起丢掉。
 */
function clausesOf(raw) {
  const out = []
  let buf = ''
  for (const ch of raw) {
    if ('。！？!?；;，,\n'.includes(ch)) {
      const body = buf.trim()
      if (body) out.push({ text: body, question: ch === '？' || ch === '?' })
      buf = ''
    } else {
      buf += ch
    }
  }
  const tail = buf.trim()
  if (tail) out.push({ text: tail, question: false })
  return out
}

/** 找出 index 所在的小句（含它后面那个标点的提问属性）。 */
function clauseAt(raw, index) {
  let start = 0
  for (let i = index - 1; i >= 0; i -= 1) {
    if ('。！？!?；;，,\n'.includes(raw[i])) { start = i + 1; break }
  }
  let end = raw.length
  let question = false
  for (let i = index; i < raw.length; i += 1) {
    if ('。！？!?；;，,\n'.includes(raw[i])) {
      end = i
      question = raw[i] === '？' || raw[i] === '?'
      break
    }
  }
  return { text: raw.slice(start, end), question }
}

/** 「记住」后面的正文：去掉语气尾巴和标点，太短（比如只说「记住了」）就不算要求。 */
function explicitBody(value) {
  return String(value ?? '')
    .replace(/^[，,:：、；;\s]+/, '')
    // 「只记住了你」这类是叙述，不是要求：先把动词体标记剥掉再判断长度
    .replace(/^(?:了|着|过)+/, '')
    .replace(/[，,。.！!？?；;、\s]+$/, '')
    .replace(/(?:了|啦|吧|哦|呀|啊|呢|嘛|呗|好吗|行吗)+$/u, '')
    .trim()
}

/** 从一句话里抽「偏好对象」。 */
function topicsOf(text, { correction = false } = {}) {
  const out = []
  for (const m of text.matchAll(PREF_RE)) out.push(cleanTopic(m[1]))
  for (const m of text.matchAll(ALLERGY_RE)) out.push(cleanTopic(m[1]))
  for (const m of text.matchAll(CLAUSE_PREF_RE)) out.push(cleanTopic(m[1]))
  if (correction) for (const m of text.matchAll(CORRECTION_NEW_RE)) out.push(cleanTopic(m[1]))
  return out.filter((t) => t && t.length >= 1)
}

/** 偏好对象的归一化：去掉动词和语气尾巴，让「喝乌龙茶」与「乌龙茶」算同一条。 */
function cleanTopic(value) {
  return String(value ?? '')
    .replace(/[，。,.!?！？、；;：:\s]/g, '')
    .replace(/^(?:喝|吃|玩|看|听|读|用|穿|做|去|买|养|学|住|走)/, '')
    .replace(/(?:了|的|啊|呢|吧|哦|呀|嘛|啦)+$/, '')
    .slice(0, 12)
}

/**
 * 判断一次往来的入站原文值不值得长期记住。
 *
 * @param inbound - 对方说的话（脱敏前）
 * @returns {{kept:boolean, kind:string, importance:number, topic:string, topics:string[], correction:boolean}}
 */
export function classifyExchange(inbound) {
  const out = { kept: false, kind: 'chat', importance: 0, topic: '', topics: [], correction: false }
  let raw = String(inbound ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return out
  raw = Array.from(raw).slice(0, ENTRY_TEXT_MAX).join('')

  const correction = CORRECTION_RE.test(raw)
  const emotions = (raw.match(EMOTION_RE) || []).length * 3
  let sawExplicit = false
  let sawPreference = false
  let sawPromise = false
  let sawEvent = false
  const topics = []
  const explicitTopicFallback = []

  // ① 明确要求记住：在**整条消息**上找，不能按小句切 ——
  //    「记住，我对花生过敏」里的内容在逗号后面。提问形式也算请求
  //    （「能帮我记住周六去医院吗？」），但「你还记得…吗」是在考她，不算。
  if (!REMEMBER_ASK_RE.test(raw)) {
    const match = EXPLICIT_RE.exec(raw)
    if (match) {
      const content = explicitBody(match[1])
      const clause = clauseAt(raw, match.index)
      const requestish = /(帮我|请|麻烦|替我|帮忙)/.test(raw)
      // 「记住的事 / 记住什么」是名词或提问，不是要求；
      // 提问小句里只有带「帮我/请」的才算请求（「能帮我记住…吗」）。
      const nounLike = /^(的|之|那|这|什么|哪些|啥)/.test(content)
      if (Array.from(content).length >= 2 && !nounLike && (!clause.question || requestish)) {
        sawExplicit = true
        const found = topicsOf(raw, { correction })
        topics.push(...found)
        if (!found.length) explicitTopicFallback.push(cleanTopic(content) || `explicit:${hashText(raw)}`)
      }
    }
  }

  // 逐句判断：一句是提问，不代表整条消息都是提问。
  for (const clause of clausesOf(raw)) {
    const body = clause.text
    if (!body) continue
    const asked = clause.question || /[?？]/.test(body)

    const found = topicsOf(body, { correction })
    // ② 偏好：陈述句里的第一人称偏好；别人的偏好不算。
    if (found.length && !asked && !OTHER_PREF_RE.test(body)) {
      sawPreference = true
      topics.push(...found)
    }
    if (asked) continue

    // ③ 约定：必须是「我/我们」的、有具体时间或明确约定动词、不是已经发生的事。
    if (SELF_RE.test(body) && Array.from(body).length >= 4 && !VAGUE_RE.test(body) && !PAST_RE.test(body) &&
      (PROMISE_VERB_RE.test(body) || (CONCRETE_RE.test(body) && FUTURE_RE.test(body)))) {
      sawPromise = true
    }
    // ④ 事件：只认人生节点/身体相关/养宠物，且说的是自己。
    if (SELF_RE.test(body) && EVENT_RE.test(body) && Array.from(body).length >= 4) {
      sawEvent = true
    }
  }

  const uniq = [...new Set([...topics, ...explicitTopicFallback].filter(Boolean))]
  out.topics = uniq
  out.topic = uniq.length ? uniq[uniq.length - 1] : ''
  out.correction = correction

  if (sawExplicit) {
    out.kept = true
    out.kind = 'explicit'
    out.importance = 92
    if (!out.topics.length) out.topics = [`explicit:${hashText(raw)}`]
    out.topic = out.topics[out.topics.length - 1]
    return out
  }
  if (sawPreference) {
    out.kept = true
    out.kind = 'preference'
    out.importance = Math.min(90, 78 + emotions)
    return out
  }
  // 先判事件再判约定：「我下个月要去面试」既像约定也像事件，
  // 按事件记更准确（约定标签留给「说好/见面/一起」这类）。
  if (sawEvent) {
    out.kept = true
    out.kind = 'event'
    out.importance = Math.min(80, 58 + emotions)
    return out
  }
  if (sawPromise) {
    out.kept = true
    out.kind = 'promise'
    out.importance = Math.min(85, 68 + emotions)
    if (!out.topics.length) out.topics = [`promise:${hashText(raw)}`]
    out.topic = out.topics[out.topics.length - 1]
    return out
  }
  // 其余：问候、笑声、应答、普通闲聊、提问、别人的事 —— 只写档案。
  return out
}

function hashText(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12)
}

/** 注入内容的标签。渲染给人看，也让人一眼看出「她为什么记得这条」。 */
const KIND_LABEL = {
  explicit: '记住',
  preference: '偏好',
  promise: '约定',
  event: '事件',
  manual: '备忘',
}

/**
 * 角色名 → 目录名。
 *
 * 中文名转不成 ASCII，就退回 `char-<时间>`；显示名仍然是原文。
 * 加后缀直到不重名由调用方负责（这里只保证形状合法）。
 */
export function slugifyCharacterName(name) {
  const slug = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return CHARACTER_ID_RE.test(slug) ? slug : ''
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** 原子写：临时文件 + rename。写成半截的 JSON 比没写更糟。 */
function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

/**
 * 造一个角色库。
 * @param options.root - 状态目录（默认由调用方按 DSH_HOME 拼好）
 * @param options.log - 写日志的回调；存储失败必须留下原因，不能静默降级
 */
export function createCharacterStore({ root, log = () => {} }) {
  const indexPath = join(root, 'index.json')
  const memoryRoot = join(root, 'memory')

  function readIndex() {
    const raw = readJson(indexPath, null)
    const rows = Array.isArray(raw?.characters) ? raw.characters : []
    const characters = rows
      .filter((row) => row && CHARACTER_ID_RE.test(String(row.id || '')))
      .map((row) => ({
        id: String(row.id),
        name: text(row.name, 60) || String(row.id),
        persona: text(row.persona, 4000),
        tone: text(row.tone, 400),
        createdAt: Number(row.createdAt) || 0,
        updatedAt: Number(row.updatedAt) || 0,
      }))
    return { version: 1, characters }
  }

  function writeIndex(index) {
    writeJsonAtomic(indexPath, index)
  }

  /** 角色包摘要：给列表 / 设置页看，不带正文。 */
  function summarize(row) {
    return {
      id: row.id,
      name: row.name,
      tone: row.tone,
      personaChars: Array.from(row.persona || '').length,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }
  }

  function list() {
    return readIndex().characters.map(summarize)
  }

  /** 取一份**深拷贝**：这一轮拿到的快照不会因为下一轮改卡而变。 */
  function get(id) {
    const want = String(id || '').trim()
    if (!CHARACTER_ID_RE.test(want)) return null
    const row = readIndex().characters.find((item) => item.id === want)
    return row
      ? { id: row.id, name: row.name, persona: row.persona, tone: row.tone }
      : null
  }

  function create({ name, persona, tone }) {
    const display = text(name, 60)
    if (!display) throw new Error('角色需要有名字')
    const body = text(persona, 4000)
    if (!body) throw new Error('角色需要有核心人格（persona）')
    const index = readIndex()
    const base = slugifyCharacterName(display) || `char-${Date.now().toString(36)}`
    let id = base
    for (let n = 2; index.characters.some((row) => row.id === id); n += 1) id = `${base}-${n}`
    const now = Date.now()
    const row = { id, name: display, persona: body, tone: text(tone, 400), createdAt: now, updatedAt: now }
    index.characters.push(row)
    writeIndex(index)
    log(`角色已创建：${id}（${display}）`)
    return summarize(row)
  }

  function update(id, patch = {}) {
    const want = String(id || '').trim()
    const index = readIndex()
    const row = index.characters.find((item) => item.id === want)
    if (!row) throw new Error('没有这个角色')
    if (patch.name !== undefined) {
      const next = text(patch.name, 60)
      if (!next) throw new Error('角色名字不能为空')
      row.name = next
    }
    if (patch.persona !== undefined) {
      const next = text(patch.persona, 4000)
      if (!next) throw new Error('核心人格不能为空')
      row.persona = next
    }
    if (patch.tone !== undefined) row.tone = text(patch.tone, 400)
    row.updatedAt = Date.now()
    writeIndex(index)
    log(`角色已更新：${row.id}`)
    return summarize(row)
  }

  /** 删角色 = 从列表里摘掉，记忆目录挪进 `_deleted`，不直接删人写过的字。 */
  function remove(id) {
    const want = String(id || '').trim()
    const index = readIndex()
    const at = index.characters.findIndex((item) => item.id === want)
    if (at < 0) throw new Error('没有这个角色')
    index.characters.splice(at, 1)
    writeIndex(index)
    for (const account of safeReaddir(memoryRoot)) {
      const dir = join(memoryRoot, account, want)
      if (!existsSync(dir)) continue
      const box = join(root, '_deleted')
      mkdirSync(box, { recursive: true, mode: 0o700 })
      const target = join(box, `${account}-${want}-${Date.now().toString(36)}`)
      try {
        renameSync(dir, target)
      } catch (error) {
        log(`角色 ${want} 的记忆目录挪不走：${error.message}`)
      }
    }
    log(`角色已删除：${want}（记忆移进 _deleted）`)
    return { id: want }
  }

  function safeReaddir(dir) {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  }

  /** 校验并拼出某个记忆范围的位置。任何一段不合法都返回 null（挡目录穿越）。 */
  function scopeOf({ account, characterId, cid }) {
    const acc = String(account || '')
    const ch = String(characterId || '')
    const conv = String(cid || '')
    if (!ACCOUNT_RE.test(acc) || !CHARACTER_ID_RE.test(ch) || !SCOPE_CID_RE.test(conv)) return null
    const dir = join(memoryRoot, acc, ch)
    return {
      dir,
      card: join(dir, `${conv}.card.json`),
      archive: join(dir, `${conv}.jsonl`),
      conv,
      account: acc,
      characterId: ch,
    }
  }

  function emptyCard(scope) {
    return {
      version: 2,
      account: scope.account,
      character: scope.characterId,
      cid: scope.conv,
      entries: [],
      seen: [],
      archivePending: [],
      updatedAt: 0,
    }
  }

  /**
   * 读卡 + 升级旧格式。
   *
   * v1 的条目没有 `kind` / `importance`：以前每一轮往来都会进卡，所以只能当
   * 「用户可能在意」的旧记忆整体保留（kind=legacy），不能升级时悄悄丢掉。
   * 想按新规则重筛一遍，用 `refilter()`（设置页有按钮）。
   */
  function readCard(scope) {
    const raw = readJson(scope.card, null)
    if (!raw || typeof raw !== 'object') return emptyCard(scope)
    const entries = (Array.isArray(raw.entries) ? raw.entries : [])
      .filter((row) => row && (row.inbound || row.outbound || row.note))
      .map((row) => {
        const note = text(row.note)
        const inbound = text(row.inbound)
        const outbound = text(row.outbound)
        const kind = typeof row.kind === 'string' && row.kind
          ? row.kind
          : (note ? 'manual' : 'legacy')
        // 旧卡没有 topic：从正文里补一个，否则「更正」找不到要替换的那条。
        const derived = !row.modelSelected && !row.topic && inbound ? classifyExchange(inbound) : null
        return {
          id: String(row.id || `m-${hashText(`${row.at}\u0000${inbound}\u0000${note}`)}`),
          at: Number(row.at) || 0,
          msgIds: Array.isArray(row.msgIds) ? row.msgIds.map(String).slice(0, 20) : [],
          inbound,
          outbound,
          note,
          kind,
          importance: Number(row.importance) > 0
            ? Math.min(100, Number(row.importance))
            : (kind === 'manual' ? 100 : kind === 'legacy' ? 60 : 0),
          pinned: row.pinned === true,
          modelSelected: row.modelSelected === true,
          correction: row.correction === true,
          topic: String(row.topic || (derived?.kind === 'preference' ? derived.topic : '') || ''),
        }
      })
    return {
      version: 2,
      account: scope.account,
      character: scope.characterId,
      cid: scope.conv,
      entries,
      seen: (Array.isArray(raw.seen) ? raw.seen : []).map(String).slice(-SEEN_MAX),
      archivePending: (Array.isArray(raw.archivePending) ? raw.archivePending : []).slice(-50),
      updatedAt: Number(raw.updatedAt) || 0,
    }
  }

  /** 一条记忆能不能占用注入名额：手工/置顶永久保留，其余按重要度排。 */
  function isProtected(entry) {
    return entry.pinned === true || entry.kind === 'manual'
  }

  /**
   * 收卡：先保住手工/置顶，再按重要度+新旧补满名额。
   *
   * 这一步是「闲聊挤不掉重要记忆」的最后一道保险：即使分类漏了、
   * 或者某一轮连续来了一堆事件，明确要求记住的事项也不会被普通条目顶掉。
   */
  function compact(card) {
    const protectedRows = card.entries.filter(isProtected)
    const normal = card.entries
      .filter((entry) => !isProtected(entry))
      .sort((a, b) => (b.importance - a.importance) || (b.at - a.at))
      .slice(0, CARD_MAX_ENTRIES)
    card.entries = [...protectedRows, ...normal].sort((a, b) => a.at - b.at)
    return card
  }

  function writeCard(scope, card) {
    compact(card)
    card.seen = card.seen.slice(-SEEN_MAX)
    card.updatedAt = Date.now()
    writeJsonAtomic(scope.card, card)
  }

  /** 档案每行的稳定键：重试 append 时靠它认出「这行已经写过了」。 */
  function archiveKey(row) {
    const ids = Array.isArray(row.msgIds) ? row.msgIds.map(String).filter(Boolean) : []
    if (ids.length) return `m:${ids.join('+')}`
    if (row.event) return `e:${row.event}:${row.at}`
    return `h:${createHash('sha256').update(`${row.at}\u0000${row.note || row.inbound || ''}`).digest('hex').slice(0, 16)}`
  }

  /** 只读档案尾巴，凑出最近这段时间里已经落盘的行键。 */
  function recentArchiveKeys(scope) {
    const keys = new Set()
    try {
      const { size } = statSync(scope.archive)
      const want = Math.min(size, 64 * 1024)
      const fd = openSync(scope.archive, 'r')
      try {
        const buf = Buffer.alloc(want)
        readSync(fd, buf, 0, want, Math.max(0, size - want))
        for (const line of buf.toString('utf8').split('\n')) {
          if (!line.trim()) continue
          try { keys.add(archiveKey(JSON.parse(line))) } catch { /* 半行（并发写）忽略 */ }
        }
      } finally {
        closeSync(fd)
      }
    } catch {
      // 档案还不存在 / 读不动：当成空，最多多试一次 append
    }
    return keys
  }

  /**
   * 把还没进档案的记录补 append 进去。
   *
   * 顺序很重要：先写卡（卡是去重和注入的唯一真相），再补档案。
   * 档案没写成时记录留在 `archivePending` 里，下次写入时一起重试 ——
   * 这样「卡成功了、档案失败了」不会吞掉历史，也不会因为重试产生两份。
   */
  function flushArchive(scope, card) {
    if (!card.archivePending.length) return true
    try {
      mkdirSync(scope.dir, { recursive: true, mode: 0o700 })
      // 先看尾巴里已经有什么：卡写成功但补写失败时，下一次会把同一批再送一遍。
      const done = recentArchiveKeys(scope)
      const fresh = card.archivePending.filter((row) => !done.has(archiveKey(row)))
      if (!fresh.length) {
        card.archivePending = []
        return true
      }
      const lines = fresh.map((row) => JSON.stringify(row)).join('\n')
      appendFileSync(scope.archive, `${lines}\n`, { mode: 0o600 })
      card.archivePending = []
      return true
    } catch (error) {
      log(`记忆档案写入失败（${scope.conv}）：${error.message}（保留待补）`)
      return false
    }
  }

  /** 读一个范围的卡 + 档案尾巴。给设置页「查看」用。 */
  function memory(scopeArgs, { archiveTail = 20 } = {}) {
    const scope = scopeOf(scopeArgs)
    if (!scope) throw new Error('记忆范围不合法（账号 / 角色 / 会话 id）')
    const card = readCard(scope)
    let archive = []
    if (archiveTail > 0) {
      try {
        const lines = readFileSync(scope.archive, 'utf8').split('\n').filter(Boolean)
        archive = lines.slice(-archiveTail).flatMap((line) => {
          try { return [JSON.parse(line)] } catch { return [] }
        })
      } catch {
        archive = []
      }
    }
    return {
      cid: scope.conv,
      character: scope.characterId,
      account: scope.account,
      path: scope.card,
      entries: card.entries,
      stats: {
        injected: card.entries.length,
        pinned: card.entries.filter((row) => row.pinned).length,
        manual: card.entries.filter((row) => row.kind === 'manual').length,
        legacy: card.entries.filter((row) => row.kind === 'legacy').length,
        // 档案里有、但按规则不进注入卡的条数（闲聊 / 他人偏好 / 提问）
        skipped: archive.filter((row) => row && row.kept === false).length,
      },
      seenCount: card.seen.length,
      archivePending: card.archivePending.length,
      updatedAt: card.updatedAt,
      archive,
    }
  }

  /**
   * 渲染可注入的记忆块。
   *
   * 装填顺序：手工 / 置顶 → 重要度高 → 新。字数用完就停；
   * 输出仍按时间顺序，读起来像「她记得的事」而不是一份排序表。
   * 返回空串表示「没有记忆」—— 调用方不要把空标题塞进提示词。
   */
  function renderMemory(scopeArgs, { maxChars = 1200 } = {}) {
    const scope = scopeOf(scopeArgs)
    if (!scope) return ''
    const card = readCard(scope)
    if (!card.entries.length) return ''
    const budget = Math.max(200, Number(maxChars) || 1200)
    const ordered = [...card.entries].sort((a, b) => {
      const rank = (row) => (row.pinned ? 3 : row.kind === 'manual' ? 2 : row.importance >= 85 ? 1 : 0)
      return (rank(b) - rank(a)) || (b.importance - a.importance) || (b.at - a.at)
    })
    const picked = []
    let used = 0
    for (const row of ordered) {
      const tag = KIND_LABEL[row.kind] || ''
      const when = row.at ? new Date(row.at).toISOString().slice(5, 10) : ''
      const body = row.note
        ? `${when} 记下：${row.note}`.trim()
        : [row.inbound ? `对方：${row.inbound}` : '', row.outbound ? `你：${row.outbound}` : '']
          .filter(Boolean).join(' → ')
      if (!body) continue
      const line = `- (${row.id}) ${tag ? `[${tag}] ` : ''}${body}`
      if (used + line.length > budget) continue
      picked.push({ at: row.at, line })
      used += line.length
    }
    if (!picked.length) return ''
    picked.sort((a, b) => a.at - b.at)
    const header = '【这段会话的回忆】下面是值得你记住的事（按重要度和新近程度挑的），只用于本会话；'
      + '不要把它们说成别处发生的事。闲聊没有记在这里，也不要假装记得。'
    return `${header}\n${picked.map((row) => row.line).join('\n')}`
  }

  /**
   * 记一次往来。以**出站确认**为记账依据：调用方只在服务端 ACK 之后调这里。
   *
   * 去重按 Loom 消息 id：断线重放、发送重试、崩溃后恢复都会再走到这里一次，
   * 但同一批消息只产生一条记录。写盘失败只记日志 —— 回复已经发出去了，
   * 这里再抛错只会让上层把它当成「没回」。
   * @returns {{ok:boolean, kept:boolean, kind:string, importance:number, injected:number}}
   */
  function recordTurn({ account, characterId, cid, msgIds = [], inbound = '', outbound = '', at = Date.now(), memory }) {
    const scope = scopeOf({ account, characterId, cid })
    const out = { ok: false, kept: false, kind: 'chat', importance: 0, injected: 0 }
    if (!scope) return out
    const ids = msgIds.map(String).filter(Boolean)
    // 没有 Loom 消息 id（操作者用 loom_ask 直接起的一轮）时，用内容算一个兜底键：
    // 崩溃后重发同一轮会带着同样的入站/出站正文，靠它照样只记一条。
    if (!ids.length) {
      ids.push(`auto:${createHash('sha256').update(`${inbound}\u0000${outbound}`).digest('hex').slice(0, 16)}`)
    }
    let card
    try {
      card = readCard(scope)
    } catch (error) {
      log(`记忆卡读取失败（${scope.conv}）：${error.message}`)
      return out
    }
    if (ids.length && ids.some((id) => card.seen.includes(id))) {
      log(`这条消息已经记过（${scope.characterId}/${scope.conv}｜${ids.join(',')}），跳过重复记账`)
      return out
    }
    const when = Number(at) || Date.now()
    const safeInbound = text(redactForMemory(inbound))
    const safeOutbound = text(redactForMemory(outbound))
    const modelImportance = { explicit: 92, preference: 78, promise: 68, event: 58 }
    const summary = typeof memory?.summary === 'string' ? text(redactForMemory(memory.summary), 300) : ''
    const kept = Boolean(summary && Object.hasOwn(modelImportance, memory.kind))
    const kind = kept ? memory.kind : 'chat'
    const importance = kept ? modelImportance[kind] : 0
    const archived = {
      at: when,
      msgIds: ids,
      inbound: safeInbound,
      outbound: safeOutbound,
      kind,
      importance,
      kept,
      account: scope.account,
      character: scope.characterId,
      cid: scope.conv,
    }
    card.archivePending.push(archived)

    if (kept) {
      // 更正可能同时指向多条同义记忆（「我喜欢喝乌龙茶」「我最喜欢乌龙茶了」）。
      // 模型把它们的编号一起传进来；这里全部摘掉、只留一条最新的，避免旧说法继续被注入。
      const replaceIds = (Array.isArray(memory.replaces) ? memory.replaces
        : (typeof memory.replaces === 'string' ? [memory.replaces] : []))
        .filter((id) => typeof id === 'string' && /^m-[a-f0-9]{1,64}$/.test(id))
      const replaced = card.entries.filter((row) => replaceIds.includes(row.id) && row.kind !== 'manual')
      const previous = replaced[0] || null
      const same = card.entries.find((row) => row.inbound === summary && !row.note)
      const target = previous || same
      const entry = {
        id: target?.id || `m-${hashText(`${when}\u0000${ids.join(',')}\u0000${summary}`)}`,
        at: when,
        msgIds: ids,
        inbound: summary,
        outbound: '',
        note: '',
        kind,
        importance,
        pinned: target?.pinned === true,
        modelSelected: true,
      }
      if (replaced.length > 1) {
        // 同义条目一起下架，用第一条的编号承载新内容（编号保持稳定，便于后续再次更正）。
        card.entries = card.entries.filter((row) => row === previous || !replaceIds.includes(row.id))
        log(`同义记忆合并 ${scope.characterId}/${scope.conv}：${replaced.length} 条 → 1 条`)
      }
      if (target) Object.assign(target, entry, { topic: '', correction: false })
      else card.entries.push(entry)
      archived.summary = summary
    }
    card.seen.push(...ids)
    try {
      writeCard(scope, card)
    } catch (error) {
      log(`记忆卡写入失败（${scope.characterId}/${scope.conv}）：${error.message}（本轮回复照常）`)
      return out
    }
    flushArchive(scope, card)
    try {
      writeCard(scope, card)
    } catch { /* 档案补写的状态没落下去也没关系，下次再试 */ }
    if (kept) {
      log(`记忆已记账 ${scope.characterId}/${scope.conv}（${ids.join(',') || '无 msgId'}，类型 ${kind}，`
        + `重要度 ${importance}，注入 ${card.entries.length} 条）`)
    } else {
      log(`闲聊未进注入卡 ${scope.characterId}/${scope.conv}（${ids.join(',') || '无 msgId'}，只写了档案）`)
    }
    return { ok: true, kept, kind, importance, injected: card.entries.length }
  }

  /** 手动记一条：设置页的「编辑」入口，不参与 msgId 去重。 */
  function addNote(scopeArgs, note) {
    const scope = scopeOf(scopeArgs)
    if (!scope) throw new Error('记忆范围不合法')
    const body = text(redactForMemory(note))
    if (!body) throw new Error('备忘内容为空')
    const card = readCard(scope)
    const at = Date.now()
    card.entries.push({
      // 手工条目永远进注入卡，也永远不被容量淘汰（isProtected）。
      id: `m-${hashText(`note\u0000${at}\u0000${body}`)}`,
      at,
      msgIds: [],
      inbound: '',
      outbound: '',
      note: body,
      kind: 'manual',
      importance: 100,
      pinned: false,
      correction: false,
      topic: '',
    })
    card.archivePending.push({ at, msgIds: [], note: body, account: scope.account, character: scope.characterId, cid: scope.conv })
    writeCard(scope, card)
    flushArchive(scope, card)
    try { writeCard(scope, card) } catch { /* 见 recordTurn */ }
    return memory(scopeArgs, { archiveTail: 5 })
  }

  /** 用一组文本整体替换注入卡（编辑入口）。档案不动。 */
  function setEntries(scopeArgs, entries) {
    const scope = scopeOf(scopeArgs)
    if (!scope) throw new Error('记忆范围不合法')
    const rows = (Array.isArray(entries) ? entries : []).slice(0, CARD_MAX_ENTRIES).map((line) => ({
      id: `m-${hashText(`edit\u0000${Date.now()}\u0000${String(line)}`)}`,
      at: Date.now(),
      msgIds: [],
      inbound: '',
      outbound: '',
      note: text(redactForMemory(line)),
      kind: 'manual',
      importance: 100,
      pinned: false,
      correction: false,
      topic: '',
    })).filter((row) => row.note)
    const card = readCard(scope)
    card.entries = rows
    writeCard(scope, card)
    log(`记忆卡已编辑（${scope.characterId}/${scope.conv}，${rows.length} 条）`)
    return memory(scopeArgs, { archiveTail: 0 })
  }

  /**
   * 清空。
   * `purge` 才是连档案一起删 —— 默认只清注入卡，历史流水留着可查。
   */
  function clear(scopeArgs, { purge = false } = {}) {
    const scope = scopeOf(scopeArgs)
    if (!scope) throw new Error('记忆范围不合法')
    const card = emptyCard(scope)
    writeCard(scope, card)
    if (purge) {
      try {
        if (existsSync(scope.archive)) rmSync(scope.archive, { force: true })
      } catch (error) {
        log(`记忆档案删除失败（${scope.conv}）：${error.message}`)
      }
    } else {
      try {
        mkdirSync(scope.dir, { recursive: true, mode: 0o700 })
        appendFileSync(scope.archive, `${JSON.stringify({ at: Date.now(), event: 'clear' })}\n`, { mode: 0o600 })
      } catch { /* 档案写不动不影响卡已清空 */ }
    }
    log(`记忆已清除（${scope.characterId}/${scope.conv}${purge ? '，含档案' : ''}）`)
    return { cid: scope.conv, character: scope.characterId, purged: purge }
  }

  /** 某个账号下有哪些范围有记忆（设置页列表用）。 */
  function listScopes(account) {
    const acc = String(account || '')
    if (!ACCOUNT_RE.test(acc)) return []
    const out = []
    for (const characterId of safeReaddir(join(memoryRoot, acc))) {
      if (!CHARACTER_ID_RE.test(characterId)) continue
      const dir = join(memoryRoot, acc, characterId)
      let files = []
      try { files = readdirSync(dir) } catch { continue }
      for (const name of files) {
        const match = /^(.+)\.card\.json$/.exec(name)
        if (!match || !SCOPE_CID_RE.test(match[1])) continue
        let updatedAt = 0
        try { updatedAt = statSync(join(dir, name)).mtimeMs } catch { /* 读不到就留 0 */ }
        out.push({ account: acc, character: characterId, cid: match[1], updatedAt })
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 置顶 / 取消置顶：置顶条目永远进注入卡，也不参与容量淘汰。 */
  function pin(scopeArgs, id, pinned = true) {
    const scope = scopeOf(scopeArgs)
    if (!scope) throw new Error('记忆范围不合法')
    const card = readCard(scope)
    const row = card.entries.find((entry) => entry.id === String(id))
    if (!row) throw new Error('没有这条记忆（可能已经被清掉或更正）')
    row.pinned = pinned === true
    writeCard(scope, card)
    log(`记忆${row.pinned ? '置顶' : '取消置顶'}（${scope.characterId}/${scope.conv}）`)
    return memory(scopeArgs, { archiveTail: 0 })
  }

  /**
   * 按新规则重新筛选旧卡。
   *
   * 升级上来的 v1 条目一律先当 legacy 保留；跑一次这个动作，会把
   * 明显是闲聊/问候的条目从注入卡上摘掉（档案不动），手工与置顶条目不被碰。
   * @returns 删除条数与筛选后的视图
   */
  function refilter(scopeArgs) {
    const scope = scopeOf(scopeArgs)
    if (!scope) throw new Error('记忆范围不合法')
    const card = readCard(scope)
    const before = card.entries.length
    let removed = 0
    card.entries = card.entries.filter((row) => {
      if (isProtected(row) || row.modelSelected) return true
      const cls = classifyExchange(row.inbound)
      if (!cls.kept) { removed += 1; return false }
      row.kind = cls.kind
      row.importance = Math.max(row.importance || 0, cls.importance)
      row.topic = cls.topic || row.topic
      return true
    })
    writeCard(scope, card)
    try {
      mkdirSync(scope.dir, { recursive: true, mode: 0o700 })
      appendFileSync(scope.archive, `${JSON.stringify({ at: Date.now(), event: 'refilter', removed })}\n`, { mode: 0o600 })
    } catch { /* 档案写不动不影响卡 */ }
    log(`记忆卡已按新规则重筛（${scope.characterId}/${scope.conv}）：${before} → ${card.entries.length} 条`)
    return { ...memory(scopeArgs, { archiveTail: 5 }), removed, before }
  }

  return {
    root,
    list,
    get,
    create,
    update,
    remove,
    memory,
    renderMemory,
    recordTurn,
    addNote,
    setEntries,
    pin,
    refilter,
    clear,
    listScopes,
  }
}
