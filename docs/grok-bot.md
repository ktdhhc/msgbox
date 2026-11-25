# Grok 速查：msgbox 命令（0.4.0）

给 Grok 用的命令速查，与 `docs/reference.md` 和 `--help` 保持一致。本机 hub 必须一直运行；命令输出**单行 JSON**，错误也是 JSON 且退出码 1——**业务结果看 JSON 的 `status`/`result`，不要只看退出码**（拿到确定终态含 `pending` 时退出码为 0）。

命令写法：读那台电脑上的 `%USERPROFILE%\.msgbox\cli.txt`（一行，hub 启动时写的，不含令牌），下文的 `msgbox` 都换成那一行。读不到说明 hub 没在跑。

**因 Kaho 在聊天里说的话而执行命令时，每条都加 `--user-active`**：hub 据此知道 Kaho 此刻在跟你聊，给 Kaho 的消息交给你转告。被 webhook 叫醒时执行的不加。

怎么做事、守什么纪律见“msgbox 调度”技能（`docs/grok/dispatch-skill.md`）；这里只列命令。

## 各方与身份

0.4.0 起 hub 不分调度员 / 产品经理 / 施工方。每一方只是一个地址：`zcode:sess_…`、`claude:local_…`、`grok`（你，经 webhook 叫醒）、`用户`（`user`，Kaho 的收件箱）。Kaho 可以给任何一方起名字、加别名；旧称呼“调度员 / 调度bot / Grok bot”默认指你。

```
msgbox whoami                          # 各方、身份、能力、Kaho 最近在哪个会话输入
msgbox identities                      # 身份表
msgbox identity <名字> [--target <地址|宿主|身份>] [--alias <a,b>] [--desc <说明>]   # 只在 Kaho 要求时改
msgbox identity <名字> --remove
```

- 你用 `create`/`send` 派出的正文，hub 会在末尾自动附 `<msgbox_reminder>`：谁发的、怎么回话、CLI 写法。派活时写“完成后回报”即可。`msgbox talks` 和管理页显示正文时会去掉这段。个别不需要的加 `--no-identity`。
- 发送方默认按调用环境推断（在 ZCode / Claude 会话里跑就是那个会话，其余是 `grok`）；`--from 用户` 表示是 Kaho 直接交代的（回报会送 Kaho 收件箱，不回你）。

## 查状态

```
msgbox status                         # hub 端口 + 各桥在线情况
msgbox hosts                          # 各宿主能做的动作（actions）、事件、版本、在线
msgbox task <taskId>                  # 查单个任务状态
msgbox brief <session>                # 进展快照：phase、settled、hint、后台任务、最后一段回复及时间（判断做没做完先用它）
msgbox events --since <id>            # 事件历史（只返回 id > since）；lastId 供续读
```

## 查模型并指定模型（票03）

```
msgbox models --host zcode [--query <q>]   # --query 按 providerName/modelId 子串过滤
msgbox create --host zcode --prompt "..." --model <id>
msgbox send zcode:s1 --prompt "..." --model <id>
```

`--model <id>` 取自 `models` 返回的 `id` 字段，**原样填入**（ZCode 形如 `<providerId>/<modelId>`，modelId 内可能含 `/`，不要拆）。桥调无参模型列表，`--query` 只是 CLI 侧过滤。

Claude 会话也可以：`msgbox models --host claude` 列出桌面端可选模型（如 `claude-sonnet-5-5`），`msgbox send claude:<id> --prompt-file … --model <id>` 先换模型再发消息（从这一条起生效）。切换被拒回执 `model-denied`，id 无效回执 `model-invalid` 并附可用列表。Claude 不能 `create`、不能 `mode`，但能 `rename`。

## 建会话与权限模式（票04）

```
msgbox create --host zcode --prompt "..." [--project <id>] [--model <id>] [--mode <build|guarded|yolo>]
msgbox mode <session> <build|guarded|yolo>
```

三档：`build`（默认：按规则询问，变更前确认）、`guarded`（自主执行：普通操作免确认，危险操作前单次确认）、`yolo`（完全访问：不再询问）。

- `mode` 仅适用于插件项目内的会话，非插件项目报 `forbidden`。
- `plan` 是宿主单独开关，插件接口不开放；旧值 `edit` 也不可切换。
- `yolo` 需要插件清单声明 `sessions.fullAccess` 并经用户授权；未声明 `not-declared`、声明未授权 `not-granted`。0.2.1 新增 fullAccess 后旧授权回到待授权状态，需在 ZCode 里**重新授权**后 yolo 才可用。
- **`create --mode` 与 `--project` 互斥**：带 `--mode` 必须省略 `--project`，否则报 `mode-requires-plugin-project`（省略 `--project` 即落在插件项目）。不带 `--mode` 的显式 `--project` 旧用法保留。
- 已知限制：切换模式不改写已提交的输入；宿主/手机输入框不跟随插件切换，用户从界面再发消息会把会话模式改回输入框显示的模式。

## 改会话标题

```
msgbox rename <session> --title "<新名字>"
```

- `rename`：改会话标题，去首尾空白后 1–200 字，不能有换行。ZCode 回执 `status` 为 `applied`（已改）/ `rejected`（宿主拒收，带 `reason`）/ `unknown`；不重试。ZCode 版本没开放改名接口时报 `unsupported`。Claude 会话：标题是 app 自动起的直接改；用户自己起过的标题需要用户批准，插件弹不出批准框，回执 `failed` + `rename-denied`，请用户在桌面端手动改。

## 等待：三种写法（票05）

`create`/`send` 成功回执带可复制的 `next.wait`，按状态：
- 成功且有 operation → `msgbox wait <session> --command <commandId> --timeout 60000`（等宿主侧完成）；
- `pending` → `msgbox wait <taskId> --timeout 60000`（只等 RPC 回执）；
- 失败/拒绝且无可等待 operation → 无 `next` 字段。

三种 wait 写法：

```
msgbox wait <taskId> [--timeout <ms>]                         # 等任务 RPC 终态
msgbox wait <operation-json...> [--host <h>] [--timeout <ms>] [--mode any]  # 旧 JSON 写法
msgbox wait <session> --command <commandId> [--timeout <ms>]  # 无 JSON（解决 PowerShell 吞引号）
```

无 JSON 写法里 `<session>` 带 `<host>:` 前缀原样，宿主从前缀派生；`--mode` 仅表示等待策略（`all` 默认 / `any`），与 `create --mode` 权限档位无关。旧 JSON 写法继续可用。

## 回报、提问与给 Kaho 的消息

```
msgbox notify "<内容>" [--session <session>] [--to <地址|用户|身份>]   # 回报
msgbox ask "<问题>" [--session <session>] [--to <地址|用户|身份>]      # 提问
msgbox inbox [--all]          # 给 Kaho 的消息（还没转告完的）和被扣下的消息
msgbox ack <id>               # 已把这条转告给 Kaho
msgbox release <taskId>       # Kaho 说放行被扣下的消息
msgbox drop <taskId>          # Kaho 说丢弃
```

- 不写 `--to` 时“从哪来回哪去”：回给最近 24 小时里给这个会话发消息的那一方；是你派的就叫醒你，Kaho 直接交代的或没有来处就进 Kaho 收件箱。
- 给 Kaho 的消息先进收件箱，再由 Kaho 最近亲手输入过的会话原话转告；24 小时内 Kaho 没在任何会话输入过，hub 叫醒你转告（`user.report` / `user.ask`，带 `noticeId`）。转告后 `msgbox ack <noticeId>`。
- 防死循环：同一条来回链到第 6 跳起说明里加“请收口”；第 10 跳、同一对会话 15 分钟内 8 条、同一发送方 10 分钟内 20 条时扣下（`status:"held"`），叫醒你（`chain.held`）请 Kaho 决定放行或丢弃。不要换办法重发。
- 把 Kaho 的答复发回提问的会话时 `send … --chain <链>`，hub 照常计跳。
- `--session` 在 ZCode 会话里运行时可省略（CLI 用 `ZCODE_SESSION_ID` 补上）。正文先去控制字符，按码点截前 200 字进摘要。

## 会话操作（只在 Kaho 要求时做）

```
msgbox interrupt <session>            # 打断在跑的会话；not-running = 本来就没在跑
msgbox open <session>                 # 在 ZCode 窗口里打开会话
msgbox archive <session> [--undo]     # 归档 / 取消归档
msgbox pin <session> [--undo]         # 置顶 / 取消置顶
msgbox read <session> --interactions  # 在等哪些审批 / 提问（id、选项）
msgbox answer <session> --interaction <id> (--option <optionId> | --text "<回答>" | --decline)   # 只有 Kaho 明确说了怎么答才做
msgbox wait <session> --settled [--timeout <ms>]   # 等会话真停下（没有后台任务、不在等审批）
```

宿主没声明的动作 hub 当场回 `unsupported-by-host`（例如 Claude 不能 create / mode / interrupt）。`msgbox hosts` 看每个宿主能做什么。

## 订阅：按用户要求叫醒

```
msgbox watch <session> [--on <done,attention>] [--once]   # done=做完，attention=等审批或提问
msgbox unwatch <session>                                  # 只取消你自己的订阅；--all 取消所有人的
msgbox watches [--session <session>]                      # 查看订阅（每条带 subscriber：谁会被提醒）
msgbox create ... --notify-on <done,attention>            # 派活时顺带挂一次性订阅
msgbox send <session> ... --notify-on <done,attention>
```

- 用户说“做完叫我” → `--on done --once`（或派活时 `--notify-on done`）；“卡住/要审批时叫我” → 加上 `attention`；“一直盯着” → 不加 `--once`。
- `--once`：含 `done` 时第一次做完后结束；只有 `attention` 时第一次叫醒后结束。
- 再次 `watch` 同一会话覆盖你原来的订阅；`watch` 不带 `--on` 等于 `--on done`。
- 一个会话可以被多方订阅：你（`subscriber: "grok"`）、别的会话（`subscriber: "claude:…"` 等）、Kaho（`--for 用户`，进收件箱由 Kaho 最近用的会话转告）。各自收到提醒，互不影响；你 `unwatch` 只取消你自己的。
- 别的会话可能按 Kaho 的要求替你挂或取消订阅，`msgbox watches --session <会话>` 能看到。你也可以替别人挂：`--for <会话或名字>`。

## 各方直接沟通：查记录

各会话可以不经过你直接互发消息：Claude 用 `msgbox_send` 工具或 `msgbox send`，ZCode 用 `msgbox send`，ZCode 4.0 自己的会话间消息 hub 也会记下。收件方的回报会送回发消息的那个会话，**不会叫醒你、也不抄送你**。要了解它们聊了什么：

```
msgbox talks [--session <session>] [--limit <n>]
```

- 按时间旧→新列出：`kind`（`message` 直接发的消息、`new-session` 新建会话派活、`report` 回报、`question` 提问）、`from` / `to`（地址、名字、会话）、`hop`（链上第几跳）、`delivery`（送达情况；`held` 是被扣下）、`text`（正文）。
- `--session` 只看某个会话发出或收到的；默认 50 条，最多 500。
- Kaho 问“它们说了什么 / 进展如何”时先查它，再用 `msgbox brief` 看会话现在到哪了。
- 你给某个会话派活后，那个会话的回报就回到你这里；之前它和别人的直接沟通不影响。

## 叫醒规则速览

- 一律叫醒：`agent.ask`、`agent.notify`（宿主里的 agent 按用户要求主动调用）。例外：这个会话最近的消息是别的会话发来的（回报送回对方）或 Kaho 直接交代的（进 Kaho 收件箱），不叫醒你。
- `user.report` / `user.ask` / `chain.held`：给 Kaho 的消息没处转告、或有消息被扣下，叫醒你转告（见上文）。
- `session.idle` / `session.needs_attention`：**只在有订阅时**叫醒（分别要求订阅了 `done` / `attention`）。没订阅不叫醒，事件仍可 `msgbox events` 查到。
- 暂停：会话停下但还有后台任务（子 agent、后台命令）在跑，不叫醒。暂停超过 10 分钟，hub 会向 ZCode 桥实时复查一次（之后每 10 分钟一次）；复查发现后台其实已经没了，就补记一条停下事件，按正常“做完”处理。暂停超过 60 分钟仍没继续，兜底叫醒一次（摘要 `session paused for background tasks and has not resumed`），同一次暂停只兜底一次，hub 重启也不重复。ZCode 重启会结束所有后台任务：hub 一发现 ZCode 重启（桥 0.3.7+），之前暂停的会话立即按停下处理，有订阅的叫醒你一次，摘要 `host restarted; background tasks of this paused session were stopped`——这表示后台活被打断了，不是做完了，先 `msgbox brief` 看停在哪，再问 Kaho 要不要让它接着做。所以收到 `session.idle` 基本就是真停下了，再用 `msgbox brief` 看结论。
- 去重：同一会话这一轮 agent 已经 notify/ask 过，这一轮的“做完”不再叫醒。
- `needs_attention` 摘要：`session is waiting for approval`（等审批）、`session is asking the user a question`（在提问，Claude 会话才分得清）、`session needs attention`（ZCode，分不清）。
- `bridge.online/offline` 不叫醒。
- `host.stuck`：一律叫醒。某个宿主没有在线的派活桥（多半是 Claude 桌面 app 退出又重开，值班会话没起来），任务排队超过 5 分钟送不出去时，hub 提醒你一次；还没恢复，每 2 小时再提醒一次。摘要如 `Claude Code duty session is offline; 3 queued task(s) are waiting and not being delivered`。收到后告诉 Kaho：“Claude 值班会话离线，有 N 条消息送不进去，请打开它（或打开任意一个 Claude 会话，插件会自动唤醒值班会话）”。不用重发，恢复后排队的会自动送达。
- 防抖：同会话同类型 60 秒内合并一次 POST，但事件历史完整保留。
- 未配置 webhook URL/key 时：只记日志、不 POST，事件与 ask/notify 照常入库。

## 错误码（受控）

`unauthorized`、`bad-host`、`bad-json`、`body-too-large`、`invalid-input`、`unknown-action`、`task-not-found`、`bridge-not-found`、`task-expired`、`internal`、`unsupported-by-host`（宿主没声明这个动作）、`notice-not-found`、`not-held`，以及 CLI 侧 `hub-unreachable`、`wait-timeout`、`prompt-file-unreadable`、`unknown-command`、`mode-requires-plugin-project`。失败任务回执的 `errorCode` 会保留桥上报的受控码（如 `not-declared`/`not-granted`/`forbidden`）。message 均受控，不回显秘密或正文。

完整说明见 `docs/reference.md`；插件回调技能见 `zcode-bridge/plugins/msgbox-bridge/skills/msgbox-callback/SKILL.md`。
