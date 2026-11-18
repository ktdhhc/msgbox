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

## 什么时候叫醒 Grok

**只在用户要求时**：用户在这个会话里说过“做完告诉 Grok”“有结果汇报给 Grok”“要我决定的事问 Grok”之类的话，或者派给你的任务里写明了要回报，才用下面的命令。用户没提就不要主动叫醒 Grok——普通的做完、提问，用户会在 ZCode 里自己看到。

## 何时用 notify，何时用 ask

- **notify**（主动汇报，不要求决定）：汇报进度、定时回调、任务完成后的说明。一律叫醒 Grok。正文会被去控制字符并按码点截前 200 字；正文不进日志。
- **ask**（提问，等 Grok 决定）：需要用户/Grok 做选择、确认或回答时才用。同样叫醒 Grok，摘要为受控短语。

两者都会叫醒 Grok，区别只在「要不要对方做决定」。不要用 notify 冒充提问，也不要用 ask 做纯汇报。

## 命令

汇报进度或完成说明：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify "任务已完成，正在等待下一步"
```

提问，等 Grok 决定（Grok 的答复以后会作为新消息发回本会话）：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs ask "要用哪个方案？A 还是 B"
```

## --session 怎么填

**一般不用填。** ZCode 给你运行的命令设置了环境变量 `ZCODE_SESSION_ID`，`msgbox notify/ask` 没写 `--session` 时会自动用它标明消息来自本会话（hub 靠这个避免同一件事重复提醒 Grok）。所以直接这样写即可：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs notify "任务已完成：xx"
```

- 不要靠 `msgbox list` 去猜哪个会话是自己。
- 只有在明确要代表**别的**会话发消息时才显式写 `--session zcode:<那个会话 id>`。

## 取回刚发出的事件（可选）

notify / ask 返回 `{"ok":true,"eventId":N}`。需要确认或让 Grok 取回正文时，用建议游标（webhook 正文里的 `suggestedAction` 已给出）：

```
node C:\1projects\message_box\msgbox\bin\msgbox.mjs events --since <N-1>
```
