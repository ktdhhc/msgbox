# msgbox-hub.exe（Windows 一键启动器）

双击启动 msgbox hub 的小程序，用来代替“开终端敲 `node bin\msgbox.mjs serve`”。

## 用法

1. 先装 [Node.js](https://nodejs.org/zh-cn/download) 24 或更新版本（安装时勾选加入 PATH）。各接入方调用 `msgbox` 命令也要用它，所以启动器不自带 Node。
2. 把 `msgbox-hub.exe` 放在 msgbox 仓库（或 Release 压缩包解压出的文件夹）的根目录，和 `bin\`、`src\` 同级。Release 里的压缩包已经放好。
3. 双击。hub 在后台启动（没有窗口），就绪后用默认浏览器打开管理页。

- hub 已经在跑时再双击：不会起第二个，只打开管理页。
- 没装 Node 或版本太旧：弹窗提示并可打开下载页。
- 启动失败（例如端口 47831 被占用）：弹窗写明原因和日志目录（`%USERPROFILE%\.msgbox\logs\`，启动器的输出在 `launcher-serve.txt`）。
- 不设开机自启。想开机就有，自己把它的快捷方式放进“启动”文件夹即可。
- 停止 hub：见 [docs/reference.md「启动与常驻」](../../docs/reference.md#启动与常驻windows)。

可选参数：`--no-ui`（不打开管理页）、`--port N`（传给 `serve` 的端口）。数据目录和 hub 一样认 `MSGBOX_DATA_DIR`。

## 构建

需要 Go 1.22+，在任何系统上都能交叉编译：

```sh
sh tools/launcher/build.sh        # 输出仓库根目录的 msgbox-hub.exe
sh tools/launcher/package.sh      # 再打成 Release 用的 zip（仓库文件 + exe）
```

exe 没有代码签名，从网上下载后首次运行 Windows SmartScreen 可能提示“未知发布者”，点“更多信息 → 仍要运行”。
