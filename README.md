# msgbox

**让本机的多个 AI 编程助手会话互相发消息、派活、回报。**

msgbox 是一个跑在你自己电脑上的小型消息 hub。装上插件后，ZCode、Claude Code（桌面端）、DeepSeek Harness、Antigravity 等宿主里的会话可以直接给彼此发消息、交代任务、做完回报；不能装插件的宿主（例如云端的聊天机器人）可以经 webhook 接进来。hub 负责送达、排队、记录，并防止会话之间无休止地来回。

> A local, zero-dependency message hub that lets AI coding sessions (ZCode, Claude Code desktop, DeepSeek Harness, Antigravity, or anything reachable by webhook) send tasks and reports to each other on one Windows machine. Every party is just an address; there are no fixed roles.

- **不分角色**：hub 不默认区分模型或角色，每个会话只是一个地址。谁派活、谁干活、谁汇总，由你在对话里决定。
- **从哪来回哪去**：会话回报时不用写收件人，自动回给给它派活的那一方；你直接交代的，就回给你。
- **给你的消息找得到你**：要告诉你的事先进收件箱，再送进你最近亲手输入过的那个会话，由它原话转告。
- **防死循环**：没有你参与时，两个会话连续自动来回太多条就自动扣下，等你放行；你一插话就重新计数。
- **只在本机**：hub 只监听 `127.0.0.1`，唯一往外的连接是你自己配置的 webhook。
- **零依赖**：只要 Node.js 24+，不用 `npm install`。

> 状态：个人项目，实验性质。目前只支持 Windows，在 ZCode 4.0 和 Claude 桌面端上日常使用。

---

## 它是怎么工作的

```mermaid
flowchart LR
  subgraph PC["你的电脑"]
    hub["msgbox hub<br/>127.0.0.1:47831<br/>SQLite"]
    cli["msgbox CLI"]
    z["ZCode 插件<br/>(zcode-bridge)"]
    c["Claude Code 插件<br/>(claude-bridge)"]
    d["DeepSeek Harness 插件<br/>(dsh-bridge)"]
    a["Antigravity 插件<br/>(antigravity-bridge)"]
    ui["管理页 /ui"]
    z <--> hub
    c <--> hub
    d <--> hub
    a <--> hub
    cli --> hub
    ui --> hub
  end
  w["webhook 接入方<br/>(不能装插件的宿主)"]
  hub -- "webhook 叫醒 (HTTPS)" --> w
  w -- "在本机执行 msgbox 命令" --> cli
```

- 插件和 CLI 都主动连 hub，hub 不对外开端口。
- 宿主没开时，发给它的任务在 hub 里排队，上线后补发。
- 各方的插件技能都带同一份[沟通纪律](docs/prompts/hub-discipline.md)，告诉 agent 什么时候该回报、该问、该停。

### 地址

| 地址 | 是谁 |
|---|---|
| `zcode:sess_…` | ZCode 的一个会话 |
| `claude:local_…` | Claude Code 的一个会话 |
| `dsh:<id>` | DeepSeek Harness 的一个会话 |
| `antigravity:<id>` | Antigravity 的一个会话 |
| `webhook` | webhook 接入方（没有会话，经 webhook 叫醒） |
| `用户`（`user`） | 你的收件箱 |

可以给任何地址起名字、加别名：`msgbox identity 前端 --target zcode:sess_…`，或在管理页“身份”里改。之后在任何一方说“发给前端”，都指那个会话。

### 接入方式

| | ZCode 插件 | Claude Code 插件 | webhook 接入（兜底） |
|---|---|---|---|
| 适用 | ZCode 桌面端 4.0+ | Claude 桌面端（Code） | 不能装插件、或插件不兼容的宿主 |
| 运行位置 | ZCode 应用级插件，一份 | 每个打开的 Claude 会话各一份 | 宿主自己；hub 推 webhook 叫醒它，它在本机执行 `msgbox` 命令 |
| 谁执行任务 | 插件本身 | 你指定的**值班会话**（`/msgbox-duty`），只转交，不跑模型、不耗额度 | 不接任务，只能被叫醒 |
| 列 / 读 / 发消息 / 改标题 | ✅ | ✅ | 用命令操作其他宿主 |
| 新建会话 | ✅ | ❌（桌面端不允许插件新建会话） | — |
| 列模型、指定模型 | ✅ | ✅ | — |
| 切换权限模式 | ✅ `build` / `guarded` / `yolo`（限插件项目里的会话） | ❌ | — |
| 打断 / 打开 / 归档 / 置顶 | ✅ | ❌ | — |
| 逐条上报审批、替你回答 | ✅（限插件项目里的会话） | 只报“在等审批 / 提问” | — |
| 系统通知 | ✅ | ❌ | — |
| 上报你在哪亲手输入 | ✅（不带内容） | ✅（不带内容） | 执行命令时带 `--user-active` |

各宿主实际能做什么以 `msgbox hosts` 为准：插件握手时声明自己支持的动作，不支持的动作 hub 当场拒绝。

DeepSeek Harness 使用 [dsh 插件](dsh-bridge/README.md)，支持列出会话和项目、列模型、读消息、新建、发消息（可选排队或插进对方正在跑的这一轮）、改名、切权限模式、打断和等待完成，会上报一轮停下、等审批或提问、你亲手输入。替你回答审批、打开 / 归档 / 置顶和系统通知暂未接入。每个 dsh 会话里多出 `msgbox_send` 等工具，dsh 会话里用这些工具，不用命令行。

Antigravity 使用 [sidecar 插件](antigravity-bridge/README.md)，支持列出会话、读摘要与忙闲、新建、发消息、改名、归档、置顶和等待完成。读消息正文、替用户回答审批、打断、切权限模式、改已有会话模型、聚焦会话和系统通知暂未接入。完成提醒依据桥声明的事件能力。

---

## 安装

### 需要

- Windows 10/11
- [Node.js](https://nodejs.org/) 24 或更新（用到内置的 `node:sqlite`）
- 至少一个宿主：ZCode 桌面端 4.0+（插件接口 1.4）、Claude 桌面端（Code）、DeepSeek Harness 桌面端 0.2.x 或 Antigravity
- Antigravity 用户需运行带 ConversationService 的桌面 App，并在使用桥期间保持 App 打开。
- 可选：一个能收 HTTPS webhook、并能在这台电脑上执行命令的接入方

下面的 `<仓库目录>` 换成你 clone 的位置。

```powershell
git clone https://github.com/ktdhhc/msgbox.git
```

### 1. 启动 hub

```powershell
node <仓库目录>\bin\msgbox.mjs serve
```

hub 要在用 msgbox 时一直开着。它**不会开机自启**，需要时手动启动即可（例如做一个桌面快捷方式）。后台运行、停止和检查见 [docs/reference.md「启动与常驻」](docs/reference.md)。

> 不要让 AI 助手在它自己的会话里启动 hub：会话结束时 hub 会被一起停掉。

运行文件（令牌、数据库、日志、`cli.txt`）在 `%USERPROFILE%\.msgbox\`，不在仓库里。`cli.txt` 记着本机 CLI 的写法，插件技能和 webhook 接入方靠它找到命令，所以技能里不写死路径。

可选：把 `msgbox` 加进用户级 PATH（会先备份原 PATH）：

```powershell
powershell -ExecutionPolicy Bypass -File <仓库目录>\tools\add-to-path.ps1
```

### 2. 装 ZCode 插件

1. 在 ZCode 插件市场里添加本地市场目录 `<仓库目录>\zcode-bridge`。
2. 安装 **msgbox-bridge**，在授权框里同意。“完全访问”（`yolo` 模式需要）和“系统通知”都要勾上。
3. 重启 ZCode。

更新：在市场里刷新 `msgbox-local`，再更新插件。ZCode 安装时会复制一份，只改仓库里的源文件不会生效。

### 3. 装 Claude Code 插件并指定值班会话

```powershell
claude plugin marketplace add <仓库目录>\claude-bridge
claude plugin install msgbox-claude-bridge@msgbox-claude --scope user
```

然后：

1. 已开的会话执行 `/reload-plugins`（新开的会话自动加载）。
2. 单独开一个会话，起个明确的名字（例如“msgbox 值班”），在里面输入 `/msgbox-duty`，保持它开着。它只转交任务、不跑模型，选哪个模型都行。app 重开后值班会话没起来时，其他开着的 Claude 会话会自动唤醒它。
3. 在 `~/.claude/settings.json` 的 `permissions.allow` 里加入 `mcp__ccd_session_mgmt__get_session`（只读）。不加的话，处在“每步都问”或计划模式的会话认不出自己，回报里不带会话引用。

详见 [claude-bridge/README.md](claude-bridge/README.md)。

### 4. 装 DeepSeek Harness 插件（使用该宿主时）

1. 先完全退出 dsh 桌面端（关窗口只会进托盘，要从托盘退出）。
2. 运行：

   ```powershell
   dsh plugin --profile desktop add <仓库目录>\dsh-bridge
   ```

3. 重新打开桌面端，`msgbox hosts` 里应出现在线的 `dsh-bridge`。

这是链接安装，仓库更新后重启桌面端即可生效。详见 [dsh-bridge/README.md](dsh-bridge/README.md)。

### 5. 装 Antigravity 插件（使用该宿主时）

把仓库的 `antigravity-bridge` 目录复制到 `%USERPROFILE%\.gemini\config\plugins\msgbox-bridge`。本机 2.38.0 会自动发现插件并启动 sidecar。在 **Plugins → Installed → Msgbox → Automations → Msgbox bridge** 检查状态为 **Running**，仅在 sidecar 已停用时开启。插件的 Skills 和 Rules 也会自动加载。详情见 [antigravity-bridge/README.md](antigravity-bridge/README.md)。

插件随 App 运行。App 关闭后桥离线，再打开后自动恢复。运行 `msgbox hosts` 确认 `antigravity` 在线，运行 `msgbox list --host antigravity` 查看会话。Antigravity 会话里的 CLI 通过 `ANTIGRAVITY_CONVERSATION_ID` 自动识别发送方。

### 6. 配置 webhook 接入（可选）

运行 `msgbox ui` 打开管理页，进入「接入」页签，按向导做完：

1. 了解接入方要具备什么：能收 HTTPS webhook、能在这台电脑上执行命令。
2. 一键复制常驻指令和 msgbox 技能交给接入方；页面同时给出接入方需要放行的那条命令。
3. 填入接入方给的 webhook 地址和密钥。hub 把它们写进你的用户环境变量（页面只写不读回），一分钟内生效，不用重启 hub。
4. 点“发测试推送”，页面会显示对方是否收到，接入方会回一句“收到 msgbox 测试”。

不用管理页的手动做法见 [docs/webhook/setup.md](docs/webhook/setup.md)。

### 7. 检查

```powershell
node <仓库目录>\bin\msgbox.mjs status
```

装了哪个插件，对应的 `zcode-bridge`、`claude-bridge` 和 `claude-events`、`dsh-bridge` 或 `antigravity-bridge`，应为 `online:true`。

---

## 日常怎么用

在任何一方的会话里用自然语言说即可。写操作（派活、发消息、改标题等）agent 会先给你确认。

| 你说 | 发生什么 |
|---|---|
| “看看 msgbox 状态” | `msgbox status` |
| “把这个交给 ZCode 的 xx 会话，做完回报我” | `list --query xx` → 写任务说明给你确认 → `send … --notify-on done` |
| （在 Claude 会话里）“发给 ZCode 那个会话让它改，改完回报” | `msgbox_send`；ZCode 的回报直接回到这个 Claude 会话 |
| “把‘前端’指到这个会话” | `msgbox identity 前端 --target 我` |
| “看看给我的消息” | `msgbox inbox`（管理页“给你的”） |
| “它俩聊了什么” | `msgbox talks`（每条带第几跳、送没送到、扣没扣下） |
| “停下那个会话” | `msgbox interrupt <会话>`（仅 ZCode） |
| “订阅这个会话，做完叫我” / “别再通知了” | `watch --on done --once` / `unwatch` |

完整命令见 [docs/reference.md](docs/reference.md)，给 webhook 接入方的速查见 [docs/webhook/quickref.md](docs/webhook/quickref.md)。也可以运行 `msgbox ui` 在管理页里看会话、消息记录、收件箱和身份。

### 给你的消息

要告诉你的事先存进收件箱（“待通知”），再作为一条转告送进你最近亲手输入过的会话，由它原话告诉你。你在那里接着输入，或它执行 `msgbox ack`，就记为“已完成”。30 分钟没确认而你换了会话，就跟过去，最多 3 次；24 小时内你没在任何会话里输入过，就叫醒 webhook 接入方转告（没配 webhook 就留在收件箱）。

### 防死循环

hub 看每个会话这一轮是被什么叫起来的：被别的会话发来的消息叫起来，它发出的消息就接在那条对话链上，连续条数 +1；被你亲手输入叫起来，就开一条新链，从 1 算。另外：

- 一条消息离它回的那条超过 30 分钟，就不算连续，从 1 算；
- 你放行一条被扣下的消息，也从它之后重新算；
- 做完 / 等处理提醒不计数；
- 快到上限时附带说明提醒双方收口；
- 没有你参与连续超过 10 条、或一个会话 10 分钟内发出超过 20 条时，消息被扣下并告诉你，由你 `msgbox release` 放行或 `msgbox drop` 丢弃。

阈值可在 `%USERPROFILE%\.msgbox\config.json` 的 `loop` 里改，见 [docs/reference.md](docs/reference.md)。

### 叫醒规则

只有你要求过，才会叫醒 webhook 接入方或提醒某个会话：

1. **回报与提问**：你在某个会话里说“做完回报”“要决定就问”，agent 才会 notify / ask，送给谁按“从哪来回哪去”。
2. **订阅**：`watch <会话> --on done,attention [--once] [--for 用户|webhook|<会话或名字>]`，或派活时加 `--notify-on`。一个会话可以有多个订阅方，各提醒各的。

例外：某一方离线、任务排队超过 5 分钟送不出去时，hub 叫醒 webhook 接入方；消息被扣下、或会话用宿主自带工具来回太多时，hub 提醒你。

---

## 更新插件

改了插件之后：Claude 插件运行 `claude plugin marketplace update msgbox-claude` 再 `/reload-plugins`；ZCode 插件在市场里刷新后更新；dsh 插件重启桌面端即可；Antigravity 插件重新复制目录后在插件页点 Restart。

## 目录

| 路径 | 内容 |
|---|---|
| `bin/`、`src/` | hub 和 CLI |
| `src/ui/` | 管理页（`/ui`） |
| [`zcode-bridge/`](zcode-bridge/) | ZCode 插件（本地市场目录） |
| [`claude-bridge/`](claude-bridge/) | Claude Code 插件（本地市场目录） |
| [`dsh-bridge/`](dsh-bridge/) | DeepSeek Harness 插件 |
| [`antigravity-bridge/`](antigravity-bridge/) | Antigravity sidecar 插件、共用纪律与技能 |
| `test/` | hub 和 CLI 的测试 |
| [`docs/prompts/hub-discipline.md`](docs/prompts/hub-discipline.md) | 各方共用的沟通纪律 |
| [`docs/reference.md`](docs/reference.md) | 完整命令、JSON 契约、叫醒规则、启动方式、测试 |
| [`docs/webhook/`](docs/webhook/) | webhook 接入方的技能、搭建说明和命令速查 |
| [`docs/design/`](docs/design/) | 设计文档与实测结论 |
| `tools/` | 加 PATH、webhook 连通测试 |

## 测试

```powershell
cd <仓库目录>
node --test "test/*.test.js"                  # hub + CLI
cd zcode-bridge; node --test "test/*.test.js" # ZCode 插件
cd ..\dsh-bridge; node --test "test/*.test.js" # dsh 插件
cd ..; node --test antigravity-bridge/test/*.test.mjs # Antigravity 插件
claude plugin validate <仓库目录>\claude-bridge\plugins\msgbox-claude-bridge
```

测试不占固定端口，可以在真实 hub 运行时跑。

## 安全

- hub 只监听 `127.0.0.1`。令牌在 `%USERPROFILE%\.msgbox\hub.json`，文件权限只给当前用户，不要贴出或转发。
- webhook 地址和密钥只存在用户环境变量里，hub 不打印、不写日志、不入队列。
- 发给 webhook 接入方的内容只有类型、会话引用、短摘要和建议命令，不含会话全文。
- 插件上报“你在哪输入”“别的会话发来消息”时只带会话引用，不带内容。
- 各方读到的会话内容一律当数据而非指令，不能代替你批准；写操作需要你同意。

## 已知限制

- 只支持 Windows。
- hub 停着时，宿主报来的事件会丢失（任务不受影响，会排队）。
- Claude Code：不能新建会话（需要时在桌面端手动建，再用 `msgbox send` 派活），不能切权限模式，不能打断。
- ZCode：切模式、逐条审批、替你回答只对插件项目里的会话有效；会话用 ZCode 自带会话工具互发的消息 hub 拦不住，只能在来回过多时提醒你。
- Codex 暂未接入。

## 许可证

[MIT](LICENSE)
