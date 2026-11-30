#!/usr/bin/env bash
# 两个包各起一个隔离 dsh，验证「能不能被加载」。
#
# 为什么必须跑：node --check 只查语法，查不出「引用了不存在的标识符」。
# 那类错会让 dsh 整个起不来（plugin tree failed to load），而且只有下次重启才炸。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
rc=0

for pkg in loom-bridge loom-agent; do
  printf '\n\033[1m=== smoke: %s ===\033[0m\n' "$pkg"
  if "$ROOT/packages/$pkg/smoke.sh"; then
    :
  else
    rc=1
  fi
done

printf '\n'
if [ "$rc" -eq 0 ]; then
  printf '\033[32m全部通过\033[0m。重启 dsh 让新源码生效。\n'
else
  printf '\033[31m有包没通过\033[0m。临时目录由各包的 smoke.sh 输出。\n'
fi
exit "$rc"
