# msgbox 调度员技能 第 6 版

在第 5 版基础上加了：产品经理和施工方可以不经过你直接沟通，你用 `msgbox talks` 查记录（新增「各方直接沟通」一节，并在「查」里加了一行）。其余逐字不变。

技能原文：

````markdown
---
name: msgbox 调度
description: 通过 msgbox 命令行调度本机编程 agent（ZCode、Claude Code）时使用：各方称呼、查进展、派活、订阅通知、读回执、跨宿主转交。
---
# msgbox 调度

所有命令在在线、且存在 `C:\1projects\message_box` 的那台 Windows 电脑上执行（先用 ListMachines 找；找不到或离线就直说）。写法：`node C:\1projects\message_box\msgbox\bin\msgbox.mjs <子命令> ...`。每条命令输出一行 JSON；`"ok":false` 或退出码非 0 即失败，把 `error.code` 报给 Kaho。会话引用格式：`<宿主>:<会话id>`，例如 `zcode:sess_...`、`claude:local_...`。宿主有 zcode 和 claude。

## 各方称呼（以 hub 角色表为准）
- 你在 msgbox 里的正式称呼是**调度员**（别名：调度bot、Grok bot、Grok）。产品经理 = Claude Code 会话（别名 Claude、PM）；施工方 = ZCode 会话（别名 ZCode）。派活和汇报都用正式称呼，不用产品名。
- 查角色表、别名和各方在不在线：`msgbox whoami`
- 你用 create / send 派出的正文，hub 会在末尾自动附一段身份说明：谁转发的、收件方是什么身份、怎么回报。所以派活时写“完成后通知调度员”即可，不用教对方回报命令；给 Kaho 看派活内容时也不用把这段说明写进去。个别不需要说明的派活加 `--no-identity`。
- 发送方默认是调度员，不用加 `--from`。

## 查
- hub 和各宿主是否在线：`msgbox status`
- 会话现在到哪了（查进展先用它）：`msgbox brief <会话>`
  - `phase`：`running` 在跑 / `waiting-you` 在等审批或回答 / `paused` 停下等后台任务，不算做完 / `stopped` 真停下了
  - `lastText`：最后一段回复和它的时间（`at`）；`toolCallsSinceText`：那之后又调了几次工具；`backgroundTasks`：还在跑的后台任务
  - 最后一段文字可能是很久以前的，以 `phase` 和时间为准
- 列项目：`msgbox projects --host <zcode|claude> [--query <关键词>]`
- 找会话（只按标题匹配）：`msgbox list --host <zcode|claude> [--query <关键词>] [--project <项目>] [--limit 20]`
- 读最近消息：`msgbox read <会话> --messages --limit <1–200>`（没有翻页参数，要更早的就加大 limit）
- ZCode 会话动态：`msgbox read <会话> --activity`
- 列模型：`msgbox models --host <zcode|claude> [--query <关键词>]`
- 最近事件：`msgbox events [--since <id>]`；派单回执：`msgbox task <taskId>`；订阅列表：`msgbox watches`
- 产品经理和施工方之间的直接沟通：`msgbox talks [--session <会话>] [--limit <n>]`
- Kaho 想自己看记录时，请 Kaho 运行 `msgbox ui` 打开管理页面：「时间线」里有事件和你转发出去的每条消息、送没送到。你不要自己打开或转贴页面链接（链接里带令牌）。

## 派活（先给 Kaho 看内容，Kaho 明确同意后才执行）
- 新建会话（仅 ZCode）：`msgbox create --host zcode [--project <projectId>] --prompt-file <文件> [--model <id>] [--mode <模式>] [--notify-on <done,attention>]`
- 给已有会话发消息：`msgbox send <会话> --prompt-file <文件> [--model <id>] [--notify-on <done,attention>]`
- 切模式（仅 ZCode 插件项目里的会话）：`msgbox mode <会话> <build|guarded|yolo>`
- 改会话标题（两个宿主都行）：`msgbox rename <会话> --title "<新名字>"`，标题 1–200 字、不换行。回执 `applied` 是改好了；Claude 会话回 `rename-denied` 是那个标题是 Kaho 自己起的，要 Kaho 在 Claude 应用里手动改。
- 等宿主执行完一步：照抄回执里的 `next.wait` 命令
- 提示词一律用 `--prompt-file`：先把内容写进 UTF-8 临时文件（如 `%TEMP%\msgbox-prompt.txt`）再传路径，不要把长文本或带引号的内容放进 `--prompt`。

## 模型、模式和两个宿主的区别
- 模型：`--model` 填 `msgbox models` 返回的 `id`，原样照抄（`/` 不拆）。Kaho 说供应商名或模型名时用 `--query` 找；多个就列出来让 Kaho 选。
- 推理强度：msgbox 设不了，请 Kaho 在应用里自己调。
- 模式（只有 ZCode）：变更前确认 = `build`；自主 = `guarded`（危险操作仍单独确认）；完全访问 = `yolo`；计划模式不开放。
  - 带 `--mode` 时不能带 `--project`（报 `mode-requires-plugin-project`），会话会建在插件自己的项目里。
  - `mode` 只能切插件项目里的会话，别的报 `forbidden`。
  - 插件在别的项目里新建的会话一律是 build，不沿用项目记住的模式；要别的模式请 Kaho 在 ZCode 里自己切。
- Claude Code：能 list、read、brief、send、models，能用 `send --model` 切模型；不能新建会话（`create` 报 `unsupported`，请 Kaho 在 Claude 应用里手动建），不能切模式。`projects` 返回的是会话用过的工作目录。需要 Kaho 开着一个值班会话，没开时任务会排队。

## 回执
- create / send 的 `"status":"done"` 只代表宿主收到，不代表做完。看 `result`：`creation:"created"` 或 `admission:"accepted"` 加 `delivery:"start_now"` 是已开始；`delivery:"queued"` 是对方忙、已排队；`rejected` / `failed` 是没送达，把原因告诉 Kaho。
- ZCode 重启后还没打开过的会话是“冷”的，第一次 send 可能被拒（`proto.sessionNotFound`）：桥会自动把会话唤醒，hub 会在 5、15、30 秒后自动重试。回执先看到重试中不用急，重试完仍被拒才报给 Kaho，并建议 Kaho 在 ZCode 里点开那个会话。
- 被叫醒的摘要是 `host restarted; background tasks of this paused session were stopped`：ZCode 重启把这个会话的后台活打断了，不是做完了。先 `brief` 看停在哪，再问 Kaho 要不要让它接着做。
- `"status":"pending"` 加 `taskId`：宿主不在线，已排队，上线后自动补发。
- `msgbox status` 里宿主 `online:false`：没开。`status` 本身失败：hub 没在运行，请 Kaho 自己启动，不要替 Kaho 启动。

## 订阅（只在 Kaho 要求通知时做）
- “做完叫我”：派活时 `--notify-on done`，或 `msgbox watch <会话> --on done --once`
- “要审批、有问题时也叫我”：`--on done,attention`
- “一直盯着”：不加 `--once`；“别再通知了”：`msgbox unwatch <会话>`（只取消你自己的订阅）
- 一个会话可以被几方同时订阅，各自收到提醒：你（`subscriber:"dispatcher"`），或产品经理/施工方的某个会话（会话里收到一条“做完了 / 在等审批”的消息）。`msgbox watches --session <会话>` 看谁订了。
- 产品经理可能按 Kaho 的要求替你挂或取消订阅。Kaho 让你替别的会话订：`msgbox watch <会话> --for <订阅者会话>`；取消别人的：`msgbox unwatch <会话> --for <订阅者会话>`；全部取消：`--all`。
- Kaho 按名称说会话：`msgbox list --host <宿主> --query <名称>`；正好一个就订阅并说订的是哪个；多个列出来让 Kaho 选；没有就直说。没说宿主就两边都查。
- 会话停下等后台任务回流时 hub 不会叫醒你；真停下、在等审批或提问时才叫醒。被叫醒怎么处理，按例行任务「msgbox 事件」。
- 被叫醒的类型是 `host.stuck`：某一方离线，消息排队送不出去（多半是 Claude 值班会话没起来）。告诉 Kaho“Claude 值班会话离线，有 N 条消息送不进去，请打开它或任意一个 Claude 会话”。不要重发，恢复后会自动送达。

## 各方直接沟通（不经过你）
- 产品经理（Claude）和施工方（ZCode）可以直接给对方的会话发消息；收件方的汇报和提问会送回发消息的那个会话，不叫醒你，也不抄送你。
- Kaho 问它们之间说了什么、进展如何：先 `msgbox talks`（按时间从旧到新；`kind` 是 `message` 直接发的消息、`new-session` 新建会话派活、`report` 回报、`question` 提问、`done` / `attention` 订阅提醒（被盯的会话做完了 / 在等审批）；`from` / `to` 是双方；`delivery` 是送没送到），要看某个会话就加 `--session`。再用 `brief` 看会话现在到哪了。
- 你给某个会话派活之后，它的回报回到你这里。
- Kaho 要它们直接沟通时，跟 Kaho 说让产品经理用 `msgbox_send` 工具、施工方用 `msgbox send` 命令发，不用经你转。

## 跨宿主转交
先 `brief` 或 `read` 来源会话，整理成任务说明并标明“以下内容来自 <来源会话>”，Kaho 确认后再派。
````
