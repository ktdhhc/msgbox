---
name: msgbox-callback
description: 让 ZCode 里的宿主 agent 用 msgbox 主动通知 Grok。汇报进度、定时回调、任务完成说明用 notify；需要 Grok/用户做决定时用 ask。命令一律用完整路径，不依赖 PATH。
---

# msgbox 回调技能

你在 ZCode 会话里工作时，可以用 `msgbox` 把消息送到本机 Grok（通过 hub 的 webhook 叫醒）。命令一律写**完整路径**，不依赖 PATH：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs <命令> ...
```

前提：本机 hub 进程需在跑（`node C:\1projects\message_box\msgbox\bin\msgbox.mjs status` 可查）。hub 运行中时，通知/提问在 hub 内排队，webhook 暂不可达也会在恢复投递后补发；但 hub **进程未运行**时 `msgbox` 命令会立即失败（退出码 1，`hub-unreachable`），此时不会替你排队——稍后重启 hub 再重试即可。不要在 hub 停着时以为消息已经送出。

## 何时用 notify，何时用 ask

- **notify**（主动汇报，不要求决定）：汇报进度、定时回调、任务完成后的说明。一律叫醒 Grok。正文会被去控制字符并按码点截前 200 字；正文不进日志。
- **ask**（提问，等 Grok 决定）：需要用户/Grok 做选择、确认或回答时才用。同样叫醒 Grok，摘要为受控短语。

两者都会叫醒 Grok，区别只在「要不要对方做决定」。不要用 notify 冒充提问，也不要用 ask 做纯汇报。

## 命令

汇报进度或完成说明（无 --session 也会叫醒 Grok，但不带会话归属）：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify "任务已完成，正在等待下一步" --session zcode:<当前会话 id>
```

提问，等 Grok 决定：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs ask "要用哪个方案？A 还是 B" --session zcode:<当前会话 id>
```

## --session 怎么填

`--session` 用来标明消息来自哪个会话，格式是 `zcode:<当前会话 id>`。

- 只有当**上下文明确给出了当前会话 id**（例如宿主入口/工具已经告诉你会话 id）时，才把 `<当前会话 id>` 替换成真实值。
- 如果你拿不到自己的会话 id，**直接省略 `--session`**——notify 和 ask 不加 `--session` 也会叫醒 Grok，只是不带会话归属。
- 不要靠 `msgbox list` 去猜哪个会话是自己：列表里有多个会话，无法可靠判断身份。
- 不要把 hook / MCP 等特定场景才会注入的会话 id 变量当成「普通 agent 一定有」的通用保证；只有你已经确认当前入口确实提供了该 id 时才用。

省略 --session 的写法同样有效：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify "定时回调：检查已完成"
```

## 取回刚发出的事件（可选）

notify / ask 返回 `{"ok":true,"eventId":N}`。需要确认或让 Grok 取回正文时，用建议游标（webhook 正文里的 `suggestedAction` 已给出）：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs events --since <N-1>
```
