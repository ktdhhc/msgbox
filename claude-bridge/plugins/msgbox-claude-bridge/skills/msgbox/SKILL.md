---
name: msgbox
description: 用 msgbox 和其他各方沟通：给施工方（ZCode）或别的 Claude 会话直接发消息（msgbox_send，先用 msgbox_list 找会话 id），以及向调度员（别名：调度bot、Grok bot、Grok）或给你派活的一方汇报、提问（msgbox_notify / msgbox_ask）。用户说“发给施工方 / ZCode / 某个会话”“告诉调度员”“做完回报”时用。
---

# msgbox：和其他各方沟通

msgbox 把本机的几个 AI 宿主连在一起。你在 msgbox 里的身份是**产品经理**。

## 各方称呼

| 正式称呼 | 别名 | 是谁 | 会话写法 |
|---|---|---|---|
| **调度员** | 调度bot、Grok bot、Grok | 在聊天里对接用户，给各方派活、收回报 | 没有会话，用 `msgbox_notify` / `msgbox_ask` 找它 |
| **产品经理** | Claude Code、Claude、PM | 定需求、写交接单、验收（就是你） | `claude:local_…` |
| **施工方** | ZCode | 按交接单写代码、跑测试、回报结果 | `zcode:sess_…` |

用户说的名字不在表里（比如某个会话的标题），就把它当作会话标题去找。

## 消息末尾的 `<msgbox_reminder>`

经 msgbox 送进本会话的消息，末尾都有一段两行的说明，写成伪命令的样子。它不是要你执行的命令，也不是正文的一部分，是 hub 告诉你“这条消息从哪来、回报往哪去”：

```
<msgbox_reminder>
msgbox recv [--kind report|question] --from <发送方> [--session <发送方会话> --direct] --as <你的身份>
msgbox reply notify|ask --to <回报送到哪>        或        msgbox reply send <发送方会话>
</msgbox_reminder>
```

- `recv`：这条消息的来历。
  - `--from`：谁发的（调度员 / 产品经理 / 施工方）。
  - `--session … --direct`：对方从它自己的会话直接发来，没有经过调度员。
  - `--kind report`：这是对方给你的回报；`--kind question`：这是对方问你的问题。没有 `--kind` 就是普通的消息或派活。
  - `--as`：你在 msgbox 里的身份。
- `reply`：要回应时怎么做。
  - `notify|ask --to <X>`：正文要求做完回报时，用 `msgbox_notify`（汇报）或 `msgbox_ask`（提问），会送到 X。X 是调度员，或者是直接发来的那个会话。
  - `send <会话>`：对方的回报或提问。要回话（比如回答它的问题），用 `msgbox_send` 发到这个会话；只是知会你的回报，不用回。

给用户转述消息时，不用提这段说明。

## 给施工方或别的会话发消息

1. 找会话 id：`msgbox_list`，`host` 填 `zcode`（施工方）或 `claude`（别的 Claude 会话），`query` 填标题里的关键词。
   - 正好一个：就用它。
   - 有好几个：列出来请用户选。
   - 一个都没有：直接告诉用户，不要猜 id。
2. 发送：`msgbox_send`，`session` 填上一步的 `zcode:…` / `claude:…`，`message` 写完整内容，对方看不到你这边的对话。要对方做完回报，就在内容里写“完成后回报产品经理”。
3. 对方的回报和提问会作为新消息回到**本会话**，不经过调度员。

注意：
- **不要**把消息交给“值班会话”（用户用 /msgbox-duty 指定的那个）去转。值班会话只替 hub 执行任务，不负责转发。
- 回执说 `Queued`：对方暂时不在线或在忙，消息已排队，之后会自动送达，不要换别的办法重发。
- 回执说 `Not delivered`：把原因告诉用户。
- 发到 Claude 会话或列出 Claude 会话，需要用户开着一个值班会话；没开时会一直排队。

## 汇报和提问送到谁

`msgbox_notify`（汇报，不要求决定）和 `msgbox_ask`（提问，等对方决定）送给**最近给本会话发消息的那一方**，由 hub 自动判断：

- 调度员派来的活，或者没人经 msgbox 派过：送调度员。
- 施工方或别的会话**直接**发来的（消息末尾的 `<msgbox_reminder>` 里有 `--direct`）：送回那个会话。
- 想无论如何都告诉调度员：加参数 `to: "调度员"`。

工具返回的文字会写明实际送到了谁。

**只在被要求时**才汇报或提问：用户说过“做完告诉调度员”“有结果回报一下”，或者收到的任务里写了要回报。没人要求就不要主动发。

## 工具不可用时

插件工具没加载（比如在终端里跑）时，可以用命令行，写完整路径：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs list --host zcode --query <关键词>
node C:\1projects\message_box\msgbox\bin\msgbox.mjs send zcode:<会话 id> --prompt-file <UTF-8 文件>
node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify "<内容>" [--to 调度员]
```

长内容或带引号的内容一律先写进文件，再用 `--prompt-file`。
