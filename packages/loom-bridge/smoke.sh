#!/bin/sh
# 起一个隔离实例，只为验证「loom-bridge 能不能被 dsh 加载」。
#
# node --check 只查语法，查不出「引用了不存在的标识符」—— 那类错会让
# dsh 整个起不来，而且是下次重启时才炸。改完插件跑一遍这个。
#
# 用法：./smoke.sh   退出码 0 = 加载成功
set -e
: "${DSH_SMOKE_FIXTURE:?Set DSH_SMOKE_FIXTURE to a disposable home containing a test-only .dsh profile}"
export HOME="$DSH_SMOKE_FIXTURE"
P="$(cd "$(dirname "$0")" && pwd)"
R="$(mktemp -d "${TMPDIR:-/tmp}/loom-bridge-smoke.XXXXXX")"
PORT=3098
# dsh 的入口。换机器/换安装位置时用 DSH_CLI=... 覆盖，不用改脚本。
# 默认先找历史上那棵树，再退回 PATH 里的 dsh（全局安装时是符号链接，readlink -f 解出来）。
if [ -z "${DSH_CLI:-}" ]; then
  for cand in "$HOME/deepseek-harness/apps/cli/lib/bin.js" "$(readlink -f "$(command -v dsh 2>/dev/null)" 2>/dev/null)"; do
    [ -n "$cand" ] && [ -f "$cand" ] && { DSH_CLI="$cand"; break; }
  done
fi
[ -f "$DSH_CLI" ] || { echo "找不到 dsh 入口：$DSH_CLI（用 DSH_CLI=... 指定）"; exit 1; }

mkdir -p "$R/profiles/web/plugins" "$R/sessions"

python3 - "$R/profiles/web/package.json" <<'PYEOF'
import json, sys
d = {
  "name": "dsh-profile-web",
  "private": True,
  "dependencies": {"loom-bridge": "link:./plugins/loom-bridge"},
  "dsh": {"profile": {"bundles": [
      "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "loom-bridge"
  ], "patchReload": "live"}},
}
json.dump(d, open(sys.argv[1], 'w'), ensure_ascii=False, indent=2)
PYEOF

mkdir -p "$R/profiles/web"
cat > "$R/profiles/web/cordis.patch.yml" <<'YML'
- id: loom-bridge
  config: {}
YML
cp -a "$P" "$R/profiles/web/plugins/loom-bridge"
mkdir -p "$R/profiles/web/node_modules"
ln -sfn "$P" "$R/profiles/web/node_modules/loom-bridge"

# 冒烟不连真服务端。注意：插件读配置用的是 homedir 下的 ~/.dsh/loom-bridge.json
# （不是 DSH_HOME），所以只写 $R/loom-bridge.json 拦不住它——真实密钥照样会被读到，
# 上一版冒烟就真的连上生产并占了一次设备位。只能靠环境变量把 baseUrl 顶掉：
# 空字符串的 LOOM_ACCESS_KEY 是 falsy，会被 file.key 覆盖，所以别指望用它。
printf '{"baseUrl":"http://127.0.0.1:9","key":""}' > "$R/loom-bridge.json"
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
  # 桥接不打印「就绪」，看它的工具注册是否出现在宿主日志里：
  # 宿主启动完会打印监听地址，那时插件已经 apply 过了
  if grep -qE "http://127.0.0.1:$PORT|Listening|listening" "$R/console.log" 2>/dev/null; then
    sleep 1; ok=1; break
  fi
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
done

kill "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true

if [ "$ok" = 1 ]; then
  echo "冒烟通过：loom-bridge 能被 dsh 加载"
  grep -E "loom-bridge" "$R/console.log" | head -3
  rm -rf "$R"
  exit 0
fi

echo "冒烟失败：dsh 加载 loom-bridge 时报错 ——"
grep -E "failed to load|Error|ReferenceError|TypeError" "$R/console.log" | head -12
echo "（现场留在 $R，看完再删）"
exit 1
