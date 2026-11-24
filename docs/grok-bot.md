# 调度员（Grok）速查：msgbox 命令

给 Grok 用的命令速查，与 `docs/reference.md` 和 `--help` 保持一致。本机 hub 必须一直运行；命令输出**单行 JSON**，错误也是 JSON 且退出码 1——**业务结果看 JSON 的 `status`/`result`，不要只看退出码**（拿到确定终态含 `pending` 时退出码为 0）。

命令可用 `msgbox` 短名（需已把 `bin` 加入用户 PATH，可选），或用完整路径（不依赖 PATH）：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs <命令> ...
```

下面示例用短名 `msgbox`；换成完整路径同样有效。

## 你的身份与各方称呼

你在 msgbox 里的正式称呼是**调度员**（别名：调度bot、Grok bot、Grok）。各方固定这样称呼，派活和回报时都用正式称呼，不要用产品名：

| 正式称呼 | 别名 | 宿主 | 职责 |
|---|---|---|---|
| 调度员 | 调度bot、Grok bot、Grok | grok | 在聊天里对接用户，派活、收回报（就是你） |
| 产品经理 | Claude Code、Claude、PM | claude | 定需求、写交接单、验收 |
| 施工方 | ZCode | zcode | 按交接单写代码、跑测试、回报结果 |

```
msgbox whoami                          # 角色表（含别名）与各方宿主是否在线
```

- 你用 `create`/`send` 派出的正文，hub 会在末尾自动附两行身份说明（`<msgbox_reminder>…</msgbox_reminder>`）：谁发的、收件方是什么身份、回报送到哪。怎么回报由对方插件的 skill 讲。所以派活时写“完成后通知调度员”即可，不用自己教对方怎么回报。`msgbox talks` 和管理页显示正文时会去掉这段。
- 已附过说明的正文不会重复附。个别不需要说明的派活加 `--no-identity`。
- 发送方默认按调用环境推断（在 ZCode 里跑是施工方、在 Claude Code 里跑是产品经理、其余是调度员）；需要时用 `--from <称呼>` 指定，正式名、别名都认。

## 查状态

```
msgbox status                         # hub 端口 + 各桥在线情况
msgbox hosts                          # 桥能力/版本/在线
msgbox task <taskId>                  # 查单个任务状态
msgbox brief <session>                # 进展快照：phase、hint、后台任务、最后一段回复及时间（判断做没做完先用它）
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

## notify 与 ask（票06）

两者都叫醒 Grok，区别在「要不要对方做决定」：

```
msgbox notify "<内容>" [--session <session>]   # 汇报/定时回调/完成说明，不要求决定
msgbox ask "<问题>" [--session <session>]      # 提问，等 Grok 决定
```

- `notify` 正文必填，取调用方内容（先去 Unicode 控制字符，再按码点截前 200 字）；正文不进日志。
- `ask` 摘要为受控短语。
- `--session` 可选，格式 `zcode:<会话 id>`；在 ZCode 会话里运行时省略即可，CLI 会用 `ZCODE_SESSION_ID` 自动补上。
- 回执 `{"ok":true,"eventId":N}`；webhook 正文 `suggestedAction` 给出 `msgbox events --since <N-1>`，可据此取回本事件。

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
- 一个会话可以被多方订阅：你（`subscriber: "dispatcher"`）、产品经理或施工方的会话（`subscriber: "claude:…"` 等）。各自收到提醒，互不影响；你 `unwatch` 只取消你自己的。
- 产品经理可能按 Kaho 的要求替你挂或取消订阅，`msgbox watches --session <会话>` 能看到。你也可以替别人挂：`--for <会话>`（比如让产品经理的会话在施工方做完时收到提醒）。

## 各方直接沟通：查记录

产品经理（Claude）和施工方（ZCode）可以不经过你直接互发消息：Claude 用 `msgbox_send` 工具或 `msgbox send`，ZCode 用 `msgbox send`。收件方的 notify/ask 会送回发消息的那个会话，**不会叫醒你、也不抄送你**。要了解它们聊了什么：

```
msgbox talks [--session <session>] [--limit <n>]
```

- 按时间旧→新列出：`kind`（`message` 直接发的消息、`new-session` 新建会话派活、`report` 回报、`question` 提问）、`from` / `to`（角色、称呼、会话）、`delivery`（送达情况）、`text`（正文）。
- `--session` 只看某个会话发出或收到的；默认 50 条，最多 500。
- 用户问“产品经理和施工方说了什么 / 进展如何”时先查它，再用 `msgbox brief` 看会话现在到哪了。
- 你给某个会话派活后，那个会话的回报就回到你这里；之前它和别人的直接沟通不影响。

## 叫醒规则速览

- 一律叫醒：`agent.ask`、`agent.notify`（宿主里的 agent 按用户要求主动调用）。例外：这个会话最近的消息是产品经理/施工方直接发来的，回报送回对方，不叫醒你（见上节，用 `talks` 查）。
- `session.idle` / `session.needs_attention`：**只在有订阅时**叫醒（分别要求订阅了 `done` / `attention`）。没订阅不叫醒，事件仍可 `msgbox events` 查到。
- 暂停：会话停下但还有后台任务（子 agent、后台命令）在跑，不叫醒。暂停超过 10 分钟，hub 会向 ZCode 桥实时复查一次（之后每 10 分钟一次）；复查发现后台其实已经没了，就补记一条停下事件，按正常“做完”处理。暂停超过 60 分钟仍没继续，兜底叫醒一次（摘要 `session paused for background tasks and has not resumed`），同一次暂停只兜底一次，hub 重启也不重复。ZCode 重启会结束所有后台任务：hub 一发现 ZCode 重启（桥 0.3.7+），之前暂停的会话立即按停下处理，有订阅的叫醒你一次，摘要 `host restarted; background tasks of this paused session were stopped`——这表示后台活被打断了，不是做完了，先 `msgbox brief` 看停在哪，再问 Kaho 要不要让它接着做。所以收到 `session.idle` 基本就是真停下了，再用 `msgbox brief` 看结论。
- 去重：同一会话这一轮 agent 已经 notify/ask 过，这一轮的“做完”不再叫醒。
- `needs_attention` 摘要：`session is waiting for approval`（等审批）、`session is asking the user a question`（在提问，Claude 会话才分得清）、`session needs attention`（ZCode，分不清）。
- `bridge.online/offline` 不叫醒。
- `host.stuck`：一律叫醒。某个宿主没有在线的派活桥（多半是 Claude 桌面 app 退出又重开，值班会话没起来），任务排队超过 5 分钟送不出去时，hub 提醒你一次；还没恢复，每 2 小时再提醒一次。摘要如 `Claude (产品经理) duty session is offline; 3 queued task(s) are waiting and not being delivered`。收到后告诉 Kaho：“Claude 值班会话离线，有 N 条消息送不进去，请打开它（或打开任意一个 Claude 会话，插件会自动唤醒值班会话）”。不用重发，恢复后排队的会自动送达。
- 防抖：同会话同类型 60 秒内合并一次 POST，但事件历史完整保留。
- 未配置 webhook URL/key 时：只记日志、不 POST，事件与 ask/notify 照常入库。

## 错误码（受控）

`unauthorized`、`bad-host`、`bad-json`、`body-too-large`、`invalid-input`、`unknown-action`、`task-not-found`、`bridge-not-found`、`task-expired`、`internal`，以及 CLI 侧 `hub-unreachable`、`wait-timeout`、`prompt-file-unreadable`、`unknown-command`、`mode-requires-plugin-project`。失败任务回执的 `errorCode` 会保留桥上报的受控码（如 `not-declared`/`not-granted`/`forbidden`）。message 均受控，不回显秘密或正文。

完整说明见 `docs/reference.md`；插件回调技能见 `zcode-bridge/plugins/msgbox-bridge/skills/msgbox-callback/SKILL.md`。
