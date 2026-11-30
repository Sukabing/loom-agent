#!/usr/bin/env bash
# 还原 profile 的 package.json 到最近一次 apply 之前的备份。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DSH_ROOT="${DSH_HOME:-$HOME/.dsh}"
PY="$(command -v python3 || true)"
[ -n "$PY" ] || { echo "需要 python3"; exit 1; }

"$PY" "$ROOT/scripts/profile-link.py" revert

for dir in "$DSH_ROOT/profiles/web" "$DSH_ROOT/profiles/loom-duty"; do
  [ -f "$dir/package.json" ] || continue
  echo
  echo "=== pnpm install  @ $dir"
  (cd "$dir" && pnpm install --prefer-offline) || echo "!! 手动补一次 pnpm install"
done

echo
echo "已还原。重启 dsh 后，运行时读的是 profile 里原先配置的插件副本。"
