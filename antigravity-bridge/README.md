# Antigravity bridge

本机插件通过 Antigravity 管理的 Node sidecar 连接 msgbox hub。需要 App 保持运行，系统能运行 node。当前核对版本为 2.38.0。

安装前用 `agy plugin validate <本目录>` 或官方 schema 校验，再把本目录复制到 `%USERPROFILE%\.gemini\config\plugins\msgbox-bridge`。本机 2.38.0 会自动发现插件并启动 `msgbox-bridge/bridge`，Skills 和 Rules 同时加载。在 **Plugins → Installed → Msgbox → Automations → Msgbox bridge** 检查状态为 **Running**，仅在 sidecar 已停用时开启。该页面还提供 **Restart**。

桥读取 `%USERPROFILE%\.msgbox\hub.json`，日志在 `%USERPROFILE%\.msgbox\logs\antigravity-bridge.log`。日志只记录受控状态和错误码。LS 地址、CSRF 令牌和 agentapi 可执行文件由 App 注入。HTTP 请求只发往 loopback。

支持 list、摘要 read、create、send、rename、archive、pin、wait、models。创建透传 model 和 projectId。发送使用 sidecar 专用 `agentapi send-message --as-user` 唤醒空闲会话，忙时处理由 App 的 Queued Messages 设置决定。accepted 表示宿主接受投递，完成通过后续空闲事件报告。发送按用户消息提交，因此没有声明 userInput 或 peer 事件。

每轮检查最近 50 个会话、hub 订阅的会话以及近 30 分钟访问过的会话。running→idle 报一次 session.idle。成功 create/send 建立该轮运行基线，以覆盖短于轮询间隔的轮次。审批期间状态与后台工作仍需真实 App 核对。

插件数据目录里的 delivery-journal.json 防止同一 requestId 重派导致重复副作用。写动作开始前落盘占位。宿主接受后、结果落盘前崩溃的请求返回 delivery-uncertain，调用方核对会话后决定下一步。

read 的消息和活动视图、审批回答、打断、权限模式、改已有会话模型、聚焦和通知未声明。

从仓库根目录运行 `node --test antigravity-bridge/test/*.test.mjs`。测试使用临时目录与随机端口。

官方资料见 [插件](https://antigravity.google/docs/build-plugins/)、[sidecar](https://antigravity.google/docs/sidecars/) 和 [hooks](https://antigravity.google/docs/hooks/)。

