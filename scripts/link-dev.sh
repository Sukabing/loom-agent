#!/usr/bin/env bash
# 开发模式：让 DSH_HOME 里的两个 profile 直接读本仓库的源码。
# DSH_HOME 未设置时默认使用 ~/.dsh。
#
# 结果：
#   $DSH_HOME/profiles/web/package.json       loom-bridge / loom-agent → link:<仓库>
#   $DSH_HOME/profiles/loom-duty/package.json loom-runner             → link:<仓库>
#   node_modules 里对应名字变成**符号链接**，编辑器保存后运行时立刻读到新代码。
#
# 不动的：$DSH_HOME/plugins/loom-bridge、$DSH_HOME/profiles/web/plugins/loom-agent 这些旧副本。
# 它们只是不再被依赖引用，留着当回滚点（想删自己删）。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DSH_ROOT="${DSH_HOME:-$HOME/.dsh}"
PY="$(command -v python3 || true)"
[ -n "$PY" ] || { echo "需要 python3"; exit 1; }

"$PY" "$ROOT/scripts/profile-link.py" apply

install_one() {
  local dir="$1"
  [ -f "$dir/package.json" ] || { echo "跳过（无 package.json）：$dir"; return 0; }
  echo
  echo "=== pnpm install  @ $dir"
  if ! (cd "$dir" && pnpm install --prefer-offline); then
    echo "!! pnpm install 失败。可以手动跑一次，或先确认网络/registry。"
    return 1
  fi
  for name in loom-bridge loom-agent loom-runner; do
    [ -e "$dir/node_modules/$name" ] || continue
    if [ -L "$dir/node_modules/$name" ]; then
      echo "  $name → $(readlink -f "$dir/node_modules/$name")"
    else
      echo "  !! $name 不是符号链接：pnpm 仍按硬链接装了。删掉 node_modules/$name 再 install。"
    fi
  done
}

rc=0
install_one "$DSH_ROOT/profiles/web" || rc=1
install_one "$DSH_ROOT/profiles/loom-duty" || rc=1

cat <<EOF

完成。接下来：

  1. 重启 dsh（源码改动不会被 HMR 重载）：
       DSH_HOME="$DSH_ROOT" dsh --profile web
  2. 确认插件真的挂上了：
       DSH_HOME="$DSH_ROOT" dsh --profile web --dump-config | grep -A2 "id: loom-agent"
  3. 改完代码的固定动作：
       ./scripts/dev-check.sh && ./scripts/smoke-all.sh

想回到「运行副本」模式：
       DSH_HOME="$DSH_ROOT" ./scripts/unlink-dev.sh
EOF
exit "$rc"
