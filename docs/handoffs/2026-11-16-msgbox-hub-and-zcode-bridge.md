# 交接单：msgbox hub ＋ CLI ＋ ZCode 桥

- 交出方：Claude Code 会话「交接文档阅读」（2026-11-16）
- 接手方：ZCode，按 loom 技能（`%USERPROFILE%\.agents\skills\loom\SKILL.md`）编排完成
- 工作目录：`C:\1projects\message_box`（**不是** git 仓库，见 §6）

## 1. 背景（先读这些，不在本文重复）

| 文件 | 读什么 |
|---|---|
| `docs/bot-bridge-design.md` | **主规格**。全读；本单实现其中 §3 hub 与 CLI、§4 统一模型、§5 发送语义、§7 ZCode 桥 |
| `work/zcode-msgbox-bridge/` | 已实测可用的 ZCode 测试插件：`plugins/msgbox-bridge/extension.mjs`（扩展代码）、`.zcode-plugin/plugin.json`（清单）、`marketplace.json`（本地插件市场）、`bridge-call.ps1`（调用脚本） |
| `tools/grok-webhook-test.ps1` | 已实测可用的 webhook 调用方式（读用户环境变量，不打印密钥） |
| `work/zcode-upstream/` | ZCode 源码（v3.18.2 对应 `origin/HEAD`）。扩展 API：`packages/shared/src/extension-host/capabilities.ts`、`context.ts`；设计：`docs/plugins/extension-host.md` §17 |

一句话：Grok Bot（云端）通过在本机执行 `msgbox` 命令调度 Claude Code 与 ZCode；宿主里任务做完时，hub 向 Grok 的 webhook POST 把它叫醒。本单做中间的 hub、命令行和 ZCode 这一侧。

## 2. 本单任务

### 任务 1：hub ＋ msgbox CLI

在 `C:\1projects\message_box\msgbox\` 新建 Node 项目。

**技术约束**
- Node 24（本机 `v24.19.0`），ESM 纯 JS，**零第三方依赖**：存储用内置 `node:sqlite`，HTTP 用 `node:http`，测试用 `node:test`。
- 目录建议：`src/protocol.js`（消息格式、校验、常量）、`src/store.js`（SQLite）、`src/hub.js`（HTTP 服务）、`src/webhook.js`（叫醒 Grok）、`src/cli.js`（命令行）、`bin/msgbox.cmd` + `bin/msgbox.mjs`、`test/*.test.js`、`README.md`。
- Windows 优先；路径用 `node:path`，不写死分隔符。

**运行时文件**（`%LOCALAPPDATA%\msgbox\`）
- `hub.json`：`{ port, token }`。首次启动生成 32 字节随机令牌；仅当前用户可读（Windows 上用 `icacls` 去掉继承、只给当前用户）。
- `msgbox.sqlite`：任务、事件、桥、webhook 发送队列。
- `logs/hub-YYYY-MM-DD.log`：只记动作、引用、耗时、错误码；**不记 prompt 正文、会话正文、令牌、webhook 地址与密钥**。

**hub**
- 监听 `127.0.0.1:47831`（可用环境变量 `MSGBOX_PORT` 覆盖）；只接受 `Host` 为 `127.0.0.1:<port>` 或 `localhost:<port>` 的请求；所有请求 `Authorization: Bearer <token>`，比较用 `timingSafeEqual`；请求体上限 1 MiB。
- 桥协议按设计文档 §4.4（hello / pull 长轮询 / result / event）。客户端（CLI）接口自行设计，建议 `POST /api/call {host, action, input, waitMs}`、`GET /api/task/:id`、`GET /api/hosts`、`GET /api/events?since=`、`POST /api/ask`。
- 任务状态：`queued → claimed → done | failed | expired`。领取后 60 秒无结果 → 以**原 requestId** 重派；24 小时未完成 → `expired`。
- `/api/call` 默认最多等 `waitMs`（默认 30 秒，上限 60 秒）拿桥的结果；超时返回 `{status:"pending", taskId}`，之后用 `GET /api/task/:id` 查。
- 发送语义按设计文档 §5：桥回 `rejected` 且原因属于冷启动类时，hub 5 秒后用**新** requestId 重试，最多 3 次；原因码表先留成可配置常量（真实原因码未知，见设计文档 V6）。
- 事件 → 叫醒 Grok：读用户环境变量 `GROK_WEBHOOK_URL`、`GROK_WEBHOOK_KEY`（Windows 上 hub 进程可能拿不到新设的用户变量，需同时支持从注册表 `HKCU\Environment` 读取）。正文 `{ type, session, summary, suggestedAction, at }`，**不含会话全文**。同一会话同一事件类型 60 秒内合并为一次。POST 失败写入发送队列，指数退避重试，24 小时后放弃并记日志。没配置这两个变量时只记日志、不报错。
- 哪些 `session.idle` 需要叫醒：该会话有 hub 发起且未结束的任务，或会话在关注列表里（`msgbox watch <session>` 加入）。`session.needs_attention` 与 `agent.ask` 一律叫醒。

**CLI**（`msgbox <命令>`，输出单行 JSON 到 stdout，错误也输出 JSON 且退出码非 0）
```text
msgbox serve                                  启动 hub（前台）
msgbox status                                 hub 是否在跑、各桥在线情况
msgbox hosts
msgbox projects --host zcode [--query <q>]
msgbox list --host <h> [--query <q>] [--project <id>] [--limit <n>]
msgbox read <session> [--messages] [--limit <n>]
msgbox create --host <h> (--prompt <text> | --prompt-file <path> | --prompt -) [--project <id>] [--model <id>]
msgbox send <session> (--prompt <text> | --prompt-file <path> | --prompt -)
msgbox wait <taskId|operation...> [--timeout <ms>]
msgbox task <taskId>
msgbox watch <session> | unwatch <session>
msgbox events [--since <id>]
msgbox ask "<问题>" [--session <session>]       宿主 agent 主动找 Grok
```
`<session>` 为 `<host>:<sessionId>`。prompt 支持文件与 stdin，避免命令行引号问题（Grok 会在 Windows 上调用）。

**验收（自动测试，`node --test` 全绿）**
1. 鉴权：无令牌 401；错误 Host 403；正确请求 200。
2. 用**假桥**（测试内实现）跑通 create / send / list / read / wait 全流程。
3. 桥领取后不回结果 → 60 秒（测试中可缩短）后以原 requestId 重派。
4. `rejected` 冷启动原因 → 新 requestId 重试，最多 3 次。
5. 桥离线时任务排队，桥 hello 后补发；超期标记 `expired`。
6. hub 重启后未完成任务仍在。
7. 事件防抖：同会话 60 秒内两次 `session.idle` 只 POST 一次（用本地假 webhook 服务验证请求头与正文）。
8. webhook 失败入队并重试成功。
9. 日志里搜不到测试用的 prompt 正文、令牌、webhook 密钥。
10. CLI 各命令输出合法 JSON；`--prompt -` 读 stdin 正常。

### 任务 2：ZCode 桥（正式版插件）

在 `msgbox/zcode-bridge/` 下基于 `work/zcode-msgbox-bridge/` 改出正式版（插件名 `msgbox-bridge`，版本 `0.2.0`；本地市场目录同样放在这里），**测试插件保留不动**。

- 不再监听端口：读 `%LOCALAPPDATA%\msgbox\hub.json` 拿端口和令牌，`hello` 后长轮询 `pull`；hub 不在时退避重连（1 秒起，最长 30 秒）。
- 动作映射到 `ctx.sessions.*`：`list→listSessions`、`projects→listProjects`、`read→readSession`、`create→createSession`、`send→sendToSession`、`wait→waitSessions`（≤60 秒）。`requestId` 用 hub 下发的值。会话引用加/去 `zcode:` 前缀。
- `rejected` 的 `reason` 原样带回 hub。
- 事件：订阅 `ctx.sessions.onDidChangeList`，状态 `running→idle` 报 `session.idle`，变为 `needs_attention` 报 `session.needs_attention`；首个 snapshot 只建基线不报事件。
- 心跳：每 15 秒一次（可复用 pull）。
- 清单：`grants: ["sessions.read","sessions.write"]`，`protocols: {"sessions":1}`，`engines.zcode: "^1.4.0"`，`activationEvents: ["onAvailable"]`；不申请 `sessions.fullAccess`。
- 日志同 hub 的规则，不记正文。

**验收**
- 单元测试：用假 `ctx`（实现 `sessions.*` 的桩）＋ 真 hub 跑通领取、执行、回结果、事件上报、hub 重启后重连。
- **真机联调由用户配合**：需要用户在 ZCode 里安装/更新插件、授权、必要时重启 ZCode。主管在测试全绿后，写出一份给用户的联调步骤（安装哪个目录、点哪里、跑哪几条 `msgbox` 命令、预期输出），**不要自己去点 ZCode 界面或改 ZCode 配置**。

## 3. 硬边界

- 只在 `C:\1projects\message_box\msgbox\`（及 loom 规定的 `message_box-worktrees/`）里写文件；不改 `docs/`、`work/`、`tools/`、`outputs/`、`handoffs/` 里已有的文件（回报除外，见 §7）。
- 不修改 ZCode、Claude Code、Grok Bot 的安装与配置；不安装、不卸载插件；不重启任何应用。
- 不向任何现有会话发消息；真机测试只在插件项目「msgbox-bridge」里新建的、标题带 `SELFTEST` 的会话里做。
- 不读取、不输出 `GROK_WEBHOOK_URL` / `GROK_WEBHOOK_KEY` 的值；测试用本地假 webhook。
- 不提交到任何远端、不推送、不发 PR。

## 4. 已知事实与坑

- ZCode 冷会话首发会被 `rejected`（未送达），数秒后新请求成功；原因码未抓到。
- ZCode 关闭时扩展不运行；hub 要能缓冲。
- ZCode 扩展是 Electron utilityProcess 里的 Node 24，`import()` 加载 `.mjs`；`activate` 有超时，不要在里面阻塞等待 hub。
- `waitSessions` 单次最长 300 秒且同插件最多 4 个在途，所以桥侧限 60 秒。
- 授权 `sessions.write` 后，同进程任何扩展都能用这个权限；正式版不要再暴露本机端口。
- Windows 上 `Invoke-WebRequest` 读中文要按 UTF-8 解码（见 `bridge-call.ps1`）。

## 5. 不在本单范围

Claude Code 桥（设计文档 §8，需在 Claude 桌面端做探针）、Grok 技能与正式例行任务、跨宿主派单、Codex、MCP。

## 6. 仓库

`C:\1projects\message_box` 不是 git 仓库。可以在 `msgbox/` 内 `git init` 一个独立仓库以便 loom 的工作树与审查流程；只本地提交，不加远端。

## 7. 回报

完成后在本文件末尾追加「## 回报」：完成了什么、`node --test` 的命令与退出码、测试数量、未完成或偏离设计文档之处（逐条写原因）、给用户的 ZCode 联调步骤、遗留风险。原始测试输出放 `msgbox/test-results/`。

## 8. 建议技能

- `loom`：本单的编排方式（主管不施工、专家拆票与审查、执行者施工）。
- `to-tickets`：拆票。
- `handoff`：回报格式。
- `code-review`：逐票与整单审查。
- `tdd` / `test-driven-development`：hub 与桥都按测试先行做。

---

## 回报

- 完成日期：2026-11-17。交付在 `C:\1projects\message_box\msgbox\`（独立本地 git 仓库，main=`bbd3983`；未加远端、未推送、未合并）。原始测试输出在 `msgbox/test-results/`（含主管验收复跑 acceptance-root/acceptance-bridge 与各施工、审查轮次证据 t1/t2/t3/t4）。

### 1. 完成了什么

**任务1 hub ＋ msgbox CLI**（`src/`、`bin/`、`test/`、`README.md`）
- hub：仅监听 127.0.0.1:47831（`MSGBOX_PORT` 可覆盖）；只接受 `127.0.0.1:<port>` / `localhost:<port>` 的 Host；`Authorization: Bearer` 长度先行＋`timingSafeEqual`；请求体上限 1 MiB。`/bridge/hello|pull|result|event` 四端点（pull 长轮询）。存储用 `node:sqlite` 四表（tasks/events/bridges/webhook_queue），事务化领取。
- 任务生命周期：`queued→claimed→done|failed|expired`；领取 60 秒（可配置）无结果以**原 requestId** 重派；24 小时未完成 `expired`（完成任务事务内先查 expiresAt，超期拒收结果）；冷启动类 rejected 5 秒（可配置）后用**新 requestId** 重试、最多 3 次，create 仅 `creation=rejected` 重试（已创建但首条拒绝不重建）；`unknown`/超时只原 requestId 对账。
- `hub.json` 固定 `{port,token}`；32 字节随机令牌；**排他新建临时文件→icacls 去继承＋仅当前用户→写令牌→原子 rename 覆盖**（预置其他主体显式授权的场景已实测清除）；ACL 任一步失败即中止并清理，不留未保护令牌文件。
- 日志：`logs/hub-YYYY-MM-DD.log`，字段白名单＋受控 kebab-case 错误码，不记 prompt/会话正文/令牌/URL/密钥/自由文本 reason 与异常原文。
- 客户端 API：`/api/call`（默认等 30 秒、上限 60 秒，超时 `{status:"pending",taskId}`）、`/api/task/:id`、`/api/hosts`、`/api/events?since=`（排他游标）、`/api/ask`；watch/unwatch 存储。
- CLI：serve/status/hosts/projects/list/read/create/send/wait/task/watch/unwatch/events/ask 全部命令；单行 JSON 输出、错误也 JSON 且退出码非 0；prompt 三种输入（`--prompt` / `--prompt-file` UTF-8 / `--prompt -` 读 stdin）；`<session>` 为 `<host>:<sessionId>`；`msgbox wait` 双分支：taskId 只等 RPC 回执（done/failed/expired），operation 原样回放宿主操作引用（默认 mode=all，`--mode any` 可覆盖）。
- webhook 叫醒：`GROK_WEBHOOK_URL`/`GROK_WEBHOOK_KEY` 进程环境优先、缺失回退注册表 `HKCU\Environment`（任何路径不回显值）；唤醒门槛＝有 queued/claimed 任务 ∨ awaitingIdle ∨ watch 列表；同会话同事件类型 60 秒防抖（合并发送不删事件历史）；POST 失败入队指数退避（可注入）、24 小时自首次入队放弃并记受控日志；未配置只记日志不报错。正文 `{type,session,summary,suggestedAction,at}`，summary 为受控短语，不含会话全文。
- `MSGBOX_DATA_DIR` 覆盖全部运行时文件（测试隔离；默认 `%LOCALAPPDATA%\msgbox`）。

**任务2 ZCode 桥正式版**（`zcode-bridge/`；`work/zcode-msgbox-bridge/` 测试插件未动）
- 插件 `msgbox-bridge` v0.2.0＋本地市场（同目录 `marketplace.json`）：清单 grants `["sessions.read","sessions.write"]`、`protocols {"sessions":1}`、`engines.zcode "^1.4.0"`、`activationEvents ["onAvailable"]`，不申请 `sessions.fullAccess`。
- 不监听端口；读 `%LOCALAPPDATA%\msgbox\hub.json`；hello 后长轮询 pull 兼 15 秒心跳；动作映射 list→listSessions、projects→listProjects、read→readSession、create→createSession、send→sendToSession、wait→waitSessions（单次 ≤60 秒、在途 ≤4）；`requestId` 用 hub 下发值（成功/失败 result 统一携带）；会话引用加/去 `zcode:` 前缀（旧式 id 不改写、不递归替换任意字符串）；`rejected` 的 `reason` 原样带回。
- 事件：订阅 `ctx.sessions.onDidChangeList`，首个 snapshot 只建基线；running→idle 报 `session.idle`、转 `needs_attention` 报 `session.needs_attention`；不变不重复报，removed 清基线。
- hub 不可达退避重连 1 秒起最长 30 秒，重连重读配置（适应端口/令牌变化）；activate 不阻塞等待 hub；deactivate 停轮询/定时器、释放订阅，对在途执行 1 秒宽限；`--project` 裸 id 由桥经 listProjects 精确匹配唯一项目并透传结构引用；HTTP 每请求短连接（规避长连接令 hub `server.close()` 等待的问题）；日志脱敏同 hub。

### 2. 测试证据（验收复跑，主管独立执行于 main=`bbd3983`）

| 命令（目录） | 退出码 | 计数 |
|---|---|---|
| `node --test "test/*.test.js"`（msgbox 根） | 0 | 101 pass / 0 fail |
| `node --test "test/*.test.js"`（msgbox/zcode-bridge 内） | 0 | 29 pass / 0 fail |

合计 130 项全绿（含重派、冷启动重试、离线缓冲补发、过期、重启持久化、CLI 全命令与 stdin、防抖、webhook 队列重试、日志哨兵、假 ctx＋真 hub 全流程、hub 重启重连、跨票 wait/ask 接缝）。

### 3. 偏离设计文档/交接单之处（逐条＋原因）

1. `/bridge/result` 增加可选 `requestId` 字段（§4.4 最小扩展）：冷启动重试换新 requestId 后，旧 attempt 迟到的结果需可区分；hub 对缺省按当前 attempt 接受、不符则记日志忽略。
2. 新增 `MSGBOX_DATA_DIR` 环境变量覆盖运行时目录：自动测试隔离必需；默认仍是 `%LOCALAPPDATA%\msgbox`。
3. 冷启动原因码表默认通配 `*`：交接单要求原因码表可配置、真实原因码未知（V6）；按实测行为（观察到的 rejected 均属冷启动）做产品默认——这是默认值决定，不是对未知诊断的保证；抓到真实码后可配精确表收紧。
4. `awaitingIdle` 机制：「该会话有 hub 发起且未结束的任务」的落地——done＝桥回执即到（不新增任务状态）；create/send 成功回执后任务持久化 awaitingIdle（记会话引用），该会话后续 idle/needs_attention 事件清除标记并叫醒一次；wait/list/read/projects 不置标记。
5. claimTasks 对声明 sessions 的桥放行 host 级动作（list/projects/create/无会话 wait）与命中会话的任务：§4.4 的会话过滤只适用于会话级任务；zcode 桥不声明 sessions，零行为变化。
6. operation 契约统一为**宿主可等待操作引用**：整单审查发现 CLI/API 与正式桥两端结构互不兼容（waitSessions 实际 0 调用），按裁定统一——CLI/API 只原样回放宿主引用（`{sessionId,commandId,…}`），hub 内部派发对象不再以 operation 名义对外；README 同步。
7. limit 统一 1–200（README 曾写 1–1000）：与正式桥实际支持一致，避免提交成功后才 bridge-error 失败。
8. send 回执由桥把 ctx 的 `admission` 镜像为 `status`：hub 发送语义分类读 `result.status`，不镜像则 rejected 自动重试永不触发；原字段全保留，无粉饰。
9. 桥事件在离线窗口丢弃不补发（受控日志）：票据未要求桥侧事件缓冲；任务缓冲在 hub 侧已覆盖任务不丢。
10. 桥 deactivate 对在途执行 1 秒宽限：waitSessions 跨 RPC 不可取消，超宽限后台收尾仍回报结果，避免 deactivate 被 60 秒 wait 拖死。
11. 施工过程曾新增 `test/index.js` 聚合测试入口（为让 `node --test test/` 在本机可跑），审查发现导致 67 项双跑与进程隔离退化，已删除，测试命令统一为 `node --test "test/*.test.js"`。

### 4. 给用户的 ZCode 真机联调步骤

（施工/审查方均未操作真机；以下需你操作；全程只碰标题带 SELFTEST 的新建会话）

1. **启动 hub**：终端 `cd C:\1projects\message_box\msgbox`，`node bin/msgbox.mjs serve`，保持前台。首次自动生成 `%LOCALAPPDATA%\msgbox\hub.json`（仅当前用户可读）与 `msgbox.sqlite`；端口默认 47831，被占用可设 `MSGBOX_PORT`。
2. **安装插件**（ZCode 内）：插件市场 → 添加本地市场，目录填 `C:\1projects\message_box\msgbox\zcode-bridge\`（其下有 `marketplace.json`）；安装插件 **msgbox-bridge 0.2.0**。若装过 0.1.0 测试桥（`work/zcode-msgbox-bridge`），建议先移除，避免同名混淆。
3. **授权**：ZCode 扩展面板显示「需要授权」→ 点开授权对话框 → 确认授权 `sessions.read` ＋ `sessions.write`（不申请 fullAccess）。
4. **验证桥在线**（另开终端）：`cd C:\1projects\message_box\msgbox`；`node bin/msgbox.mjs status` —— 预期 JSON 显示 zcode 桥在线（bridgeId `zcode-bridge`）；`node bin/msgbox.mjs hosts` 同样可见。
5. **建 SELFTEST 会话**：`node bin/msgbox.mjs projects --host zcode` 记下 msgbox-bridge 插件项目的 projectId；然后
   `node bin/msgbox.mjs create --host zcode --project <projectId> --prompt "SELFTEST 测试：请回复'收到'两个字"`
   预期单行 JSON：`taskId`、`creation:"created"`、`session:"zcode:sess_…"`、`operation:{sessionId,commandId}`。冷启动首发若 `rejected`，hub 5 秒后自动换新 requestId 重试（≤3 次），无需手动处理。
6. **等待与读回**：`node bin/msgbox.mjs wait <taskId> --timeout 60000`（等 RPC 回执级完成）；要等会话真正跑完，在 PowerShell 用单引号传 JSON：`node bin/msgbox.mjs wait '{"sessionId":"<operation里的sessionId>","commandId":"<operation里的commandId>"}' --host zcode --timeout 60000`；读会话：`node bin/msgbox.mjs read zcode:<sessionId> --limit 3`。
7. **继续对话与列表**：`node bin/msgbox.mjs send zcode:<sessionId> --prompt "..."`；`node bin/msgbox.mjs list --host zcode --limit 5`。
8. **事件与叫醒（可选）**：在你的用户环境变量设置 `GROK_WEBHOOK_URL` / `GROK_WEBHOOK_KEY`（hub 进程拿不到新设用户变量时会从注册表 `HKCU\Environment` 读取）；SELFTEST 会话 running→idle 或转 needs_attention 时，Grok 应收到 `{type,session,summary,suggestedAction,at}` 叫醒。不配置这两个变量时只记日志、不报错。
9. **注意**：不向任何现有会话发消息；ZCode 关闭时桥离线，任务在 hub 排队、桥上线补发；hub 日志在 `%LOCALAPPDATA%\msgbox\logs\`（不含正文与密钥）。

### 5. 遗留风险（专家审查结论原样引用）

- **未真机验证**：真实 ZCode 宿主下的回执形状、授权流程、`onDidChangeList` 实际节奏与冷启动 reason 实际值——测试桩按上游 origin/main 的 schema 构造；V6（真实原因码）仍未抓取。
- read 的宿主结果超过 hub 1 MiB 上限时，结果回报被拒（受控 `body-too-large`），任务可能保持 pending/claimed 并原 ID 重派，**不是**立即给 CLI 返回终结的失败任务；本单未要求截断/分页，联调时对超长会话把 `--limit` 调小。
- hub 停止仍可能等待正在处理的长轮询/API 结束；Node 24 下空闲 keep-alive 实测约 1ms 返回，未为此增加 closeIdleConnections（审查裁定非阻塞）。
- 桥 ctx 异常码用保守枚举＋`internal` 兜底：未知码受控、不泄漏，但丢失细粒度原因（扩充点已在代码注释标明）。
- 桥「迟到失败」用例等待的是桥失败日志而非 hub 的 attempt-mismatch 处理日志，时序证明可更强（非阻塞建议）。
- hub 重启窗口内桥上报的状态事件丢弃不补发（票据未要求桥侧缓冲）；任务缓冲不受影响。
- 防抖窗口计时在内存，hub 重启后窗口重新计时（队列 dedupeKey 仍保证不生平行项）。
- 既有测试桩 fake-bridge.js 回结果不带 requestId（hub 按当前 attempt 接受），属既有桩行为；正式桥不受影响。

### 6. 过程记录

- 编排按 loom：主管编排/验收判断/回报；工程专家拆票（三票）＋票1 首审/复审×2＋整单审查/复审；主力执行按用户指定系列（票1 初期由另一指定执行模型完成，票2/票3 及返工由用户指定的执行模型系列完成）。
- 票1：施工 52 项绿 → 首审打回 5 阻塞 → 返工 → 复审打回 2 阻塞＋1 风险 → 返工 → 复审通过。
- 票2/票3：并行施工（98＋28/52 绿）→ 收齐合并 → 整单审查打回 3 阻塞 → 返工（含红绿抽查）→ 复审通过 → 验收复跑 130 项全绿。
- 用户两条编排指令已执行：票2/票3 审查不分波（一次整单审查）；指定执行模型系列优先（票1 第三轮换将预案未触发）。
