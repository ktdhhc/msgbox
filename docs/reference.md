# msgbox — 本机 hub ＋ CLI（Grok / 宿主 agent 的调度中枢）

msgbox 在单台 Windows 机器上提供：

- **hub**（`msgbox serve`）：本机 HTTP 服务，持久化任务、事件、桥与 webhook 发送队列；
- **CLI**（`msgbox <命令>`）：Grok 或宿主 agent 通过它向宿主（当前为 zcode）提交调用、查询任务、读取会话、关注会话、主动提问（`ask`）或主动汇报/定时回调（`notify`）；
- **叫醒**：会话事件符合条件时通过 webhook POST 叫醒 Grok，失败后持久化重试。

零第三方依赖（Node ≥ 24 内置 `node:http` / `node:sqlite` / `node:test`），ESM 纯 JS。

正式的 ZCode 宿主桥插件在 **`msgbox/zcode-bridge/`**（票03 交付）。安装、授权、重启 ZCode 与真机联调步骤由主管提供、用户执行；本 README 只覆盖 hub 与 CLI。

---

## 1. 运行时文件

`MSGBOX_DATA_DIR` 环境变量覆盖全部运行文件位置，默认 `%USERPROFILE%\.msgbox\`（不放 AppData：MSIX 打包应用启动的进程写 AppData 会被重定向到私有目录，其他程序看不到）：

| 文件 | 内容 |
|---|---|
| `hub.json` | `{ port, token }`。首次启动生成 32 字节随机令牌；仅当前用户可读（Windows icacls 去继承）。CLI 与桥都从这里发现连接。 |
| `msgbox.sqlite` | 任务、事件、桥、关注列表、webhook 发送队列（WAL 模式，跨重启保留）。 |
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
msgbox read <session> [--messages] [--limit <n>]   默认摘要视图；--messages 读最近消息
msgbox brief <session>                             进展快照：阶段（running/waiting-you/paused/stopped）、后台任务、最后一段回复及时间、之后的工具调用
msgbox create --host <h> (--prompt <t> | --prompt-file <p> | --prompt -)
            [--project <id>] [--model <id>] [--mode <build|guarded|yolo>]
            [--notify-on <done,attention>] [--from <称呼>] [--no-identity]
            新建会话并提交首条 prompt；--mode 与 --project 互斥
msgbox send <session> (--prompt <t> | --prompt-file <p> | --prompt -)
            [--model <id>] [--notify-on <done,attention>] [--from <称呼>] [--no-identity]  续发到已有会话
            （create/send 正文末尾由 hub 附身份说明，见 §5½）
msgbox mode <session> <build|guarded|yolo>          切换插件项目会话的权限模式
msgbox rename <session> --title <新名字>             改会话标题（ZCode 桥 0.3.8+、Claude 桥 0.3.2+）
msgbox wait <taskId|operation...> [--host <h>] [--timeout <ms>] [--mode any]
msgbox wait <session> --command <commandId> [--timeout <ms>]  无需 JSON 等宿主操作
msgbox task <taskId>                               查单个任务当前状态
msgbox watch <session> [--on <done,attention>] [--once] [--for <调度员|会话|我>]  订阅：会话做完/等处理时提醒订阅者
msgbox unwatch <session> [--for <调度员|会话|我> | --all]   取消某订阅者的（或全部）订阅
msgbox watches [--session <session>]                       列出订阅（可只看一个会话）
msgbox whoami                                      我是谁、各方称呼（含别名）与在线情况
msgbox events [--since <id>]                       事件历史（持久化递增 ID）
msgbox ask "<问题>" [--session <session>] [--to 调度员]     宿主 agent 主动提问，等对方决定
msgbox notify "<内容>" [--session <session>] [--to 调度员]  宿主 agent 主动汇报/定时回调，不要求决定
msgbox talks [--session <session>] [--limit <n>]  各方直接沟通的记录（产品经理 ↔ 施工方，不经调度员）
msgbox ui                                          用默认浏览器打开管理页（链接带令牌，不打印令牌）
```

`ask`/`notify` 未给 `--session` 时，若环境变量 `ZCODE_SESSION_ID`（ZCode 给 agent 运行的命令设置）是 `sess_…`，自动补 `--session zcode:<id>`；在 Claude Code 桌面端里跑（`CLAUDECODE=1`）则用 `CLAUDE_CODE_HOST_SESSION_ID`（`local_…`）补 `claude:<id>`。hub 靠它去重，也靠它决定回报送给谁（见 §5½“各方直接沟通”）。

`ask` 与 `notify` 都叫醒 Grok（无需订阅），区别是：`ask` 提问等 Grok 决定，摘要为受控短语；`notify` 汇报状态/定时回调，摘要取调用方内容（先去 Unicode 控制字符，再按码点截前 200 字），内容必填但不会写入日志。两者的 `suggestedAction` 都能用 `msgbox events --since <id-1>` 取回本事件。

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
| webhook 配置读取 | Windows 逐项注册表优先 | `GROK_WEBHOOK_URL` / `GROK_WEBHOOK_KEY` 两处都有值时以注册表 `HKCU\Environment` 为准，缺失回退进程环境；非 Windows 只读进程环境。成功路径最多缓存 60 秒，任一次非 2xx 或网络错误立即作废缓存、下次发送前重读，无需重启 hub |

`read`/`send` 未给 `--host` 时从会话引用的 `<host>:` 前缀派生宿主。`create`/`send` 的 `--model <id>` 取自 `models` 返回的 `id` 字段（原样填入，含斜杠不拆）；`models --query` 按 `providerName` 或 `modelId` 子串过滤（CLI 侧过滤，桥始终无参调用宿主模型列表）：

```
msgbox models --host zcode --query glm
# {"ok":true,...,"status":"done","result":{"models":[{"id":"vendor/glm-4.5-air","providerId":"vendor","modelId":"glm-4.5/air","providerName":"Vendor LLC",...}]}}
msgbox create --host zcode --prompt "hi" --model vendor/glm-4.5-air
msgbox send zcode:s1 --prompt "again" --model vendor/glm-4.5-air
```

Claude 宿主（桥 0.2.0 起）同样支持 `models --host claude` 与 `send --model <id>`：id 是桌面端模型选择器里的名字（如 `claude-sonnet-5-5`），没有 `/`；`send --model` 先切目标会话的模型（从下一轮起生效）再发消息，切换被拒或 id 无效时不发，回执 `reason` 为 `model-denied` / `model-invalid`。Claude 不支持 `create`，也不支持 `mode`。

**权限模式**（`create --mode` 与 `mode` 命令）：三档文案与宿主权限菜单一致——

- `build`（默认）：按规则询问，变更前确认。
- `guarded`：自主执行，普通操作免确认，危险操作前单次确认。
- `yolo`：完全访问，不再询问。需要插件清单声明 `sessions.fullAccess` 并经用户授权；未声明报 `not-declared`，声明未授权报 `not-granted`。清单声明不等于已授权：0.2.1 新增 `sessions.fullAccess` 后旧授权会回到待授权状态，用户需在 ZCode 里**重新授权**后 yolo 才可用（无论走 `create --mode yolo` 还是 `mode <session> yolo`）。

`mode` 仅适用于插件项目内的会话（非插件项目报 `forbidden`）。`plan` 是宿主的单独开关，插件接口不开放；旧草稿回显值 `edit` 同样不可切换。`create --mode` 与 `--project` 互斥：带 `--mode` 时必须省略 `--project`，否则在提交前报 `mode-requires-plugin-project`（无法核实显式项目是否插件项目；省略 `--project` 即落在插件项目）；不带 `--mode` 的显式 `--project` 旧用法保留。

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
| `done`（任务状态） | **桥回执到达**（任何回执都算 done）。不代表宿主已执行完；真正的完成信号是随后的 `session.idle` 事件（订阅了 done 才会叫醒 Grok，见 §6）。 | hub |
| `failed` / `expired` | 重试耗尽 / 24 小时总寿命到期。 | hub |

要点：`msgbox create/send` 退出码 0 且 `status:"done"` 只说明**拿到了桥回执**；回执是不是 `accepted` 要看 `result`。`done ≠ 执行完成`。

## 5½. 各方身份与称呼

角色表在 `src/roles.js`，hub 是唯一来源：

| 正式称呼 | 别名（容错识别用） | 宿主 |
|---|---|---|
| 调度员 | 调度bot、调度 bot、Grok bot、Grok、调度 | grok（经 webhook 叫醒，没有桥） |
| 产品经理 | PM、Claude Code、Claude | claude |
| 施工方 | ZCode、施工 | zcode |

- `msgbox whoami`（`GET /api/whoami`）：调用方的角色（按 `ZCODE_SESSION_ID` / `CLAUDECODE` 推断宿主）＋整张角色表与各宿主在线情况。
- 桥在 `/bridge/hello` 带 `role`（必须是表内角色 id：`dispatcher`/`pm`/`builder`），没带或不认识的按 host 默认映射；`/api/hosts`、`/api/overview` 里每个桥都带 `role`。zcode-bridge 0.3.6、msgbox-claude-bridge 0.3.1 起声明角色。
- **转发身份说明**：hub 转发进会话的每条正文（`create`/`send`，以及代送的回报/提问）末尾附两行伪命令，包在 `<msgbox_reminder>` 里：

  ```
  <msgbox_reminder>
  msgbox recv [--kind report|question] --from <发送方> [--session <发送方会话> --direct] --as <收件方>
  msgbox reply notify|ask --to <回报送到哪>   或   msgbox reply send <发送方会话>
  </msgbox_reminder>
  ```

  含义写在两边插件的 skill 里（Claude：`skills/msgbox`；ZCode：`skills/msgbox-callback`），这里不再写回报命令，约 100–150 字。2026-11-20 前的转发记录是旧的多行 `[msgbox] 这条消息由…` 格式，读取时两种都认。已附过的不重复附；`--no-identity`（`identity:false`）单条关闭；hub 选项 `identityFooter:false` 全局关闭。
- 发送方：`--from <称呼>`（正式名/别名/id 都认，不认识报 `invalid-input`）；不写时按调用环境推断，推断不出按调度员。

### 各方直接沟通（不经调度员）

- 产品经理/施工方从自己会话里 `send`/`create`（Claude 里也可以用插件工具 `msgbox_send`）时，CLI 带上发送方会话（`fromSession`），hub 只在该会话所在宿主的角色就是发送方角色时才认。身份说明里 `recv` 带 `--session <发送方会话> --direct`，`reply` 是 `notify|ask --to <发送方会话>`；hub 代送的回报/提问带 `--kind report|question`，`reply` 是 `send <发送方会话>`。
- **回报送给谁**：会话调 `notify`/`ask` 时，hub 看送进这个会话的最近一条已送达转发（24 小时内）。它带发送方会话，就把回报/提问作为一条转发送进那个会话（任务表 `peerKind` = notify/ask），**不叫醒调度员、不抄送**，事件叫醒结论记 `peer`；否则照旧叫醒调度员。`--to 调度员`（`to:"dispatcher"`）强制送调度员。回执多带 `to`（对方角色）、`routedTo`（对方会话）、`taskId`。
- 送回去的回报不算“本轮已叫醒调度员”，不会吞掉调度员订阅的“做完”；但会吞掉那个会话自己订阅的“做完”（它已经收到回报了）。
- **调度员查记录**：`msgbox talks`（`GET /api/talks?session=&limit=`，默认 50、上限 500）按时间旧→新列出这些沟通：`kind`（message / new-session / report / question）、`from`/`to`（角色、称呼、会话）、送达情况、正文（去掉身份说明）。`--session` 只看发送方或收件方是它的。控制台时间线里也能看到这些转发。

## 6. 叫醒规则：只按用户的要求

叫醒 Grok 只有两条路，都要用户明确要求过（2026-11-18 起；此前“派过活就叫醒、等审批一律叫醒”的规则已取消）：

1. **agent 主动调用**：`agent.ask` / `agent.notify`（ZCode 里是 `msgbox ask/notify`，Claude 里是 `msgbox_ask` / `msgbox_notify` 工具）一律叫醒。用户在会话里说“做完告诉 Grok”“要我拍板就问 Grok”，agent 才会调用。
2. **订阅**：Grok 按用户的话执行 `msgbox watch <session> --on <done,attention> [--once]`，或派活时带 `create/send --notify-on <done,attention>`（等同于对该会话挂一个 `--once` 订阅）。
   - `done`：该会话一轮做完（`session.idle`）时叫醒。
   - `attention`：该会话在等审批或提问（`session.needs_attention`）时叫醒。Claude 桥会细分，摘要为 `session is waiting for approval` 或 `session is asking the user a question`；ZCode 分不清，摘要为 `session needs attention`。
   - `--once`：订阅含 `done` 时在第一次做完后自动结束（期间的 attention 照常叫醒、不结束它）；只订 `attention` 时在第一次叫醒后结束。不加 `--once` 一直有效，直到 `unwatch`。
   - 同一订阅者再次 `watch` 同一会话会覆盖它原来的订阅；`msgbox watches` 查看全部。`watch` 不带 `--on` 等于 `--on done`。

没有订阅的会话，做完、等审批、提问都**不叫醒**，事件照常入库，Grok 可用 `msgbox events` 查。

### 多方订阅：谁订就提醒谁（2026-11-23）

一个会话可以被多方订阅，订阅表的主键是（被盯的会话，订阅者）。会话停下或等处理时，hub 逐个订阅者判断：

- 订阅者是**调度员**（`dispatcher`）：照旧走 webhook 叫醒，规则同上。
- 订阅者是**产品经理/施工方的某个会话**（`claude:…` / `zcode:…`）：hub 把提醒作为一条消息送进那个会话，例如“施工方会话 zcode:s1 这一轮做完了（你订阅了它的做完提醒）。”，末尾 `<msgbox_reminder>` 写 `--kind done` 或 `--kind attention`。不叫醒调度员，记录在 `msgbox talks` 里（kind 为 `done` / `attention`）。
- 订阅者是谁：`watch` 不写 `--for` 时，在产品经理/施工方会话里运行就是那个会话，否则（调度员）是调度员。`--for 调度员`、`--for <会话>`、`--for 我` 可以替别人挂或取消，例如用户让产品经理“帮调度员挂上这个会话的订阅”。`unwatch` 只取消指定订阅者的，`--all` 取消全部。
- 派活带 `--notify-on`：发送方是产品经理/施工方会话（带 `fromSession`）时订给发送方，否则订给调度员。
- once、暂停、兜底、去重都按订阅者各自算：一个订阅者的 once 结束不影响别人；去重只看这一轮 notify/ask 有没有送到**这个**订阅者（送调度员的看没送去别处的，送会话的看 `routedTo` 是不是它）。
- 事件的 `wake` 记总结论（调度员叫醒了记 `woke`，只提醒了会话记 `peer`，都没有记第一个原因），有两个以上订阅者时 `wakeDetail` 记每个订阅者各自的结论。
- 订阅者不能是调度员宿主的会话，也不能是被盯的会话自己。旧库升级时原有订阅都归调度员。

**暂停不算做完**：桥在 `session.idle` 里报停下时仍在跑的后台任务数（`data.background`：ZCode 数 readRows 里 backgrounded 且 running 的子 agent/命令，Claude 取 Stop 钩子的 `background_tasks`，不含定时唤醒）。`background>0` 表示主 agent 停下等后台回流：**不叫醒、不消耗 `--once`**（日志 `webhook.paused`）。暂停超过 10 分钟，hub 向 ZCode 桥实时复查后台数（每 10 分钟最多一次，含没订阅的会话，只看 3 天内）；复查为 0 且不在运行，就补记一条 `data.kind:"recheck"` 的停下事件，按正常“做完”规则处理（结论 `stale-resolved`），纠正旧插件误算或回流漏报。暂停超过 60 分钟仍没有新的状态事件，hub 兜底叫醒一次，摘要为 `session paused for background tasks and has not resumed`；兜底结论记在事件上，hub 重启不会重复兜底。读不到后台数（旧桥）时按真停下处理。

**ZCode 重启清空暂停**（ZCode 桥 0.3.7+）：桥握手带 `hostPid`（ZCode 主进程 pid，即插件进程的 ppid；更新插件只换插件进程，主进程不变）。hub 发现同一个桥的 `hostPid` 和上次不同，就认定 ZCode 重启过：重启前停下暂停的每个 ZCode 会话补记一条 `data.kind:"restart"` 的停下事件，按正常“做完”规则处理（有订阅才叫醒，摘要 `host restarted; background tasks of this paused session were stopped`），原暂停事件结论记为 `stale-resolved`。hub 在握手回执里返回 `hostStartedAt`，桥之后数后台任务时不再计入早于它启动的任务。第一次见到 `hostPid` 时不知道 ZCode 何时启动，什么都不动。

**去重**：同一会话这一轮里 agent 已经 `notify`/`ask` 叫醒过 Grok，这一轮结束的“做完”就不再叫醒（日志记 `webhook.absorbed`；`--once` 订阅照样算用掉）。判断依据是事件表：该会话上一个真停下的 `session.idle`（暂停的不算）之后、本次之前有没有 `agent.ask/notify`（6 小时内）。去重要求两边会话引用一致：Claude 工具自动带本会话；ZCode 里由 `ZCODE_SESSION_ID` 自动补（见 §3）。不带会话的 notify/ask 无法去重。

其他：

- `bridge.online/offline` 不叫醒（补发任务、`msgbox hosts` 可见即可）。
- 防抖：同会话同类型 60 秒内合并为一次 POST；合并不删事件历史（`msgbox events` 完整保留）。
- webhook 正文：`{"type","session","summary","suggestedAction","at"}`。`summary` 对 `session.idle`/`needs_attention`/`agent.ask` 为受控短语；仅 `agent.notify` 取调用方文本（先去 Unicode 控制字符、再按码点截前 200 字）。正文都不含会话全文，不进日志；Grok 需要细节时自己 `msgbox read` 或 `msgbox events --since <id>`。认证为 `Authorization: Bearer <GROK_WEBHOOK_KEY>`。
- 配置在每次发送前解析：Windows 上 `GROK_WEBHOOK_URL`/`GROK_WEBHOOK_KEY` 以注册表 `HKCU\Environment` 为准、缺失回退进程环境（非 Windows 只读进程环境）。成功路径上配置最多缓存 60 秒，故更换地址/密钥后最长 60 秒内仍用旧配置；任一次非 2xx 或网络错误立即作废缓存，下一次发送前（含重试）重新读取配置，无需重启 hub。
- 发送失败（HTTP 非 2xx、超时、连接异常）入 SQLite 队列；5xx 与网络错误按指数退避重试，自首次入队 24 小时后放弃。400/401/403/404 每次重试前重读配置，最多额外重试 3 次，仍失败则结束该队列项（记受控日志 `webhook.gave-up`，带 httpStatus/attempts），后续补发（含重启后）不再发送。hub 重启后其余未决项自动补发。队列只存 POST 正文，不存 URL/key。
- 未配置 `GROK_WEBHOOK_URL`/`GROK_WEBHOOK_KEY` 时：只记日志、不报错、不发 POST，事件与 ask/notify 照常工作。

### 值班会话保活与离线兜底（2026-11-24）

Claude 这边只有值班会话连着 hub。桌面 app 退出时所有会话都会停下，重开后不会自动恢复，值班会话停着，发给 Claude 会话的消息就一直排队（2026-11-23 晚就这样卡了一夜）。

- **插件自动唤醒（Claude 插件 0.3.7）**：值班会话把自己的桌面会话 id 记在插件存储里。其他每个开着的 Claude 会话每分钟问一次 hub；`claude-bridge` 离线超过 2 分钟，就给值班会话发一条短消息，桌面 app 收到消息会把它重新拉起来。所有会话合计 10 分钟最多唤醒一次。前提是 app 开着、至少有一个 Claude 会话在跑。
- **hub 兜底提醒**：某宿主有任务排队超过 5 分钟、又没有在线的派活桥（只报事件的 `claude-events` 不算），hub 记一条 `host.stuck` 事件（`data: {host, queued, oldestAt}`）并叫醒调度员；还没恢复每 2 小时再提醒一次，恢复后清零。`host.stuck` 只能由 hub 自己记录，桥上报的一律跳过。

## 7. 隔离测试

```
cd <仓库根>
node --test "test/*.test.js"
```

- 每个测试用独立临时目录设 `MSGBOX_DATA_DIR`；hub、假桥、假 webhook 全部监听 port 0 随机端口；不触碰真实 `%USERPROFILE%\.msgbox`，不依赖固定 47831。
- webhook 配置读取测试全部注入假值/读取桩，**不读取**真实 `GROK_WEBHOOK_URL`/`GROK_WEBHOOK_KEY` 或真实注册表值。
- `MSGBOX_CALL_WAIT_MS` 仅用于把 CLI 子进程测试的提交等待缩短到毫秒级；生产使用无需设置。
- 日志哨兵（`test/logging.test.js`）用专用标记验证日志零命中 prompt/正文/令牌/URL/密钥。
- 注意：Windows 上 `child.kill()` 无法触发子进程的 SIGINT 处理器，serve 的优雅停止路径靠真实控制台 Ctrl+C 验证。

## 8. 安全边界

- hub 只监听 `127.0.0.1`；Host 头仅接受本机端口；所有请求 `Authorization: Bearer <token>`（timingSafeEqual 比较）；请求体上限 1 MiB。
- `hub.json` 仅当前用户可读；令牌不进日志。
- 日志白名单只含动作、引用（taskId/bridgeId/host/会话引用）、耗时、受控错误码与 HTTP 状态码；异常原文、宿主自由文本 reason 一律不落日志。
- webhook URL/key 只在发送时使用，不打印、不入库、不进队列。
- 不自动审批、不代批；宿主 `needs_attention` 一律转告（叫醒）Grok。

## 9. 联调入口（正式桥）

正式 ZCode 桥插件位于 `msgbox/zcode-bridge/`（票03）：读 `%USERPROFILE%\.msgbox\hub.json` 连 hub，`hello` 后长轮询领取任务，事件订阅 `ctx.sessions.onDidChangeList`。插件清单声明 `sessions.read`/`sessions.write`/`sessions.fullAccess`（0.2.1 起；`fullAccess` 为 yolo 所需且需用户重新授权；hosts 报告的是清单声明而非已授权状态）。安装目录、插件市场位置、重启 ZCode 与 SELFTEST 会话的操作步骤由主管提供，用户执行。

联调时常用的 hub 侧命令序列：

```
msgbox serve
msgbox status                       # 桥应显示 online
msgbox create --host zcode --prompt-file prompt.txt
msgbox task <taskId>                # 查回执与结果
msgbox hosts / list / read / events
```

## 启动与常驻（Windows）

hub 必须一直运行：它停着时，任务会排队等它，但宿主报来的“做完了”等事件会丢，Grok 也就收不到通知。同一时间只能有一个 hub（占用 47831 端口，第二个会启动失败）。

**不要让 AI 助手在它自己的会话里启动 hub**：会话结束时后台进程会被一起停掉。请用下面任一种方式自己启动。

### 方式一：前台运行（调试用）

打开普通终端（Windows Terminal / PowerShell）：

```powershell
node C:\1projects\message_box\msgbox\bin\msgbox.mjs serve
```

输出 `{"ok":true,"command":"serve","port":47831,"state":"listening"}` 即启动成功。窗口要一直开着，关窗或 Ctrl+C 即停止。

下一行 `管理页面：…` 就是管理页链接，Ctrl+单击即可在浏览器打开。后台运行时没有这行，改用 `msgbox ui` 打开。

### 管理页（/ui）

只读的网页，用来查看和判断问题：

- **各方（左侧栏）**：调度员（别名、webhook 是否配置、最近一次叫醒、最近推送是否失败），以及产品经理、施工方各自的插件在不在线、版本、最后心跳。点一方，会话和事件都只看与它有关的；再点一次取消。窄屏时侧栏叠到上面。
- **会话**：每个会话现在是在跑、暂停等后台、已停下还是等你处理；订阅了什么；最近一次叫醒结论。点一行只看它的事件。
- **时间线**：新的在上，混排两类记录。**事件**写明 hub 的结论：叫醒了调度员，或为什么没叫醒（暂停、没订阅、已去重、合并、推送失败……）。**转发**是经 hub 送进某个会话的消息（create/send）：谁 → 谁、正文（不含身份说明，长的可展开）、有没有送到（已送达 / 等回执 / 重试中 / 被拒及原因 / 出错 / 过期）。发送方记在任务表 `fromRole` 列；该列出现前的旧记录从正文里的身份说明推回。
- **怎么读**：右上角按钮打开一张悬浮小卡片，列出所有结论的含义，可以一直开着对照，Esc 或 × 关闭。

页面本身不含数据、不需要令牌；数据经 `/api/overview` 带令牌读取。令牌从链接 `#token=` 读入当前标签页后立即从地址栏抹掉（`#` 后的内容不会发给服务器）。

### 方式二：后台运行（不占窗口）

```powershell
# 启动
Start-Process node -ArgumentList 'C:\1projects\message_box\msgbox\bin\msgbox.mjs','serve' -WindowStyle Hidden

# 停止
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'msgbox\.mjs.+serve' } | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

### 方式三：登录 Windows 时自动启动（推荐长期使用）

```powershell
# 创建：登录时以当前用户、普通权限在后台启动
schtasks /create /tn "msgbox-hub" /sc onlogon /rl limited /f /tr "powershell -NoProfile -WindowStyle Hidden -Command node C:\1projects\message_box\msgbox\bin\msgbox.mjs serve"

# 不等重新登录，立即运行一次
schtasks /run /tn "msgbox-hub"

# 删除
schtasks /delete /tn "msgbox-hub" /f
```

### 检查与重启

```powershell
node C:\1projects\message_box\msgbox\bin\msgbox.mjs status   # hub 是否在跑、各桥是否在线
```

- 运行文件在 `%USERPROFILE%\.msgbox\`（`hub.json` 令牌、`msgbox.sqlite`、`logs\`）。
- 修改了 `GROK_WEBHOOK_URL` / `GROK_WEBHOOK_KEY` 后无需重启 hub：成功路径上配置最多缓存 60 秒，失败会立即作废缓存并在下次发送前重读（见 §6）。
- hub 重启后，ZCode 桥会在 30 秒内自动重新连上，不用重启 ZCode。
