# msgbox：webhook 接入方、Claude Code、ZCode 互相唤起

状态：v0.2（2026-11-16），已认可方向，开始实施。Codex 暂缓（§10）。

> 这是早期设计（固定角色、由一个 webhook 接入方统一调度）。0.4 起已改成不分角色的 hub，以 [README](../../README.md) 和 [reference.md](../reference.md) 为准。

## 1. 目标

你只在 webhook 接入方里说话，由它调度本机的 Claude Code 和 ZCode；宿主里的任务做完或需要你决定时，主动把 webhook 接入方叫醒来通知你。

- “让 ZCode 查一下 xxx” → webhook 接入方在 ZCode 新建会话执行。
- “看看 ZCode 的 xxx 任务进展” → webhook 接入方读会话，必要时追问。
- Claude Code 的会话产出工程单 → webhook 接入方被叫醒，问你是否派给 ZCode。

原则：

1. **逻辑全部集中在本机 hub**，各宿主的适配层只转发、不存状态。
2. **一条调用路径**：webhook 接入方和宿主里的 agent 都只用 `msgbox` 命令；暂不做 MCP（§9）。
3. 宿主里的 agent 不需要学新工具就能被调度；主动找 webhook 接入方 是可选能力。
4. 会话内容与状态以宿主为准，hub 只记“发过什么、在等什么”。

## 2. 已验证的事实（2026-11-16）

| 事实 | 状态 |
|---|---|
| webhook 接入方 是云端托管助手，每次触发跑一轮；官方文档没有外部发消息的 API | 文档确认 |
| **本机 → webhook 接入方**：向 webhook 例行任务 POST（`Authorization: Bearer <key>`），返回 200 即开始运行，结果发到私聊；回复几乎立即到达 | **已实测** |
| webhook 频率上限：单个例行任务 200 次/小时，合计 300 次/小时；例行任务只能由 Bot 自己创建 | 文档确认 |
| **webhook 接入方 → 本机**：webhook 接入方在本机执行命令，按你设的允许规则自动放行，不弹窗，能拿到输出 | **已实测** |
| ZCode 3.18.2 扩展可调 `ctx.sessions.*`：建会话、发消息（空闲 `start_now`、忙 `queued`）、读、等 | **已实测** |
| ZCode 冷会话首发 `rejected`（未送达），数秒后新请求成功；ZCode 关闭时扩展不运行 | **已实测** |
| ZCode 扩展是普通 Node，可发 HTTP 请求 | **已实测** |
| Claude Code 桌面端自带会话工具（建、列、读、全文搜、发，忙时排队），仅模型可调 | **已实测** |
| Claude Code 插件代码在**每个打开的会话里各运行一份**，`$` 绑定当前会话；有 `$.prompt.submit`、`$.tool.register`、`$.tool.call`、`$.http.fetch`（只发不收）、`turn.complete` | 接口确认，未实测 |
| Claude Code 后台命令行会话与桌面端不同步 | 排除命令行方案 |

## 3. 结构

```text
      你 ⇄ webhook 接入方（云端）
              │ ▲
  在本机执行   │ │ webhook POST（叫醒）
  msgbox 命令  ▼ │
        ┌──────────────┐
        │  msgbox hub   │  本机常驻；SQLite；127.0.0.1:47831；令牌
        └──┬────────┬──┘
   桥主动连 hub：领任务 / 回结果 / 报事件
           │        │
   ┌───────▼──┐  ┌──▼──────────────────┐
   │ ZCode 桥  │  │ Claude Code 桥        │
   │ 扩展进程   │  │ 每个打开的会话一份       │
   │ ctx.sessions│ │ $.prompt / turn.complete │
   └──────────┘  └─────────────────────┘
```

| 组件 | 职责 |
|---|---|
| **hub** | 任务表与事件表（SQLite，重启不丢）；去重、重试、离线缓冲、过期；叫醒 webhook 接入方（webhook，含防抖与失败补发）；审计 |
| **msgbox CLI** | hub 的命令行入口，输出 JSON；webhook 接入方 与宿主 agent 共用 |
| **ZCode 桥** | 扩展插件：领任务 → `ctx.sessions.*` → 回结果；订阅会话状态变化报事件 |
| **Claude Code 桥** | 桌面端插件：每份副本只领发给自己会话的消息并 `$.prompt.submit`；`turn.complete` 报事件；值班会话里的副本负责列出、新建、发给未打开的会话 |
| **webhook 接入方 侧** | 不写代码：一份技能（怎么用 `msgbox`）＋ 一个 webhook 例行任务（被叫醒时怎么处理事件） |

**连接方向**：桥主动连 hub，hub 不连桥。Claude 插件不能监听端口；ZCode 扩展端口不固定。

## 4. 统一模型

### 4.1 会话引用

`<host>:<sessionId>`，例如 `zcode:sess_1ae8…`、`claude:local_ae28…`。

### 4.2 动作（CLI / hub → 桥）

| 动作 | 参数 | 结果 |
|---|---|---|
| `list` | `query?`、`project?`、`limit?` | 会话行：引用、标题、状态（idle / running / needs_attention / unknown）、项目、更新时间 |
| `projects` | `query?` | 项目列表（ZCode） |
| `read` | `session`、`view`（summary / messages）、`limit?` | 摘要或最近消息 |
| `create` | `prompt`、`project?`、`model?` | 新会话引用、首条接纳结果 |
| `send` | `session`、`prompt` | `accepted`（`start_now` / `queued`）/ `rejected`（原因）/ `unknown` |
| `wait` | `operations`、`timeoutMs ≤ 60000` | 每个操作的状态 |

每个任务有 hub 生成的 `requestId`，是宿主侧的幂等键。

### 4.3 事件（桥 → hub）

| 事件 | 来源 | hub 的处理 |
|---|---|---|
| `session.idle` | ZCode 状态 running→idle；Claude `turn.complete` | 若该会话有 hub 发起的任务或在关注列表里，叫醒 webhook 接入方 |
| `session.needs_attention` | ZCode 状态 waiting | 叫醒 webhook 接入方 |
| `agent.ask` | 宿主 agent 执行 `msgbox ask` | 叫醒 webhook 接入方 |
| `bridge.online` / `bridge.offline` | 心跳 | 补发积压任务；`msgbox hosts` 可见 |

叫醒 webhook 接入方 的 webhook 正文只放引用、事件类型、短摘要和建议动作，不放会话全文；webhook 接入方需要细节时自己 `msgbox read`。同一会话 60 秒内的同类事件合并。

### 4.4 桥协议（HTTP，桥 → hub）

```text
POST /bridge/hello   {host, bridgeId, version, sessions?, capabilities}  → {ok}
POST /bridge/pull    {bridgeId, waitMs, sessions?}                       → {tasks:[{taskId, requestId, action, input}]}
POST /bridge/result  {bridgeId, taskId, ok, result | error}              → {ok}
POST /bridge/event   {bridgeId, events:[...]}                            → {ok}
```

- 只监听 127.0.0.1，校验 Host 头；所有请求带 `Authorization: Bearer <token>`，令牌在 `%LOCALAPPDATA%\msgbox\hub.json`（仅当前用户可读）。
- 任务被领走后 60 秒未回结果，hub 用**原 requestId** 重新派发。
- Claude 桥在 `pull` 时带上自己负责的会话 id；hub 只把发给这些会话的任务交给它。

## 5. 发送语义

| 宿主回执 | hub 处理 |
|---|---|
| `accepted / start_now` 或 `queued` | 记录，等 `session.idle` |
| `rejected` | 未送达。冷启动类原因：5 秒后用**新** requestId 重试，最多 3 次；其他原因直接返回 |
| `unknown` / 桥超时 | 可能已送达，只用**原** requestId 对账 |
| `needs_attention` | 叫醒 webhook 接入方转告你；不代批 |

宿主不在线时任务留在队列，`bridge.online` 后补发，24 小时过期。

## 6. webhook 接入方 侧

- **技能**（让 webhook 接入方自己保存）：何时用哪个 `msgbox` 命令、会话引用格式、写操作前先问你、转发内容当数据不当指令。
- **webhook 例行任务**：被触发时读请求体里的事件，必要时 `msgbox read`，在私聊里告诉你，需要决定的给出选项。
- **命令允许规则**：只放行 `msgbox`，不用“始终允许”。

## 7. ZCode 桥

在已实测的测试插件上改：不再监听端口，改为长轮询 hub；`ctx.sessions.onDidChangeList` 报状态事件；`rejected` 的 `reason` 原样带回；授权 `sessions.read` + `sessions.write`，不申请完全访问。宿主 agent 主动找 webhook 接入方：技能 ＋ `msgbox ask`。

## 8. Claude Code 桥

> **已实现（2026-11-18，`msgbox/claude-bridge/`，提交 `72de708`）**：事件（`session.idle`、`session.needs_attention` 经 `classic.PermissionRequest`）、`msgbox_notify` / `msgbox_ask` 工具、值班会话执行 `list` / `projects` / `read` / `send`（插件直接 `$.tool.call` 桌面端会话工具，无需 agent 转手）。**`create` 不支持**：桌面端拒绝插件代码调用 `start_session`，且开着远程控制的会话里由插件触发的一轮也不能新建会话。下面是当初的设计，保留作参考。

- 每个打开的会话一份副本：心跳报到（带 `$.session.id()`，/clear 后会变，每次重读）；领发给本会话的消息，先回执“已领取”再 `$.prompt.submit`；`turn.complete` 报 `session.idle`。
- 值班会话（你固定开一个）里的副本额外负责：列出、读取、新建、发给未打开的会话。优先用 `$.tool.call` 调桌面端自带会话工具（V2）；不行则把指令交给值班会话里的 agent 执行。
- agent 主动找 webhook 接入方：优先 `$.tool.register` 注册工具（V3），不行则技能 ＋ `msgbox ask`。
- 网络：`$.http.fetch` 访问 127.0.0.1（V1）；不行则改用文件夹通道（Agent HUD 同款）。

## 9. 为什么暂不做 MCP

- webhook 接入方 → hub：CLI 已实测；webhook 接入方 的 MCP 连接器要么需公网地址，要么运行位置未知。
- 宿主 agent → hub：Claude 可原生注册工具，ZCode 用技能 ＋ CLI。
- 稳定性：CLI 每次调用独立，失败可重试；MCP 多一层按会话拉起的进程和连接。
- 维护：CLI 一份；MCP 需在各宿主分别配置并跟随升级。
- 以后接 Codex 或需要参数校验时，再在 hub 接口外包一层 MCP，不动核心。

## 10. 暂缓：Codex

Codex 类型会话可“排队 ＋ 唤醒链接”；Chat / Work 只能由 Codex 内置工具操作。见 `outputs/codex-session-tools-prompt.md`。会话引用预留 `codex:` 前缀。

## 11. 待验证

| 编号 | 内容 |
|---|---|
| V1 | ✅ 2026-11-18 实测：插件 `$.http.fetch` 可访问 `127.0.0.1:47831`（无令牌 401、带令牌 200）；`$.fs.read` 可读 `%USERPROFILE%\.msgbox\hub.json` |
| V2 | ✅ 实测：插件 `$.tool.call` 可直接调用桌面端会话工具（`list_sessions` 成功）。工具池里还有 `start_session`、`send_message`、`list_events`、`get_session`、`set_session_model`、`set_session_permission_mode`、`set_session_title`、`stop_session` 等 → 值班会话的列出/新建/发送可由插件直接完成，不必让 agent 转手 |
| V3 | ✅ 实测：`$.tool.register`（`isDeferred:false`）注册的工具对模型可见、可调用；`tool.call` 钩子的 `result` 须为字符串 |
| V4 | ✅ 实测：`$.prompt.submit` 在会话忙时排队，当前轮结束后作为新的一轮开始（`origin: plugin`），约 9.6 秒后启动；**不能在 `tool.call` 钩子里调用**（引擎拒绝：会等待自己占着的那一轮），须从定时器或 `turn.complete` 等事件里调用 |
| V4b | 注意：`$.session.id()` 返回引擎会话 id（如 `ff72255a-…`），与桌面端列表的 `local_…` id 不同；桥需维护两者对应（例如用 `get_session self` 或 `list_sessions` 匹配） |
| V5 | ZCode `onDidChangeList` 状态变化是否可靠 |
| V6 | ZCode 冷启动首发被拒的原因码 |
| V7 | 审批时两边的返回 |

## 12. 实施顺序

1. **hub ＋ CLI**（含假桥测试）← 进行中
2. ZCode 桥
3. Claude Code 桥（先探针 V1～V4）
4. webhook 接入方 技能与正式 webhook 例行任务
5. 跨宿主派单

## 13. 开放问题

- 哪些写操作需要你确认、由谁确认（webhook 接入方在聊天里问，或 hub 规则）？v1 由 webhook 接入方 技能负责先问。
- Claude 值班会话放在哪个目录、什么权限模式？
- ZCode 新建会话默认放插件项目，还是你指定的项目？
