#!/bin/sh
# 交叉编译 msgbox-hub.exe（Windows x64，无控制台窗口）。需要 Go 1.22+ 和 git。
# 把当前提交的仓库文件（git archive，不含未提交的改动）打成 payload.zip 嵌进 exe。
# 用法：sh tools/launcher/build.sh   → 输出到仓库根目录 msgbox-hub.exe
set -e
cd "$(dirname "$0")"
root="$(cd ../.. && pwd)"
ver="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$root/package.json" | head -1)"
sha="$(git -C "$root" rev-parse --short=10 HEAD)"
git -C "$root" archive --format=zip -o "$PWD/payload.zip" HEAD
printf '%s+%s\n' "$ver" "$sha" > payload.build
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -H windowsgui" -o "$root/msgbox-hub.exe" .
echo "msgbox-hub.exe（$ver+$sha）"
