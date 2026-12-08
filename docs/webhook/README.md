# msgbox webhook 接入

webhook 接入是 msgbox 兜底的通用接入方式，给不能装插件、或插件不兼容的宿主用，例如能收 webhook、又能在你电脑上执行命令的聊天机器人。它在 msgbox 里的地址固定是 `webhook`，和其他各方平等，不默认担任任何角色。

它没有会话：hub 有事时通过 HTTPS webhook 叫醒它，它在你电脑上执行 `msgbox` 命令来查看和操作各宿主的会话。

本目录：

| 文件 | 内容 |
|---|---|
| [setup.md](setup.md) | 交给接入方的常驻指令、被叫醒时的例行步骤、手动搭建清单 |
| [skill.md](skill.md) | 交给接入方的 msgbox 技能原文 |
| [quickref.md](quickref.md) | 给接入方的命令速查 |

## 接入方法

前提：hub 已启动（见主 README「[启动 hub](../../README.md#1-启动-hub)」）；接入方能接收 HTTPS webhook（带 `Authorization: Bearer <密钥>`），并能在这台电脑上执行命令。

推荐用管理页的向导：运行 `msgbox ui`，进入「接入」页签，按五步做完：

1. 了解接入方要具备什么。
2. 一键复制常驻指令和 msgbox 技能，交给接入方。
3. 在接入方那边只放行 msgbox 这一条命令（页面会给出），不要设成“始终允许全部命令”。
4. 填入接入方给的 webhook 地址（必须 https）和密钥。hub 把它们写进你的用户环境变量，页面只写不读回，一分钟内生效，不用重启 hub。
5. 点“发测试推送”，页面显示对方是否收到，接入方会回一句“收到 msgbox 测试”。

不用管理页时，按 [setup.md「搭建清单」](setup.md#搭建清单一次性) 手动设置用户环境变量 `MSGBOX_WEBHOOK_URL`、`MSGBOX_WEBHOOK_KEY`，把 [skill.md](skill.md) 交给接入方，再用 `tools/webhook-test.ps1` 自测。

## 使用方法

你在接入方那边和它聊天，它替你用 `msgbox` 命令派活、查进展、转达，也把各会话留给你的消息转告给你。因为你的话而执行的命令都带 `--user-active`，hub 由此知道你此刻在跟它聊。

写操作（新建会话、发消息、切模式、打断、归档、回答审批）它会先在聊天里征得你同意；读操作直接做。

hub 会在这些时候叫醒它：

| 类型 | 什么时候 |
|---|---|
| `user.report` / `user.ask` | 有给你的消息，但 hub 找不到你最近亲手输入过的会话来转告 |
| `chain.held` | 有消息被防死循环扣下，等你放行或丢弃 |
| `agent.notify` / `agent.ask` | 它派过活的会话回报或提问 |
| `session.idle` / `session.needs_attention` | 它订阅的会话做完一轮，或在等审批、提问 |
| `host.stuck` | 某一方离线，消息排队超过 5 分钟送不出去 |
| `webhook.test` | 你在管理页点了“发测试推送” |

每种类型怎么处理写在 [setup.md「被叫醒时」](setup.md#被叫醒时webhook-例行步骤)。

## 局限

- 没有会话：别的会话不能给它派活、不能读它，只能叫醒它。
- 叫醒时只推类型、会话引用、短摘要和建议命令，不含会话全文；要细节它得自己执行命令去读。
- 能做到什么取决于接入方自己的平台（能否收 webhook、能否在你电脑上执行命令、放行了哪些命令），msgbox 管不到。
- webhook 地址必须是 HTTPS。hub 停着时不会叫醒它，事件也会丢。
- 不能替你批准审批，除非你在聊天里明确说了怎么答。
