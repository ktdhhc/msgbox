# msgbox Codex 插件（codex-bridge）

把 Codex（桌面端和命令行共用的会话）接进本机 msgbox hub。分两半：

- **桥**（`bridge/`）：一个单独的 Node 程序（`msgbox serve` 会顺带拉起它），主动连 hub 领任务，经官方 `codex app-server` 新建会话、往会话里发消息、读会话，一轮做完报给 hub。不改 app-server，也不用 `codex://` 链接。
- **msgbox MCP 工具**（`mcp/`）：登记进 Codex 的配置，让 Codex 会话能给别的会话发消息、回报、提问、订阅。工具由 Codex 以你本人的身份启动，内部调用 msgbox 命令行。

会话地址是 `codex:<会话 id>`。HTTP 请求只发往本机。

已在 Codex 桌面端 26.1201 与 Codex 命令行 0.172.0 上使用。

## 接入方法

前提：hub 已启动（见主 README「[启动 hub](../README.md#1-启动-hub)」）；PATH 上的 `codex` 是 0.172.0 或更新（`codex --version`，旧版读不了桌面端写的配置，用 `npm install -g @openai/codex@latest` 升级）；系统能运行 `node`（24 或更新）。

标了【要你做】的步骤要你在界面里操作，其他步骤可以交给能在这台电脑上执行命令的 agent（管理页「接入」页能复制现成的提示词，也可以直接点“一键安装”让 hub 执行这些步骤）。

1. 在仓库根目录下登记 MCP 工具和技能：

   ```powershell
   node codex-bridge/install.mjs
   ```

   它经 app-server 官方的写配置接口，在 Codex 的 `config.toml` 里加一段 `[mcp_servers.msgbox]`（工具设为免审批），再把技能复制到 `CODEX_HOME\skills\msgbox`。不会改别的配置项。
2. 【要你做】完全退出 Codex 桌面端（托盘图标也退掉）再打开，新配置和技能才会加载。
3. hub 会在几秒内自动拉起桥（发现技能文件装上了就拉起，不用重启 hub），hub 停它也停；桥崩了 hub 会自动重启（10 分钟内超过 5 次就不再重启）。不用另开窗口，也不设开机自启。

   开关在数据目录的 `config.json`（`%USERPROFILE%\.msgbox\config.json`，没有就新建）：

   ```json
   { "companions": { "codex": "auto" } }
   ```

   `"auto"`（缺省）＝装过本插件（`CODEX_HOME\skills\msgbox` 在）才拉起；`true`＝总是拉起；`false`＝不拉起。改完重启 hub。管理页「接入」页的 Codex 详情里能看到桥是不是 hub 拉起的、重启过几次。

   不经 hub、自己单独运行也行：在仓库根目录运行 `node codex-bridge/bridge/main.mjs`。同一时间只会跑一份（`.msgbox\codex-bridge.pid` 记着），已有一份在跑时，hub 不会再起第二份。不要让 AI 助手在它自己的会话里启动桥，会话结束时会被一起停掉。
4. 运行 `msgbox hosts`，`codex-bridge` 应为在线；`msgbox list --host codex` 能列出会话。在一个 Codex 会话里说“用 msgbox 看看我是谁”，应答出 `codex:<会话 id>`。

更新：桥和 MCP 工具直接用仓库里的文件。【要你做】重启 hub（桥跟着重启）；MCP 工具在新开的 Codex 会话里生效。

卸载：在仓库根目录运行 `node codex-bridge/install.mjs --uninstall` 去掉那段配置和技能；重启 hub 后就不会再拉起桥。

日志在 `%USERPROFILE%\.msgbox\logs\codex-bridge.log`，只记动作名和错误码。

## 使用方法

在 Codex 会话里用自然语言说即可，例如“发给 ZCode 那个会话让它改，改完回报”“盯着它，做完告诉我”。技能里带各方共用的[沟通纪律](../docs/prompts/hub-discipline.md)。

Codex 用 msgbox 的 MCP 工具，不用命令行：`msgbox_send`、`msgbox_notify`、`msgbox_ask`、`msgbox_list`、`msgbox_watch`、`msgbox_ack`，其他命令走 `msgbox_cli`。Codex 每次调工具都带上调用方会话的 id，工具据此把发送方标成 `codex:<会话 id>`，模型自己填不了、也冒充不了；对方的回报因此能送回这个会话。

别的会话或 webhook 接入方能对 Codex 会话做的事：

| 动作 | 说明 |
|---|---|
| 列会话、列项目、列模型 | 项目就是会话的工作目录 |
| 读 | 摘要（最后一段回复）、最近消息 |
| 新建会话 | `--project` 写工作目录（不写就是用户目录），可指定模型 |
| 发消息 | 唤醒已有会话；对方正被桥跑着时可以排队或插话（`--delivery steer`） |
| 改标题、归档、等完成 | |
| 打断 | 只能打断桥自己跑的那一轮 |

桥会上报：桥跑的一轮做完（`session.idle`）。

经桥新建的会话会出现在 Codex 桌面端的会话列表里，打开就能接着聊。

## 局限

- **桌面端开着的会话发不进去**：Codex 给每个加载过的会话上独占写锁，桌面端只要打开过这个会话就一直占着（关标签页不放，退出 Codex 才放）。这时发消息回执 `rejected`，原因 `open-in-codex-app`。桥自己每跑完一轮就关掉进程、把锁还回去，所以桥建的会话你随后能在桌面端打开；但你在桌面端里接着聊过之后，桥就发不进去了，除非退出桌面端。`msgbox list --host codex` 里 `openInApp: true` 的就是这种会话。
- **桥只看得到自己跑的那几轮**：你在桌面端里亲手跑的轮次，桥不知道在跑、做完也不报；订阅这类会话的“做完”收不到提醒。桥也不上报你在哪亲手输入，所以 hub 不会把转给你的消息送到 Codex 会话里。
- **桥跑的轮次不能审批**：用 `approvalPolicy=never` 跑，沙箱照旧（一般是 workspace-write）。需要越权的命令直接失败，不会弹审批；也不上报“等审批 / 提问”，不能替你回答审批，不能切权限模式。
- **命令行在 Codex 沙箱里连不上 hub**：Windows 上 Codex 用单独的低权限用户跑命令，读不到 hub 令牌、也连不上本机端口，所以 Codex 往外发消息只能走 MCP 工具。没装 MCP 工具（或装了没重开桌面端）的会话只能收、不能发。
- **桥跟着 hub**：hub 停着时桥也停，发给 Codex 的任务在 hub 里排队，上线后补发。桥正在跑的一轮会随 hub 停止而中断。
- 不能聚焦或打开会话，没有系统通知。

## 测试

在仓库根目录运行：

```powershell
node --test codex-bridge/test/*.test.mjs
```

官方资料：[Codex app-server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)、[MCP 配置](https://developers.openai.com/codex/mcp)。
