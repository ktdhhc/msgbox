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
    x["Codex 桥 + MCP 工具<br/>(codex-bridge)"]
    ui["管理页 /ui"]
    z <--> hub
    c <--> hub
    d <--> hub
    a <--> hub
    x <--> hub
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
| `codex:<id>` | Codex 的一个会话 |
| `webhook` | webhook 接入方（没有会话，经 webhook 叫醒） |
| `用户`（`user`） | 你的收件箱 |

可以给任何地址起名字、加别名：`msgbox identity 前端 --target zcode:sess_…`，或在管理页“身份”里改。之后在任何一方说“发给前端”，都指那个会话。

### 接入方式

| | ZCode | Claude Code | DeepSeek Harness | Antigravity | Codex | webhook 接入（兜底） |
|---|---|---|---|---|---|---|
| 适用 | ZCode 桌面端 4.0+ | Claude 桌面端（Code） | dsh 桌面端 0.2.x | Antigravity 桌面 App | Codex 桌面端 / 命令行 0.172+ | 不能装插件、或插件不兼容的宿主 |
| 运行位置 | ZCode 进程里，一份 | 每个打开的 Claude 会话各一份，由**值班会话**转交任务 | dsh 桌面端进程里，一份 | App 托管的 sidecar，一份 | 单独的桥进程（hub 顺带拉起），经官方 `codex app-server`；Codex 往外发消息走 MCP 工具 | 宿主自己；hub 推 webhook 叫醒它，它在本机执行 `msgbox` 命令 |
| 列 / 读 / 发消息 / 改标题 | ✅ | ✅ | ✅ | ✅（只读摘要和忙闲） | ✅（发不进桌面端开着的会话） | 用命令操作其他宿主 |
| 新建会话 | ✅ | ❌ | ✅ | ✅ | ✅ | — |
| 插进对方正在跑的这一轮 | ❌ 只能排队 | ❌ 只能排队 | ✅ | 由 App 设置决定 | ✅ 限桥正在跑的那一轮 | — |
| 切权限模式 | ✅ 限插件项目里的会话 | ❌ | ✅ 本机有的档位 | ❌ | ❌ | — |
| 打断 | ✅ | ❌ | ✅ | ❌ | ✅ 限桥跑的那一轮 | — |
| 上报等审批 / 提问 | ✅ | ✅ 只报类别 | ✅ | ❌ | ❌ | — |
| 替你回答审批 | ✅ 限插件项目里的会话 | ❌ | ❌ | ❌ | ❌ | — |
| 上报你在哪亲手输入 | ✅ | ✅ | ✅ | ❌ | ❌ | 执行命令时带 `--user-active` |
| 说明 | [zcode-bridge](zcode-bridge/README.md) | [claude-bridge](claude-bridge/README.md) | [dsh-bridge](dsh-bridge/README.md) | [antigravity-bridge](antigravity-bridge/README.md) | [codex-bridge](codex-bridge/README.md) | [docs/webhook](docs/webhook/README.md) |

各宿主实际能做什么以 `msgbox hosts` 为准：插件握手时声明自己支持的动作，不支持的动作 hub 当场拒绝。每个接入方的完整能力、接入步骤和局限见上表最后一行的说明。

---

## 安装

### 需要

- Windows 10/11
- [Node.js](https://nodejs.org/) 24 或更新（用到内置的 `node:sqlite`）
- 至少一个宿主：ZCode 桌面端 4.0+（插件接口 1.4）、Claude 桌面端（Code）、DeepSeek Harness 桌面端 0.2.x 或 Antigravity
- 用 Antigravity 时，桌面 App 要一直开着。
- 可选：一个能收 HTTPS webhook、并能在这台电脑上执行命令的接入方

**最省事：只下载一个 exe。** 从 [Releases](https://github.com/ktdhhc/msgbox/releases) 下载 `msgbox-hub.exe`，放在哪都行，双击。第一次运行会把程序文件释放到 `%USERPROFILE%\.msgbox\app`、把 `msgbox` 命令加进用户 PATH，然后在后台启动 hub、打开管理页；之后到「接入」页按宿主一键安装插件（见下面第 2 步）。hub 在跑时再双击，可以选打开管理页或停止 hub；换新版 exe 双击就是升级。说明见 [tools/launcher](tools/launcher/README.md)。仍需先装 Node.js 24+。

想看源码、跟着仓库更新，就 clone：

```powershell
git clone https://github.com/ktdhhc/msgbox.git
cd msgbox
```

下面的命令都在仓库根目录（clone 下来的 `msgbox` 文件夹，例如 `D:\code\msgbox`）里运行，可以直接复制。新开终端时先 `cd` 到这个目录。`$PWD` 是 PowerShell 的当前目录；用 cmd 时把 `"$PWD\xxx"` 换成 `"%CD%\xxx"`。文中的 `<仓库目录>` 指的也是这个文件夹。

### 1. 启动 hub

```powershell
node bin/msgbox.mjs serve
```

也可以双击仓库根目录的 `msgbox-hub.exe`（Release 里下载，或 `sh tools/launcher/build.sh` 自己构建）：后台启动、自动打开管理页，放在仓库里时直接用仓库的文件。

hub 要在用 msgbox 时一直开着。它**不会开机自启**，需要时手动启动即可（例如做一个桌面快捷方式）。后台运行、停止和检查见 [docs/reference.md「启动与常驻」](docs/reference.md)。

> 不要让 AI 助手在它自己的会话里启动 hub：会话结束时 hub 会被一起停掉。

运行文件（令牌、数据库、日志、`cli.txt`）在 `%USERPROFILE%\.msgbox\`，不在仓库里。`cli.txt` 记着本机 CLI 的写法，插件技能和 webhook 接入方靠它找到命令，所以技能里不写死路径。

可选：把 `msgbox` 加进用户级 PATH（会先备份原 PATH）：

```powershell
powershell -ExecutionPolicy Bypass -File tools\add-to-path.ps1
```

### 2. 装插件

用哪个宿主就装哪个，各自的步骤在对应的 README 里。也可以运行 `msgbox ui`，在管理页「接入」页看每个插件的状态、能力和装法：Antigravity、Codex、Claude、dsh 可以点**一键安装**，由 hub 执行命令那几步，剩下要你在界面里点的逐条列出来；ZCode 只能在它自己的界面里装。也可以点“复制提示词”交给这台电脑上能执行命令的 agent 去装。标了【要你做】的步骤要你自己在界面里操作。装好后桥自己连上 hub，页面会自动变成在线。

| 宿主 | 怎么装 | 说明 |
|---|---|---|
| ZCode | 插件市场添加本地市场目录 `<仓库目录>\zcode-bridge`，安装 msgbox-bridge | [zcode-bridge/README.md](zcode-bridge/README.md) |
| Claude Code | `claude plugin` 命令安装，再开一个会话输入 `/msgbox-duty` 当值班会话 | [claude-bridge/README.md](claude-bridge/README.md) |
| DeepSeek Harness | 退出桌面端后在仓库根目录运行 `dsh plugin --profile desktop add "$PWD\dsh-bridge"` | [dsh-bridge/README.md](dsh-bridge/README.md) |
| Antigravity | 把 `antigravity-bridge` 目录复制进 App 的插件目录，确认 sidecar 在运行 | [antigravity-bridge/README.md](antigravity-bridge/README.md) |
| Codex | `install.mjs` 登记 MCP 工具，重开桌面端（hub 几秒内自动拉起桥） | [codex-bridge/README.md](codex-bridge/README.md) |

#### ZCode

1. 在 ZCode 插件市场里添加本地市场目录 `<仓库目录>\zcode-bridge`。
2. 安装 **msgbox-bridge**，在授权框里勾上“完全访问”（`yolo` 模式需要）和“系统通知”。
3. 重启 ZCode。

#### Claude Code

```powershell
claude plugin marketplace add "$PWD\claude-bridge"
claude plugin install msgbox-claude-bridge@msgbox-claude --scope user
```

然后：

1. 已开的会话执行 `/reload-plugins`（新开的会话自动加载）。
2. 单独开一个会话，起个明确的名字（例如“msgbox 值班”），在里面输入 `/msgbox-duty`，保持它开着。它只转交任务、不跑模型，选哪个模型都行。
3. 在 `~/.claude/settings.json` 的 `permissions.allow` 里加入 `mcp__ccd_session_mgmt__get_session`（只读）。

#### DeepSeek Harness

先完全退出 dsh 桌面端（关窗口只会进托盘，要从托盘退出），然后运行下面的命令，再重新打开桌面端：

```powershell
dsh plugin --profile desktop add "$PWD\dsh-bridge"
```

#### Antigravity

把仓库的 `antigravity-bridge` 目录复制到 `%USERPROFILE%\.gemini\config\plugins\msgbox-bridge`。App 会自动发现插件并启动 sidecar。在 **Plugins → Installed → Msgbox → Automations → Msgbox bridge** 确认状态是 **Running**，停用时在这里打开。App 要一直开着。

#### Codex

```powershell
node codex-bridge/install.mjs
```

然后【要你做】完全退出 Codex 桌面端再打开。hub 发现装好了会在几秒内顺带拉起 Codex 桥，不用重启，hub 停它也停（`config.json` 的 `companions.codex` 可关）。PATH 上的 `codex` 要 0.172.0 或更新。

### 3. 配置 webhook 接入（可选）

给不能装插件的宿主用。运行 `msgbox ui` 打开管理页，在「接入」页签按向导做完，见 [docs/webhook/README.md](docs/webhook/README.md)。

### 4. 检查

```powershell
node bin/msgbox.mjs status
```

装了哪个插件，对应的 `zcode-bridge`、`claude-bridge` 和 `claude-events`、`dsh-bridge`、`antigravity-bridge` 或 `codex-bridge`，应为 `online:true`。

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
| “停下那个会话” | `msgbox interrupt <会话>`（ZCode、DeepSeek Harness） |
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

各插件的更新方法写在各自 README 的「接入方法」里。

## 目录

| 路径 | 内容 |
|---|---|
| `bin/`、`src/` | hub 和 CLI |
| `src/ui/` | 管理页（`/ui`） |
| [`zcode-bridge/`](zcode-bridge/) | ZCode 插件（本地市场目录） |
| [`claude-bridge/`](claude-bridge/) | Claude Code 插件（本地市场目录） |
| [`dsh-bridge/`](dsh-bridge/) | DeepSeek Harness 插件 |
| [`antigravity-bridge/`](antigravity-bridge/) | Antigravity sidecar 插件、共用纪律与技能 |
| [`codex-bridge/`](codex-bridge/) | Codex 桥、msgbox MCP 工具、技能与安装脚本 |
| `test/` | hub 和 CLI 的测试 |
| [`docs/prompts/hub-discipline.md`](docs/prompts/hub-discipline.md) | 各方共用的沟通纪律 |
| [`docs/reference.md`](docs/reference.md) | 完整命令、JSON 契约、叫醒规则、启动方式、测试 |
| [`docs/webhook/`](docs/webhook/) | webhook 接入方的技能、搭建说明和命令速查 |
| [`docs/design/`](docs/design/) | 设计文档与实测结论 |
| `tools/` | 加 PATH、webhook 连通测试 |

## 测试

```powershell
# 在仓库根目录运行
node --test "test/*.test.js"                  # hub + CLI
cd zcode-bridge; node --test "test/*.test.js" # ZCode 插件
cd ..\dsh-bridge; node --test "test/*.test.js" # dsh 插件
cd ..; node --test antigravity-bridge/test/*.test.mjs # Antigravity 插件
node --test codex-bridge/test/*.test.mjs       # Codex 插件
claude plugin validate claude-bridge/plugins/msgbox-claude-bridge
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
- 各宿主做不到的事见各插件 README 的「局限」，例如 Claude Code 不能新建会话、ZCode 发进去的消息只能排队。

## 许可证

[MIT](LICENSE)
