# 补充单：msgbox 联调修复与新工具

- 交出方：Claude Code 会话「交接文档阅读」（2026-11-18）
- 接手方：ZCode，按 loom 技能（`%USERPROFILE%\.agents\skills\loom\SKILL.md`）编排完成
- 代码仓库：`C:\1projects\message_box\msgbox\`（本地 git，`main=bbd3983`，无远端）
- 前序交接单：`handoffs/2026-11-16-msgbox-hub-and-zcode-bridge.md`（含你们上次的回报；规则与硬边界沿用，本单只写新增与差异）

## 1. 背景（先读）

| 文件 | 读什么 |
|---|---|
| `handoffs/2026-11-16-msgbox-hub-and-zcode-bridge.md` | 上一单的任务、硬边界（§3）、回报 |
| `docs/bot-bridge-design.md` | 主规格 |
| `msgbox/README.md` | 现有命令与契约 |
| `work/zcode-upstream/` | ZCode 源码（`origin/HEAD` = v3.18.2）。本单要用的能力：`packages/shared/src/extension-host/capabilities.ts`（`models.list`、`sessions.setPermissionMode`、`sessions.createSession` 的 `mode`、`sessions.sendToSession` 的 `model`）、`models.ts`、`interactions.ts`；规则见 `docs/plugins/extension-host.md` §17.12、§18.1 H9/H10 |

## 2. 真机联调已确认的情况（2026-11-17）

- ZCode 桥 0.2.0 真机跑通：projects / create / send / read / wait / `session.idle` 事件 → webhook 叫醒 Grok，均成功。
- 已在工作区直接修了一处（**未提交**，4 个文件：`README.md`、`src/hub.js`、`src/cli.js`、`zcode-bridge/plugins/msgbox-bridge/extension.mjs`）：
  - 运行目录从 `%LOCALAPPDATA%\msgbox` 改为 `%USERPROFILE%\.msgbox`。原因：hub 若由 MSIX 打包应用（Claude 桌面端、可能还有 Grok 桌面端）启动，写 AppData 会被 Windows 重定向到 `AppData\Local\Packages\<包>\LocalCache\Local\...`，ZCode 看不到，桥报 `ENOENT`。
  - 桥读配置失败时日志带 `kind=<ENOENT|EACCES|异常类名>`。
  - **请先审查这 4 个文件并作为单独一次提交入库**，再开始本单其他工作。
- 已安装的桥是用上述源码直接覆盖了 ZCode 插件缓存里的 0.2.0（未走插件更新）。

## 3. 本单任务

### A. webhook 配置不得永久缓存（bug，优先）
现象：`src/webhook.js` 的 `resolveConfig()` 首次读到 `GROK_WEBHOOK_URL/KEY` 后永久缓存。用户中途换了 Grok 例行任务（新地址与密钥），hub 继续发旧地址，连续 400，重试 618 次。
要求：
- 每次发送（含队列重试）前都能拿到当前配置：缓存最多 60 秒；任一次发送得到非 2xx 或网络错误时立即作废缓存，下次重新读取。
- 进程环境与注册表的优先级保持现状（环境优先、缺失回退 `HKCU\Environment`）。**注意**：若环境变量在 hub 启动时就存在，用户之后改注册表不会反映到进程环境里。改为：两处都有值时以**注册表为准**（Windows 上用户改环境变量写的是注册表）；非 Windows 只读环境。
- 4xx 不应按指数退避重试 24 小时：对 400/401/403/404 重新读取配置后最多再试 3 次，仍失败则放弃并记受控日志（`webhook.gave-up`，带 httpStatus）。5xx 与网络错误维持原退避。
- 测试：换地址后下一次发送用新地址；400 后立刻重读；4xx 放弃上限；日志不含地址与密钥。

### B. 新工具
| 命令 | 实现 | 说明 |
|---|---|---|
| `msgbox models --host zcode [--query <q>]` | 桥调 `ctx.models.list()`（档位 none） | 返回 `id`（`<providerId>/<modelId>`，模型 id 里可能有 `/`，不要拆）、`providerId`、`modelId`、`providerName`；`--query` 在 hub 或 CLI 侧按 providerName/modelId 子串过滤 |
| `msgbox create ... --model <id>` | 已存在 | README 补示例：先 `msgbox models` 再填 `id` |
| `msgbox send <session> ... --model <id>` | 桥透传 `sendToSession.model` | |
| `msgbox create ... --mode <build\|guarded\|yolo>` | 桥透传 `createSession.mode` | ZCode 只允许在**插件自己的项目**里带 mode；带 mode 但指定了别的项目时，CLI 先给出明确错误（`mode-requires-plugin-project`），不要等宿主报 forbidden |
| `msgbox mode <session> <build\|guarded\|yolo>` | 桥调 `ctx.sessions.setPermissionMode` | 返回 `accepted` / `unchanged`；同样只限插件项目，错误码映射清楚 |
| `msgbox notify "<内容>" [--session <session>]` | 新事件类型 `agent.notify`，与 `agent.ask` 一样一律叫醒 Grok | 给宿主 agent“汇报/定时回调”用（`ask` 是提问）。webhook 正文 `type` 为 `agent.notify`；`summary` 可带调用方给的短文本（截断 200 字，去控制字符），这是唯一允许进入 webhook 的自由文本，日志里仍不记 |

**模式说明**（写进 README，并在 `msgbox mode --help` 里一句话说明）：
- `build`（默认，自主执行）、`guarded`（请核对 ZCode 源码/文案确认含义，预期是“变更前询问”）、`yolo`（完全访问，不再询问）。
- **计划模式（plan）是 ZCode 的单独开关，插件接口不开放**，本单不实现，README 写明。
- `yolo` 需要插件清单声明 `sessions.fullAccess` 并由用户授权：清单的 `grants` 加上 `sessions.fullAccess`（用户已明确要求“完全访问”这一档）。未授权时把 `not-declared` / `not-granted` 映射成清楚的错误码。
- 已知限制（上游文档 §17.12）：插件切换模式后 ZCode 输入框不跟随；用户从界面再发消息会改回输入框显示的模式。写进 README。

### C. 遗留问题
1. `msgbox wait` 增加不用 JSON 的写法：`msgbox wait <session> --command <commandId> [--timeout <ms>]`。原因：Windows PowerShell 5.1 传给外部程序时会吃掉 JSON 里的双引号。旧写法保留兼容。`create`/`send` 的回执里直接给出可复制的下一条 `wait` 命令（字段 `next.wait`）。
2. 测试 `02.2 serve 就绪输出…` 依赖固定端口 47831，hub 运行时必失败。改为随机端口或 `MSGBOX_PORT` 指向空闲端口；全套测试在 hub 正在运行时也要全绿。
3. 桥版本升到 `0.2.1`（`plugin.json` 与 `marketplace.json` 同步）。

### D. 让 ZCode 里的 agent 会叫醒 Grok
- 在桥插件里附带一个技能（ZCode 插件支持随插件分发技能；目录约定请以 `work/zcode-upstream` 中插件加载代码为准核实），技能名建议 `msgbox-callback`，内容：何时用 `msgbox notify`（汇报、定时回调、任务完成后的说明）、何时用 `msgbox ask`（需要用户决定），带 `--session` 填当前会话（`zcode:<当前会话 id>`；说明 agent 如何拿到自己的会话 id，若拿不到就省略）。
- 技能里的命令写**完整路径**：`node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify ...`，不依赖 PATH。
- 另提供 `msgbox/tools/add-to-path.ps1`（把 `msgbox\bin` 加入**用户** PATH，幂等，先备份原值到 `%USERPROFILE%\.msgbox\path-backup.txt`）。**只提供，不执行**，在回报的联调步骤里让用户执行。
- 在 `msgbox/docs/grok-bot.md` 写一份给 Grok 用的命令速查（与 README 一致），覆盖本单新增命令；不要改 `outputs/` 下的文件。

## 4. 验收

- `node --test "test/*.test.js"`（根）与 `zcode-bridge` 内测试全绿，**且在真实 hub 运行（占用 47831）时也全绿**。
- A 的四类测试、B 每个新命令至少一条成功路径与一条错误路径（含 mode 用在非插件项目、yolo 未授权）、C1 新 wait 写法、`agent.notify` 叫醒与正文截断。
- README、`docs/grok-bot.md` 与 `--help` 一致。
- 回报里给出真机联调步骤（用户执行）：更新插件到 0.2.1（含新授权：完全访问）、重启 ZCode、执行 PATH 脚本（可选）、重启 hub、逐条验证 `models` / `create --model --mode` / `mode` / `send --model` / `notify` / 新 wait 写法；在 ZCode 里新建一个 SELFTEST 会话，请它“用 msgbox notify 告诉 Grok 你好”，验证 Grok 收到。

## 5. 硬边界

沿用上一单 §3，另加：
- **不要停止或重启正在运行的 hub**（用户正在使用）；测试一律用临时 `MSGBOX_DATA_DIR` 与随机端口。
- 不读取、不输出 `%USERPROFILE%\.msgbox\hub.json` 与 webhook 变量的值。
- 不执行 PATH 脚本，不改用户环境变量，不更新/重装 ZCode 插件。

## 6. 回报

在本文件末尾追加「## 回报」，格式同上一单 §7。

## 7. 建议技能

`loom`、`to-tickets`、`handoff`、`code-review`、`tdd`。

---

## 回报

- 完成日期：2026-11-18。交付在 `C:\1projects\message_box\msgbox\`（独立本地 git，main=`5430665`；无远端、未推送）。原始验收输出在 `msgbox/test-results/`（`acceptance2-*.txt`：绿相 root×3＋bridge×1、红相 base）。

### 1. 完成了什么

**A. webhook 配置不得永久缓存**（票02，`src/webhook.js`、`src/store.js`、`src/protocol.js`）
- 配置优先级改为：注入值（测试）＞ Windows 注册表 `HKCU\Environment`（逐项）＞ 进程环境（补充单要求的"两处都有值以注册表为准"）；非 Windows 只读环境；`platform` 可注入使测试不触真实注册表/环境。
- 缓存 TTL ≤60 秒（null 也过期，补齐配置可恢复）；任一次发送非 2xx 或网络错误立即作废缓存；pump 逐条发送前重取配置（同批前条失败后后条用新配置）。
- 400/401/403/404：不再按指数退避 24h——首次失败＋最多 3 次重试（每次重试前重读配置），耗尽进入受控终态 `gave-up`（复用队列 status 列，重启后不再发送），记 `webhook.gave-up`（仅 httpStatus/attempts）。5xx 与网络错误维持原退避＋24h 上限。
- README 同步（首审打回后返工：删除"更换后下一次发送即生效"过度承诺，改为"成功路径最多缓存 60 秒；失败立即作废、下次发送前重读"）。

**B. 新工具**（票03/04/06）
- `msgbox models --host zcode [--query <q>]`：桥调无参 `ctx.models.list()`，返回 `id/providerId/modelId/providerName`（label=modelId 同返回），id 含 `/` 不拆；`--query` 过滤在 CLI 侧（providerName/modelId 子串），不给无参 API 塞参数。
- `msgbox create ... --model/--mode`、`msgbox send ... --model`：透传 `createSession.mode`、`sendToSession.model`（port-only 字段）。`--mode` 与显式 `--project` **互斥**（见偏离 2）：带 mode 必须省略 --project，否则 CLI 提交写任务前报 `mode-requires-plugin-project`。
- `msgbox mode <session> <build|guarded|yolo>`：桥调 `ctx.sessions.setPermissionMode`，回 `accepted`/`unchanged`；错误码端到端受控（桥 asSessionError 已知码 → hub 保留 → CLI 可读）。`mode --help` 不依赖 hub 在线。
- `msgbox notify "<内容>" [--session]`：新事件 `agent.notify`，与 ask 一样一律叫醒（无需 watch/活跃任务）；webhook 正文 `type=agent.notify`，summary 仅此类型允许调用方文本——去 Unicode Cc 控制字符后按码点截 200（不切代理对），缺省回退受控短语；suggestedAction 沿用 ask 的事件游标（`msgbox events --since <eventId-1>`）；防抖同会话同类型、与 ask 互不合并；失败补发用截断后正文。
- **错误码链**（含 yolo）：`not-declared`（清单未声明 fullAccess）/`not-granted`（声明未授权）/`forbidden`（非插件项目）在 mode 动作与 create＋mode 两条入口端到端保留（hub 对 mode 保留受控码、对 create＋mode 窄范围保留这两个授权码，其余动作仍 `bridge-error`——首审打回后返工补齐 create 入口）；异常原文各层不外泄（有哨兵断言）。
- 清单 0.2.1：`grants` 加 `sessions.fullAccess`、`protocols` 为 `{sessions:1, rows:4}`（对齐上游 `EXTENSION_PROTOCOL_VERSIONS`，见偏离 1）；plugin.json/marketplace.json/桥 `PLUGIN_VERSION` 三处一致。

**C. 遗留问题**
- C1：`msgbox wait <session> --command <commandId> [--timeout <ms>]` 无 JSON 写法（`FLAG_WITH_VALUE` 增 command，构造既有 `{sessionId,commandId}` 引用复用 operation 分支）；旧 taskId/JSON 写法全保留。create/send 回执新增 `next.wait`（嵌套 `next:{wait:"..."}`，三分支：成功有 operation → `msgbox wait <session> --command <commandId> --timeout 60000`；pending → `msgbox wait <taskId> --timeout 60000`；失败/拒绝无 operation → 省略）。返工修复两点：真实桥裸 `operation.sessionId` 由 hub 用任务 host 补 `<host>:` 前缀（复制即可执行）；`next.wait` 限定 create/send（models/projects/list/wait 的 pending 回执不带）。
- C2：`02.2 serve 就绪输出…` 改 `--port 0`（就绪 JSON 的 port 为实际端口）；全套测试在真实 hub 运行时全绿（验收复跑于 hub 运行中）。
- C3：版本 0.2.1 三处同步（见上）。

**D. 让 ZCode 里的 agent 会叫醒 Grok**
- 技能 `msgbox-callback`：`zcode-bridge/plugins/msgbox-bridge/skills/msgbox-callback/SKILL.md`（上游默认扫描目录，不改清单；frontmatter 有效）。notify＝汇报/定时回调/完成说明，ask＝需要用户决定；命令全部完整路径 `node C:\1projects\message_box\msgbox\bin\msgbox.mjs …`；`--session` 用 `zcode:<当前会话 id>`，拿不到就省略，不靠 list 猜身份、不把 hook/MCP 变量当通用保证；hub 进程未运行时 CLI 即失败（hub-unreachable 退出 1），不替调用方排队。
- `msgbox/tools/add-to-path.ps1`：**只提供未执行**。仅用户级 PATH（HKCU），幂等，首次执行前备份原值到 `%USERPROFILE%\.msgbox\path-backup.txt`（不覆盖已有备份）。
- `msgbox/docs/grok-bot.md`：Grok 命令速查，与 README/`--help` 一致，覆盖全部新增命令。

### 2. 测试证据（主管验收复跑，main=`5430665`）

| 命令（目录） | 退出码 | 计数 |
|---|---|---|
| `node --test "test/*.test.js"`（msgbox 根，真实 hub 运行中）×3 次 | 0 | 142 pass / 0 fail |
| `node --test "test/*.test.js"`（msgbox/zcode-bridge 内） | 0 | 35 pass / 0 fail |
| 红相：本轮改动过的 5 个测试文件覆盖到基线 `7c6854a` 工作树后同命令 | 1（预期） | 93 pass / 37 fail（含 1 个文件级 `MODES` 导入失败）——失败面精确映射本轮新特性（models/mode/wait/notify/02.A/哨兵新标记），红绿对照成立 |

红相后 f-base 已 `git checkout` 恢复干净（status 空）；主仓库全程工作树干净。首跑异常见遗留风险 7。

### 3. 偏离补充单/裁定记录（逐条＋原因）

1. **清单 protocols.rows=4 而非 1**：票04 派单时主管写"须补 rows:1"（凭 sessions:1 类推），票据沿袭；整单审查抓出真机级阻塞——上游 `EXTENSION_PROTOCOL_VERSIONS={sessions:1,rows:4}` 且声明必须等于当前值或缺省，否则能力报 `incompatible`。已修正为 `rows:4` 并用上游 `isProtocolCompatible` 实测兼容。根因在主管派单笔误，如实记录。
2. **`--mode` 与显式 `--project` 互斥**（补充单只要求"指定别的项目时报错"）：上游判定"插件自己的项目"在宿主侧（项目目录含 `<dataPath>/workspace`），CLI/桥侧经 listProjects/ctx 拿不到归属信息——无法核实显式项目是否插件项目。裁定：带 `--mode` 必须省略 `--project`，否则 CLI 报 `mode-requires-plugin-project`（文案说明省略 --project 即落在插件项目）。省略 project 的落点与显式插件项目相同，无能力损失；如上游未来提供归属查询可放宽。
3. **模式文案与补充单预期相反**：补充单预期"guarded＝变更前询问"；源码实证（`apps/zcode-cli/packages/core/src/permission/service.ts`）为 build=正常审批流（变更前确认）、guarded=自主执行＋危险操作单次确认＋危险命令闸门、yolo=完全放行。README/help 按源码口径。
4. **next.wait 用嵌套对象 `next:{wait:"..."}`**：补充单"字段 next.wait"按路径理解而非字面点号键；嵌套可扩展。
5. 基线提交 `4e38fe9` 实为 6 文件（4 个运行修复＋2 个测试注释路径适配）；`7c6854a` 为用户追加的 README 启动说明。
6. `agent.notify` 入公共事件白名单后，桥 `/bridge/event` 也接受该类型上报（仍须令牌＋已注册桥；事件数据不转发成自由摘要）——经审查确认受控，未加限制。
7. T2/T4/T5 各有一次首审打回＋一轮返工后复审通过（阻塞分别为：README 过度承诺；create --mode yolo 丢授权错误码；next.wait 缺 host 前缀＋action 泄漏），T6 与整单审查（rows:4 修正后）通过。

### 4. 给用户的 ZCode 真机联调步骤（需你执行；施工/审查方均未操作真机）

1. **重启 hub**（你自己操作）：停掉当前 hub 后重新 `node bin/msgbox.mjs serve`（或按你现有方式常驻）。本单全部改动 hub 侧生效需重启；测试不依赖具体端口。
2. **更新插件到 0.2.1**：ZCode 插件市场 → 本地市场目录仍为 `C:\1projects\message_box\msgbox\zcode-bridge\`（其下有 `marketplace.json`）→ 更新 **msgbox-bridge 0.2.1**。
3. **重新授权**：0.2.1 清单新增 `sessions.fullAccess`（上游 consentRevision=2），旧授权回到待授权——在 ZCode 授权对话框重新同意（含"完全访问"一行）。不重新授权时 yolo 相关操作报 `not-granted`。注意 `msgbox hosts` 显示的是清单声明，不代表已授权。
4. **重启 ZCode**：让新插件与技能 `msgbox-callback` 生效。
5. **（可选）PATH 脚本**：`powershell -ExecutionPolicy Bypass -File C:\1projects\message_box\msgbox\tools\add-to-path.ps1`（把 `msgbox\bin` 加入用户 PATH，先备份原值到 `%USERPROFILE%\.msgbox\path-backup.txt`，幂等）。不执行也可：所有命令用完整路径 `node C:\1projects\message_box\msgbox\bin\msgbox.mjs …`。**新开终端**使 PATH 生效。
6. **桥在线验证**：`node bin/msgbox.mjs status` / `hosts` —— zcode 桥在线、版本 0.2.1、能力三项声明。
7. **逐条验证新增命令**（全程只碰新建 SELFTEST 会话）：
   - `node bin/msgbox.mjs models --host zcode`（可加 `--query <子串>`）→ 记一个 `id`；
   - `node bin/msgbox.mjs create --host zcode --prompt "SELFTEST 模式测试" --model <id> --mode guarded`（**不带 --project**；带显式 --project 会报 `mode-requires-plugin-project`）→ 回执含 `operation` 与 `next.wait`；
   - 复制执行回执里的 `next.wait`（无 JSON 写法）等宿主执行完；也可 `read zcode:<sessionId> --limit 3`；
   - `node bin/msgbox.mjs mode zcode:<sessionId> yolo` → 预期 `{"status":"accepted"}`（已重新授权时）；重复执行 → `unchanged`；对非插件项目的会话 → `forbidden`；
   - `node bin/msgbox.mjs send zcode:<sessionId> --prompt "继续" --model <id>`；
   - `node bin/msgbox.mjs notify "联调汇报：xx 完成"` → Grok 收到（正文 `type=agent.notify`，summary≤200 码点）；`ask "选 A 还是 B" --session zcode:<sessionId>` 照旧。
8. **SELFTEST 叫醒链**：在 ZCode 里新建一个标题含 `SELFTEST` 的会话，请它"用 msgbox notify 告诉 Grok 你好"（插件技能会引导它用完整路径命令）→ 验证 Grok 收到含"你好"的 agent.notify。
9. **yolo 未授权边界**（可选）：不授权 fullAccess 的状态下 `mode zcode:<id> yolo` → `not-granted`。

### 5. 遗留风险（专家审查结论原样引用＋主管记录）

- **未真机验证**：真实授权流程、`ctx.models.list()`/`setPermissionMode` 真实回执、技能在 ZCode 里的实际触发、宿主输入框模式回切行为——测试桩按上游 origin/main schema 构造；rows 兼容性已用上游函数对清单实测（`{"declared":4,"required":4,"compatible":true}`），但"真实宿主接受"仍以联调为准。
- `msgbox hosts` 报告的能力为**清单声明**而非已授权状态（注释与文档已写明）；`isControlledCode` 是形状校验非白名单——mode 动作保留的受控码依赖桥侧已知码集合约束（hub 侧对 create＋mode 已白名单 not-declared/not-granted）。
- pump 批次中配置变为未完整时，未发送项也消耗 attempts（低概率单机场景；若改善建议只推迟 nextSendAt 不增计数）；失败批次内可能连续多次 `reg query`（每次 ≤5s 超时，正常注册表响应可接受）。
- README:142 / docs/grok-bot.md:88 对"失败任务保留桥受控码"的泛称可更精确（实际：mode 保留受控码、create＋mode 保留两个授权码、其余 bridge-error）——整单审查建议，未再开返工轮。
- `tools/add-to-path.ps1` 仅静态审查未执行；技能加载依据上游源码只读核对＋frontmatter 自查。
- 本轮施工初期主管曾观察到一次不可复现的 webhook 配置断言失败（reg.example fixture；疑似与当时环境瞬时状态相关），此后 6 次全套复跑（含验收 3 次）未再现，根因未定位；如再出现请保留完整输出。
- 端口事实时间线：施工初期 47831 未见监听（用户 hub 当时不在默认端口或未运行）；整单审查时实测 `msgbox.mjs serve`（PID 34372）监听 127.0.0.1:47831。测试不依赖固定端口。
- **用户并行工作**：施工期间用户直接向 main 提交了 `72de708 feat(claude-bridge)`（`claude-bridge/` 目录，Claude Code 桌面端桥）与本单范围外、我组未触碰；整单审查已将其排除在本单交付评估之外。main 历史中该提交与本单提交交织属正常。

### 6. 过程记录

- 编排按 loom：主管（编排/裁定/验收判断/回报）；工程专家（拆票起草＋票02/04/05 逐票审查＋复审＋整单审查，全部通过或返工后通过）；主力执行（票01/03/04/07 及全部返工、修正案）；另一执行实例（票02/05/06）。验收执行由未参与施工的独立实例完成（只交原始证据）。
- 票据落盘：`C:\1projects\message_box-worktrees\_tickets\msgbox-fixes-and-tools\issues\`（01～07＋INDEX，含共同约束与审定口径）；工作树 f-a/f-b/f-c（施工）、f-base（红绿对照基线 7c6854a）。
- 真实 hub 全程未被本组停止/重启/连接；真实 hub.json 与 GROK_* 值全程未读取。
