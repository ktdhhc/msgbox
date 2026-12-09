#!/bin/sh
# 打 Release 用的 zip：当前提交的仓库文件（git archive）+ msgbox-hub.exe，放在 msgbox-<版本>/ 目录下。
# 用法：sh tools/launcher/package.sh   → dist/msgbox-<版本>-windows.zip
set -e
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
sh tools/launcher/build.sh
ver="$(node -p "require('./package.json').version")"
name="msgbox-$ver"
out="$root/dist"
tmp="$(mktemp -d)"
mkdir -p "$out" "$tmp/$name"
git archive HEAD | tar -x -C "$tmp/$name"
cp msgbox-hub.exe "$tmp/$name/"
rm -f "$out/$name-windows.zip"
(cd "$tmp" && zip -qr "$out/$name-windows.zip" "$name")
rm -rf "$tmp"
echo "$out/$name-windows.zip"
