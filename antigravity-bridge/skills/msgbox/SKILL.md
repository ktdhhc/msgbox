---
name: msgbox
description: 通过本机 msgbox hub 给其他会话发任务、按要求回报或提问、订阅完成提醒、转告用户收件箱消息。用户提到 msgbox 或其他宿主会话、消息带 msgbox_reminder、任务要求回报时使用。
---

# msgbox

先遵循插件 rules/AGENTS.md 中的共用沟通纪律。

命令写法取收到的消息末尾的 `msgbox := …`。本会话还没收到消息时，读取 `%USERPROFILE%\.msgbox\cli.txt` 的一行 CLI 写法。下面的 `msgbox` 按该行替换。

Antigravity 给命令设置 `ANTIGRAVITY_CONVERSATION_ID`，CLI 自动把发送方标为 `antigravity:<id>`。先运行 `msgbox whoami` 核对本会话身份，用 `msgbox hosts` 查看目标宿主支持的动作。

```
msgbox whoami
msgbox hosts
msgbox list --host antigravity [--query <关键词>]
msgbox send <宿主>:<会话id> --prompt-file <UTF-8文件> [--notify-on done]
msgbox notify "<回报>" [--to <地址或名字>]
msgbox ask "<问题>" [--to 用户]
msgbox watch <会话> --on done [--once] [--for 我|用户|webhook|<会话或名字>]
msgbox unwatch <会话> [--for …|--all]
msgbox inbox
msgbox ack <id>
```

用户授意派活时用 `send`，长正文先写 UTF-8 文件。要求完成提醒时加 `--notify-on done`，或单独订阅 `watch`。

要求回报或需要对方决定时用 `notify` 或 `ask`。省略 `--to`，hub 会回给最近发来任务的一方。用户直接交代、没有来处的任务，回报会进入用户收件箱。明确要求告诉用户时用 `--to 用户`。

收到 `--kind user-notice`，在下一次回复用户时原话转告，再执行 `msgbox ack <id>`。收到完成提醒和知会消息后，按共用纪律判断是否还有下一步。

回执 `pending` 表示 hub 已排队。回执 `held` 时等待用户处理。命令失败时按错误码判断，`hub-unreachable` 表示 hub 无法连接。
