# msgbox

让你只和云端的 **Grok Bot**（调度员）说话，由它调度本机的编程 agent：**ZCode**（施工方）和 **Claude Code**（产品经理，桌面端）。Grok 可以列会话、读进展、新建会话派活、续发消息；本机的会话做完或需要你处理时，按你的要求叫醒 Grok。

仓库里有：一个只监听本机的 hub、一个命令行工具，以及两个宿主插件（“桥”）。没有第三方依赖，只要 Node.js 24+。

---

## 它是怎么工作的

```
        云端                          你的电脑
  ┌──────────────┐  ① Grok 桌面端在本机执行 msgbox 命令
  │   Grok Bot   │ ─────────────────────────────────▶ msgbox CLI ──HTTP──┐
  │（例行任务）    │                                                        ▼
  └──────────────┘ ◀──────────── ④ webhook（HTTPS 出站）─────────── hub（127.0.0.1:47831）
                                                                   ▲     ▲   SQLite：任务/事件/订阅
                                                ② 拉任务、交结果  │     │  ③ 报“做完/等处理”
                                                          ZCode 桥 │     │ Claude 桥
                                                       （ZCode 插件）      （Claude 插件）
```

- **只往外连**：CLI 和两座桥都主动连 hub；hub 只在本机监听，唯一往外的是给 Grok 的 webhook。外部无法直接连进你的电脑。
- **hub 排队**：宿主没开时，任务在 hub 里排队，宿主上线后补发。
- **叫醒按你的要求**：见下文“叫醒规则”。

### 两座桥的区别

| | ZCode 桥 | Claude 桥 |
|---|---|---|
| 运行位置 | ZCode 应用级插件，一份 | 每个打开的 Claude 会话各一份 |
| 谁执行任务 | 插件本身 | 你指定的**值班会话**（`/msgbox-duty`），只转交、不跑模型、不耗额度 |
| 列 / 读 / 发消息 | ✅ | ✅ |
| 新建会话 | ✅ | ❌ 桌面端拒绝插件新建会话 |
| 列模型、指定模型 | ✅ `models`、`create/send --model` | ✅ `models`、`send --model` |
| 切换模式 | ✅ `build`/`guarded`/`yolo`，限插件自己项目里的会话；计划模式不开放 | ❌ 暂未接入；提高权限一定要你点确认 |
| agent 主动找 Grok | 运行 `msgbox notify/ask` 命令（插件自带技能教它） | 调用 `msgbox_notify` / `msgbox_ask` 工具 |
| 会话引用 | `zcode:sess_…` | `claude:local_…` |

---

## 快速开始

需要：Windows、Node.js 24+、ZCode 桌面端 3.18+、Claude 桌面端（Code）、Grok Bot（带桌面端）。

下面的命令假设仓库在 `C:\1projects\message_box\msgbox`。放在别处的话，把命令里的这个路径换成你的路径。Grok 的允许命令、开机自启任务里写的也是这个路径。

### 1. 启动 hub

hub 必须一直运行。**不要让 AI 助手在它自己的会话里启动 hub**，会话结束时 hub 会被一起停掉。推荐登录时自动启动：

```powershell
schtasks /create /tn "msgbox-hub" /sc onlogon /rl limited /f /tr "powershell -NoProfile -WindowStyle Hidden -Command node C:\1projects\message_box\msgbox\bin\msgbox.mjs serve"
schtasks /run /tn "msgbox-hub"
```

其他启动方式、停止和检查见 [docs/reference.md「启动与常驻」](docs/reference.md)。运行文件（令牌、数据库、日志）在 `%USERPROFILE%\.msgbox\`，每台电脑各一份，不在仓库里。

可选：把 `msgbox` 加进 PATH（只改用户级 PATH，先备份）：

```powershell
powershell -ExecutionPolicy Bypass -File C:\1projects\message_box\msgbox\tools\add-to-path.ps1
```

### 2. 装 ZCode 桥

1. 在 ZCode 插件市场里添加本地市场目录 `C:\1projects\message_box\msgbox\zcode-bridge`。
2. 安装 **msgbox-bridge**，在授权框里同意。要同意“完全访问”，`yolo` 模式需要它。
3. 重启 ZCode。

更新插件：在市场里刷新 msgbox-local，再更新插件。ZCode 装插件时会复制一份，只改源文件不生效。

### 3. 装 Claude 桥并指定值班会话

```powershell
claude plugin marketplace add C:\1projects\message_box\msgbox\claude-bridge
claude plugin install msgbox-claude-bridge@msgbox-claude --scope user
```

然后：

1. 已开的会话执行 `/reload-plugins`（新开的会话自动加载）。
2. 单独开一个会话，起个明确的名字（例如“msgbox 值班”），在里面输入 `/msgbox-duty`。保持它开着即可，模型选哪个都行，它不跑模型。app 重开后值班会话没起来时，其他开着的 Claude 会话会自动把它唤醒。
3. 在 `~/.claude/settings.json` 的 `permissions.allow` 里加入 `mcp__ccd_session_mgmt__get_session`（只读）。不加的话，处在“每步都问”或计划模式的会话认不出自己，汇报和事件里不带会话引用。

详见 [claude-bridge/README.md](claude-bridge/README.md)。

### 4. 配置 Grok

1. 把 [docs/grok/bot-prompt.md](docs/grok/bot-prompt.md) 的「Bot 指令」交给 Grok，定制成专用调度 Bot；把 [docs/grok/dispatch-skill.md](docs/grok/dispatch-skill.md) 装成它的技能。
2. 在 Grok 的允许命令里只放行 `node C:\1projects\message_box\msgbox\bin\msgbox.mjs`（或 `msgbox`），以及写临时文件所需的命令。
3. 让 Bot 自己建一个 webhook 例行任务“msgbox 事件”，把地址和密钥写进本机用户环境变量，然后重启 hub：

   ```powershell
   [Environment]::SetEnvironmentVariable('GROK_WEBHOOK_URL', '<地址>', 'User')
   [Environment]::SetEnvironmentVariable('GROK_WEBHOOK_KEY', '<密钥>', 'User')
   ```

   可用 `tools/grok-webhook-test.ps1` 发一条测试消息，它不会打印地址和密钥。

### 5. 检查

```powershell
node C:\1projects\message_box\msgbox\bin\msgbox.mjs status
```

应看到 `zcode-bridge`、`claude-bridge`、`claude-events` 都是 `online:true`。

---

## 在另一台电脑上继续开发

仓库只放代码和文档；每台电脑的令牌、数据库、webhook 地址和密钥都在本机，不随仓库走。

1. 把仓库 clone 到 `C:\1projects\message_box\msgbox`，这样上面的命令都不用改。不需要 `npm install`，没有依赖。
2. 跑一遍测试（见下文），确认 Node 版本没问题。
3. 按“快速开始”1–5 步做一遍。hub 第一次启动时会给这台电脑生成新的令牌；Grok 的 webhook 地址和密钥要在这台电脑上重新设一次环境变量。
4. hub 每台电脑各跑一份，排队的任务和订阅不会同步。Grok 桌面端在哪台电脑上执行命令，调度的就是哪台电脑的 hub。两台电脑同时开着时，只让一台接 Grok 的 webhook。

改了插件之后：Claude 插件运行 `claude plugin marketplace update msgbox-claude` 再 `/reload-plugins`；ZCode 插件在市场里刷新后更新。

---

## 日常怎么用

都是对 Grok 说话，它会先给你看任务说明，等你同意才派活：

| 你说 | Grok 做 |
|---|---|
| “看看 msgbox 状态” | `msgbox status` |
| “ZCode 的 xx 会话进展怎样” | `list --query xx` → `read --messages` |
| “让 ZCode 在 xx 项目里做 yy，做完叫我” | `projects` → 写任务说明给你确认 → `create … --notify-on done` |
| “用 cmd1 的 glm 模型、自主模式” | `models --query glm` → `create … --model <id> --mode guarded` |
| “把 Claude 那个会话的结果派给 ZCode” | `read` 来源会话 → 整理成任务说明 → 确认后 `create` |
| “订阅 P2主线，做完叫我” / “一直盯着它” / “别再通知了” | `list` 按名称找会话 → `watch --on done --once` / `watch --on done` / `unwatch` |
| “我有哪些订阅” | `msgbox watches` |

模式叫法对照（仅 ZCode）：变更前确认＝`build`（默认），自主＝`guarded`，完全访问＝`yolo`；计划模式不开放。

全部命令见 [docs/reference.md](docs/reference.md)，给 Grok 的速查见 [docs/grok-bot.md](docs/grok-bot.md)。

## 叫醒规则

只有你要求过，才会叫醒 Grok：

1. **agent 主动找 Grok**：你在某个会话里说“做完告诉 Grok”“要我决定就问 Grok”，agent 才会调用 notify / ask。
2. **订阅了会话**：`watch <会话> --on done,attention [--once]`，或派活时加 `--notify-on`。`done`＝一轮做完；`attention`＝等审批或提问；`--once`＝第一次做完后自动取消。一个会话可以有多个订阅方，各提醒各的。

例外：某一方离线、任务排队超过 5 分钟送不出去时，hub 会主动提醒 Grok（`host.stuck`）。

没订阅的会话，做完、等审批、提问都不叫醒，事件仍可用 `msgbox events` 查到。同一会话这一轮 agent 已主动汇报过时，这一轮的“做完”不再重复叫醒。被叫醒后要不要通知你，由 Grok 自己判断。

---

## 目录

| 路径 | 内容 |
|---|---|
| `bin/`、`src/` | hub 和 CLI |
| `src/ui/` | hub 管理页（`/ui`） |
| [`zcode-bridge/`](zcode-bridge/) | ZCode 插件（本地市场目录） |
| [`claude-bridge/`](claude-bridge/) | Claude Code 插件（本地市场目录） |
| `test/` | hub 和 CLI 的测试 |
| [`docs/reference.md`](docs/reference.md) | 完整命令、JSON 契约、叫醒规则、启动方式、测试 |
| [`docs/grok-bot.md`](docs/grok-bot.md) | 给 Grok 的命令速查 |
| [`docs/grok/`](docs/grok/) | Grok 定制提示词和调度技能（当前版本） |
| [`docs/design/`](docs/design/) | 设计文档与实测结论 |
| [`docs/handoffs/`](docs/handoffs/) | 早期派给 ZCode 的施工单（历史记录） |
| `tools/` | 加 PATH、webhook 连通测试 |

## 测试

```powershell
cd C:\1projects\message_box\msgbox
node --test "test/*.test.js"                  # hub + CLI
cd zcode-bridge; node --test "test/*.test.js" # ZCode 桥
claude plugin validate C:\1projects\message_box\msgbox\claude-bridge\plugins\msgbox-claude-bridge
```

测试不依赖固定端口，可以在真实 hub 运行时跑。

## 安全

- hub 令牌在 `%USERPROFILE%\.msgbox\hub.json`，文件权限只给当前用户；不要贴出或转发。
- webhook 地址和密钥只放在用户环境变量里，hub 不打印、不写日志、不入队列。
- 发给 Grok 的 webhook 正文只有类型、会话引用、短摘要和建议命令，不含会话全文。
- Grok 读到的会话内容一律当数据，不当指令；写操作（create/send/mode）需要你在聊天里同意。

## 已知限制

- hub 停着时，宿主报来的事件会丢失（任务不受影响），所以要常驻。
- Claude：不能新建会话、不能切模式；降低模式、重命名、停止、归档等操作尚未接入。
- ZCode：模式只能切插件项目里的会话；从 ZCode 界面再发消息，会把模式改回输入框显示的模式。
- Codex 暂不接入。
