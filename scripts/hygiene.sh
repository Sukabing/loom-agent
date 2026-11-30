#!/usr/bin/env bash
# 仓库维护：把脚本权限补齐、给 shell 脚本做语法检查、给 python 做编译检查。
# 不需要联网，不需要 dsh 在跑。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
rc=0

echo "=== chmod +x"
for f in scripts/*.sh scripts/*.py packages/*/smoke.sh packages/loom-agent/sync.sh; do
  [ -f "$f" ] || continue
  chmod +x "$f" && echo "  +x $f"
done

echo
echo "=== 文件权限"
# 源文件是从 ~/.dsh 抄来的，权限 600；仓库里统一成 644（脚本 755）。
find . -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.json' -o -name '*.yml' -o -name '*.yaml' \
  -o -name '*.md' -o -name '*.example' -o -name '*.py' -o -name '*.sh' \) \
  -not -path './node_modules/*' -not -path './.git/*' \
  -exec chmod 755 {} + 2>/dev/null
find . -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.json' -o -name '*.yml' -o -name '*.yaml' \
  -o -name '*.md' -o -name '*.example' -o -name '*.py' \) \
  -not -path './node_modules/*' -not -path './.git/*' \
  -exec chmod 644 {} + 2>/dev/null
echo "  ✓ 脚本 755 / 其余 644"

echo
echo "=== bash -n"
for f in scripts/*.sh packages/*/smoke.sh packages/loom-agent/sync.sh; do
  [ -f "$f" ] || continue
  if bash -n "$f"; then echo "  ✓ $f"; else echo "  ✗ $f"; rc=1; fi
done

echo
echo "=== python 编译"
if command -v python3 >/dev/null; then
  if python3 -m py_compile scripts/profile-link.py; then
    echo "  ✓ scripts/profile-link.py"
  else
    rc=1
  fi
  find scripts -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true
else
  echo "  跳过（没有 python3）"
fi

echo
echo "=== 行尾 / BOM"
bad=$(find . -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.json' -o -name '*.yml' -o -name '*.sh' -o -name '*.md' \) \
  -not -path './node_modules/*' -not -path './.git/*' -exec grep -lI $'\r' {} + 2>/dev/null | head -5)
[ -z "$bad" ] && echo "  ✓ 没有 CRLF" || { echo "  ! 有 CRLF：$bad"; rc=1; }

exit "$rc"
