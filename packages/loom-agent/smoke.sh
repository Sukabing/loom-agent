#!/bin/sh
# 起一个隔离实例，只为验证「插件能不能被 dsh 加载」。
#
# 为什么要这个：改完插件，`node --check` 只查语法，查不出
# 「引用了不存在的标识符」这类错 —— 而这类错会让 dsh 整个起不来
# （plugin tree failed to load），而且是在下次重启时才炸。
# 每次 sync.sh 之后跑一遍这个，比事后救火便宜得多。
#
# 用法：./smoke.sh
# 退出码 0 = 加载成功；1 = 起不来（会把错误贴出来）
set -e
: "${DSH_SMOKE_FIXTURE:?Set DSH_SMOKE_FIXTURE to a disposable home containing a test-only .dsh profile}"
export HOME="$DSH_SMOKE_FIXTURE"
P="$(cd "$(dirname "$0")" && pwd)"
R="$(mktemp -d "${TMPDIR:-/tmp}/loom-agent-smoke.XXXXXX")"
PORT=3097
# dsh 的入口。换机器/换安装位置时用 DSH_CLI=... 覆盖，不用改脚本。
# 默认先找历史上那棵树，再退回 PATH 里的 dsh（全局安装时是符号链接，readlink -f 解出来）。
if [ -z "${DSH_CLI:-}" ]; then
  for cand in "$HOME/deepseek-harness/apps/cli/lib/bin.js" "$(readlink -f "$(command -v dsh 2>/dev/null)" 2>/dev/null)"; do
    [ -n "$cand" ] && [ -f "$cand" ] && { DSH_CLI="$cand"; break; }
  done
fi
[ -f "$DSH_CLI" ] || { echo "找不到 dsh 入口：$DSH_CLI（用 DSH_CLI=... 指定）"; exit 1; }

mkdir -p "$R/profiles/web/plugins" "$R/sessions"
mkdir -p "$R/profiles/web/node_modules"
cp -a "$P" "$R/profiles/web/plugins/loom-agent"
ln -sfn "$P" "$R/profiles/web/node_modules/loom-agent"
# 用真实 profile 的 package.json：核 services（agents / settings / tools）由
# @deepseek-ai/dsh-base 提供，冒烟必须把它们带上，否则插件会一直 pending
python3 - "$R/profiles/web/package.json" <<'PYEOF'
import json, sys, os
src = os.path.expanduser('~/.dsh/profiles/web/package.json')
d = json.load(open(src))
d['dependencies'] = {k: v for k, v in d.get('dependencies', {}).items() if k in ('loom-agent',)}
d['dependencies']['loom-agent'] = 'link:./plugins/loom-agent'
# 只留核心 bundles + loom-agent；其余插件不参与冒烟
keep = {'@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'loom-agent'}
d['dsh']['profile']['bundles'] = [b for b in d['dsh']['profile']['bundles'] if b in keep]
json.dump(d, open(sys.argv[1], 'w'), ensure_ascii=False, indent=2)
PYEOF

# 用户层 patch：只留 loom-agent 的配置覆盖，MCP 等一概不挂
mkdir -p "$R/profiles/web"
cat > "$R/profiles/web/cordis.patch.yml" <<'YML'
- id: loom-agent
  config:
    enabled: false
    allow: []
YML
cp -a ~/.dsh/profiles/web/node_modules "$R/profiles/web/node_modules" 2>/dev/null || true
rm -rf "$R/profiles/web/node_modules/loom-agent"
mkdir -p "$R/profiles/web/node_modules"
ln -sfn "$P" "$R/profiles/web/node_modules/loom-agent"

printf '{"enabled":false,"allow":[]}' > "$R/loom-agent.json"

# 配置和状态均来自隔离的 DSH_HOME。环境变量把服务端固定到回环测试地址。
SMOKE_LOOM_SERVER_URL="${SMOKE_LOOM_SERVER_URL:-http://127.0.0.1:9}"

DSH_HOME="$R" LOOM_SERVER_URL="$SMOKE_LOOM_SERVER_URL" node --expose-internals \
  "$DSH_CLI" web --no-open --port "$PORT" \
  > "$R/console.log" 2>&1 &
PID=$!

ok=0
i=0
while [ $i -lt 40 ]; do
  i=$((i + 1))
  sleep 0.5
  if grep -q "failed to load" "$R/console.log" 2>/dev/null; then break; fi
  if grep -q "loom-agent.*就绪" "$R/console.log" 2>/dev/null; then ok=1; break; fi
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
done

kill "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true

if [ "$ok" = 1 ]; then
  echo "冒烟通过：插件能被 dsh 加载"
  grep -E "loom-agent.*就绪|首见|首次见到" "$R/console.log" | head -3
  rm -rf "$R"
  exit 0
fi

echo "冒烟失败：dsh 加载插件时报错 ——"
grep -E "failed to load|Error|ReferenceError|TypeError" "$R/console.log" | head -12
echo "（现场留在 $R，看完再删）"
exit 1
