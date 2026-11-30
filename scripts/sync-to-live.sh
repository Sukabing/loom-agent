#!/usr/bin/env bash
# 把仓库里的源码推回「运行副本」（~/.dsh/plugins/...）。
#
# 只有 profile 还在用 `file:` 依赖时才需要这个（发布/回滚模式）。
# 做过 `./scripts/link-dev.sh` 之后不需要 —— 那是符号链接，改仓库即改运行时。
#
# 注意硬链接：pnpm 的 file: 依赖把 node_modules 里的文件和源文件硬链接在一起。
# 用 cp 覆盖会让 inode 变成新的，node_modules 里仍是旧内容。所以这里推完
# 会顺手把对应 profile 的 node_modules 目录删掉，让下次 pnpm install 重链。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

push_dir() {
  local src="$1" dst="$2"; shift 2
  [ -d "$dst" ] || mkdir -p "$dst"
  for f in "$@"; do
    [ -f "$src/$f" ] || continue
    mkdir -p "$dst/$(dirname "$f")"
    cp -p "$src/$f" "$dst/$f"
    echo "  推送：$f"
  done
  echo "→ $dst"
}

echo "=== loom-bridge"
push_dir "$ROOT/packages/loom-bridge" "$HOME/.dsh/plugins/loom-bridge" \
  index.js package.json cordis.patch.yml README.md smoke.sh

echo "=== loom-agent"
push_dir "$ROOT/packages/loom-agent" "$HOME/.dsh/profiles/web/plugins/loom-agent" \
  index.js lib/client.js package.json cordis.patch.yml README.md smoke.sh sync.sh "维护说明-设置分节.md"

echo "=== loom-runner"
push_dir "$ROOT/packages/loom-runner" "$HOME/.dsh/profiles/loom-duty/plugins/loom-runner" \
  index.js package.json

echo "=== loom-channel skill"
push_dir "$ROOT/skills/loom-channel" "$HOME/.dsh/skills/loom-channel" SKILL.md

cat <<'EOF'

推完了。如果 profile 用的是 file: 依赖（不是 link:），还需要：

  cd ~/.dsh/profiles/web && rm -rf node_modules/loom-agent node_modules/loom-bridge && pnpm install
  cd ~/.dsh/profiles/loom-duty && rm -rf node_modules/loom-runner && pnpm install

然后重启 dsh。改了 client 半（lib/client.js）还要跑一次 packages/loom-agent/sync.sh。
EOF
