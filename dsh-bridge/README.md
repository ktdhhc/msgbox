# dsh-msgbox 0.2.1

把 DeepSeek Harness（dsh）桌面端的会话接进本机 msgbox hub（按 0.4.0 的接口写，0.3.x hub 也能连）。
插件跑在 dsh 桌面端进程里，读 `%USERPROFILE%\.msgbox\hub.json` 主动连 hub，宿主名 `dsh`，会话地址 `dsh:<sessionId>`。
日志在 `%USERPROFILE%\.msgbox\logs\dsh-bridge.log`（只记动作、错误码和耗时，超过 1 MB 轮转）。

命名：dsh 插件包按官方文档和社区惯例用 `dsh-` 前缀，包名、Cordis 插件名都是 `dsh-msgbox`。
hub 里这座桥的 id 仍叫 `dsh-bridge`，和 `zcode-bridge`、`claude-bridge` 一致。

## 安装（桌面端）

1. 先完全退出 dsh 桌面端（关窗口只会进托盘，要从托盘退出，或结束整个进程树）。
2. `dsh plugin --profile desktop add <本目录的绝对路径>`
3. 重新打开桌面端。`msgbox hosts` 里应出现在线的 `dsh-bridge 0.2.1`。

升级：本目录 `git pull` 后重启桌面端即可（link 安装，不用重新 add）。
从旧名 `msgbox-dsh-bridge` 升上来的：退出桌面端后先 `dsh plugin --profile desktop remove msgbox-dsh-bridge`，再按上面装一次。
卸载：退出桌面端后 `dsh plugin --profile desktop remove dsh-msgbox`。

## hub 能派给 dsh 的动作

`list` `projects` `models` `read`（`summary` 缺省 / `messages` / `activity` / `interactions`）`create` `send` `wait`
`mode` `rename` `interrupt`。握手按本机实际情况声明：`mode` 只声明 `permissionPresets` 里真有的档位
（build → workspace-write，guarded → auto，要装 Auto 评审插件；yolo → danger-full-access），没有的档位回 `mode-unavailable`。

注意：dsh 没有“每次变更前确认”这一档。build 在工作区内写文件不问，只有写工作区外才弹审批。

## 上报的事件

- `session.idle`：一轮停下，带 `background`（子代理 + 后台任务数）。
- `session.needs_attention`：等审批（带审批 id、工具名、理由摘要）或提问。
- `user.input`：用户在桌面端亲手输入（msgbox 送进去的、远程访问者的不算），hub 用它决定给用户的消息由哪个会话转告。
- `peer.message`：dsh 自带的 `session_send_message` 互发，hub 只记下来算进来回次数。

## 给模型的工具

每个 dsh 会话里多出 `msgbox_send` `msgbox_notify` `msgbox_ask` `msgbox_list` `msgbox_watch` `msgbox_ack` `msgbox_hosts`，
系统提示词里多一节共用沟通纪律（`discipline.md`，两行标记之间与 `docs/prompts/hub-discipline.md` 逐字一致）。
发送方一律是调用工具的会话（子代理算到它的主会话），模型不能自己填。

dsh 会话里不要用 msgbox 命令行：命令行认不出 dsh 会话。
