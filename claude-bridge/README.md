# msgbox Claude Code 插件（msgbox-claude-bridge）

把 Claude 桌面端（Code）的会话接进本机 msgbox hub。每个打开的 Claude 会话里各跑一份插件，会话地址是 `claude:local_…`。

别的会话发给 Claude 的任务，由你指定的一个**值班会话**转交：它用桌面端自带的会话工具把消息送进目标会话，自己不跑模型、不耗额度。

## 接入方法

前提：hub 已启动（见主 README「[启动 hub](../README.md#1-启动-hub)」）；装了 Claude 桌面端和 `claude` 命令行。

标了【要你做】的步骤要你在界面里操作，其他步骤可以交给能在这台电脑上执行命令的 agent（管理页「接入」页能复制现成的提示词，也可以直接点“一键安装”让 hub 执行这些步骤）。

1. 在终端里、仓库根目录下安装插件：

   ```powershell
   claude plugin marketplace add "$PWD\claude-bridge"
   claude plugin install msgbox-claude-bridge@msgbox-claude --scope user
   ```

2. 【要你做】已开的会话执行一次 `/reload-plugins`，新开的会话自动加载。
3. 【要你做】单独开一个会话当值班会话，起个明确的名字（例如“msgbox 值班”），在里面输入 `/msgbox-duty`，保持它开着、平时空闲。选哪个模型都行。`/msgbox-duty off` 取消。
4. 在 `~/.claude/settings.json` 的 `permissions.allow` 里加入 `mcp__ccd_session_mgmt__get_session`（只读）。不加的话，处在“每步都问”或计划模式的会话认不出自己，回报里不带会话引用。
5. 运行 `msgbox hosts`，`claude-bridge`（值班会话）和 `claude-events`（各会话的事件）应为在线。

更新：`claude plugin marketplace update msgbox-claude` 后运行 `claude plugin update msgbox-claude-bridge@msgbox-claude --scope user`，再【要你做】在会话里 `/reload-plugins`。

卸载：

```powershell
claude plugin uninstall msgbox-claude-bridge@msgbox-claude
claude plugin marketplace remove msgbox-claude
```

## 使用方法

每个 Claude 会话里多出几个工具和一个 msgbox 技能，带各方共用的[沟通纪律](../docs/prompts/hub-discipline.md)。在会话里用自然语言说即可，例如“发给 ZCode 那个会话让它改，改完回报”“做完告诉我”。写操作 agent 会先问你。

| 工具 | 用途 |
|---|---|
| `msgbox_send` | 给别的会话发消息，对方的回报送回本会话；可选 `delivery: steer` 插进对方正在跑的这一轮（对方宿主支持时） |
| `msgbox_list` | 列出某个宿主的会话，找要发给谁 |
| `msgbox_notify` / `msgbox_ask` | 回报 / 提问，缺省回给最近给本会话发消息的一方，没有来处就进你的收件箱 |
| `msgbox_watch` | 订阅某个会话做完或等审批时提醒谁 |
| `msgbox_ack` | 把 hub 转来给你的消息原话转告后确认 |

工具不可用时，技能会教 agent 改用 `msgbox` 命令行。

别的会话或 webhook 接入方能对 Claude 会话做的事（经值班会话）：

| 动作 | 说明 |
|---|---|
| 列会话 | 可按标题、工作目录过滤 |
| 列项目 | Claude 没有项目，返回会话用过的工作目录 |
| 读 | 摘要或对话文本 |
| 发消息 | 对方忙时排队；没打开的会话也能送达；对方看到“来自 <值班会话标题>” |
| 发消息前切模型 | 从下一轮起生效 |
| 列模型、改标题 | |

插件会上报：一轮结束、弹出审批框或提问框（只报类别）、你在哪个会话亲手输入（不带内容）。

## 局限

- **不能新建会话**：桌面端不允许插件新建会话。需要新会话时在桌面端手动建好，再用 `msgbox send` 派活。
- 不能切权限模式（提高权限一定弹确认卡片，无法无人值守），不能打断，不能打开、归档、置顶，没有系统通知。
- 不能替你回答审批或提问，只能报“在等审批 / 提问”。
- **值班会话必须开着**：没开时发给 Claude 的任务在 hub 排队。app 重开后值班会话没起来时，其他开着的 Claude 会话会尝试唤醒它。
- 改标题：app 自动起的标题能改；你自己起过的标题需要你批准，插件弹不出批准框，会回 `rename-denied`。
- 切模型：目前不弹确认直接生效，这可能随桌面端版本或值班会话的权限模式变化；被拒时回 `model-denied`。
- 列模型：桌面端没有列模型的接口，插件用一个无效的模型名问一次，从报错里取列表；桌面端改了报错格式就会失效。

## 校验

```powershell
claude plugin validate claude-bridge/plugins/msgbox-claude-bridge
```
