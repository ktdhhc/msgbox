# msgbox — 本机 hub ＋ CLI（0.4.0：各方地址、给用户、防死循环）

msgbox 在单台 Windows 机器上提供：

- **hub**（`msgbox serve`）：本机 HTTP 服务，持久化任务、事件、桥与 webhook 发送队列；
- **CLI**（`msgbox <命令>`）：webhook 接入方或宿主 agent 通过它向各宿主提交调用、查询任务、读取会话、关注会话、主动提问（`ask`）或主动汇报/定时回调（`notify`）；
- **叫醒**：会话事件符合条件时通过 webhook POST 叫醒 webhook 接入方，失败后持久化重试。

零第三方依赖（Node ≥ 24 内置 `node:http` / `node:sqlite` / `node:test`），ESM 纯 JS。

各宿主插件在 `zcode-bridge/`、`claude-bridge/`、`dsh-bridge/`、`antigravity-bridge/`、`codex-bridge/`，接入方法、用法和局限见各自目录下的 README（webhook 接入见 [docs/webhook/README.md](webhook/README.md)）；本文只覆盖 hub 与 CLI。

---

## 1. 运行时文件

`MSGBOX_DATA_DIR` 环境变量覆盖全部运行文件位置，默认 `%USERPROFILE%\.msgbox\`（不放 AppData：MSIX 打包应用启动的进程写 AppData 会被重定向到私有目录，其他程序看不到）：

| 文件 | 内容 |
|---|---|
| `hub.json` | `{ port, token }`。首次启动生成 32 字节随机令牌；仅当前用户可读（Windows icacls 去继承）。CLI 与桥都从这里发现连接。 |
| `msgbox.sqlite` | 任务、事件、桥、关注列表、webhook 发送队列（WAL 模式，跨重启保留）。 |
| `cli.txt` | 一行本机 CLI 的写法（`node "<仓库>\bin\msgbox.mjs"`），hub 启动时写，不含令牌；插件技能和 webhook 接入方靠它找到命令。 |
| `config.json`（可选，自己建） | `{ "loop": {…}, "notices": {…}, "companions": {…} }`：`companions.codex`（`"auto"` 缺省 / `true` / `false`）决定 `msgbox serve` 是否顺带拉起 Codex 桥（见 codex-bridge/README.md）；防死循环阈值（`autoMax` 10、`gapMs` 30 分钟、`noUserInputGapMs` 5 分钟（不上报 user.input 宿主专用）、`senderWindowMs` 10 分钟、`senderMax` 20；`pairWindowMs` 15 分钟、`pairMax` 8 只用于宿主原生会话间消息的提醒）与给用户的提醒（`remindMs` 30 分钟、`maxAttempts` 3、`activeWindowMs` 24 小时）。 |
| `logs/hub-YYYY-MM-DD.log` | 运行日志：只有动作、引用、耗时、受控错误码。**绝不包含** prompt/会话正文、令牌、webhook URL 与密钥。 |

环境变量：`MSGBOX_DATA_DIR`（运行目录）、`MSGBOX_PORT`（监听端口，默认 47831）。

## 2. 启动

```
msgbox serve [--port <n>]
```

前台运行；就绪时向 stdout 输出一行 `{"ok":true,"command":"serve","port":…,"state":"listening"}`；在交互终端里还会多打一行 `管理页面：http://127.0.0.1:<port>/ui#token=…`（输出被重定向到文件或管道时不打印，避免令牌落盘）。此后运行日志只落文件、不进 stdout。`SIGINT`/`SIGTERM` 优雅关闭并输出 `state:"stopped"` 一行。

## 3. 命令与默认值

每条命令输出**单行 JSON** 到 stdout；错误也是单行 JSON 且退出码非 0。`<session>` 一律为 `<host>:<sessionId>`（如 `zcode:sess_1ae8`）。

```
msgbox serve [--port <n>]                          启动 hub（前台）
msgbox status                                      hub 端口 + 各桥在线情况
msgbox hosts                                       桥的能力/版本/在线明细
msgbox projects --host <h> [--query <q>]           项目列表（zcode 桥侧精确匹配）
msgbox models --host <h> [--query <q>]             模型列表；--query 按 providerName/modelId 子串过滤
msgbox list --host <h> [--query <q>] [--project <id>] [--limit <n>]
msgbox read <session> [--messages|--activity|--interactions] [--limit <n>]
            默认摘要视图；--messages 最近消息；--activity 会话动态（ZCode）；--interactions 在等的审批 / 提问（ZCode 插件项目）
msgbox brief <session>                             进展快照：阶段（running/waiting-you/paused/stopped）、后台任务、最后一段回复及时间、之后的工具调用
msgbox create --host <h> (--prompt <t> | --prompt-file <p> | --prompt -)
            [--project <id>] [--model <id>] [--effort <level>] [--mode <build|guarded|yolo>]
            [--notify-on <done,attention>] [--from <webhook|用户>] [--chain <链>] [--no-identity]
            新建会话并提交首条 prompt；zcode 上 --mode 与 --project 互斥（dsh 等宿主可同时传）
msgbox send <session> (--prompt <t> | --prompt-file <p> | --prompt -)
            [--model <id>] [--effort <level>] [--delivery <queue|steer>] [--notify-on <done,attention>] [--from <webhook|用户>] [--chain <链>] [--no-identity]
            续发到已有会话（正文末尾由 hub 附说明，见 §5½）；发送方会话按运行环境自动带上
msgbox mode <session> <build|guarded|yolo>          切换插件项目会话的权限模式
msgbox rename <session> --title <新名字>             改会话标题（ZCode 桥 0.3.8+、Claude 桥 0.3.2+）
msgbox wait <taskId|operation...> [--host <h>] [--timeout <ms>] [--mode any]
msgbox wait <session> --command <commandId> [--timeout <ms>]  无需 JSON 等宿主操作
msgbox wait <session> --settled [--timeout <ms>]   等会话停稳（idle、没有后台任务、没有排队的消息；默认 10 分钟）
msgbox interrupt <session>                         打断在跑的会话（ZCode；没在跑回 rejected/not-running）
msgbox open <session>                              在 ZCode 窗口里打开会话
msgbox archive|pin <session> [--undo]              归档 / 置顶（ZCode）
msgbox answer <session> --interaction <id> (--option <optionId> | --text <回答> | --decline)
            替用户回答审批 / 提问（ZCode 插件项目；只在用户明确同意时用）
msgbox task <taskId>                               查单个任务当前状态
msgbox watch <session> [--on <done,attention>] [--once] [--for <我|webhook|用户|会话|身份名>]  订阅：会话做完/等处理时提醒订阅者
msgbox unwatch <session> [--for <…> | --all]       取消某订阅者的（或全部）订阅
msgbox watches [--session <session>]                       列出订阅（可只看一个会话）
msgbox whoami                                      我是谁、宿主表、身份、用户最近在哪亲手输入
msgbox identity <名字> [--target <地址|宿主|身份|我>] [--alias a,b] [--desc …] | identity <名字> --remove
msgbox identities                                  列出用户自定义的身份
msgbox inbox [--all]                               给用户的消息（默认没完成的）与被扣下的消息
msgbox ack <id>                                    给用户的消息已原话转告
msgbox release|drop <taskId>                       放行 / 丢弃被扣下的消息
msgbox events [--since <id>]                       事件历史（持久化递增 ID）
msgbox ask "<问题>" [--session <session>] [--to <地址|webhook|用户|身份名>]     主动提问，等对方决定
msgbox notify "<内容>" [--session <session>] [--to <…>]  主动汇报/定时回调；不写 --to 回给发消息的一方
msgbox talks [--session <session>] [--limit <n>]  各方之间的消息记录（含跳数、送达、扣下）
任何命令加 --user-active                           webhook 接入方因用户的聊天而执行时带上：记一条“用户在 webhook 接入方那边”
msgbox ui                                          用默认浏览器打开管理页（链接带令牌，不打印令牌）
```

`ask`/`notify` 未给 `--session` 时，若环境变量 `ZCODE_SESSION_ID`（ZCode 给 agent 运行的命令设置）是 `sess_…`，自动补 `--session zcode:<id>`；DeepSeek Harness 用 `DSH_SESSION_ID` 补 `dsh:<id>`；Antigravity 用 `ANTIGRAVITY_CONVERSATION_ID` 补 `antigravity:<id>`；Codex 用 `CODEX_THREAD_ID` 补 `codex:<id>`（Codex 沙箱里命令行连不上 hub，实际由 msgbox MCP 工具设 `MSGBOX_SESSION`，见 codex-bridge/README.md）；在 Claude Code 桌面端里跑（`CLAUDECODE=1`）则用 `CLAUDE_CODE_HOST_SESSION_ID`（`local_…`）补 `claude:<id>`。hub 靠它去重，也靠它决定回报送给谁（见 §5½“各方直接沟通”）。

`ask` 与 `notify` 送给谁见 §5½（0.4.0 起不再总是叫醒 webhook 接入方），区别是：`ask` 提问等 webhook 接入方决定，摘要为受控短语；`notify` 汇报状态/定时回调，摘要取调用方内容（先去 Unicode 控制字符，再按码点截前 200 字），内容必填但不会写入日志。两者的 `suggestedAction` 都能用 `msgbox events --since <id-1>` 取回本事件。

默认值一览：

| 项 | 默认 | 说明 |
|---|---|---|
| `/api/call` 等待 | 30 秒 | 上限 60 秒；到期返回 `pending` |
| CLI `wait --timeout` | 30 秒 | taskId 分支轮询至终态；operation 分支为传桥等待上限（桥限 60 秒） |
| `list/read` limit | 1–200 | 与正式桥单页上限一致；缺省由宿主决定 |
| 领取超时重派 | 60 秒 | 以原 requestId 重派 |
| 任务总寿命 | 24 小时 | 到期 `expired` |
| 冷启动重试 | 最多 3 次 | 仅 zcode：send/create 明确 rejected 才整次重试，间隔逐次拉长 5/15/30 秒；`denied`/`forbidden`/`unsupported`/`not-granted` 等确定性原因不重试；claude 宿主不重试。ZCode 重启后没打开过的冷会话会拒为 `proto.sessionNotFound`，桥（0.3.5 起）此时先 `readRows` 读一行把会话唤醒，下一次重试即可送达 |
| webhook 防抖 | 60 秒 | 键 = 会话引用 + 事件类型 |
| webhook 重试退避 | 1s·2^(n-1)，封顶 5 分钟 | 24 小时自首次入队算起，到期放弃 |
| webhook 配置读取 | Windows 逐项注册表优先 | `MSGBOX_WEBHOOK_URL` / `MSGBOX_WEBHOOK_KEY` 两处都有值时以注册表 `HKCU\Environment` 为准，缺失回退进程环境；非 Windows 只读进程环境。成功路径最多缓存 60 秒，任一次非 2xx 或网络错误立即作废缓存、下次发送前重读，无需重启 hub |

`read`/`send` 未给 `--host` 时从会话引用的 `<host>:` 前缀派生宿主。`create`/`send` 的 `--model <id>` 取自 `models` 返回的 `id` 字段（原样填入，含斜杠不拆）；`models --query` 按 `providerName` 或 `modelId` 子串过滤（CLI 侧过滤，桥始终无参调用宿主模型列表）：

```
msgbox models --host zcode --query glm
# {"ok":true,...,"status":"done","result":{"models":[{"id":"vendor/glm-4.5-air","providerId":"vendor","modelId":"glm-4.5/air","providerName":"Vendor LLC",...}]}}
msgbox create --host zcode --prompt "hi" --model vendor/glm-4.5-air
msgbox send zcode:s1 --prompt "again" --model vendor/glm-4.5-air
```

Claude 宿主（桥 0.2.0 起）同样支持 `models --host claude` 与 `send --model <id>`：id 是桌面端模型选择器里的名字（如 `claude-sonnet-5-5`），没有 `/`；`send --model` 先切目标会话的模型（从下一轮起生效）再发消息，切换被拒或 id 无效时不发，回执 `reason` 为 `model-denied` / `model-invalid`。Claude 不支持 `create`，也不支持 `mode`。

**思考强度**（`create --effort` 与 `send --effort`，API 为 `input.effort`）：指定该轮模型的思考强度档位（如 `off`、`low`、`medium`、`high`、`xhigh`、`max`，具体支持哪些档位见 `msgbox models --host <h>` 返回的 `reasoning.efforts`）。`effort` 要宿主在握手 `actions` 里声明 `effort`（目前为 dsh 桥 0.2.2 起），没声明的 hub 当场回 `unsupported-by-host`，不会悄悄忽略。在 dsh 上可与 `--model` 同传，也可单独传 `--effort`（自动沿用当前会话模型或默认模型）。

**投递方式**（`send --delivery`，API 为 `input.delivery`）：`queue`（缺省）＝对方正忙就排在它当前这一轮后面，各宿主原有行为；`steer`（引导）＝插进对方正在跑的这一轮，不打断它。`steer` 要宿主在握手 `actions` 里声明 `steer`（目前只有 dsh 桥 0.2.1 起），没声明的 hub 当场回 `unsupported-by-host`，不会悄悄改成排队；其他值回 `invalid-input`。对方空闲时两种方式一样，都是立刻开跑。

**权限模式**（`create --mode` 与 `mode` 命令）：三档文案与宿主权限菜单一致——

- `build`（默认）：按规则询问，变更前确认。
- `guarded`：自主执行，普通操作免确认，危险操作前单次确认。
- `yolo`：完全访问，不再询问。需要插件清单声明 `sessions.fullAccess` 并经用户授权；未声明报 `not-declared`，声明未授权报 `not-granted`。清单声明不等于已授权：0.2.1 新增 `sessions.fullAccess` 后旧授权会回到待授权状态，用户需在 ZCode 里**重新授权**后 yolo 才可用（无论走 `create --mode yolo` 还是 `mode <session> yolo`）。

ZCode 的 `mode` 仅适用于插件项目内的会话（非插件项目报 `forbidden`）。`plan` 是宿主的单独开关，插件接口不开放；旧草稿回显值 `edit` 同样不可切换。在 `zcode` 上，`create --mode` 与 `--project` 互斥：带 `--mode` 时必须省略 `--project`，否则在提交前报 `mode-requires-plugin-project`（无法核实显式项目是否插件项目；省略 `--project` 即落在插件项目）；不带 `--mode` 的显式 `--project` 旧用法保留。无插件项目限制的宿主（如 `dsh`）允许同时传 `--project` 与 `--mode`。

已知限制：插件切换模式不改写已提交的输入；宿主/手机输入框不跟随插件切换的模式，用户从界面再发消息会把会话模式改回输入框显示的模式。

```
msgbox create --host zcode --prompt "build it" --mode guarded
msgbox mode zcode:s1 yolo
```

- `rename`：改会话标题，去首尾空白后 1–200 字，不能有换行。ZCode 回执 `status` 为 `applied`（已改）/ `rejected`（宿主拒收，带 `reason`）/ `unknown`；不重试。ZCode 版本没开放改名接口时报 `unsupported`。Claude 会话：标题是 app 自动起的直接改；用户自己起过的标题需要用户批准，插件弹不出批准框，回执 `failed` + `rename-denied`，请用户在桌面端手动改。

测试钩子：`MSGBOX_CALL_WAIT_MS` 可把 CLI 提交等待缩短（见 §7 隔离测试）。

## 4. JSON 与错误契约

**正常响应**是单个 JSON 对象。`/api/call`（即 create/send/list/read/projects/models/mode/wait 命令）的回执：

```json
{"ok":true,"taskId":"…","operation":{"session":{…},"sessionId":"…","commandId":"…"},"status":"done","result":{…},"errorCode":null}
```

- `operation` 是 create/send 成功回执里**宿主返回的可等待操作引用**（桥回执 `result.operation` 原样透传，形如 `{sessionId, commandId, …}`，字段名与宿主一致）。查询类动作、失败回执与 `pending` 时该字段为 `null`；hub 内部的派发对象（taskId/requestId/action/input）不经此字段暴露。
- 查询类命令：`task` → `{"ok":true,"task":{…}}`；`hosts` → `{"ok":true,"hosts":[…]}`；`events` → `{"ok":true,"events":[…],"lastId":N}`；`watch` → `{"ok":true,"session":"…","subscriber":"dispatcher","watched":true,"on":["done"],"once":false,"subscribers":[…]}`；`unwatch` → `{"ok":true,"session":"…","subscriber":"…"|null,"watched":false,"removed":N,"subscribers":[…]}`；`watches` → `{"ok":true,"watches":[{"sessionRef","subscriber","on","once","createdAt"}]}`；`ask`/`notify` → `{"ok":true,"eventId":N}`。

**wait 的两种分支**（按参数形态自动区分，语义不同）：

| 分支 | 命令 | 等什么 |
|---|---|---|
| taskId | `msgbox wait <taskId> [--timeout <ms>]` | 轮询该任务的 RPC 回执终态 `done` / `failed` / `expired`（桥是否回了话），不代表宿主执行完成 |
| operation | `msgbox wait <operation...> [--host <h>] [--timeout <ms>] [--mode any]` | 把 create/send 成功回执的 `operation` **原样**交桥执行宿主 wait（单次上限 60 秒），等宿主侧操作到位；逐操作状态在回执 `result` |
| operation（无 JSON） | `msgbox wait <session> --command <commandId> [--timeout <ms>]` | 等价于把 `{sessionId:<session>,commandId:<id>}` 作为单个 operation；解决 PowerShell 5.1 吞 JSON 双引号问题，会话带 `<host>:` 前缀原样、宿主从前缀派生 |

operation 分支的宿主必须可确定：显式 `--host <h>`，或引用内含 `<host>:` 前缀的字符串会话（如 `"sessionId":"zcode:s1"`）时自动推导；推不出报 `invalid-input`。多个 operation 默认 `mode=all`（全部到位才算完成），`--mode any` 任一即完成。`--mode` 仅在此分支表示等待策略，与 `create --mode` 的权限档位无关。

**create/send 回执的 `next.wait`**（可复制的下一条等待命令，按回执状态给）：
- 成功且有可等待 operation：`msgbox wait <session> --command <commandId> --timeout 60000`（等宿主侧操作完成）；
- pending（等 RPC 回执）：`msgbox wait <taskId> --timeout 60000`；
- 失败/拒绝且无可等待 operation：不给出 `next` 字段，不编造 commandId。

示例：

```
msgbox send zcode:s1 --prompt "run the tests"
# {"ok":true,"taskId":"…","operation":{"session":{…},"sessionId":"…","commandId":"…"},
#  "next":{"wait":"msgbox wait zcode:s1 --command … --timeout 60000"},"status":"done",…}

msgbox wait zcode:s1 --command <commandId> --timeout 30000
# {"ok":true,"taskId":"…","operation":null,"status":"done","result":{"operations":[…]}}
# 旧 JSON 写法继续可用：msgbox wait '{"session":{…},"sessionId":"…","commandId":"…"}' --host zcode --timeout 30000
```

**错误响应**：`{"ok":false,"error":{"code":"<受控码>","message":"<受控文案>"}}`，退出码 1。message 受控，不回显秘密或正文。受控码包括：`unauthorized`、`bad-host`、`bad-json`、`body-too-large`、`invalid-input`、`unknown-action`、`task-not-found`、`bridge-not-found`、`task-expired`、`internal`，以及 CLI 侧的 `hub-unreachable`、`wait-timeout`、`prompt-file-unreadable`、`unknown-command`、`mode-requires-plugin-project`（`create --mode` 与 `--project` 互斥）。失败任务在 `/api/call` 回执的 `errorCode` 保留桥上报的受控码（如 `not-declared`/`not-granted`/`forbidden`）；业务结果看 JSON 而非退出码。

**退出码规则**（固定）：`0` = 命令拿到了确定的 JSON 答案（含 `pending`）；`1` = 没拿到答案或调用本身有错（超时/不可达/参数错/未找到）。**业务结果必须看 JSON，不能只看退出码**——详见下节。

**prompt 三种输入**（避免 Windows 命令行引号问题）：`--prompt <text>`、`--prompt-file <path>`（UTF-8）、`--prompt -`（stdin）。多来源、缺来源、文件读不到、空正文都报 `invalid-input`（文件读不到报 `prompt-file-unreadable`），不会执行宿主动作。

## 5. pending / accepted / 执行完成的区别

| 状态 | 含义 | 谁产生 |
|---|---|---|
| `pending`（`/api/call` 超时返回） | 任务**已提交进队列**，等待期内没拿到桥回执。可用 `msgbox task <taskId>` 继续查。 | hub |
| `accepted` / `start_now` / `queued`（`result` 里） | 桥确认**已送达**宿主会话；`accepted/start_now` 表示立即开跑，`queued` 表示已排队。之后等该会话 `session.idle` 收尾。 | 桥 |
| `rejected`（`result` 里） | **未送达**。冷启动类原因 hub 会自动用新 requestId 重试（≤3 次）；其他原因原样返回。 | 桥 |
| `unknown` | 可能已送达。hub 只用原 requestId 对账，不换新 ID。 | 桥 |
| `done`（任务状态） | **桥回执到达**（任何回执都算 done）。不代表宿主已执行完；真正的完成信号是随后的 `session.idle` 事件（订阅了 done 才会叫醒 webhook 接入方，见 §6）。 | hub |
| `failed` / `expired` | 重试耗尽 / 24 小时总寿命到期。 | hub |

要点：`msgbox create/send` 退出码 0 且 `status:"done"` 只说明**拿到了桥回执**；回执是不是 `accepted` 要看 `result`。`done ≠ 执行完成`。

## 5½. 各方、地址与送达（0.4.0）

### 地址、宿主表与身份

- 每一方只是一个地址，不默认区分模型或角色：`zcode:sess_…`、`claude:local_…`、`dsh:…`、`antigravity:…`（会话）、`webhook`（webhook 接入方：不能装插件或插件不兼容的宿主走的兜底通用接入，经 webhook 叫醒，没有会话）、`user`（用户收件箱，命令里写“用户”）。宿主表在 `src/hosts.js`：名字、别名、接入方式（bridge / webhook）。0.3.x 的角色名（调度员 / 产品经理 / 施工方）不再默认解析，只在读旧消息、旧记录时认。
- **用户自定义身份**（`identities` 表）：名字、别名、指向（地址、宿主或另一个身份，最多 4 层）、说明。`msgbox identity 前端 --target zcode:sess_x --alias 页面`、`--target 我`（调用方会话）、`--remove`；`GET /api/identities`、`POST /api/identity`。身份优先于宿主表，所以把“前端”指到某个会话后，`--to 前端` 就送那个会话；删掉后这个名字就认不出了。
- `msgbox whoami`（`GET /api/whoami?host=&session=`）：`you`（地址、宿主、显示名、身份名）、宿主表、身份、`user.lastInput`（用户最近亲手输入的地方）、`cli`。`msgbox hosts`（`GET /api/hosts`）：各桥（含声明的 `actions` / `events`）与宿主表 `table`。
- **能力声明**：桥在 `/bridge/hello` 带 `actions`（能做的动作）和 `events`（会上报的事件）。没带的旧桥按宿主默认（zcode：projects、models、list、read、create、send、mode、rename、wait；claude：projects、models、list、read、send、rename）。`/api/call` 对宿主没声明的动作当场回 `unsupported-by-host`（400），不再排队后失败；不认识的宿主不拦。`role` 字段 0.4.0 起不再使用（hub 记为 null）。
- **接新宿主**（如以后的 antigravity、codex）：hub、CLI 和各插件都不写死宿主名单。新宿主的桥用自己的宿主名（短名，字母数字和 `._-`）在 `/bridge/hello` 声明 `actions` / `events`，会话地址写成 `<宿主>:<会话 id>`，就能被列出、发消息、订阅，`msgbox hosts` 里自动出现。可选：`send` 支持插进正在跑的那一轮就在 actions 里加 `steer`；`read` 支持 `activity` 视图（带整数 `background`）hub 会用它复查“暂停等后台”。宿主给 agent 的命令设环境变量 `MSGBOX_SESSION=<宿主>:<会话 id>`，CLI 就能认出发送方会话（ZCode、dsh、Claude 各有自带的变量，也都认）。宿主表里的显示名和别名在 `src/hosts.js` 的默认表里加一行即可，不加时显示宿主名本身。

### 转发说明 v2

Antigravity 的宿主名是 `antigravity`，显示名 **Antigravity**，别名 `agy`，会话地址为 `antigravity:<conversationId>`。CLI 从 `ANTIGRAVITY_CONVERSATION_ID` 识别本会话的发送方地址。插件安装和 sidecar 启用见 §9。

hub 转发进会话的每条正文（create / send，以及代送的回报、提问、订阅提醒、给用户的转告）末尾附：

```
<msgbox_reminder>
msgbox recv [--kind report|question|done|attention|user-notice] --from <发送方地址>[（身份名）] --as <收件方地址>[（身份名）] [--hop N] [--id N]
msgbox reply …   # 什么时候才回的注释
[已第 N 跳，请收口：把进展报给用户，不再继续来回。]
msgbox := node "<本机 CLI 路径>"
</msgbox_reminder>
```

含义写在共用纪律（`docs/prompts/hub-discipline.md`）里。`msgbox :=` 行让技能不用写死路径（hub 选项 `cli:false` 不附）。读取时 v2、v1（旧角色名）和 2026-11-20 前的 `[msgbox] 这条消息由…` 三种格式都认。已附过的不重复附；`--no-identity`（`identity:false`）单条关闭；hub 选项 `identityFooter:false` 全局关闭。

### 发送方与回报送给谁（从哪来回哪去）

- 发送方：会话里运行的 CLI 按 `ZCODE_SESSION_ID` / `DSH_SESSION_ID` / `ANTIGRAVITY_CONVERSATION_ID` / `CODEX_THREAD_ID` / `CLAUDE_CODE_HOST_SESSION_ID` 自动带上发送方会话（`fromSession`），不能冒充别的会话；`--from` 只收 `webhook` / `用户` 这类名字，认不出报 `invalid-input`；都没有按 `webhook`。
- `notify` / `ask` 写了 `--to`：照写的送（会话地址、webhook、用户或身份名；只说宿主没有会话的如“zcode”报 `invalid-input`；不能送给自己）。
- 没写 `--to`：看送进这个会话的最近一条转发（24 小时内）是谁发的。是会话 → 作为一条转发送进那个会话（`peerKind` = notify / ask，回执带 `to`、`routedTo`、`taskId`）；是 webhook → 叫醒 webhook 接入方（`agent.notify` / `agent.ask`）；是用户、或没有来处（用户直接在会话里交代的、没带会话的）→ 送“给用户”（回执 `to:"user"`、`noticeId`）。

### 给用户（收件箱）

1. 存进 `user_notices`，状态 `pending`。
2. 桥报 `user.input`（用户在哪个会话亲手输入，只带会话和时间，ZCode 另带 `inputOrigin` / `focused`）；webhook 接入方带 `--user-active` 时记 `webhook`。hub 取 24 小时内最近的一次：
   - 就是消息的来源会话 → 用户已经在那儿看到了，直接记 `done`（`seen-in-source`）；
   - 是别的会话 → 作为一条 `--kind user-notice` 的转发送进去，正文以“【给用户的回报 / 提问 …】来自 …”开头，请它下次回复用户时原话转告并 `msgbox ack <id>`；不计跳数。对方宿主声明了 `toast` 时顺带弹一条系统通知；
   - 是 webhook、或 24 小时内没有 → 叫醒 webhook 接入方（webhook 类型 `user.report` / `user.ask` / `chain.held`，带 `noticeId`、`chain`）。
3. 已完成（`done`）：`msgbox ack`（`POST /api/ack`），或用户在转告进去的会话里接着亲手输入，或管理页手动标，或扣下的消息被放行 / 丢弃。
4. 没确认：30 分钟后用户最近输入的地方换了就转进新的那个；同一条最多 3 次。
- `msgbox inbox [--all]`（`GET /api/inbox?status=open|pending|notified|done|all`）列出消息和被扣下的消息。订阅者也可以是用户（`watch --for 用户`），提醒进收件箱。

### 防死循环

- 每条转发带 `chainId` 与 `hop`（没有用户参与的连续条数）。按**会话对**独立记链：会话 X 发给目标会话 Y 时，优先查「Y 最近发给 X 的已送达触发消息」（不含订阅提醒和转告），晚于用户在 X 里亲手输入（`user.input`）就接那条链，条数 + 1；若 Y 最近没发过给 X，则只承接非会话来源（如 webhook 派活后 X 转派给 Y），绝不把另一个会话 A 的高跳数串给 B（新建会话 `create` 同理）。接上时：那条消息送达已超过 `gapMs`（30 分钟；对不上报 `user.input` 的宿主如 Antigravity / Codex 缩为 `noUserInputGapMs` 默认 5 分钟，防止用户亲手下达新任务被误扣）就从 1 算；那条是用户放行过的就从它之后重新算（回它的是第 2 条）。webhook 接入方带 `--chain <id>` 接上原链，不带算新链。订阅提醒不计数，给用户的转告不计。
- 第 `autoMax` - 1 条起（默认第 9 条）说明里加“请收口”一行；超过 `autoMax`（10）条、或一个会话 `senderWindowMs`（10 分钟）内发出 ≥ `senderMax`（20）条时扣下：任务状态 `held`，回执 `status:"held"` 带 `heldReason`（auto / rate；旧记录里还有 hop / pair）；记 `chain.held` 事件并给用户一条消息。`msgbox release <taskId>` 放行（照常派发），`msgbox drop <taskId>` 丢弃（`failed` / `dropped`）。阈值在 `config.json` 的 `loop` 里改。
- 宿主原生的会话间消息（ZCode 自带的 SendToSession）hub 拦不住：ZCode 桥报 `peer.message`（只带发送方会话），计入两会话来回次数，超过时每对会话每个窗口提醒用户一次，用户可 `msgbox interrupt`。

### 停稳与查记录

- `GET /api/session-state` 多 `settled`：最近状态事件是 idle 且后台 0、晚于最近一条送进去的消息、也没有排队的消息。`msgbox wait <会话> --settled` 等到它为真。
- `msgbox talks`（`GET /api/talks?session=&limit=`，默认 50、上限 500）按时间旧→新列出各方之间的消息：`kind`（message / new-session / report / question / done / attention / user-notice）、`from` / `to`（地址、显示名、会话）、`chainId`、`hop`、`delivery`（pending / delivered / queued / held / rejected / failed / dropped / expired）、`heldReason`、正文（去掉说明）。

## 6. 叫醒规则：只按用户的要求

叫醒 webhook 接入方只有两条路，都要用户明确要求过（2026-11-18 起；此前“派过活就叫醒、等审批一律叫醒”的规则已取消）：

1. **agent 主动调用**：`agent.ask` / `agent.notify` 送给 webhook 接入方时叫醒（送给谁见 §5½：写了 `--to webhook`，或最近给这个会话派活的是 webhook 接入方）。给用户的消息在找不到用户最近输入的会话时也叫醒 webhook 接入方（`user.report` / `user.ask` / `chain.held`）。
2. **订阅**：webhook 接入方按用户的话执行 `msgbox watch <session> --on <done,attention> [--once]`，或派活时带 `create/send --notify-on <done,attention>`（等同于对该会话挂一个 `--once` 订阅）。
   - `done`：该会话一轮做完（`session.idle`）时叫醒。
   - `attention`：该会话在等审批或提问（`session.needs_attention`）时叫醒。Claude 桥会细分，摘要为 `session is waiting for approval` 或 `session is asking the user a question`；ZCode 分不清，摘要为 `session needs attention`。
   - `--once`：订阅含 `done` 时在第一次做完后自动结束（期间的 attention 照常叫醒、不结束它）；只订 `attention` 时在第一次叫醒后结束。不加 `--once` 一直有效，直到 `unwatch`。
   - 同一订阅者再次 `watch` 同一会话会覆盖它原来的订阅；`msgbox watches` 查看全部。`watch` 不带 `--on` 等于 `--on done`。

没有订阅的会话，做完、等审批、提问都**不叫醒**，事件照常入库，webhook 接入方可用 `msgbox events` 查。

### 多方订阅：谁订就提醒谁（2026-11-23）

一个会话可以被多方订阅，订阅表的主键是（被盯的会话，订阅者）。会话停下或等处理时，hub 逐个订阅者判断：

- 订阅者是 **webhook 接入方**（`webhook`，旧库的 `dispatcher`、`webhook` 升级时改名）：走 webhook 叫醒，规则同上。
- 订阅者是**用户**（`user`）：提醒进用户收件箱，再由用户最近输入的会话转告。
- 订阅者是**某个会话**（`claude:…` / `zcode:…`）：hub 把提醒作为一条消息送进那个会话，例如“ZCode 会话 zcode:s1 这一轮做完了（已停稳，没有后台任务）（你订阅了它的做完提醒）。”，有扩展上下文时换行附带停下原因/错误说明、审批工具与可选项、未结束后台任务名或最后回复短摘要；末尾 `<msgbox_reminder>` 写 `--kind done` 或 `--kind attention`。出错中断（`session.idle` + `kind:"error"`）同时匹配 `done` 与 `attention` 订阅且穿透 `background>0` 暂停静默。不叫醒 webhook 接入方，记录在 `msgbox talks` 里（kind 为 `done` / `attention`）。
- 订阅者是谁：`watch` 不写 `--for` 时，在会话里运行就是那个会话，否则是 webhook 接入方。`--for webhook|用户|<会话>|<身份名>|我` 可以替别人挂或取消。`unwatch` 只取消指定订阅者的，`--all` 取消全部。
- 派活带 `--notify-on`：发送方是会话（带 `fromSession`）时订给发送方，否则订给 webhook 接入方。
- once、暂停、兜底、去重都按订阅者各自算：一个订阅者的 once 结束不影响别人；去重只看这一轮 notify/ask 有没有送到**这个**订阅者（送 webhook 接入方的看没送去别处的，送会话的看 `routedTo` 是不是它）。
- 事件的 `wake` 记总结论（webhook 接入方叫醒了记 `woke`，只提醒了会话记 `peer`，都没有记第一个原因），有两个以上订阅者时 `wakeDetail` 记每个订阅者各自的结论。
- 订阅者不能是 `webhook:…` 这种会话（webhook 接入方没有会话），也不能是被盯的会话自己。

**暂停不算做完**：桥在 `session.idle` 里报停下时仍在跑的后台任务数（`data.background`：ZCode 数 readRows 里仍在跑的后台子 agent（行状态 running）和后台命令。ZCode 不把后台任务登记开放给插件，后台命令的行一启动就是 success，所以桥 0.4.4 起按任务 id 对上结束记录（回流轮、TaskStop、TaskOutput 读到的终态），先剔掉启动超过 1 小时的；对不上、又不是最近一轮启动的，可能已在会话忙时结束（这种通知插进当前轮，行里不留痕迹），记在 `data.backgroundUnsure`，不算在跑；Claude 取 Stop 钩子的 `background_tasks`，不含定时唤醒）。`background>0` 表示主 agent 停下等后台回流：**不叫醒、不消耗 `--once`**（日志 `webhook.paused`）。暂停超过 10 分钟，hub 向 ZCode 桥实时复查后台数（每 10 分钟最多一次，含没订阅的会话，只看 3 天内）；复查为 0 且不在运行，就补记一条 `data.kind:"recheck"` 的停下事件，按正常“做完”规则处理（结论 `stale-resolved`），纠正旧插件误算或回流漏报。暂停超过 60 分钟仍没有新的状态事件，hub 兜底叫醒一次，摘要为 `session paused for background tasks and has not resumed`；兜底结论记在事件上，hub 重启不会重复兜底。读不到后台数（旧桥）时按真停下处理。

**ZCode 重启清空暂停**（ZCode 桥 0.3.7+）：桥握手带 `hostPid`（ZCode 主进程 pid，即插件进程的 ppid；更新插件只换插件进程，主进程不变）。hub 发现同一个桥的 `hostPid` 和上次不同，就认定 ZCode 重启过：重启前停下暂停的每个 ZCode 会话补记一条 `data.kind:"restart"` 的停下事件，按正常“做完”规则处理（有订阅才叫醒，摘要 `host restarted; background tasks of this paused session were stopped`），原暂停事件结论记为 `stale-resolved`。hub 在握手回执里返回 `hostStartedAt`，桥之后数后台任务时不再计入早于它启动的任务。第一次见到 `hostPid` 时不知道 ZCode 何时启动，什么都不动。

**去重**：同一会话这一轮里 agent 已经 `notify`/`ask` 叫醒过 webhook 接入方，这一轮结束的“做完”就不再叫醒（日志记 `webhook.absorbed`；`--once` 订阅照样算用掉）。判断依据是事件表：该会话上一个真停下的 `session.idle`（暂停的不算）之后、本次之前有没有 `agent.ask/notify`（6 小时内）。去重要求两边会话引用一致：Claude 工具自动带本会话；ZCode 里由 `ZCODE_SESSION_ID` 自动补（见 §3）。不带会话的 notify/ask 无法去重。

其他：

- `bridge.online/offline` 不叫醒（补发任务、`msgbox hosts` 可见即可）。
- 防抖：同会话同类型 60 秒内合并为一次 POST；合并不删事件历史（`msgbox events` 完整保留）。
- webhook 正文：`{"type","session","summary","suggestedAction","at"}`。`summary` 对 `session.idle`/`needs_attention`/`agent.ask` 为受控短语；仅 `agent.notify` 取调用方文本（先去 Unicode 控制字符、再按码点截前 200 字）。正文都不含会话全文，不进日志；webhook 接入方需要细节时自己 `msgbox read` 或 `msgbox events --since <id>`。认证为 `Authorization: Bearer <MSGBOX_WEBHOOK_KEY>`。
- 配置在每次发送前解析：Windows 上 `MSGBOX_WEBHOOK_URL`/`MSGBOX_WEBHOOK_KEY`以注册表 `HKCU\Environment` 为准、缺失回退进程环境（非 Windows 只读进程环境）。成功路径上配置最多缓存 60 秒，故更换地址/密钥后最长 60 秒内仍用旧配置；任一次非 2xx 或网络错误立即作废缓存，下一次发送前（含重试）重新读取配置，无需重启 hub。
- 发送失败（HTTP 非 2xx、超时、连接异常）入 SQLite 队列；5xx 与网络错误按指数退避重试，自首次入队 24 小时后放弃。400/401/403/404 每次重试前重读配置，最多额外重试 3 次，仍失败则结束该队列项（记受控日志 `webhook.gave-up`，带 httpStatus/attempts），后续补发（含重启后）不再发送。hub 重启后其余未决项自动补发。队列只存 POST 正文，不存 URL/key。
- 未配置 `MSGBOX_WEBHOOK_URL`/`MSGBOX_WEBHOOK_KEY` 时：只记日志、不报错、不发 POST，事件与 ask/notify 照常工作。

### 值班会话保活与离线兜底（2026-11-24）

Claude 这边只有值班会话连着 hub。桌面 app 退出时所有会话都会停下，重开后不会自动恢复，值班会话停着，发给 Claude 会话的消息就一直排队（2026-11-23 晚就这样卡了一夜）。

- **插件自动唤醒（Claude 插件 0.3.7）**：值班会话把自己的桌面会话 id 记在插件存储里。其他每个开着的 Claude 会话每分钟问一次 hub；`claude-bridge` 离线超过 2 分钟，就给值班会话发一条短消息，桌面 app 收到消息会把它重新拉起来。所有会话合计 10 分钟最多唤醒一次。前提是 app 开着、至少有一个 Claude 会话在跑。
- **hub 兜底提醒**：某宿主有任务排队超过 5 分钟、又没有在线的派活桥（只报事件的 `claude-events` 不算），hub 记一条 `host.stuck` 事件（`data: {host, queued, oldestAt}`）并叫醒 webhook 接入方；还没恢复每 2 小时再提醒一次，恢复后清零。`host.stuck` 只能由 hub 自己记录，桥上报的一律跳过。

## 7. 隔离测试

```
# 在仓库根目录运行
node --test "test/*.test.js"
```

- 每个测试用独立临时目录设 `MSGBOX_DATA_DIR`；hub、假桥、假 webhook 全部监听 port 0 随机端口；不触碰真实 `%USERPROFILE%\.msgbox`，不依赖固定 47831。
- webhook 配置读取测试全部注入假值/读取桩，**不读取**真实 `MSGBOX_WEBHOOK_URL`/`MSGBOX_WEBHOOK_KEY` 或真实注册表值。
- `MSGBOX_CALL_WAIT_MS` 仅用于把 CLI 子进程测试的提交等待缩短到毫秒级；生产使用无需设置。
- 日志哨兵（`test/logging.test.js`）用专用标记验证日志零命中 prompt/正文/令牌/URL/密钥。
- 注意：Windows 上 `child.kill()` 无法触发子进程的 SIGINT 处理器，serve 的优雅停止路径靠真实控制台 Ctrl+C 验证。

## 8. 安全边界

- hub 只监听 `127.0.0.1`；Host 头仅接受本机端口；所有请求 `Authorization: Bearer <token>`（timingSafeEqual 比较）；请求体上限 1 MiB。
- `hub.json` 仅当前用户可读；令牌不进日志。
- 日志白名单只含动作、引用（taskId/bridgeId/host/会话引用）、耗时、受控错误码与 HTTP 状态码；异常原文、宿主自由文本 reason 一律不落日志。
- webhook URL/key 只在发送时使用，不打印、不入库、不进队列。
- 不自动审批、不代批；宿主 `needs_attention` 一律转告（叫醒）webhook 接入方。

## 9. 联调入口（正式桥）

正式 ZCode 桥插件位于 `msgbox/zcode-bridge/`：读 `%USERPROFILE%\.msgbox\hub.json` 连 hub，`hello` 后长轮询领取任务，事件订阅 `ctx.sessions.onDidChangeList`。插件清单声明 `sessions.read`/`sessions.write`/`sessions.fullAccess`（0.2.1 起；`fullAccess` 为 yolo 所需且需用户重新授权；hosts 报告的是清单声明而非已授权状态）。安装步骤见 [zcode-bridge/README.md](../zcode-bridge/README.md)。

Antigravity 插件位于 `antigravity-bridge/`。复制到 `%USERPROFILE%\.gemini\config\plugins\msgbox-bridge` 后，本机 2.38.0 会自动发现插件、加载 Skills 和 Rules，并启动 sidecar。在 **Plugins → Installed → Msgbox → Automations → Msgbox bridge** 确认 **Running**；仅在已停用时开启，该页面也提供 **Restart**。配置和日志位置见 [插件说明](../antigravity-bridge/README.md)。桥随 App 运行，App 必须保持打开。`msgbox hosts` 应显示 `antigravity` 在线。

Antigravity 支持 `list`、摘要和忙闲的 `read`、`create`、`send`、`rename`、`archive`、`pin`、`wait`、`models`。`create --project` 对应 `projectId`，`create --model` 透传。`read --messages`、审批回答、打断、切权限模式、修改已有会话模型、聚焦和系统通知均未接入，调用前查看握手声明的能力。消息发送后的完成提醒依赖运行状态变化，具体投递限制以插件说明和真机验收结论为准。

桥通过 sidecar 的 `agentapi send-message --as-user` 发送，投递跟随 App 的 Queued messages 设置。完成事件通过轮询 `runState` 的运行到空闲变化上报。桥仅声明 `events.idle`，用户手动输入与其他会话消息的来源事件暂未接入。

联调时常用的 hub 侧命令序列：

```
msgbox serve
msgbox status                       # 桥应显示 online
msgbox create --host zcode --prompt-file prompt.txt
msgbox task <taskId>                # 查回执与结果
msgbox hosts / list / read / events
```

## 启动与常驻（Windows）

下面的命令都在仓库根目录（clone 下来的 `msgbox` 文件夹）里运行，新开终端时先 `cd` 过去。用 msgbox 时 hub 要一直运行：它停着时，任务会排队等它，但宿主报来的“做完了”等事件会丢，webhook 接入方也就收不到通知。同一时间只能有一个 hub（占用 47831 端口，第二个会启动失败）。

**不要让 AI 助手在它自己的会话里启动 hub**：会话结束时后台进程会被一起停掉。请用下面任一种方式自己启动。

### 方式一：前台运行（调试用）

打开普通终端（Windows Terminal / PowerShell）：

```powershell
node bin/msgbox.mjs serve
```

输出 `{"ok":true,"command":"serve","port":47831,"state":"listening"}` 即启动成功。窗口要一直开着，关窗或 Ctrl+C 即停止。

下一行 `管理页面：…` 就是管理页链接，Ctrl+单击即可在浏览器打开。后台运行时没有这行，改用 `msgbox ui` 打开。

### 管理页（/ui）

以查看为主的网页；“给你的”“已扣下”“身份”“接入”四处可以操作：

- **各方（左侧栏）**：各宿主（ZCode、Claude Code、dsh……）的插件在线、离线（红）、有新版（琥珀）还是没接过（灰），各桥的版本和最后心跳（Claude 的事件桥只在有事时连一下，不算离线），指到它们会话的名字；webhook 接入方（webhook 是否配置、最近一次叫醒）；你（最近在哪个会话输入，给你的消息现在由谁转告）。点一方，会话和事件都只看与它有关的；再点一次取消。窄屏时侧栏叠到上面。「接入」页有自己的接入方列表，这一页不显示左侧栏。
- **会话**：每个会话现在是在跑、暂停等后台、已停下还是等你处理；订阅了什么；最近一次叫醒结论。点一行只看它的事件。“现在”取两者中较新的：hub 按事件推的阶段（最近一次停下之后又有你的输入、它自己的 notify/ask、或有 create/send/answer 送进去，就算在跑；`/api/session-state` 同样如此，在跑不算停稳），和每 15 秒向在线的桥问一次的实时状态（宿主重新开始跑时不报事件，比如在应用里点了批准，要靠它）。ZCode 的 `listSessions` 状态是上一轮的保存结果、永远不会是“在跑”，所以 ZCode 桥 0.4.3 起用 `onDidChangeList` 的实时状态覆盖它，每行带 `statusSource`（`live` / `saved`）；页面只信 `live`，`saved` 的“空闲”不作数。主 agent 空闲而读不到后台任务数时显示“已停下”，提示里写明后台可能还有任务，不再按更新时间猜。
- **时间线**：新的在上，混排两类记录。**事件**写明 hub 的结论：叫醒了 webhook 接入方、交给了你，或为什么没叫醒（暂停、没订阅、已去重、合并、推送失败……）。**转发**是经 hub 送进某个会话的消息（create/send、回报、提问、转告）：谁 → 谁、第几跳、正文（不含 `<msgbox_reminder>`，长的可展开）、有没有送到（已送达 / 排队中 / 等回执 / 重试中 / 被扣下 / 已丢弃 / 被拒及原因 / 出错 / 过期）。
- **给你的**：各方发给你的回报和提问，转告到了哪个会话、第几次；“标为已看到”等于 `msgbox ack`。下面的**已扣下**列出防死循环扣下的消息，可以放行或丢弃。
- **身份**：给某一方起名字、加别名、写说明，或删除；和 `msgbox identity` 一样。会话页没起名的会话旁有“起名”，点了直接预填指向。
- **接入**：左边列出各接入方（要处理的在前，没接的灰色，Codex 先占一格），右边是选中那个的详情：
  - **状态和诊断**：每座桥在不在线、版本、心跳、宿主何时启动、可切的权限档位；自动检查装的插件是否比仓库里的旧（ZCode、Claude、Antigravity 安装时会复制一份，只改仓库不生效）、有没有消息在排队等它、日志在哪。“测一下”（`POST /api/connect/test`）给它的常驻桥派一个只读的 `list`（limit 1），15 秒内没被领走就作废，不留到以后执行。
  - **能做什么**：按插件握手声明逐项标能 / 有限 / 不能，有限的写明条件。
  - **怎么接入**：安装、更新、卸载三个页签，内容现读各插件 README 的「接入方法」，`<仓库目录>` 和 `$PWD` 换成本机仓库路径。“复制提示词”把步骤、仓库路径和规则打包，贴给这台电脑上能执行命令的 agent 去做；标了【要你做】的步骤要在界面里操作，agent 会停下来交给你。
  - **一键安装**：Antigravity、Codex、Claude、dsh 的“安装 / 更新”页签上有按钮（`POST /api/connect/install {host}`），hub 只执行写死的那几步（复制插件目录、`codex-bridge/install.mjs`、`claude plugin …` 和放行一个只读工具、`dsh plugin --profile desktop add`），逐步显示结果，再列出要你在界面里做的步骤。ZCode 只能在它自己的界面里装，页面给出可复制的市场目录。Codex 插件装上后，hub 几秒内自动拉起桥，不用重启。
  - **局限**：现读各插件 README 的「局限」。
  - 数据来自 `GET /api/connect`。webhook 接入的“怎么接入”就是原来的五步向导，复制给接入方的常驻指令、被叫醒时的步骤和技能，现读 `docs/webhook/` 里的原文；填地址和密钥时由 hub 写进当前用户的环境变量（`POST /api/webhook/config`，值经 PowerShell 标准输入传，不进命令行、不进日志），页面只能写、读不回来，只显示地址的域名；“发测试推送”（`POST /api/webhook/test`，一分钟最多 5 次）发一条 `type:"webhook.test"`，不入重试队列、不记事件，页面显示状态码、耗时和失败原因（连不上 / 超时 / 证书 / 密钥不对 / 地址不对）。
- **怎么读**：右上角按钮打开一张悬浮小卡片，列出所有结论的含义，可以一直开着对照，Esc 或 × 关闭。

页面本身不含数据、不需要令牌；数据经 `/api/overview` 带令牌读取。令牌从链接 `#token=` 读入当前标签页后立即从地址栏抹掉（`#` 后的内容不会发给服务器）。

### 方式二：后台运行（不占窗口）

```powershell
# 启动
Start-Process node -ArgumentList 'bin\msgbox.mjs','serve' -WindowStyle Hidden   # 工作目录默认就是当前目录

# 停止
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'msgbox\.mjs.+serve' } | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

### 方式三：双击 msgbox-hub.exe

`msgbox-hub.exe`（Release 里下载；源码和构建见 [tools/launcher](../tools/launcher/README.md)）做的就是方式二，再加几件事：就绪后自动打开管理页；hub 已在跑时不起第二个，弹窗问打开管理页还是停止 hub（`msgbox-hub.exe --stop` 直接停止）。放在仓库根目录时用仓库的文件；单独一个 exe 时释放自带的程序文件到 `%USERPROFILE%\.msgbox\app` 再启动，换新版 exe 就是升级。仍需本机装 Node.js 24+。

### 不开机自启

msgbox 不设开机自启（用户的要求）：需要时用方式一或方式二手动启动，例如做一个桌面快捷方式指向方式一的命令。以前按旧文档建过 `msgbox-hub` 计划任务的，可以用 `schtasks /delete /tn "msgbox-hub" /f` 删掉。

### 检查与重启

```powershell
node bin/msgbox.mjs status   # hub 是否在跑、各桥是否在线
```

- 运行文件在 `%USERPROFILE%\.msgbox\`（`hub.json` 令牌、`msgbox.sqlite`、`cli.txt`、可选的 `config.json`、`logs\`）。
- 修改了 `MSGBOX_WEBHOOK_URL` / `MSGBOX_WEBHOOK_KEY` 后无需重启 hub：成功路径上配置最多缓存 60 秒，失败会立即作废缓存并在下次发送前重读（见 §6）。
- hub 重启后，ZCode 桥会在 30 秒内自动重新连上，不用重启 ZCode。
