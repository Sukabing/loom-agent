#!/usr/bin/env bash
# 把「运行时里的最新版本」拉回仓库。
#
# 什么时候用：直接改过 ~/.dsh/... 里的文件（历史上一直是这么干的），
# 现在要把它收进仓库。拉之前先把仓库里的原文件备份到 /tmp。
#
# 已经做过 `./scripts/link-dev.sh` 的话，运行副本就是仓库本身（符号链接），
# 这些步骤会全部跳过 —— 那种情况下本来就不存在两份代码。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP="/tmp/loom-dsh-pull-$STAMP"
mkdir -p "$BACKUP"
copied=0
skipped=0

# sync_dir <运行目录> <仓库目录> [文件...]
sync_dir() {
  local src="$1" dst="$2"; shift 2
  if [ ! -d "$src" ]; then
    echo "跳过（运行副本不存在）：$src"
    return 0
  fi
  local real_src real_dst
  real_src=$(readlink -f "$src")
  real_dst=$(readlink -f "$dst")
  if [ "$real_src" = "$real_dst" ]; then
    echo "跳过（已经是同一份）：$src"
    skipped=$((skipped+1))
    return 0
  fi
  for f in "$@"; do
    [ -f "$src/$f" ] || { echo "  缺文件，跳过：$src/$f"; continue; }
    if [ -f "$dst/$f" ] && cmp -s "$src/$f" "$dst/$f"; then
      echo "  无变化：$f"
      continue
    fi
    if [ -f "$dst/$f" ]; then
      mkdir -p "$BACKUP/$(basename "$dst")"
      cp -p "$dst/$f" "$BACKUP/$(basename "$dst")/$(echo "$f" | tr '/' '_')"
    fi
    mkdir -p "$dst/$(dirname "$f")"
    cp -p "$src/$f" "$dst/$f"
    echo "  拉回：$f"
    copied=$((copied+1))
  done
}

echo "=== loom-bridge"
sync_dir "$HOME/.dsh/plugins/loom-bridge" "$ROOT/packages/loom-bridge" \
  index.js package.json cordis.patch.yml README.md smoke.sh

echo "=== loom-agent"
sync_dir "$HOME/.dsh/profiles/web/plugins/loom-agent" "$ROOT/packages/loom-agent" \
  index.js lib/client.js package.json cordis.patch.yml README.md smoke.sh sync.sh "维护说明-设置分节.md"

echo "=== loom-runner"
sync_dir "$HOME/.dsh/profiles/loom-duty/plugins/loom-runner" "$ROOT/packages/loom-runner" \
  index.js package.json

echo "=== loom-channel skill"
sync_dir "$HOME/.dsh/skills/loom-channel" "$ROOT/skills/loom-channel" SKILL.md

echo
echo "拉回 $copied 个文件，跳过 $skipped 个目录。"
[ "$copied" -gt 0 ] && echo "旧版本备份在：$BACKUP"
echo "接着跑：./scripts/dev-check.sh"
