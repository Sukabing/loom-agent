#!/bin/sh
# 把插件的 client 半同步进 node_modules。
#
# 为什么需要：pnpm 的 file: 依赖是**硬链接**。用编辑器/工具重写文件会创建新 inode，
# 硬链接就断了 —— node_modules 里留的是旧内容，而 exports["./client"] 照样指过去，
# 于是 host 侧扫描时静默拿到旧 bundle（甚至找不到文件），页面上看不出任何异常。
set -e
P="$(cd "$(dirname "$0")" && pwd)"
N="$P/../../node_modules/loom-agent"
[ -d "$N" ] || { echo "node_modules/loom-agent 不存在，先 pnpm install"; exit 1; }
mkdir -p "$N/lib"
for f in client.js; do
  rm -f "$N/lib/$f"
  ln "$P/lib/$f" "$N/lib/$f"
done
for f in index.js package.json cordis.patch.yml; do
  rm -f "$N/$f"
  ln "$P/$f" "$N/$f"
done
echo "已同步 → $N"
stat -c '%i %n' "$P/lib/client.js" "$N/lib/client.js"
