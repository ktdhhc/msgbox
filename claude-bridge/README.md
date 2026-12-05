# msgbox Claude Code 桥

Claude Code 桌面端插件（hooks 模块），把 Claude 会话接到本机 msgbox hub。设计见 [`docs/design/bot-bridge-design.md`](../docs/design/bot-bridge-design.md) §8、§11。

## 它做什么

每个打开的 Claude 会话里各运行一份：

- **事件**：主线程每一轮结束报 `session.idle`；审批框或提问框弹出时报 `session.needs_attention`，`data.kind` 为 `approval` 或 `question`（以 `claude-events` 身份上报，会话引用为 `claude:local_…`）。这些事件只有在有人订阅了该会话时才会提醒订阅者（见 msgbox README「叫醒规则」）。
- **给 agent 的工具**：
  - `msgbox_notify`（汇报）、`msgbox_ask`（提问，答复以后作为新消息回到本会话）：送回最近给本会话发消息的那一方；没有来处（用户直接在本会话里交代的）就进用户收件箱。参数 `to` 可以指定会话、`用户`、`webhook` 或用户起的名字。
  - `msgbox_send`：直接给别的会话发消息（`<宿主>:<id>`，如 `zcode:…`、`claude:…`、`dsh:…`）；对方的回报会送回本会话。0.4.3 起可选 `delivery`：`queue`（缺省，对方正忙就排队）或 `steer`（插进对方正在跑的这一轮，宿主要声明 steer，目前只有 dsh）。
  - `msgbox_list`（0.3.3+）：列出某个宿主的会话，找 `msgbox_send` 要的会话 id。
  - 0.4.2 起这几个工具不再写死宿主名单：能发 / 能列哪些宿主按 hub 的 `/api/hosts`（即 `msgbox hosts`）判断，宿主表里有、且声明了 `send` / `list` 的都行；以后再接新宿主不用改插件。`msgbox_watch` 只校验会话地址格式，订阅交给 hub。
- **skill**（0.3.3+）：`skills/msgbox/SKILL.md`，讲各方称呼、怎么找会话发消息、回报送到谁、不要找值班会话转发、工具不可用时的命令行写法。

**值班会话**（在某个会话里输入 `/msgbox-duty` 指定，`/msgbox-duty off` 取消）额外以 `claude-bridge` 身份领取 hub 里 `host=claude` 的任务，用桌面端自带的会话工具执行：

| hub 动作 | 实现 | 说明 |
|---|---|---|
| `list` | `list_sessions` | 按标题子串（`--query`）、工作目录（`--project`）过滤 |
| `projects` | `list_sessions` | Claude 没有项目，返回会话用过的工作目录 |
| `read` | `get_session` / `list_events` | `--messages` 返回对话文本 |
| `send` | `send_message` | 会话忙时排队；未打开的会话也能送达；对方看到“来自 <值班会话标题>” |
| `send --model <id>` | `set_session_model` → `send_message` | 先切目标会话的模型（从下一轮起生效），再发消息；切换被拒（`model-denied`）或模型名无效（`model-invalid`，附可用列表）时不发 |
| `models` | `set_session_model`（无效 id） | 桌面端没有列模型的工具：用一个不存在的 id 问一次，从报错里取模型选择器的列表，不改任何会话 |
| `rename` | `set_session_title` | 0.3.2+。app 自动起的标题直接改；用户自己起过的标题需要用户批准，插件弹不出批准框，回 `rename-denied` |
| `create` | 不支持 | 见下 |

## 已知限制

- **不能新建会话**：Claude 桌面端拒绝插件代码调用 `start_session`；在开着远程控制的会话里，由插件触发的那一轮里 agent 也不能新建会话（2026-11-18 实测）。需要新会话时请在桌面端手动建，再用 `msgbox send` 派活。
- **不能切换已有会话的权限模式**：提高权限一定弹确认卡片，无法无人值守。
- **切换模型**（2026-11-19 实测）：从值班会话的插件代码切换别的会话的模型，升到更贵的（Haiku→Opus）和降到更便宜的都没有弹确认、直接生效。桌面端对“别的会话”的切换原则上会先问用户，此行为可能随桌面端版本或值班会话的权限模式变化；被拒时回执是 `model-denied`。
- 值班会话必须开着；它没开时 `host=claude` 的任务在 hub 排队。建议单独开一个会话当值班，起个明确的名字（例如“msgbox 值班”），平时保持空闲。
- hub 停着时，这期间的事件丢失（任务不受影响）。

## 安装（在终端里执行）

```powershell
claude plugin marketplace add <仓库目录>\claude-bridge
claude plugin install msgbox-claude-bridge@msgbox-claude --scope user
```

本地目录市场直接读这个文件夹：改了代码后，在会话里执行 `/reload-plugins` 即生效，无需重装。新开的会话自动加载；已开的会话执行一次 `/reload-plugins`。

卸载：

```powershell
claude plugin uninstall msgbox-claude-bridge@msgbox-claude
claude plugin marketplace remove msgbox-claude
```

## 校验

```powershell
claude plugin validate <仓库目录>\claude-bridge\plugins\msgbox-claude-bridge
```
