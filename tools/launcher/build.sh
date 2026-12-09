#!/bin/sh
# 交叉编译 msgbox-hub.exe（Windows x64，无控制台窗口）。需要 Go 1.22+。
# 用法：sh tools/launcher/build.sh   → 输出到仓库根目录 msgbox-hub.exe
set -e
cd "$(dirname "$0")"
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -H windowsgui" -o ../../msgbox-hub.exe .
