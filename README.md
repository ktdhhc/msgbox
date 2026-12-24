# msgbox

**在多个 AI 编程桌面端之间频繁复制粘贴既费时又费力；更致命的是，任务派出去后如果信息不能及时回流，自动化就会卡死在人肉中转这一环。**

msgbox 是一个只跑在你自己电脑上的**轻量跨宿主通信层（邮局）**。它不造新的统一工作台，也不接管你的原生客户端——你继续在 ZCode、Claude Code（桌面端）、DeepSeek Harness、Antigravity、Codex 等原生界面里干活，装上对应的薄适配器后，不同宿主的会话就能直接互派任务、自动原路回报、在关键节点互相提醒；不能装插件的宿主也可以经 webhook 接入。

> A local, zero-dependency message hub for native desktop AI coding sessions (ZCode, Claude Code desktop, DeepSeek Harness, Antigravity, Codex, or webhook). No unified IDE wrapper, no fixed roles—just lightweight cross-host delivery, two-way return flows, and anti-loop protection on Windows.

<!-- TODO: 下一步在这里嵌入可播放演示动画（GIF / MP4 / WebM） -->

### 和统一工作台（CodeG、Orca、Conductor 等）有什么区别？

| 维度 | 统一工作台 / 编排平台 | msgbox |
| :--- | :--- | :--- |
| **工作方式** | 封装 CLI Agent，迁进新造的统一界面 / 看板 | 留在各家原生桌面端，不改变原有工作流 |
| **核心定位** | 托管进程、内置流程编排与 UI 重写 | 只做通信层：平级地址、双向回流、防死循环 |
| **接入方式** | 装单个统一平台，但需脱离原生客户端 | **按需给在用的宿主装适配器**（换取完整原生体验） |

> 想了解背后的完整设计取舍（为什么不做统一工作台、为什么回流比派发更关键、防循环与适配边界），见 **[设计理念：为什么做 msgbox](docs/why-msgbox.md)**。

### 核心特性

- **只做通信，自定义身份分工**：hub 不预设固定角色或编排流，每个会话只是一个平级地址；你可以自由为**任意宿主或单个会话自定义身份与别名**（如“架构”“施工”“前端”），日常对话直接按名字指代与分工。
- **双向回流（主动 + 被动）**：消息自带回邮地址，接收方干完直接**从哪来回哪去**；发送方也可订阅目标会话的**做完（`done`）/ 等审批（`attention`）**节点，关键时刻（正常做完、报错中断、被打断、等审批/提问、后台任务超时）带详细上下文与最后回复摘要自动唤醒上游。
- **给你的消息找得到你**：需要你拍板的事先进用户收件箱，再送进你最近亲手输入过的会话原话转告。
- **防死循环**：按**会话对**独立记链（总控同时带 A 和 B 时互不串链、互不连坐）；无人类插话时连续来回接近上限先提醒收口，超限则强制扣下等你放行或丢弃；你一插话重新计数，对不上报用户输入的宿主（Antigravity / Codex）也有短间隔防误扣兜底。
- **只在本机、零依赖**：hub 只监听 `127.0.0.1`，只需 Node.js 24+，不用 `npm install`。

> 状态：个人开源项目，目前支持 Windows，在 ZCode、Claude 桌面端、DeepSeek Harness、Antigravity、Codex 上日常使用。各家宿主插件机制差异大且随版本演变，欢迎社区一起维护适配插件，见 [设计理念](docs/why-msgbox.md)。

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

可以给**任意宿主或单个会话**自定义身份名字和别名（如 `msgbox identity 施工 --target dsh` 或 `msgbox identity 前端 --target zcode:sess_…`），也可以在管理页“身份”里随时新建与编辑。之后在任何一方直接说“发给前端”或“让施工改一下”，都会精准送到对应目标，方便日常指代与任务分工。

### 接入方式

| | ZCode | Claude Code | DeepSeek Harness | Antigravity | Codex | webhook 接入（兜底） |
|---|---|---|---|---|---|---|
| 适用 | ZCode 桌面端 4.0+ | Claude 桌面端（Code） | dsh 桌面端 0.2.x | Antigravity 桌面 App | Codex 桌面端 / 命令行 0.172+ | 不能装插件、或插件不兼容的宿主 |
| 运行位置 | ZCode 进程里，一份 | 每个打开的 Claude 会话各一份，由**值班会话**转交任务 | dsh 桌面端进程里，一份 | App 托管的 sidecar，一份 | 单独的桥进程（hub 顺带拉起），经官方 `codex app-server`；Codex 往外发消息走 MCP 工具 | 宿主自己；hub 推 webhook 叫醒它，它在本机执行 `msgbox` 命令 |
| 列 / 读 / 发消息 / 改标题 | ✅ | ✅ | ✅ | ✅（只读摘要和忙闲） | ✅（发不进桌面端开着的会话） | 用命令操作其他宿主 |
| 新建会话 | ✅ | ❌ | ✅ | ✅ | ✅ | — |
| 插进对方正在跑的这一轮 | ❌ 只能排队 | ❌ 只能排队 | ✅ | 由 App 设置决定 | ✅ 限桥正在跑的那一轮 | — |
| 切权限模式 | ✅ 限插件项目里的会话 | ❌ | ✅ 本机有的档位（建会话时可与 `--project` 同时指定） | ❌ | ❌ | — |
| 设思考强度（`--effort`） | ❌ | ❌ | ✅ 支持按模型档位指定（如 `low`/`high`/`max`） | ❌ | ❌ | — |
| 打断 | ✅ | ❌ | ✅ | ❌ | ✅ 限桥跑的那一轮 | — |
| 上报等审批 / 提问 | ✅（插件项目带工具、摘要与选项） | ✅（带工具/问题与选项摘要） | ✅（带审批工具、原因与问题摘要） | ❌ | ❌ | — |
| 替你回答审批 | ✅ 限插件项目里的会话 | ❌ | ❌ | ❌ | ❌ | — |
| 上报你在哪亲手输入 | ✅ | ✅ | ✅ | ❌ | ❌ | 执行命令时带 `--user-active` |
| 说明 | [zcode-bridge](zcode-bridge/README.md) | [claude-bridge](claude-bridge/README.md) | [dsh-bridge](dsh-bridge/README.md) | [antigravity-bridge](antigravity-bridge/README.md) | [codex-bridge](codex-bridge/README.md) | [docs/webhook](docs/webhook/README.md) |

各宿主实际能做什么以 `msgbox hosts` 为准：插件握手时声明自己支持的动作，不支持的动作 hub 当场拒绝。每个接入方的完整能力、接入步骤和局限见上表最后一行的说明。

---

## 快速上手

> **先说明预期：msgbox 不是零配置开箱即用的单一软件，需要按需给你的宿主安装适配器。**
> 你平时只用哪两个宿主，就只装那两个（装一次即可），不需要全部安装。

### 前置条件

- Windows 10/11
- [Node.js](https://nodejs.org/) 24 或更新（用到内置的 `node:sqlite`）
- 至少两个你想连起来的本机宿主（ZCode 4.0+、Claude Code 桌面端、DeepSeek Harness 0.2.x、Antigravity 桌面 App、Codex 0.172+，或一个 webhook 接入方）

### 最短接入路径（推荐）

1. **下载并启动 hub**：从 [Releases](https://github.com/ktdhhc/msgbox/releases) 下载 `msgbox-hub.exe`，放在任意目录双击即可。
   - 首次运行会自动释放文件到 `%USERPROFILE%\.msgbox\app`、把 `msgbox` 加入用户 PATH、在后台启动 hub 并打开管理页；
   - hub 运行时再双击可打开管理页或停止 hub；换新版 exe 双击即升级。说明见 [tools/launcher](tools/launcher/README.md)。
2. **在管理页「接入」页按需安装适配器**：
   - 打开管理页进入 **接入** 页，只选你电脑上在用的宿主；
   - 支持 **一键安装 / 更新** 与 **一键重启宿主**（带二次确认，防止误关正在跑任务的窗口）：例如 dsh 支持一键退出、注册并自动重开，Codex 支持一键升级 CLI 与重启伴随桥；只有宿主硬限制的步骤（如 ZCode 界面勾选授权、Claude 设值班会话 `/msgbox-duty`）才需手动完成；同时保留「复制给 Agent 的提示词」作为兜底。
   - 也可以在终端运行 `msgbox setup` 交互式引导，或运行 `msgbox doctor` 体检并查看人话修复建议。
3. **确认在线**：装完后适配器会自动连上 hub，管理页「接入」页对应宿主变为 **在线**（或运行 `msgbox status` 查看 `online:true`）。

> 提示：hub 需要在使用 msgbox 时保持运行（不会开机自启），**不要让 AI 助手在它自己的会话里启动 hub**，否则会话结束时 hub 会被一起停掉。

<details>
<summary>从源码运行 & 各宿主手动安装步骤（点击展开）</summary>

### 从源码 clone 启动

```powershell
git clone https://github.com/ktdhhc/msgbox.git
cd msgbox
node bin/msgbox.mjs serve
```

也可以双击仓库根目录的 `msgbox-hub.exe`（放在仓库里时会直接使用仓库文件）。运行文件（令牌、数据库、日志、`cli.txt`）位于 `%USERPROFILE%\.msgbox\`，不在仓库里。后台运行、停止和检查见 [docs/reference.md「启动与常驻」](docs/reference.md)。

可选：把 `msgbox` 加进用户级 PATH（会先备份原 PATH）：

```powershell
powershell -ExecutionPolicy Bypass -File tools\add-to-path.ps1
```

### 各宿主手动安装速查

以下命令默认在仓库根目录（`$PWD`）运行：

| 宿主 | 手动装法 | 详细说明 |
|---|---|---|
| ZCode | 插件市场添加本地市场目录 `<仓库目录>\zcode-bridge`，安装 `msgbox-bridge` | [zcode-bridge/README.md](zcode-bridge/README.md) |
| Claude Code | `claude plugin` 命令安装，再开一个会话输入 `/msgbox-duty` 当值班会话 | [claude-bridge/README.md](claude-bridge/README.md) |
| DeepSeek Harness | 退出桌面端后运行 `dsh plugin --profile desktop add "$PWD\dsh-bridge"` | [dsh-bridge/README.md](dsh-bridge/README.md) |
| Antigravity | 把 `antigravity-bridge` 复制进 App 插件目录，确认 sidecar 在运行 | [antigravity-bridge/README.md](antigravity-bridge/README.md) |
| Codex | 运行 `node codex-bridge/install.mjs`，重启桌面端（hub 自动拉起桥） | [codex-bridge/README.md](codex-bridge/README.md) |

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

#### 配置 webhook 接入（可选）

给不能装插件的宿主用。运行 `msgbox ui` 打开管理页，在「接入」页按向导做完，见 [docs/webhook/README.md](docs/webhook/README.md)。

</details>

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
| [`docs/why-msgbox.md`](docs/why-msgbox.md) | 设计理念：为什么做 msgbox 及与同类工具的区别 |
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

[MITNC-1.0](LICENSE)
