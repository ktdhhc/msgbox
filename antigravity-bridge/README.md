# msgbox Antigravity 插件（Msgbox）

把 Antigravity 桌面 App 的会话接进本机 msgbox hub。插件里有一个由 App 托管的常驻 sidecar（Node 程序）当桥，主动连 hub；HTTP 请求只发往本机。会话地址是 `antigravity:<会话 id>`。

适用 Antigravity 桌面 App，已在 2.38.0 上使用。

## 接入方法

前提：hub 已启动（见主 README「[启动 hub](../README.md#1-启动-hub)」）；装了 Antigravity 桌面 App，系统能运行 `node`。

标了【要你做】的步骤要你在界面里操作，其他步骤可以交给能在这台电脑上执行命令的 agent（管理页「接入」页能复制现成的提示词，也可以直接点“一键安装”让 hub 执行这些步骤）。

1. 把仓库里的 `antigravity-bridge` 目录复制到 `%USERPROFILE%\.gemini\config\plugins\msgbox-bridge`。App 会自动发现插件，启动 sidecar，同时加载插件的技能和规则。
2. 【要你做】在 App 里打开 **Plugins → Installed → Msgbox → Automations → Msgbox bridge**，确认状态是 **Running**。如果 sidecar 是停用状态，在这里打开。
3. 运行 `msgbox hosts`，`antigravity-bridge` 应为在线；`msgbox list --host antigravity` 能列出会话。

App 要一直开着：关掉后桥离线，再打开会自动恢复。

可选：装了 Antigravity 的 `agy` 命令行时，可以先用 在仓库根目录运行 `agy plugin validate antigravity-bridge` 校验插件。

更新：重新复制目录，再【要你做】在上面那一页点 **Restart**。

卸载：删掉 `%USERPROFILE%\.gemini\config\plugins\msgbox-bridge`。

日志在 `%USERPROFILE%\.msgbox\logs\antigravity-bridge.log`，只记状态和错误码。

## 使用方法

插件自带 msgbox 技能，规则里带各方共用的[沟通纪律](../docs/prompts/hub-discipline.md)。在 Antigravity 会话里用自然语言说即可，例如“发给 ZCode 那个会话让它改，改完回报”“做完告诉我”。写操作 agent 会先问你。

agent 在 Antigravity 里用 `msgbox` 命令行。App 给命令设了本会话的 id，发出的消息自动标成来自本会话，对方的回报也会送回这里。

别的会话或 webhook 接入方能对 Antigravity 会话做的事：

| 动作 | 说明 |
|---|---|
| 列会话、列模型 | |
| 读 | 摘要和忙闲 |
| 新建会话 | 可指定模型和项目 |
| 发消息 | 对方正忙时排队还是插话，由 App 的设置决定，见“局限” |
| 改标题、归档、置顶、等完成 | |

插件会上报：一轮停下。桥定时检查最近的会话和被订阅的会话，发现从“在跑”变成“空闲”就报一次。

## 局限

- **消息显示成你本人发的**：msgbox 送进 Antigravity 的消息在 App 里显示成用户消息。所以 hub 分不清哪些是你亲手输入的，不会把 Antigravity 会话当作给你转告消息的地方。
- **排队还是插话由 App 决定**：对方正忙时，按 App 设置里 Queued Messages 的选项处理，msgbox 指定不了。
- 不能打断、不能替你回答审批、不能切权限模式、不能改已有会话的模型、不能打开或聚焦会话，没有系统通知。
- 不能读消息正文和活动，只能读摘要和忙闲。
- 不上报“在等审批 / 提问”，也不上报会话之间用 App 自带工具互发的消息。
- 完成提醒靠定时检查，会晚几秒。
- 发送时如果桥在 App 接受消息后、记下结果前崩溃，回执是 `delivery-uncertain`：先看一眼目标会话收没收到，再决定要不要重发。

## 测试

在仓库根目录运行：

```powershell
node --test antigravity-bridge/test/*.test.mjs
```

官方资料：[插件](https://antigravity.google/docs/build-plugins/)、[sidecar](https://antigravity.google/docs/sidecars/)、[hooks](https://antigravity.google/docs/hooks/)。
