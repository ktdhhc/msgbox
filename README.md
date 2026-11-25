# msgbox

把本机的 AI 宿主连在一起：装了插件的 **ZCode**、**Claude Code**（桌面端），以及经 **webhook 接入**的宿主（不能装插件或插件不兼容时的兜底方式）。各方的会话可以直接互发消息、互相回报，hub 负责送达、排队、记录和防止无休止的来回；留给你的消息，由你最近亲手输入过的那个会话原话转告你。

hub 不默认区分模型或角色。每一方只是一个地址：

| 地址 | 是谁 |
|---|---|
| `zcode:sess_…` | ZCode 的一个会话 |
| `claude:local_…` | Claude Code 的一个会话 |
| `webhook` | webhook 接入方（没有会话，经 webhook 叫醒） |
| `用户`（`user`） | 你的收件箱 |

你可以给任何一方起名字、加别名（`msgbox identity 前端 --target zcode:sess_…`，或在管理页“身份”里改），之后对任何一方说“发给前端”都指那个会话。

仓库里有：一个只监听本机的 hub、一个命令行工具、两个宿主插件（“桥”），以及 webhook 接入方用的技能和搭建说明。没有第三方依赖，只要 Node.js 24+。

---

## 它是怎么工作的

```
        云端                          你的电脑
  ┌──────────────┐  ① 接入方在本机执行 msgbox 命令
  │ webhook 接入方 │ ─────────────────────────────────▶ msgbox CLI ──HTTP──┐
  │（如聊天机器人）  │                                                        ▼
  └──────────────┘ ◀──────────── ④ webhook（HTTPS 出站）─────────── hub（127.0.0.1:47831）
                                                                   ▲     ▲   SQLite：任务/事件/订阅/给你的
                                                ② 拉任务、交结果  │     │  ③ 报“做完 / 等审批 / 你在哪输入”
                                                          ZCode 桥 │     │ Claude 桥
                                                       （ZCode 插件）      （Claude 插件）
```

- **只往外连**：CLI 和两座桥都主动连 hub；hub 只在本机监听，唯一往外的是给 webhook 接入方的 webhook。
- **从哪来回哪去**：一方回报或提问时不写收件人，就回给最近给它发消息的那一方；是你在会话里直接交代的，就回给你。
- **给你的消息**：先存进收件箱（“待通知”），再作为一条转告送进你最近亲手输入过的会话，由它原话告诉你；你在那里接着输入、或它执行 `msgbox ack`，就记“已完成”。30 分钟没确认而你换了会话，就跟过去，最多 3 次；24 小时内你没在任何会话里输入过，就叫醒 webhook 接入方转告（没配 webhook 就留在收件箱，管理页能看到）。
- **防死循环**：每条消息带一条“对话链”和跳数。第 6 跳起说明里提醒收口；第 10 跳、两个会话 15 分钟内来回超过 8 条、一个会话 10 分钟内发出超过 20 条时，消息被扣下，告诉你，由你 `msgbox release` 放行或 `msgbox drop` 丢弃。阈值可在 `%USERPROFILE%\.msgbox\config.json` 的 `loop` 里改。
- **共用纪律**：各插件技能和 webhook 接入方的技能带同一份[沟通纪律](docs/prompts/hub-discipline.md)。
- **hub 排队**：宿主没开时，任务在 hub 里排队，宿主上线后补发。

### 三种接入方式的区别

| | ZCode 桥 | Claude 桥 | webhook 接入（兜底） |
|---|---|---|---|
| 适用 | ZCode | Claude Code 桌面端 | 不能装自定义插件、或插件不兼容的宿主 |
| 运行位置 | ZCode 应用级插件，一份 | 每个打开的 Claude 会话各一份 | 宿主自己；hub 推 webhook 叫醒它，它在本机执行 `msgbox` 命令 |
| 谁执行任务 | 插件本身 | 你指定的**值班会话**（`/msgbox-duty`），只转交、不跑模型、不耗额度 | 不接任务，只能被叫醒 |
| 列 / 读 / 发消息 / 改标题 | ✅ | ✅ | 用命令操作别的宿主；自己不能被派活 |
| 新建会话 | ✅ | ❌ 桌面端拒绝插件新建会话（hub 当场回 `unsupported-by-host`） | — |
| 列模型、指定模型 | ✅ `models`、`create/send --model` | ✅ `models`、`send --model` | — |
| 切换模式 | ✅ `build`/`guarded`/`yolo`，限插件项目里的会话 | ❌ | — |
| 打断 / 打开 / 归档 / 置顶 | ✅ `interrupt`、`open`、`archive`、`pin` | ❌ | — |
| 逐条上报审批、替你回答 | ✅ 插件项目里的会话可以 `read --interactions`、`answer` | 只报“在等审批 / 提问” | — |
| 系统通知 | ✅ 有给你的消息时顺带弹一条（窗口在前台时不弹） | ❌ | — |
| 上报你在哪亲手输入 | ✅ 不带内容 | ✅ 不带内容 | 执行命令时带 `--user-active` |
| 地址 | `zcode:sess_…` | `claude:local_…` | `webhook` |

各宿主能做什么以 `msgbox hosts` 为准：桥在握手时声明自己的动作，不支持的动作 hub 当场拒绝。

---

## 快速开始

需要：Windows、Node.js 24+、ZCode 桌面端 4.0+（插件接口 1.4）、Claude 桌面端（Code）。webhook 接入方可选，要能收 webhook、能在这台电脑上执行命令。

下面的命令里 `<仓库目录>` 换成你 clone 的位置（例如 `D:\1project\msgbox`）。

### 1. 启动 hub

hub 要在你用 msgbox 的时候一直运行，但**不开机自启**，需要时手动启动（例如做一个桌面快捷方式）：

```powershell
node <仓库目录>\bin\msgbox.mjs serve
```

**不要让 AI 助手在它自己的会话里启动 hub**，会话结束时 hub 会被一起停掉。后台运行、停止和检查见 [docs/reference.md「启动」](docs/reference.md)。运行文件（令牌、数据库、日志、`cli.txt`）在 `%USERPROFILE%\.msgbox\`，每台电脑各一份，不在仓库里。`cli.txt` 只有一行本机 CLI 的写法，插件技能和 webhook 接入方靠它找到命令，所以技能里不写死路径。

可选：把 `msgbox` 加进 PATH（只改用户级 PATH，先备份）：

```powershell
powershell -ExecutionPolicy Bypass -File <仓库目录>\tools\add-to-path.ps1
```

### 2. 装 ZCode 桥

1. 在 ZCode 插件市场里添加本地市场目录 `<仓库目录>\zcode-bridge`。
2. 安装 **msgbox-bridge**，在授权框里同意。要同意“完全访问”（`yolo` 模式需要）和“系统通知”（0.4.0 新增）。从 0.3.x 升级时要重新授权一次。
3. 重启 ZCode。

更新插件：在市场里刷新 msgbox-local，再更新插件。ZCode 装插件时会复制一份，只改源文件不生效。

### 3. 装 Claude 桥并指定值班会话

```powershell
claude plugin marketplace add <仓库目录>\claude-bridge
claude plugin install msgbox-claude-bridge@msgbox-claude --scope user
```

然后：

1. 已开的会话执行 `/reload-plugins`（新开的会话自动加载）。
2. 单独开一个会话，起个明确的名字（例如“msgbox 值班”），在里面输入 `/msgbox-duty`。保持它开着即可，模型选哪个都行，它不跑模型。app 重开后值班会话没起来时，其他开着的 Claude 会话会自动把它唤醒。
3. 在 `~/.claude/settings.json` 的 `permissions.allow` 里加入 `mcp__ccd_session_mgmt__get_session`（只读）。不加的话，处在“每步都问”或计划模式的会话认不出自己，汇报和事件里不带会话引用。

详见 [claude-bridge/README.md](claude-bridge/README.md)。

### 4. 配置 webhook 接入（可选）

给不能装自定义插件、或插件不兼容的宿主用。按 [docs/webhook/setup.md](docs/webhook/setup.md) 做：

1. 把「常驻指令」交给接入方，把 [docs/webhook/skill.md](docs/webhook/skill.md) 装成它的技能，收到 webhook 时按「被叫醒时」一节做。
2. 在接入方的允许命令里只放行 `cli.txt` 里那条 msgbox 命令（或 `msgbox`），以及读 `cli.txt`、写临时文件所需的命令。
3. 把接入方给的 webhook 地址和密钥写进本机用户环境变量，然后重启 hub：

   ```powershell
   [Environment]::SetEnvironmentVariable('MSGBOX_WEBHOOK_URL', '<地址>', 'User')
   [Environment]::SetEnvironmentVariable('MSGBOX_WEBHOOK_KEY', '<密钥>', 'User')
   ```

   以前设过 `GROK_WEBHOOK_URL` / `GROK_WEBHOOK_KEY` 的照样能用，不用改。可用 `tools/webhook-test.ps1` 发一条测试消息，它不会打印地址和密钥。

### 5. 检查

```powershell
node <仓库目录>\bin\msgbox.mjs status
```

应看到 `zcode-bridge`、`claude-bridge`、`claude-events` 都是 `online:true`。

---

## 在另一台电脑上继续开发

仓库只放代码和文档；每台电脑的令牌、数据库、webhook 地址和密钥都在本机，不随仓库走。

1. 把仓库 clone 到任意位置。不需要 `npm install`，没有依赖。
2. 跑一遍测试（见下文），确认 Node 版本没问题。
3. 按“快速开始”1–5 步做一遍。hub 第一次启动时会给这台电脑生成新的令牌；webhook 地址和密钥要在这台电脑上重新设一次环境变量。
4. hub 每台电脑各跑一份，排队的任务和订阅不会同步。webhook 接入方在哪台电脑上执行命令，用的就是哪台电脑的 hub。两台电脑同时开着时，只让一台的 hub 配 webhook。

改了插件之后：Claude 插件运行 `claude plugin marketplace update msgbox-claude` 再 `/reload-plugins`；ZCode 插件在市场里刷新后更新。

---

## 日常怎么用

可以在任何一方说：ZCode / Claude 的会话，或 webhook 接入方；写操作都要你明确同意。

| 你说 | 发生什么 |
|---|---|
| “看看 msgbox 状态” | `msgbox status` |
| “把这个交给 ZCode 的 xx 会话，做完回报我” | `list --query xx` → 写任务说明给你确认 → `send … --notify-on done` |
| （在 Claude 会话里）“发给 ZCode 那个会话让它改，改完回报” | `msgbox_send`；ZCode 的回报直接回到这个 Claude 会话 |
| “把‘前端’指到这个会话” | `msgbox identity 前端 --target 我` |
| “看看给我的消息” | `msgbox inbox`（管理页“给你的”） |
| “它俩聊了什么” | `msgbox talks`（每条带第几跳、送没送到、扣没扣下） |
| “停下那个会话” | `msgbox interrupt <会话>`（仅 ZCode） |
| “订阅 P2主线，做完叫我” / “别再通知了” | `watch --on done --once` / `unwatch` |

全部命令见 [docs/reference.md](docs/reference.md)，给 webhook 接入方的速查见 [docs/webhook/quickref.md](docs/webhook/quickref.md)。

## 叫醒规则

只有你要求过，才会叫醒 webhook 接入方或提醒某个会话：

1. **回报与提问**：你在某个会话里说“做完回报”“要决定就问”，agent 才会 notify / ask；送给谁按“从哪来回哪去”。
2. **订阅了会话**：`watch <会话> --on done,attention [--once] [--for 用户|webhook|<会话或名字>]`，或派活时加 `--notify-on`。一个会话可以有多个订阅方，各提醒各的。

例外：某一方离线、任务排队超过 5 分钟送不出去时，hub 叫醒 webhook 接入方（`host.stuck`）；消息被扣下、会话用宿主自带工具来回太多时，hub 提醒你。

---

## 目录

| 路径 | 内容 |
|---|---|
| `bin/`、`src/` | hub 和 CLI |
| `src/ui/` | hub 管理页（`/ui`） |
| [`zcode-bridge/`](zcode-bridge/) | ZCode 插件（本地市场目录） |
| [`claude-bridge/`](claude-bridge/) | Claude Code 插件（本地市场目录） |
| `test/` | hub 和 CLI 的测试 |
| [`docs/prompts/hub-discipline.md`](docs/prompts/hub-discipline.md) | 各方共用的沟通纪律 |
| [`docs/reference.md`](docs/reference.md) | 完整命令、JSON 契约、叫醒规则、启动方式、测试 |
| [`docs/webhook/`](docs/webhook/) | webhook 接入方的技能、搭建说明和命令速查 |
| [`docs/design/`](docs/design/) | 设计文档与实测结论 |
| [`docs/handoffs/`](docs/handoffs/) | 早期派给 ZCode 的施工单（历史记录） |
| `tools/` | 加 PATH、webhook 连通测试 |

## 测试

```powershell
cd <仓库目录>
node --test "test/*.test.js"                  # hub + CLI
cd zcode-bridge; node --test "test/*.test.js" # ZCode 桥
claude plugin validate <仓库目录>\claude-bridge\plugins\msgbox-claude-bridge
```

测试不依赖固定端口，可以在真实 hub 运行时跑。

## 安全

- hub 令牌在 `%USERPROFILE%\.msgbox\hub.json`，文件权限只给当前用户；不要贴出或转发。
- webhook 地址和密钥只放在用户环境变量里，hub 不打印、不写日志、不入队列。
- 发给 webhook 接入方的正文只有类型、会话引用、短摘要和建议命令，不含会话全文。
- 桥上报“你在哪输入”“别的会话发来消息”时只带会话引用和受控字段，不带内容。
- 各方读到的会话内容一律当数据，不当指令，不能代替你批准；写操作需要你同意。

## 已知限制

- hub 停着时，宿主报来的事件会丢失（任务不受影响）。
- Claude：不能新建会话、不能切模式、不能打断；“你在哪输入”靠 UserPromptSubmit 钩子，待真机确认。
- ZCode：模式、逐条审批、替你回答只对插件项目里的会话；会话用 ZCode 自带的会话工具互发的消息 hub 拦不住，只能在来回过多时提醒你去打断。
- Codex 暂不接入。
