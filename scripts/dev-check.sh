#!/usr/bin/env bash
# 提交前的最小检查。全部本地、不连服务端、不起 dsh。
#
#   1. node --check 每一个会进运行时的 .js（语法）
#   2. 动态 import 一次入口，确认 name / apply 真的导出了（语法查不出的东西）
#   3. package.json 能被解析，且 dsh.id 与目录名一致
#   4. cordis.patch.yml 在（bundle 的 patch 指向它）
#   5. 没有 *.bak-* 残留、没有和运行时共享 inode 的文件
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
fail=0
warn=0

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; fail=$((fail+1)); }
note() { printf '  \033[33m!\033[0m %s\n' "$*"; warn=$((warn+1)); }

JS_FILES=$(
  find packages -type f -name '*.js' -not -path '*/node_modules/*' -not -name '*.bak-*' | sort
)

say "1/5 语法（node --check）"
for f in $JS_FILES; do
  if node --check "$f" 2>/tmp/loom-check.err; then
    ok "$f"
  else
    bad "$f"
    sed 's/^/      /' /tmp/loom-check.err | head -6
  fi
done
[ -n "$JS_FILES" ] || note "没找到任何 .js"

say "2/5 入口导出（动态 import）"
for pkg in packages/*/; do
  entry="${pkg}index.js"
  [ -f "$entry" ] || continue
  abs="$ROOT/$entry"
  out=$(node --input-type=module -e "
    const m = await import('file://$abs')
    if (typeof m.apply !== 'function') throw new Error('没有导出 apply')
    if (typeof m.name !== 'string' || !m.name) throw new Error('没有导出 name')
    console.log(m.name)
  " 2>&1)
  if [ $? -eq 0 ]; then
    ok "$entry  export name=$(echo "$out" | tail -1)"
  else
    bad "$entry  import 失败"
    echo "$out" | tail -4 | sed 's/^/      /'
  fi
done

say "3/5 package.json"
for pkg in packages/*/; do
  pj="${pkg}package.json"
  [ -f "$pj" ] || { note "$pkg 没有 package.json"; continue; }
  dir=$(basename "$pkg")
  node --input-type=module -e "
    import { readFileSync } from 'node:fs'
    const d = JSON.parse(readFileSync('$pj', 'utf8'))
    if (!d.name) throw new Error('缺 name')
    const id = d.dsh?.id
    if (id && id !== d.name) throw new Error('dsh.id=' + id + ' 与 name=' + d.name + ' 不一致')
    if (id && id !== '$dir') throw new Error('dsh.id=' + id + ' 与目录名 $dir 不一致（设置命名空间会挂不上）')
    console.log(d.name + '@' + (d.version || '0.0.0'))
  " >/tmp/loom-pj.out 2>&1 \
    && ok "$pj  $(tail -1 /tmp/loom-pj.out)" \
    || { bad "$pj"; sed 's/^/      /' /tmp/loom-pj.out | head -4; }
done

say "4/5 cordis.patch.yml"
for pkg in packages/loom-bridge packages/loom-agent; do
  [ -f "$pkg/cordis.patch.yml" ] && ok "$pkg/cordis.patch.yml" || bad "$pkg/cordis.patch.yml 缺失（bundle 的 patch 会指空）"
done
[ -f packages/loom-runner/cordis.patch.yml ] \
  && ok "packages/loom-runner/cordis.patch.yml" \
  || note "loom-runner 没有自己的 patch：它由 loom-duty profile 的 patch 层 insert，正常"

say "5/5 工作区卫生"
bak=$(find . -type f \( -name '*.bak-*' -o -name '*.bak' \) -not -path './node_modules/*' | head -5)
[ -z "$bak" ] && ok "没有 .bak 快照" || note "有历史快照残留（不该进仓库）：$(echo "$bak" | tr '\n' ' ')"

shared=0
for f in $JS_FILES; do
  links=$(stat -c '%h' "$f" 2>/dev/null || echo 1)
  [ "$links" -gt 1 ] && { note "$f 有 $links 个硬链接（与运行副本共享 inode，编辑器保存会断链）"; shared=$((shared+1)); }
done
[ "$shared" -eq 0 ] && ok "没有共享 inode 的源码文件"

printf '\n'
if [ "$fail" -eq 0 ]; then
  printf '\033[32m通过\033[0m（%d 条提醒）\n' "$warn"
  printf '下一步：./scripts/smoke-all.sh —— 真正起一个隔离 dsh 验证插件能加载。\n'
  exit 0
else
  printf '\033[31m失败 %d 项\033[0m（%d 条提醒）\n' "$fail" "$warn"
  exit 1
fi
