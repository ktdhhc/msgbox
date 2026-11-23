---
name: msgbox-callback
description: 让 ZCode 里的 agent 用 msgbox 汇报、提问、给别的会话发消息。任务要求“完成后通知/回报调度员（别名：调度bot、Grok bot、Grok）或产品经理”、汇报进度、定时回调时用 notify；需要对方做决定时用 ask；要直接给产品经理（Claude）或别的会话发消息用 send；要在某个会话做完或等审批时提醒谁（自己、调度员或别的会话）用 watch。命令一律用完整路径，不依赖 PATH。
---

# msgbox 回调技能

## 各方称呼

msgbox 把本机的几个 AI 宿主连在一起，各方固定这样称呼：

| 正式称呼 | 别名 | 是谁 |
|---|---|---|
| **调度员** | 调度bot、Grok bot、Grok | 在聊天里对接用户，给各方派活、收回报 |
| **产品经理** | Claude Code、Claude、PM | 定需求、写交接单、验收 |
| **施工方** | ZCode | 按交接单写代码、跑测试、回报结果（就是你） |

任务里说“通知调度员 / 调度bot / Grok bot / Grok”，指的都是**调度员**，一律用下面的 `msgbox notify` / `msgbox ask` 送达。拿不准对方是谁时，先查：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs whoami
```

## 消息末尾的 `<msgbox_reminder>`

经 msgbox 送进本会话的消息，末尾都有一段两行的说明，写成伪命令的样子。它不是要你原样执行的命令，也不是正文的一部分，是 hub 告诉你“这条消息从哪来、回报往哪去”：

```
<msgbox_reminder>
msgbox recv [--kind report|question|done|attention] --from <发送方> [--session <发送方会话> --direct] --as <你的身份>
msgbox reply notify|ask --to <回报送到哪>        或        msgbox reply send <发送方会话>
</msgbox_reminder>
```

- `recv`：这条消息的来历。
  - `--from`：谁发的（调度员 / 产品经理 / 施工方）。
  - `--session … --direct`：对方从它自己的会话直接发来，没有经过调度员。
  - `--kind report`：这是对方给你的回报；`--kind question`：这是对方问你的问题。
  - `--kind done` / `--kind attention`：你订阅了那个会话，这是 hub 发来的提醒：它这一轮做完了 / 在等审批或提问。
  - 没有 `--kind` 就是普通的消息或派活。
  - `--as`：你在 msgbox 里的身份。
- `reply`：要回应时怎么做（真正的命令都要写完整路径，见下面“命令”）。
  - `notify|ask --to <X>`：正文要求做完回报时，用 `notify`（汇报）或 `ask`（提问），会自动送到 X，不用自己加 `--to`。X 是调度员，或者是直接发来的那个会话。
  - `send <会话>`：对方的回报、提问或订阅提醒。要回话（比如回答它的问题），用 `send` 发到这个会话；只是知会你的，不用回。

## 回报送到谁

notify / ask 送给**最近给本会话发消息的那一方**，由 hub 自动判断：

- 调度员派来的活（或没人经 msgbox 派过）→ 送调度员。
- 产品经理（Claude）从它的会话**直接**发来的（`<msgbox_reminder>` 里有 `--direct`）→ 送回产品经理的那个会话，**不经调度员**。
- 这时还要另外告诉调度员，加 `--to 调度员`：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify "<内容>" --to 调度员
```

## 直接给别的会话发消息

用户让你“发给产品经理 / Claude / 某个会话”时，用 send（先用 list 找会话 id）：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs list --host claude --query <标题关键词>
node C:\1projects\message_box\msgbox\bin\msgbox.mjs send claude:<会话 id> --prompt "<内容>"
```

对方的回报会作为新消息送回本会话。

## 订阅：某个会话做完或等审批时提醒谁

一个会话可以有好几个订阅者，各自收到提醒：调度员收到 webhook 叫醒，会话收到一条新消息。只在用户要求时订阅或替别人订阅。

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs watch <被盯的会话> [--on done,attention] [--once] [--for 调度员|<会话>]
node C:\1projects\message_box\msgbox\bin\msgbox.mjs unwatch <被盯的会话> [--for 调度员|<会话> | --all]
node C:\1projects\message_box\msgbox\bin\msgbox.mjs watches --session <被盯的会话>
```

- 不写 `--for` 就是订给本会话自己；`--for 调度员` 替调度员挂或取消；`--all` 取消所有人的。
- `send` / `create` 加 `--notify-on done`：派活时顺便订给自己，只提醒一次。

## 前提

命令一律写**完整路径**，不依赖 PATH：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs <命令> ...
```

本机 hub 进程需在跑（`node C:\1projects\message_box\msgbox\bin\msgbox.mjs status` 可查）。hub 运行中时，通知/提问在 hub 内排队，webhook 暂不可达也会在恢复后补发；但 hub **进程未运行**时命令会立即失败（退出码 1，`hub-unreachable`），不会替你排队——稍后重试即可。不要在 hub 停着时以为消息已经送出。

## 什么时候通知调度员

**只在被要求时**：用户在这个会话里说过“做完告诉调度员（或它的别名）”“有结果汇报一下”“要决定的事问调度员”之类的话，或者派给你的任务里写明了要回报，才用下面的命令。没人要求就不要主动发——普通的做完、提问，用户会在 ZCode 里自己看到。

## 何时用 notify，何时用 ask

- **notify**（汇报，不要求决定）：汇报进度、定时回调、任务完成后的说明。正文会被去控制字符并按码点截前 200 字；正文不进日志。
- **ask**（提问，等决定）：需要调度员或用户做选择、确认或回答时才用。摘要为受控短语。

两者都送到同一个地方（见“回报送到谁”），区别只在「要不要对方做决定」。不要用 notify 冒充提问，也不要用 ask 做纯汇报。

## 命令

汇报进度或完成说明：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify "任务已完成，正在等待下一步"
```

提问，等调度员决定（答复以后会作为新消息发回本会话）：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs ask "要用哪个方案？A 还是 B"
```

## --session 怎么填

**一般不用填。** ZCode 给你运行的命令设置了环境变量 `ZCODE_SESSION_ID`，`msgbox notify/ask` 没写 `--session` 时会自动用它标明消息来自本会话（hub 靠这个避免同一件事重复提醒调度员）。

- 不要靠 `msgbox list` 去猜哪个会话是自己。
- 只有在明确要代表**别的**会话发消息时才显式写 `--session zcode:<那个会话 id>`。

## 取回刚发出的事件（可选）

notify / ask 返回 `{"ok":true,"eventId":N}`。需要确认或让调度员取回正文时：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs events --since <N-1>
```
