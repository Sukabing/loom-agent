#!/usr/bin/env python3
"""把 DSH profile 的插件依赖指向本仓库（或还原）。

为什么不用手改 package.json：
  - `file:` 依赖被 pnpm 处理成**硬链接**。编辑器保存会换 inode，链接断掉，
    node_modules 里留下旧内容，而 exports 照样指过去 —— 表现为「改了没生效」，
    页面上没有任何报错（loom-agent/sync.sh 的注释里记过这个坑）。
  - `link:` 是符号链接，改仓库里的文件立刻就是运行时读到的文件。

用法：
  ./profile-link.py apply     # 指向本仓库（开发模式）
  ./profile-link.py revert    # 还原到最近一次备份
  ./profile-link.py status    # 只看现在指向哪
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
DSH_HOME = pathlib.Path(os.environ.get("DSH_HOME") or (pathlib.Path.home() / ".dsh")).expanduser()
WEB = DSH_HOME / "profiles" / "web"
DUTY = DSH_HOME / "profiles" / "loom-duty"
STAMP = time.strftime("%Y%m%d-%H%M%S")
BACKUP_TAG = ".bak-loom-dsh-"

# profile package.json → 要改的依赖、要保证出现在 bundles 里的名字
PLAN = {
    WEB / "package.json": {
        "deps": {
            "loom-bridge": f"link:{ROOT}/packages/loom-bridge",
            "loom-agent": f"link:{ROOT}/packages/loom-agent",
        },
        "bundles": ["loom-bridge", "loom-agent"],
    },
    DUTY / "package.json": {
        # loom-runner 不走 bundles：它在 cordis.patch.yml 里用 insert 挂，
        # 但 `name: loom-runner` 的解析仍然要靠这份依赖。
        "deps": {"loom-runner": f"link:{ROOT}/packages/loom-runner"},
        "bundles": [],
    },
}


def load(path: pathlib.Path) -> dict:
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def save(path: pathlib.Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    tmp.replace(path)


def apply() -> int:
    changed = 0
    for path, plan in PLAN.items():
        if not path.is_file():
            print(f"跳过（不存在）：{path}")
            continue
        data = load(path)
        deps = data.setdefault("dependencies", {})
        before = dict(deps)
        for name, spec in plan["deps"].items():
            deps[name] = spec
        if plan["bundles"]:
            profile = data.setdefault("dsh", {}).setdefault("profile", {})
            bundles = profile.setdefault("bundles", [])
            for name in plan["bundles"]:
                if name not in bundles:
                    bundles.append(name)
        if before == deps and path.with_name(path.name).is_file():
            # 依赖没变也可能 bundles 变了，仍然写一次，保证幂等
            pass
        backup = path.with_name(path.name + BACKUP_TAG + STAMP)
        if not backup.exists():
            shutil.copy2(path, backup)
        save(path, data)
        changed += 1
        print(f"已指向仓库：{path}")
        for name, spec in plan["deps"].items():
            print(f"  {name}: {spec}")
        print(f"  备份: {backup.name}")
    if changed:
        print()
        print("下一步：在两个 profile 里各跑一次 pnpm install，然后重启 dsh。")
        print(f"  cd {WEB}      && pnpm install")
        print(f"  cd {DUTY} && pnpm install")
    return 0


def revert() -> int:
    for path in PLAN:
        if not path.is_file():
            continue
        candidates = sorted(path.parent.glob(path.name + BACKUP_TAG + "*"))
        if not candidates:
            print(f"没有备份，跳过：{path}")
            continue
        latest = candidates[-1]
        shutil.copy2(latest, path)
        print(f"已还原：{path}  ←  {latest.name}")
    print()
    print("再跑一次 pnpm install 让 node_modules 也跟着回到 file: 依赖。")
    return 0


def status() -> int:
    for path in PLAN:
        if not path.is_file():
            print(f"{path}: 不存在")
            continue
        data = load(path)
        deps = data.get("dependencies", {})
        print(path)
        for name in PLAN[path]["deps"]:
            spec = deps.get(name, "(缺失)")
            kind = "→ 仓库（开发模式）" if spec.startswith("link:") else "file:/版本号（发布模式）"
            print(f"  {name}: {spec}   {kind}")
        resolved = path.parent / "node_modules"
        for name in PLAN[path]["deps"]:
            target = resolved / name
            if target.is_symlink():
                print(f"  node_modules/{name}: symlink → {target.resolve()}")
            elif target.exists():
                print(f"  node_modules/{name}: 实体目录（硬链接/复制，改源码不会自动生效）")
            else:
                print(f"  node_modules/{name}: 未安装")
    return 0


def main(argv: list[str]) -> int:
    action = argv[1] if len(argv) > 1 else "status"
    if action == "apply":
        return apply()
    if action == "revert":
        return revert()
    if action == "status":
        return status()
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
