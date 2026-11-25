# msgbox-dsh-bridge（初版 0.1.0）

把 DeepSeek Harness（dsh）桌面端的会话接进本机 msgbox hub。插件跑在 dsh 桌面端进程里，
读 `%USERPROFILE%\.msgbox\hub.json` 主动连 hub，宿主名 `dsh`，会话引用 `dsh:<sessionId>`。

## 安装（桌面端）

1. 先完全退出 dsh 桌面端。
2. `dsh plugin --profile desktop add <本目录的绝对路径>`
3. 重新打开桌面端。`msgbox hosts` 里应出现 `dsh-bridge`。

卸载：退出桌面端后 `dsh plugin --profile desktop remove msgbox-dsh-bridge`。

## 支持的动作

`list` `projects` `models` `read`（`--view state|messages|shapes`）`create` `send` `wait` `mode`（build / guarded / yolo）
`rename` `interrupt`。事件：`session.idle`（带后台数）、`session.needs_attention`（approval / question），
以及给 0.4.0 hub 的 `user.input`、`peer.message`。

初版只用于真机验证，设计见可行性报告。
