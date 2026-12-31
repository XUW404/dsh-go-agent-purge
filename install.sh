#!/bin/sh
# agent-purge for dsh-go —— 手机本机引擎里的一键安装。
#
# 用法（在 dsh-go App 的「终端」里，也就是本机 Linux 环境）：
#   sh install.sh
#
# 做三件事：
#   1. 把插件目录放到 /root/.dsh/dsh-go/plugins/agent-purge（重置引擎时默认保留）
#   2. dsh plugin --profile web add 它
#   3. 建好 ~/.agent-purge 与默认 state.json（人设目录由插件首次运行建在手机存储）
#
# 目录已经在目标位置时不会重复拷贝（只更新代码，人设文件不动）。

set -e

SRC=$(cd "$(dirname "$0")" && pwd)
NAME=agent-purge
DST_DIR=/root/.dsh/dsh-go/plugins
DST="$DST_DIR/$NAME"

echo "插件源目录: $SRC"
echo "安装目标:   $DST"

mkdir -p "$DST_DIR"

if [ "$SRC" != "$DST" ]; then
  mkdir -p "$DST"
  # 代码、清单、README、协议每次覆盖；人设不进插件包
  for f in package.json cordis.patch.yml README.md install.sh LICENSE NOTICE.md; do
    if [ -f "$SRC/$f" ]; then cp "$SRC/$f" "$DST/$f"; fi
  done
  rm -rf "$DST/lib"
  cp -r "$SRC/lib" "$DST/lib"
  rm -rf "$DST/templates"
  mkdir -p "$DST/templates"
  for f in "$SRC"/templates/*.md; do
    if [ ! -f "$f" ]; then continue; fi
    cp "$f" "$DST/templates/$(basename "$f")"
  done
  echo "文件已就位"
else
  echo "已经在目标目录，跳过拷贝"
fi

# 数据目录：插件首次运行也会自举；人设目录在手机存储
# /sdcard/Download/DSH-Go/人设/，插件会把缺失的人设补进来。
mkdir -p /root/.agent-purge
if [ ! -f "/sdcard/Download/DSH-Go/人设/active.md" ] && [ -f "$DST/templates/neutral.md" ]; then
  mkdir -p "/sdcard/Download/DSH-Go/人设"
  cp "$DST/templates/neutral.md" "/sdcard/Download/DSH-Go/人设/active.md"
fi
if [ ! -f /root/.agent-purge/state.json ]; then
  cat > /root/.agent-purge/state.json <<'JSON'
{
  "v": 1,
  "persona": "active",
  "default": { "harness": "dsh", "mode": "replace" },
  "armed": { "dsh": ["install"] },
  "overrides": { "dsh": { "mode": "replace" } },
  "dshRuntime": { "web": { "enabled": true } },
  "disabledHarnesses": [],
  "dshProfiles": null,
  "settings": { "language": "auto", "theme": "auto" }
}
JSON
  echo "已写入默认 state.json"
fi

echo
echo "==> dsh plugin --profile web add $DST"
dsh plugin --profile web add "$DST"

echo
echo "装好了。"
echo "  · 状态条应出现在输入框上方（显示 人设 · 模式），点它开面板"
echo "  · 会话里可用 /purge on | off | status | mode strict|replace|append | persona <id> | list | pull [源]"
echo "  · 人设文件：/sdcard/Download/DSH-Go/人设/*.md，和插件包分离；/purge pull 从 ZiChuanLan/some-magic 拉取"
echo "  · 改了 lib/ 里的代码要重启引擎（App 的「引擎」页）"
