/**
 * 主动搭话目标解析的单元回归。
 *
 * 只测纯函数 pickProactiveBinding：显式会话绑定不能被同工作区的其他会话
 * 借用；只有自动绑定才允许按工作区回退。
 */
import { pickProactiveBinding } from '../index.js'

let fails = 0
const check = (name, got, want) => {
  if (got === want) {
    console.log(`  ✓ ${name}`)
  } else {
    fails += 1
    console.log(`  ✗ ${name}  —— got=${JSON.stringify(got)} want=${JSON.stringify(want)}`)
  }
}

const WS = '/home/example'
const bindings = {
  // 显式绑定：会话 B
  c2c_1_2: { workspace: WS, sessionId: 'session-B', autoSession: false },
  // 自动绑定：另一个联系人
  c2c_1_3: { workspace: WS, sessionId: '', autoSession: true },
  // 群聊绑定不该被选中
  grp_7: { workspace: WS, sessionId: '', autoSession: true },
}

console.log('场景 1：无绑定的会话 A 不能借用 B 的显式绑定')
const explicitOnly = { c2c_1_2: { workspace: WS, sessionId: 'session-B', autoSession: false } }
check('session-A 查不出目标', pickProactiveBinding(explicitOnly, { sessionId: 'session-A', cwd: WS }), '')

console.log('场景 2：显式绑定的会话 B 自己可以用')
check('session-B 命中 c2c_1_2', pickProactiveBinding(bindings, { sessionId: 'session-B', cwd: WS }), 'c2c_1_2')

console.log('场景 3：自动绑定仍可按工作区回退')
const autoOnly = { c2c_1_3: { workspace: WS, sessionId: '', autoSession: true } }
check('同工作区的自动绑定可用', pickProactiveBinding(autoOnly, { sessionId: 'session-A', cwd: WS }), 'c2c_1_3')

console.log('场景 4：多条自动绑定 / 群聊 / 空绑定都算不唯一')
const ambiguous = {
  c2c_1_3: { workspace: WS, autoSession: true },
  c2c_1_4: { workspace: WS, autoSession: true },
}
check('两条自动绑定 → 跳过', pickProactiveBinding(ambiguous, { sessionId: 'session-A', cwd: WS }), '')
check('只有群聊绑定 → 跳过', pickProactiveBinding({ grp_7: { workspace: WS, autoSession: true } }, { sessionId: 'session-A', cwd: WS }), '')
check('空绑定表 → 跳过', pickProactiveBinding({}, { sessionId: 'session-A', cwd: WS }), '')

console.log('场景 5：显式绑定优先于同工作区自动绑定')
const mixed = {
  c2c_1_2: { workspace: WS, sessionId: 'session-B', autoSession: false },
  c2c_1_3: { workspace: WS, sessionId: '', autoSession: true },
}
check('session-B 选中显式绑定', pickProactiveBinding(mixed, { sessionId: 'session-B', cwd: WS }), 'c2c_1_2')
check('session-A 仍只能回退到自动绑定', pickProactiveBinding(mixed, { sessionId: 'session-A', cwd: WS }), 'c2c_1_3')

console.log(fails === 0 ? '\n全部通过' : `\n失败 ${fails} 项`)
process.exit(fails === 0 ? 0 : 1)
