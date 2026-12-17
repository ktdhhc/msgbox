# msgbox DeepSeek Harness 插件（dsh-msgbox）

把 DeepSeek Harness（dsh）桌面端的会话接进本机 msgbox hub。插件跑在 dsh 桌面端进程里，主动连 hub，不开端口。会话地址是 `dsh:<会话 id>`。

适用 dsh 桌面端 0.2.x，已在 0.2.3-alpha.2 上使用。包名按 dsh 社区惯例叫 `dsh-msgbox`；在 `msgbox hosts` 里这座桥叫 `dsh-bridge`。

## 接入方法

前提：hub 已启动（见主 README「[启动 hub](../README.md#1-启动-hub)」）；装了 dsh 桌面端和 `dsh` 命令行。

标了【要你做】的步骤要你在界面里操作，其他步骤可以交给能在这台电脑上执行命令的 agent（管理页「接入」页能复制现成的提示词，也可以直接点“一键安装”让 hub 执行这些步骤）。

1. 【要你做】先完全退出 dsh 桌面端。关窗口只会进托盘，要从托盘退出。
2. 在仓库根目录下安装（链接安装，直接用仓库里的这个目录）：

   ```powershell
   dsh plugin --profile desktop add "$PWD\dsh-bridge"
   ```

3. 【要你做】重新打开桌面端。
4. 运行 `msgbox hosts`，`dsh-bridge` 应为在线。

更新：仓库更新后【要你做】重启桌面端即可，不用重新安装。

卸载：【要你做】退出桌面端后运行 `dsh plugin --profile desktop remove dsh-msgbox`。

日志在 `%USERPROFILE%\.msgbox\logs\dsh-bridge.log`，只记动作、错误码和耗时，超过 1 MB 轮转。

## 使用方法

每个 dsh 会话里多出 7 个工具，系统提示词里多一节各方共用的[沟通纪律](../docs/prompts/hub-discipline.md)。在会话里用自然语言说即可，例如“发给 ZCode 那个会话让它改，改完回报”“做完告诉我”。写操作 agent 会先问你。

| 工具 | 用途 |
|---|---|
| `msgbox_send` | 给别的会话发消息，对方的回报送回本会话；可选排队或插进对方正在跑的这一轮 |
| `msgbox_list` | 列出某个宿主的会话，找要发给谁 |
| `msgbox_notify` / `msgbox_ask` | 回报 / 提问，缺省回给最近给本会话发消息的一方，没有来处就进你的收件箱 |
| `msgbox_watch` | 订阅某个会话做完或等审批时提醒谁 |
| `msgbox_ack` | 把 hub 转来给你的消息原话转告后确认 |
| `msgbox_hosts` | 看各宿主在不在线、能做什么 |

在 dsh 会话里用这些工具，不要用 `msgbox` 命令行。发送方一律是调用工具的会话（子代理算到它的主会话），模型不能自己填。

别的会话或 webhook 接入方能对 dsh 会话做的事：

| 动作 | 说明 |
|---|---|
| 列会话、列项目、列模型 | |
| 读 | 摘要、消息、活动、待处理的审批和提问 |
| 新建会话 | 不限项目，可同时指定项目、模型、思考强度（`--effort`）和权限模式 |
| 发消息 | 缺省排队，可切换模型与思考强度（`--effort`）；`--delivery steer` 插进对方正在跑的这一轮，让它不停下就改方向 |
| 切权限模式 | 见下表 |
| 改标题、打断、等完成 | |

| msgbox 档位 | dsh 档位 |
|---|---|
| `build` | workspace-write |
| `guarded` | auto（要装 dsh 的 Auto 评审插件） |
| `yolo` | danger-full-access |

插件会上报：一轮停下（带子代理和后台任务数）、等审批（带工具名和理由摘要）或提问、你在桌面端亲手输入（不带内容，msgbox 送进去的不算）、会话之间用 dsh 自带工具互发的消息（只记数，不带内容）。

## 局限

- **不能替你回答审批或提问**：dsh 没有给插件回答审批的公开入口。
- 不能打开、归档、置顶会话，没有系统通知。
- 切权限模式只认本机 dsh 实际有的档位，没有的回 `mode-unavailable`（例如没装 Auto 评审插件时没有 `guarded`）。
- dsh 没有“每次变更前确认”这一档：`build` 在工作区内写文件不问，只有写工作区外才弹审批。
- 会话之间用 dsh 自带的会话互发工具发的消息，hub 拦不住，只能在来回太多时提醒你。
- dsh 本身还是预览版，接口可能变，升级 dsh 后如果插件不在线，先看日志。

## 测试

```powershell
cd dsh-bridge   # 从仓库根目录进入
node --test "test/*.test.js"
```
