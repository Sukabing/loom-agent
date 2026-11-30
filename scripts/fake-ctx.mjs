#!/usr/bin/env node
/**
 * 不启动 dsh，直接用假 ctx 跑插件的工具 —— 走的是和生产完全相同的代码路径
 * （apply() + ctx.tools.register + execute()），只是宿主换成了这个二十行的壳。
 *
 * 用法：
 *   node scripts/fake-ctx.mjs bridge list
 *   node scripts/fake-ctx.mjs bridge list --json
 *   node scripts/fake-ctx.mjs bridge call loom_im_capabilities '{}'
 *   node scripts/fake-ctx.mjs bridge call loom_im_send '{"to":"a001","text":"hello"}'
 *
 * 默认把 LOOM_SERVER_URL 顶到一个关着的端口，避免「只想看工具清单，结果登录了生产」。
 * 真要连服务端就加 --live。
 *
 * 只支持 loom-bridge。loom-agent 的 apply() 会起常驻 WS 循环和会话泳道，
 * 假 ctx 给不出 agents / settings 这些真服务 —— 那个包只能靠 smoke.sh 验。
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const argv = process.argv.slice(2)
const live = argv.includes('--live')
const wantJson = argv.includes('--json')
const args = argv.filter((a) => !a.startsWith('--'))

const pkg = args[0] || 'bridge'
const cmd = args[1] || 'list'
const rest = args.slice(2)

if (pkg !== 'bridge') {
  console.error(`只支持 bridge（收到 ${pkg}）。loom-agent 请用 packages/loom-agent/smoke.sh`)
  process.exit(2)
}

if (!live) {
  process.env.LOOM_SERVER_URL ||= 'http://127.0.0.1:9'
  process.env.LOOM_ACCESS_KEY ||= ''
}

const entry = resolve(import.meta.dirname, '..', 'packages', 'loom-bridge', 'index.js')
const mod = await import(pathToFileURL(entry).href)

const tools = new Map()
const disposers = []
const ctx = {
  tools: {
    register(def) {
      tools.set(def.name, def)
    },
  },
  effect(fn) {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
  },
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  get: () => undefined,
  on: () => {},
  settings: { register: () => ({ get: () => ({}), watch: () => {} }) },
}

await mod.apply(ctx, {})

function shutdown() {
  for (const d of disposers) {
    try {
      d()
    } catch {
      /* 卸载失败不影响退出 */
    }
  }
}

if (cmd === 'list') {
  const rows = [...tools.values()].map((t) => ({
    name: t.name,
    description: (t.description || '').split('\n')[0],
    params: t.parameters?.properties ? Object.keys(t.parameters.properties) : [],
  }))
  if (wantJson) {
    console.log(JSON.stringify(rows, null, 2))
  } else {
    console.log(`${rows.length} 个工具（${live ? '真实服务端' : '离线模式，LOOM_SERVER_URL=' + process.env.LOOM_SERVER_URL}）\n`)
    for (const r of rows) {
      console.log(`  ${r.name}${r.params.length ? '  (' + r.params.join(', ') + ')' : ''}`)
      console.log(`    ${r.description.slice(0, 110)}`)
    }
  }
  shutdown()
  process.exit(0)
}

if (cmd === 'call') {
  const name = rest[0]
  const tool = tools.get(name)
  if (!tool) {
    console.error(`没有这个工具：${name}\n有：${[...tools.keys()].join(', ')}`)
    process.exit(2)
  }
  let input = {}
  if (rest[1]) {
    try {
      input = JSON.parse(rest[1])
    } catch (e) {
      console.error(`第二个参数不是合法 JSON：${e.message}`)
      process.exit(2)
    }
  }
  try {
    const out = await tool.execute(input)
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2))
    shutdown()
    process.exit(0)
  } catch (e) {
    console.error(`执行失败：${e?.message || e}`)
    shutdown()
    process.exit(1)
  }
}

console.error(`未知命令：${cmd}（list | call）`)
shutdown()
process.exit(2)
