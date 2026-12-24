// msgbox-bridge v0.4.0 — 正式桥：主动连接本机 msgbox hub 并执行会话调度任务。
//
// 与 0.1.0 测试桥的区别（票据 03）：
//  - 不再监听本机端口；读 hub.json（{port, token}）后主动 hello / 长轮询 pull。
//  - hub 不可达时从 1 秒起退避重连（最长 30 秒），重连时重读 hub.json
//    （适应 hub 重启后的端口/令牌变化）。
//  - 动作映射：list→listSessions、projects→listProjects、models→models.list、
//    read→readSession、create→createSession、send→sendToSession、
//    wait→waitSessions（单次 ≤60s）。
//  - 票03：models.list() 无入参、返回数组；字段 id/providerId/modelId/providerName
//    原样保留（id 含斜杠不拆）；--query 过滤在 CLI 侧；create/send 的 model 原样
//    透传给 createSession.model / sendToSession.model。
//  - 写动作（create/send）显式使用 hub 下发的 requestId（防 ctx 自动补新 id）；
//    hub 重派同一任务时原样沿用当前 attempt 的 requestId，桥不自行生成/重试。
//  - 订阅 ctx.sessions.onDidChangeList：首个 snapshot 只建基线；delta 的
//    running→idle 报 session.idle、转入 needs_attention 报 session.needs_attention，
//    状态不变不重复报；removed 清基线。基线只存状态、不存正文、不持久化。
//  - 0.3.2：会话 running→idle 时先 readRows 数一下仍在跑的后台任务（backgrounded
//    的子 agent / 命令），随 session.idle 报 data {kind:'stop', background:n}；
//    hub 据此区分「暂停等回流」和「真停下」。读失败就不带 data（按真停下处理）。
//    read 新增 view 'activity'：由 readRows 汇总后台任务、正在跑的工具、最后一段
//    回复文字及时间、之后又调了几次工具。
//  - 0.3.3：后台子 agent 只按 subagent 行计，发起它的 Agent/Task 工具行不再重复计
//    （之前还会吃掉 bash 的回流抵消名额）；没有回流记录的后台命令启动超过 1 小时
//    不再算在跑，避免会话永远卡在「暂停」。
//  - 0.3.4：数后台任务时按 beforeRowId 往回翻页（最多 15 页×200 行），不再只看
//    最近 200 行——长会话里早先启动、仍在跑的子 agent 会被挤出最近一页而漏算成 0。
//    read --activity 回执多一个 rowsScanned。
//  - 0.3.5：send 被拒且 reason=proto.sessionNotFound（ZCode 重启后没打开过的冷会话）
//    时先 readRows 读一行把会话唤醒，回执带 warmed:true；hub 的冷启动重试随后送达。
//  - 0.3.6：握手声明角色 role:'builder'（施工方，见 msgbox/src/roles.js）；回调技能
//    改用正式称呼“调度员”。
//  - 0.3.7：握手带 hostPid（ZCode 主进程 pid = 插件进程的 ppid；插件更新只换插件进程，
//    主进程不变）。hub 发现 pid 变了就认定 ZCode 重启过，回 hostStartedAt；之后数后台
//    任务时，早于它启动的一律不算（重启已把它们杀掉）。
//  - 0.3.8：rename → ctx.sessions.renameSession({sessionId, title, requestId})；
//    宿主没有这个方法时报 unsupported。
//  - 0.3.9：代码不变，回调技能补上“回报送到谁”（产品经理直接发来的送回产品经理）与 send。
//  - 0.3.10：代码不变，回调技能讲清消息末尾 <msgbox_reminder> 的含义（hub 把身份说明缩成两行）。
//  - 0.3.11：代码不变，回调技能加上订阅（watch --for，一个会话可被多方订阅）与 --kind done/attention 提醒。
//  - 0.4.5：只改技能：send 的 --delivery queue|steer（引导只对声明了 steer 的宿主有效，目前是 dsh），list 可列 dsh。
//  - 0.4.4：后台命令按任务 id 对上结束记录（回流轮、TaskStop、TaskOutput 终态），先剔超过 1 小时的；
//    对不上又不是最近一轮启动的，可能已在会话忙时结束（ZCode 不留痕迹），记 backgroundUnsure、不算在跑。
//    自动转后台的命令（输出里有任务 id）也计入。rowShapes 改为按 rowId 排序后取最后几行，读 output.display。
//  - 0.4.3：list 结果的 status 改用 onDidChangeList 的实时状态（ZCode 的 listSessions 状态是上一轮的
//    保存结果，永远不会是 running），每行加 statusSource：'live'（实时）或 'saved'（还没收到实时状态）。
//  - 0.4.2（真机验收）：授权被撤又恢复后重订会话列表（订阅报错、会话接口 not-granted 后又成功、
//    订阅后迟迟没有首个快照，三种情况都重订），否则授权回来后事件一直不报；answer --decline 对权限
//    审批改选它自己的“拒绝”选项（ZCode 不认 action:'decline'）。
//  - 0.4.1：代码不变；回调技能不再默认点名任何模型或角色，webhook 接入方的地址叫 webhook。
//  - 0.4.0（对照 ZCode 4.0 插件接口，msgbox 0.4.0 去角色）：
//    · 握手不再报角色，改报能做的动作（actions，按 ctx 上实际有的方法）与会上报的事件（events）。
//    · 新动作：interrupt（readSession 取 executionId → interruptSession；没在跑回 rejected/not-running）、
//      open（openSession）、answer（resolveInteraction）、archive / pin（setSessionArchived / Pinned）、
//      toast（notifications.show，需要 notifications 授权）。read 新增 view 'interactions'。
//    · 审批 / 提问按交互逐条上报：对在跑或等处理的会话订阅 onDidChangeInteractions（最多 8 个，
//      最久没动的先退订），每个新 interactionId 报一次 session.needs_attention（只带 kind 与 id，
//      不带工具名与正文）；修复同一轮第二次审批不上报。订阅不了的会话（不在插件项目里）照旧按列表状态报。
//    · 会话开始新一轮或停下时读最近的 userInput 行：用户亲手输入的报 user.input（只带 inputOrigin 与
//      是否在前台，不带内容），别的会话用宿主自带工具发来的报 peer.message（只带发送方会话）；
//      插件代发的（包括 msgbox 自己）不报。
//    · read 摘要读不到时退回列表里的那一行；activity 多一个 pendingInteractions。
//  - 日志只含动作、受控错误码与耗时；绝不记录 prompt/会话正文/令牌/
//    宿主自由文本 reason/异常原文。
//
// 会话引用口径：对 hub 一律 `zcode:<sessionId>`；传给 ctx.sessions 前剥掉该
// 前缀；回执里补回前缀。旧式无前缀 sessionId 原样不改写；不递归替换任意
// 字符串里的 `zcode:`。project 裸 id 经 listProjects 精确匹配唯一项目后透传
// 原结构引用；找不到/不唯一返回受控错误；不传 project 用宿主默认。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BRIDGE_ID = 'zcode-bridge';
const HOST_NAME = 'zcode';
const PLUGIN_VERSION = '0.4.6';
const SESSION_NOT_FOUND = 'proto.sessionNotFound'; // 宿主冷会话拒收码（0.3.5 实测）
// hosts 输出报告的是「清单声明的能力」，不是已授权状态：
// fullAccess 声明后仍需用户在 ZCode 重新授权，yolo 才真正可用。
const CAPABILITIES = ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'];
// 动作 → 需要的 ctx 方法（ctx.sessions.<m> 或 'notifications.show'）；握手只报宿主真有的。
const ACTION_METHODS = Object.freeze({
  projects: 'listProjects',
  models: 'models.list',
  list: 'listSessions',
  read: 'readSession',
  create: 'createSession',
  send: 'sendToSession',
  mode: 'setPermissionMode',
  rename: 'renameSession',
  wait: 'waitSessions',
  interrupt: 'interruptSession',
  open: 'openSession',
  answer: 'resolveInteraction',
  archive: 'setSessionArchived',
  pin: 'setSessionPinned',
  toast: 'notifications.show',
});
// 同时订阅交互的会话上限（宿主每插件最多 8 个会话订阅；列表订阅另算）。
const MAX_INTERACTION_SUBS = 8;

// 事件类型：与 hub src/protocol.js 的 EVENTS 常量保持一致（hub 只接受表内类型）。
const EVENT_TYPES = Object.freeze({
  SESSION_IDLE: 'session.idle',
  SESSION_NEEDS_ATTENTION: 'session.needs_attention',
  USER_INPUT: 'user.input',
  PEER_MESSAGE: 'peer.message',
});

// 受控错误码（桥自产部分；ctx 抛错时仅采用 kebab-case 的 error.code）。
const CODE = Object.freeze({
  INVALID_INPUT: 'invalid-input',
  UNKNOWN_ACTION: 'unknown-action',
  INTERNAL: 'internal',
  HUB_CONFIG_MISSING: 'hub-config-missing',
  HUB_CONFIG_BAD_JSON: 'hub-config-bad-json',
  HUB_CONFIG_INVALID: 'hub-config-invalid',
  HUB_UNREACHABLE: 'hub-unreachable',
  HUB_BAD_RESPONSE: 'hub-bad-response',
  REQUEST_TIMEOUT: 'request-timeout',
  REQUEST_ABORTED: 'request-aborted',
  HUB_ERROR: 'hub-error',
  PROJECT_NOT_FOUND: 'project-not-found',
  PROJECT_AMBIGUOUS: 'project-ambiguous',
});

// 时间与并发默认值。测试经 createBridge 的 timings 注入缩短。
const TIMINGS = Object.freeze({
  pullWaitMs: 15_000, // 长轮询窗口；空转时即为 15 秒心跳节奏
  heartbeatMs: 15_000, // 任务执行期间额外 hello 心跳的间隔
  backoffInitialMs: 1_000,
  backoffMaxMs: 30_000,
  helloTimeoutMs: 10_000,
  requestTimeoutMarginMs: 10_000, // pull 请求超时 = pullWaitMs + 此值
  waitMaxMs: 60_000, // waitSessions 单次上限（宿主硬上限 300s，桥限 60s）
  maxInFlight: 4, // 与宿主 per-plugin wait 并发上限一致
  idleRowsTimeoutMs: 8_000, // 停下时往回翻 readRows 数后台任务的总上限
  warmTimeoutMs: 10_000, // send 撞上冷会话时 readRows 唤醒的上限
  interactionsTimeoutMs: 5_000, // read --interactions 临时订阅等第一份快照的上限
  inputRowsTimeoutMs: 5_000, // 新一轮开始时读最近 userInput 行的上限
  stopGraceMs: 1_000, // deactivate 等待在途执行收尾的最长时间（waitSessions 跨 RPC 不可取消）
  listQuietMs: 30_000, // 订阅后这么久连首个快照都没来：多半是没授权时订上的，重订（每次翻倍，最长 10 分钟）
});

const CONTROLLED_CODE_RE = /^[a-z][a-z0-9-]{0,63}$/;

// ctx.sessions.* 异常的已知错误码：能力模型观测值与 session-control 的稳定码；
// 未知码一律归 internal，宿主自由文本不进日志与回执。票04 补 yolo/插件项目
// 相关码：not-declared / forbidden / incompatible / conflict / limit-exceeded。
const HOST_SESSION_ERROR_CODES = Object.freeze(new Set([
  'not-granted',
  'not-declared',
  'invalid-input',
  'not-found',
  'busy',
  'unavailable',
  'timeout',
  'cancelled',
  'unsupported',
  'forbidden',
  'incompatible',
  'conflict',
  'limit-exceeded',
]));

// 每个请求独立短连接（keepAlive=false）：避免持续复用的 keep-alive 连接
// 让 hub 的 server.close() 永远等不到空闲，重启时能干净关闭。
const httpAgent = new http.Agent({ keepAlive: false });

class ControlledError extends Error {
  constructor(code) {
    super(code); // message 即受控码，绝无自由文本
    this.name = 'ControlledError';
    this.code = code;
  }
}

function controlled(code) {
  return new ControlledError(code);
}

function asControlled(value, fallback = CODE.INTERNAL) {
  const code = typeof value === 'string' && CONTROLLED_CODE_RE.test(value) ? value : fallback;
  return controlled(code);
}

/** ctx.sessions.* 抛错只保留已知枚举码；未知/自由文本归 internal。 */
function asSessionError(value) {
  const code = typeof value === 'string' && HOST_SESSION_ERROR_CODES.has(value)
    ? value
    : CODE.INTERNAL;
  return controlled(code);
}

// ---- 输入严格化（票据：结构引用/operation 保留必要路由信息，不递归替换） ----

function reqString(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw controlled(CODE.INVALID_INPUT);
  }
  return value;
}

function optString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optLimit(value) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 200) throw controlled(CODE.INVALID_INPUT);
  return n;
}

const clip = (text, max) => {
  const t = String(text ?? '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

/**
 * 把 readRows 的行汇总成「会话动态」：后台任务（backgrounded 且仍 running 的
 * toolCall / subagent）、前台正在跑的工具、最后一段回复文字及其时间、之后的工具调用。
 * 只取受控字段；不回传工具入参与输出。
 */
/** 调试：每行只留结构字段（不含文字、入参、输出正文），用来核对真实行形状。 */
export function rowShapes(rows, max = 40) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => (Number(a.rowId) || 0) - (Number(b.rowId) || 0))
    .slice(-max)
    .map((r) => {
      const o = { rowId: r.rowId, kind: r.kind };
      for (const k of ['status', 'backgrounded', 'workId', 'origin', 'toolName', 'subagentType', 'turnId', 'state']) {
        if (r[k] !== undefined) o[k] = typeof r[k] === 'string' ? r[k].slice(0, 80) : r[k];
      }
      if (r.originMeta && typeof r.originMeta === 'object') {
        o.originMeta = { backgroundSource: r.originMeta.backgroundSource, workId: r.originMeta.workId };
      }
      if (r.kind === 'toolCall') {
        const inBg = (r.input && typeof r.input === 'object' && r.input.run_in_background === true)
          || (typeof r.inputText === 'string' && /"run_in_background"\s*:\s*true/.test(r.inputText));
        if (inBg) o.runInBackground = true;
        o.hasInput = r.input !== undefined;
      }
      const d = displayOf(r);
      if (d && typeof d.kind === 'string') {
        o.outputKind = d.kind;
        if (typeof d.taskStatus === 'string') o.taskStatus = d.taskStatus;
      }
      if (r.kind === 'toolCall') {
        const id = bgTaskIdOf(r) ?? taskIdOfInput(r);
        if (id) o.taskId = id;
      }
      return o;
    });
}

// 没有回流记录的后台命令，启动超过这么久就不再算在跑（有的结果被 agent
// 自己读走或中途结束，不会开新一轮回流；宁可误报做完，也不要永远卡在暂停）。
export const BG_BASH_MAX_AGE_MS = 60 * 60 * 1000;
// 数后台任务要往回翻多少行：readRows 每页最多 200 行，长会话里早先启动、
// 仍在跑的子 agent 会被后来的行挤出最近一页（0.3.3 只看一页，会漏算成 0）。
export const ROWS_PAGE_SIZE = 200;
export const ROWS_MAX_PAGES = 15;

/**
 * 按 beforeRowId 往回翻页读行，直到没有更早的行、翻满 maxPages 或超过 deadline。
 * 返回 { rows, hasMore, pages }；第一页失败照常抛错，后续页失败就用已读到的。
 */
export async function readRowsDeep(readRows, sessionId, {
  pageSize = ROWS_PAGE_SIZE, maxPages = ROWS_MAX_PAGES, deadline = Infinity,
} = {}) {
  const rows = [];
  const seen = new Set();
  let before;
  let hasMore = false;
  let pages = 0;
  while (pages < maxPages) {
    let res;
    try {
      res = await readRows({ sessionId, limit: pageSize, ...(before !== undefined ? { beforeRowId: before } : {}) });
    } catch (err) {
      if (pages === 0) throw err;
      break;
    }
    pages += 1;
    const page = Array.isArray(res?.rows) ? res.rows : [];
    for (const r of page) {
      const id = Number(r?.rowId);
      if (Number.isFinite(id) && seen.has(id)) continue; // beforeRowId 若含边界行，去重
      if (Number.isFinite(id)) seen.add(id);
      rows.push(r);
    }
    hasMore = res?.hasMore === true;
    const ids = page.map((r) => Number(r?.rowId)).filter(Number.isFinite);
    if (!hasMore || ids.length === 0) break;
    const min = Math.min(...ids);
    if (before !== undefined && min >= before) break; // 宿主不支持翻页：防死循环
    before = min;
    if (Date.now() >= deadline) break;
  }
  return { rows, hasMore, pages };
}

// 后台子 agent 由 subagent 行表示（带 workId 与状态）；发起它的工具行不重复计。
const AGENT_LAUNCH_TOOLS = new Set(['Agent', 'Task']);

// 后台命令的任务 id：ZCode 只写在启动行的输出文字里（“Command running in background with ID: exec_…”），
// 结构字段里没有；结束回流的 turnHeader 带同一个 id（originMeta.workId）。三种说法（bash-model-content.ts）：
// 主动后台“running in background with ID: X”、自动转后台“moved to the background with ID: X / (ID: X)”、
// 用户手动转后台“manually backgrounded by user with ID: X”。
const BG_ID_RE = /(?:background with ID:|background \(ID:|backgrounded by user with ID:)\s*([A-Za-z0-9_-]{1,80})/;
const STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash']);
const OUTPUT_TOOLS = new Set(['TaskOutput', 'BashOutput']);
const taskIdOfInput = (r) => {
  const i = r.input && typeof r.input === 'object' ? r.input : null;
  const v = i ? (i.task_id ?? i.taskId ?? i.shell_id ?? i.bash_id) : undefined;
  if (typeof v === 'string' && v) return v;
  const m = typeof r.inputText === 'string' ? r.inputText.match(/"(?:task_id|taskId|shell_id|bash_id)"\s*:\s*"([A-Za-z0-9_-]{1,80})"/) : null;
  return m ? m[1] : null;
};
const displayOf = (r) => (r.output && typeof r.output === 'object' && r.output.display && typeof r.output.display === 'object' ? r.output.display : null);
export function bgTaskIdOf(r) {
  if (typeof r.workId === 'string' && r.workId) return r.workId;
  const text = r.output && typeof r.output === 'object' ? r.output.text : undefined;
  const m = typeof text === 'string' ? text.match(BG_ID_RE) : null;
  return m ? m[1] : null;
}

/**
 * 0.4.4 后台命令的计数（对照 ZCode 4.0 源码）：ZCode 内部的后台任务登记（backgroundWorks）不开放给插件，
 * 后台命令的行一启动就是 success、之后不再变；结束时会话空闲就开新一轮（turnHeader 带 workId），
 * 会话正忙就插进当前轮（行里没有任何痕迹）。所以：
 *  - 按任务 id 一一对上结束记录：回流轮、TaskStop/KillShell、TaskOutput 读到的终态；
 *  - 启动超过 1 小时的先剔掉；
 *  - 对不上结束记录的，只有在最近一轮里启动的才算在跑（background）；更早启动的可能已经在忙时结束、
 *    看不到通知，单独记为 backgroundUnsure，不算在跑。
 */
export function summarizeRows(rows, { now = Date.now(), maxBashAgeMs = BG_BASH_MAX_AGE_MS, since = null } = {}) {
  // since：宿主这次启动的时刻；早于它启动的后台任务已随上次宿主进程退出。
  const startedBeforeHost = (r) => {
    const started = Number(r.startedAt ?? r.createdAt);
    return Number.isFinite(since) && Number.isFinite(started) && started < since;
  };
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === 'object')
    .slice()
    .sort((a, b) => (Number(a.rowId) || 0) - (Number(b.rowId) || 0));
  const returns = list.filter((r) => r.originMeta && typeof r.originMeta === 'object'
    && (r.origin === 'backgroundResult' || r.origin === 'mailbox'));
  // 已结束的任务 id：回流轮、停掉任务的工具、读到终态的输出工具。
  const ended = new Set(returns.map((r) => r.originMeta.workId).filter((w) => typeof w === 'string'));
  for (const r of list) {
    if (r.kind !== 'toolCall') continue;
    const d = displayOf(r);
    if (STOP_TOOLS.has(r.toolName)) {
      const id = (typeof d?.taskId === 'string' && d.taskId) || taskIdOfInput(r);
      if (id) ended.add(id);
    } else if (OUTPUT_TOOLS.has(r.toolName)) {
      const st = typeof d?.taskStatus === 'string' ? d.taskStatus : null;
      const id = taskIdOfInput(r);
      if (id && st && st !== 'running') ended.add(id);
    }
  }
  // 最近一轮从哪一行开始：只有这之后启动、又没结束记录的后台命令才确定算在跑。
  // 同时记下最新一轮 turnHeader 的结束状态（completedSuccess / completedInterrupted / failed）。
  let lastTurnRowId = -Infinity;
  let lastTurnState = null;
  let lastTurnError = null;
  for (const r of list) {
    if (r.kind === 'turnHeader') {
      lastTurnRowId = Number(r.rowId) || 0;
      if (typeof r.state === 'string') lastTurnState = r.state;
      const errRaw = r.error?.message ?? (typeof r.error === 'string' ? r.error : null) ?? r.errorMessage;
      lastTurnError = typeof errRaw === 'string' && errRaw.trim() ? clip(errRaw, 160) : null;
    }
  }
  const FINISHED_BAD = new Set(['error', 'cancelled', 'failed']);
  // 后台命令：入参 run_in_background、宿主标 backgrounded，或输出里写着转到后台的任务 id（含自动转后台）。
  const launchedInBackground = (r) => r.kind === 'toolCall' && !FINISHED_BAD.has(r.status)
    && !AGENT_LAUNCH_TOOLS.has(r.toolName) && !STOP_TOOLS.has(r.toolName) && !OUTPUT_TOOLS.has(r.toolName) && (
    r.backgrounded === true
    || (r.input && typeof r.input === 'object' && r.input.run_in_background === true)
    || (typeof r.inputText === 'string' && /"run_in_background"\s*:\s*true/.test(r.inputText))
    || bgTaskIdOf(r) !== null);
  // 认不出 id 的启动（旧形状）按「对不上已知 id 的 bash 回流条数」逐个抵消。
  const knownIds = new Set(list.map((r) => (r.kind === 'toolCall' ? bgTaskIdOf(r) : r.workId)).filter((w) => typeof w === 'string'));
  let unmatchedBashReturns = returns.filter((r) => r.originMeta.backgroundSource === 'bash'
    && !(typeof r.originMeta.workId === 'string' && knownIds.has(r.originMeta.workId))).length;
  // 返回 'yes' | 'unsure' | 'no'。
  const bashState = (r) => {
    if (r.status === 'running') return 'yes';
    const started = Number(r.startedAt ?? r.createdAt);
    if (Number.isFinite(started) && now - started > maxBashAgeMs) return 'no';
    const id = bgTaskIdOf(r);
    if (id) { if (ended.has(id)) return 'no'; }
    else if (unmatchedBashReturns > 0) { unmatchedBashReturns -= 1; return 'no'; }
    return (Number(r.rowId) || 0) > lastTurnRowId ? 'yes' : 'unsure';
  };
  const background = [];
  const running = [];
  let unsure = 0;
  let lastText = null;
  let lastTextIdx = -1;
  let lastActivityAt = null;
  const nameOf = (r) => (r.kind === 'subagent' ? `subagent:${r.subagentType ?? '?'}` : String(r.toolName ?? '?'));
  list.forEach((r, i) => {
    if (r.createdAt !== undefined && r.createdAt !== null) lastActivityAt = r.createdAt;
    if (r.endedAt !== undefined && r.endedAt !== null) lastActivityAt = r.endedAt;
    if (r.kind === 'assistantText' && typeof r.text === 'string' && r.text.trim()) {
      lastText = { text: clip(r.text, 600), at: r.createdAt ?? null };
      lastTextIdx = i;
    }
    if (r.kind === 'toolCall' || r.kind === 'subagent') {
      const bg = r.kind === 'subagent' ? r.backgrounded === true : launchedInBackground(r);
      let state = 'no';
      if (bg && !startedBeforeHost(r)) state = r.kind === 'subagent' ? (r.status === 'running' ? 'yes' : 'no') : bashState(r);
      if (state === 'unsure') unsure += 1;
      if (bg ? state === 'yes' : r.status === 'running') {
        const item = { name: nameOf(r), startedAt: r.startedAt ?? r.createdAt ?? null };
        if (r.kind === 'subagent' && typeof r.summaryText === 'string' && r.summaryText) {
          item.summary = clip(r.summaryText, 120);
        }
        (bg ? background : running).push(item);
      }
    }
  });
  const after = list.slice(lastTextIdx + 1).filter((r) => r.kind === 'toolCall' || r.kind === 'subagent');
  return {
    background: background.length,
    backgroundUnsure: unsure,
    backgroundTasks: background.slice(0, 10),
    running: running.slice(0, 10),
    lastText,
    lastActivityAt,
    toolCallsSinceText: after.length,
    recentTools: after.slice(-5).map(nameOf),
    turnState: lastTurnState,
    turnError: lastTurnError,
  };
}

/**
 * 0.4.0：从最近的行里挑出新的 userInput（rowId 大于 after；没有 after 时只看 since 之后建的）：
 *  - 别的会话用宿主工具发来的（source.kind=session 或 originMeta.senderSessionId）→ peers（发送方会话 id）；
 *  - 用户亲手输入的（origin=realUser，没有插件 / 扩展来源）→ user（只留最新一条的 inputOrigin）；
 *  - 插件代发（extension / pluginUi，包括 msgbox 自己）、后台回流、目标续跑等都不算。
 * 返回 { user, peers, maxRowId }；不回传正文。
 */
export function classifyInputRows(rows, { after = null, since = null } = {}) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === 'object' && r.kind === 'userInput' && Number.isFinite(Number(r.rowId)))
    .sort((a, b) => Number(a.rowId) - Number(b.rowId));
  let maxRowId = Number.isFinite(after) ? after : null;
  let user = null;
  const peers = [];
  for (const r of list) {
    const id = Number(r.rowId);
    if (maxRowId === null || id > maxRowId) maxRowId = id;
    if (Number.isFinite(after) && id <= after) continue;
    if (!Number.isFinite(after) && Number.isFinite(since) && !(Number(r.createdAt) >= since)) continue;
    const src = r.source && typeof r.source === 'object' ? r.source : null;
    const sender = src?.kind === 'session' && typeof src.sessionId === 'string' ? src.sessionId
      : typeof r.originMeta?.senderSessionId === 'string' ? r.originMeta.senderSessionId : null;
    if (sender) {
      peers.push(sender);
      continue;
    }
    if (r.origin !== 'realUser') continue;
    if (src && src.kind !== 'genUi') continue;
    user = { rowId: id, ...(r.inputOrigin === 'desktop' || r.inputOrigin === 'mobile' ? { inputOrigin: r.inputOrigin } : {}) };
  }
  return { user, peers, maxRowId };
}

const INTERACTION_KIND = Object.freeze({ permission: 'approval', userInput: 'question' });

/** 待处理交互的受控视图（read --interactions 用）：只留回答它要用的字段，文字截短。 */
export function interactionView(i) {
  const p = i?.payload && typeof i.payload === 'object' ? i.payload : {};
  const out = {
    interactionId: String(i?.interactionId ?? ''),
    kind: INTERACTION_KIND[i?.kind] ?? String(i?.kind ?? ''),
    createdAt: Number.isFinite(i?.createdAt) ? i.createdAt : null,
  };
  if (i?.kind === 'permission') {
    if (typeof p.toolName === 'string') out.toolName = p.toolName.slice(0, 80);
    if (typeof p.summary === 'string') out.summary = clip(p.summary, 300);
  } else if (i?.kind === 'userInput') {
    if (typeof p.prompt === 'string') out.prompt = clip(p.prompt, 300);
    out.freeText = p.freeText === true;
    if (Array.isArray(p.questions) && p.questions.length > 0) out.questions = p.questions.length;
  }
  if (Array.isArray(p.options)) {
    out.options = p.options.slice(0, 10).map((o) => ({
      optionId: String(o?.optionId ?? ''),
      label: clip(o?.label, 80),
      ...(typeof o?.kind === 'string' ? { kind: o.kind } : {}),
    }));
  }
  return out;
}

/** `zcode:<id>` → `<id>`；无前缀（旧式裸 id）原样返回。 */
function toSessionId(ref) {
  if (typeof ref === 'string' && ref.startsWith('zcode:')) return ref.slice('zcode:'.length);
  return ref;
}

/** 回执补回宿主前缀（幂等：已带前缀不重复加）。 */
function toHostSessionRef(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith('zcode:')
    ? sessionId
    : `zcode:${sessionId}`;
}

function projectRefOf(raw) {
  if (raw && typeof raw === 'object') {
    if (raw.kind !== 'app' || typeof raw.projectId !== 'string' || raw.projectId.length === 0) {
      throw controlled(CODE.INVALID_INPUT);
    }
    const ref = { kind: 'app', projectId: raw.projectId };
    if (typeof raw.sourceServerId === 'string' && raw.sourceServerId.length > 0) {
      ref.sourceServerId = raw.sourceServerId;
    }
    return ref;
  }
  if (typeof raw !== 'string' || raw.length === 0) throw controlled(CODE.INVALID_INPUT);
  return null; // 裸 id，需经 listProjects 解析
}

function defaultConfigPath() {
  // %USERPROFILE%\.msgbox：与 hub 一致；不放 AppData，避免 MSIX 打包应用启动的 hub 被重定向。
  return path.join(os.homedir(), '.msgbox', 'hub.json');
}

function readHubConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (cause) {
    const err = controlled(CODE.HUB_CONFIG_MISSING);
    // 只带系统错误码（如 ENOENT / EACCES）或异常类名，不带路径与原文。
    const sys = typeof cause?.code === 'string' && /^E[A-Z]{2,15}$/.test(cause.code) ? cause.code : null;
    err.kind = sys ?? (typeof cause?.name === 'string' && /^[A-Za-z]{1,40}$/.test(cause.name) ? cause.name : 'unknown');
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw controlled(CODE.HUB_CONFIG_BAD_JSON);
  }
  const port = parsed?.port;
  const token = parsed?.token;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw controlled(CODE.HUB_CONFIG_INVALID);
  }
  if (typeof token !== 'string' || token.length === 0) {
    throw controlled(CODE.HUB_CONFIG_INVALID);
  }
  return { port, token };
}

// ---- HTTP 客户端（仅出站请求；本桥不监听任何端口） -------------------------

function sanitizeHubError(value) {
  return typeof value === 'string' && CONTROLLED_CODE_RE.test(value) ? value : CODE.HUB_ERROR;
}

function postJson(cfg, route, body, timeoutMs, registry, abortReason) {
  return new Promise((resolve, reject) => {
    const ac = new AbortController();
    const entry = { ac };
    if (registry) registry.add(entry);
    const timer = setTimeout(
      () => ac.abort(controlled(abortReason ?? CODE.REQUEST_TIMEOUT)),
      Math.max(1, timeoutMs),
    );
    const settle = (fn, arg) => {
      clearTimeout(timer);
      if (registry) registry.delete(entry);
      fn(arg);
    };
    const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    let req;
    try {
      req = http.request(
        {
          hostname: '127.0.0.1',
          port: cfg.port,
          method: 'POST',
          path: route,
          agent: httpAgent,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': payload.length,
            Host: `127.0.0.1:${cfg.port}`,
            Authorization: `Bearer ${cfg.token}`,
          },
          signal: ac.signal,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('error', () => settle(reject, controlled(CODE.HUB_UNREACHABLE)));
          res.on('end', () => {
            let parsed;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              settle(reject, controlled(CODE.HUB_BAD_RESPONSE));
              return;
            }
            const failed = res.statusCode < 200 || res.statusCode >= 300 || parsed?.ok === false;
            if (failed) {
              settle(reject, asControlled(parsed?.error, CODE.HUB_ERROR));
              return;
            }
            settle(resolve, parsed);
          });
        },
      );
    } catch {
      settle(reject, controlled(CODE.HUB_UNREACHABLE));
      return;
    }
    req.on('error', (err) => {
      const reason = ac.signal.reason;
      settle(reject, reason instanceof ControlledError ? reason : controlled(CODE.HUB_UNREACHABLE));
      void err; // 异常原文不外泄（含 message/地址），仅归为受控码
    });
    req.end(payload);
  });
}

// ---- 桥主体 ---------------------------------------------------------------

export function createBridge(ctx, options = {}) {
  const timings = { ...TIMINGS, ...(options.timings ?? {}) };
  const configPath = options.configPath ?? defaultConfigPath();

  const core = {
    ctx,
    timings,
    configPath,
    hostPid: Number.isInteger(options.hostPid) ? options.hostPid : process.ppid,
    hostStartedAt: null, // hub 回的宿主本次启动时刻；未知为 null
    baseline: new Map(), // sessionId → status（仅状态；不存正文、不持久化）
    startedAt: Date.now(), // 桥这次启动的时刻：早于它的 userInput 行不补报
    inputSeen: new Map(), // sessionId → 已看过的最大 userInput rowId
    interactionSubs: new Map(), // sessionId → { sub, ids:Set, latest, live, listReported, usedAt }
    noInteractions: new Set(), // 订阅不了交互的会话（不在插件项目里）：照旧按列表状态报
    started: false,
    stopped: false,
    connected: false,
    loopSettled: false,
    loopPromise: null,
    heartbeat: null,
    subscription: null,
    grantLost: false, // 会话接口回过 not-granted：下一次调用成功时重订列表与交互
    listSubscribedAt: 0, // 这次列表订阅的时刻
    listSeen: false, // 这次订阅收到过事件（首个快照）
    listQuietMs: 0, // 当前的“没动静就重订”阈值；0 = 按默认
    cfg: null, // 当前连接使用的 {port, token}
    inFlight: 0,
    aborts: new Set(), // 在途请求的 AbortController 登记项
    sleepers: new Set(),
  };

  const logInfo = (msg) => {
    try {
      ctx.log.info(msg);
    } catch {
      /* 日志失败不影响业务 */
    }
  };
  const logWarn = (msg) => {
    try {
      ctx.log.warn(msg);
    } catch {
      /* 日志失败不影响业务 */
    }
  };

  function interruptibleSleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      const wake = () => {
        clearTimeout(t);
        core.sleepers.delete(wake);
        resolve();
      };
      core.sleepers.add(wake);
    });
  }

  function abortAll(reason) {
    for (const entry of [...core.aborts]) {
      try {
        entry.ac.abort(controlled(reason));
      } catch {
        /* 忽略 */
      }
    }
    core.aborts.clear();
    for (const wake of [...core.sleepers]) wake();
  }

  function post(route, body, timeoutMs) {
    return postJson(core.cfg, route, body, timeoutMs, core.aborts);
  }

  // ---- 会话动作调用包装：ctx 异常只保留已知枚举码 --------------------------
  async function callSession(method, input) {
    let res;
    try {
      res = await ctx.sessions[method](input);
    } catch (err) {
      // 授权被撤（例如插件升级后多申请了权限、用户还没重新同意）：记下来，授权回来后重订。
      if (err?.code === 'not-granted' || err?.code === 'not-declared') core.grantLost = true;
      throw asSessionError(err?.code);
    }
    if (core.grantLost) {
      core.grantLost = false;
      resubscribe('grant-restored');
    }
    return res;
  }

  // ---- 票03：ctx.models.list() 无入参、返回数组；异常同样只保留已知枚举码 ----
  async function callModels() {
    try {
      return await ctx.models.list();
    } catch (err) {
      throw asSessionError(err?.code);
    }
  }

  // ---- project 解析（主管裁定：裸 id 精确唯一匹配后透传原引用） -------------
  async function resolveProject(raw) {
    const direct = projectRefOf(raw);
    if (direct) return direct;
    const res = await callSession('listProjects', {});
    const projects = Array.isArray(res?.projects) ? res.projects : [];
    const matches = projects.filter(
      (p) => p && p.project && p.project.projectId === raw && p.project.kind === 'app',
    );
    if (matches.length === 1) return matches[0].project; // 原引用透传
    throw controlled(matches.length === 0 ? CODE.PROJECT_NOT_FOUND : CODE.PROJECT_AMBIGUOUS);
  }

  // ---- 六种动作的入参/结果转换 ---------------------------------------------

  function withHostSessionRef(result) {
    if (!result || typeof result !== 'object') return result;
    const ref = result.session;
    const id =
      ref && typeof ref === 'object' && typeof ref.sessionId === 'string'
        ? ref.sessionId
        : typeof ref === 'string'
          ? ref
          : null;
    if (id) return { ...result, session: toHostSessionRef(id) };
    return result;
  }

  // hub 的 classifyReceipt 按 result.status 判定 send 语义（§5）；
  // 真实回执的 admission 原样保留，status 为其镜像（忠实映射，不改变事实）。
  function withSendStatus(result) {
    if (
      result &&
      typeof result === 'object' &&
      typeof result.admission === 'string' &&
      result.status === undefined
    ) {
      return { ...result, status: result.admission };
    }
    return result;
  }

  async function runProjects(input) {
    const out = {};
    const query = optString(input.query);
    if (query !== undefined) out.query = query;
    return callSession('listProjects', out);
  }

  // 票03：models 无入参调 ctx.models.list()，返回数组原样保留字段（含斜杠 id）。
  // 不把 CLI 传来的 query 下传（过滤在 CLI 侧）。
  async function runModels() {
    const models = await callModels();
    return { models: Array.isArray(models) ? models : [] };
  }

  async function runList(input) {
    const out = {};
    const query = optString(input.query);
    if (query !== undefined) out.query = query;
    const limit = optLimit(input.limit);
    if (limit !== undefined) out.limit = limit;
    if (input.project !== undefined && input.project !== null) {
      out.project = await resolveProject(input.project);
    }
    return withLiveStatus(await callSession('listSessions', out));
  }

  /**
   * 0.4.3：listSessions 的 status 取自会话保存的“上次结果”（ZCode 4.0 app-control/index.ts），
   * 永远不会是 running；实时状态只在 onDidChangeList 的行里。列表里有实时状态的会话用它覆盖，
   * 并标 statusSource:'live'，没有的标 'saved'。
   */
  function withLiveStatus(res) {
    if (!res || !Array.isArray(res.sessions)) return res;
    return {
      ...res,
      sessions: res.sessions.map((row) => {
        const id = rowSessionId(row);
        const live = id ? core.baseline.get(id) : undefined;
        if (typeof live === 'string' && live !== 'unknown') return { ...row, status: live, statusSource: 'live' };
        return { ...row, statusSource: 'saved' };
      }),
    };
  }

  /** 宿主有没有这个方法（'notifications.show' 这类带点的查 ctx 上的对象）。 */
  function hasMethod(name) {
    if (name.includes('.')) {
      const [obj, m] = name.split('.');
      return typeof ctx?.[obj]?.[m] === 'function';
    }
    return typeof ctx?.sessions?.[name] === 'function';
  }

  /** 握手报的动作：宿主上真有对应方法的。 */
  function declaredActions() {
    return Object.entries(ACTION_METHODS).filter(([, m]) => hasMethod(m)).map(([a]) => a);
  }

  function declaredEvents() {
    const ev = ['events.idle', 'events.attention'];
    if (typeof ctx?.sessions?.onDidChangeInteractions === 'function') ev.push('events.interactions');
    if (typeof ctx?.sessions?.readRows === 'function') ev.push('events.userInput', 'events.peer');
    return ev;
  }

  /** 列表里这一个会话的行（readSession 读不到时退回用；也给 interrupt 取 executionId）。 */
  async function listRowOf(sessionId) {
    const res = withLiveStatus(await callSession('listSessions', { limit: 200 }));
    const rows = Array.isArray(res?.sessions) ? res.sessions : [];
    return rows.find((r) => rowSessionId(r) === sessionId) ?? null;
  }

  async function readSummary(sessionId) {
    try {
      return await callSession('readSession', { sessionId, view: 'summary' });
    } catch (err) {
      // 4.0 实测：在跑的会话偶尔读不到摘要；退回列表里那一行（同一份摘要形状）。
      let row = null;
      try {
        row = await listRowOf(sessionId);
      } catch {
        row = null;
      }
      if (row) return { view: 'summary', summary: row, fallback: 'list' };
      throw err;
    }
  }

  async function runRead(input) {
    const out = {
      sessionId: toSessionId(reqString(input.session)),
      view: input.view,
    };
    if (out.view === 'interactions') {
      const ev = await interactionsOf(out.sessionId);
      return {
        view: 'interactions',
        session: toHostSessionRef(out.sessionId),
        mode: typeof ev?.mode === 'string' ? ev.mode : null,
        interactions: (Array.isArray(ev?.interactions) ? ev.interactions : [])
          .filter((i) => INTERACTION_KIND[i?.kind])
          .map(interactionView),
      };
    }
    if (out.view === 'activity') {
      const res = await readRowsDeep((q) => callSession('readRows', q), out.sessionId, {
        deadline: Date.now() + 10_000,
      });
      return {
        view: 'activity',
        session: toHostSessionRef(out.sessionId),
        ...summarizeRows(res.rows, { since: core.hostStartedAt }),
        hasMore: res.hasMore,
        rowsScanned: res.rows.length,
        pendingInteractions: pendingInteractionsOf(out.sessionId),
        ...(input.debug === true ? { rowShapes: rowShapes(res.rows) } : {}),
      };
    }
    if (out.view !== 'summary' && out.view !== 'messages') {
      throw controlled(CODE.INVALID_INPUT);
    }
    const limit = optLimit(input.limit);
    if (limit !== undefined) out.limit = limit;
    if (out.view === 'summary' && limit === undefined) return readSummary(out.sessionId);
    return callSession('readSession', out);
  }

  async function runCreate(task, input) {
    const out = {
      prompt: reqString(input.prompt),
      requestId: reqString(task.requestId), // 写动作显式用 hub 下发的 requestId
    };
    const model = optString(input.model);
    if (model !== undefined) out.model = model;
    // 票04：create --mode 原样透传给 createSession.mode（CLI 已保证与 project 互斥）。
    const mode = optString(input.mode);
    if (mode !== undefined) out.mode = mode;
    if (input.project !== undefined && input.project !== null) {
      out.project = await resolveProject(input.project);
    }
    const res = await callSession('createSession', out);
    // hub 契约（SESSION_REF_FIELD='session'）：create 回执回传带前缀字符串引用。
    return withHostSessionRef(res);
  }

  async function runSend(task, input) {
    const out = {
      sessionId: toSessionId(reqString(input.session)),
      prompt: reqString(input.prompt),
      requestId: reqString(task.requestId),
    };
    // 票03：model 原样透传给 sendToSession.model（含斜杠 id 不拆）。
    const model = optString(input.model);
    if (model !== undefined) out.model = model;
    const res = await callSession('sendToSession', out);
    const warmed = await warmIfCold(out.sessionId, res);
    const receipt = withSendStatus(withHostSessionRef(res));
    return warmed && receipt && typeof receipt === 'object' ? { ...receipt, warmed: true } : receipt;
  }

  // 0.3.5：ZCode 重启后没在界面打开过的会话不在内存，sendToSession 直接拒
  // （reason=proto.sessionNotFound），而 hub 的冷启动重试只是干等，永远等不到。
  // readRows 会走宿主的冷会话恢复把它拉起来（readSession 不会，均已实测），
  // 所以被拒时读一行唤醒，拒绝照常回给 hub，hub 换新 requestId 重试时会话已热。
  // 不在桥内用同一 requestId 立刻重发：宿主可能按 requestId 去重返回旧拒绝。
  async function warmIfCold(sessionId, res) {
    if (!res || typeof res !== 'object' || res.reason !== SESSION_NOT_FOUND) return false;
    let timer;
    try {
      await Promise.race([
        ctx.sessions.readRows({ sessionId, limit: 1 }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), timings.warmTimeoutMs);
        }),
      ]);
      logInfo('cold-session-warmed');
      return true;
    } catch {
      logWarn('cold-session-warm-failed');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // 票04：mode → ctx.sessions.setPermissionMode({sessionId, mode, requestId})。
  // sessionId 沿用去 zcode: 前缀规则；requestId 用 hub 下发的当前 attempt；
  // 回执 {status:'accepted'|'unchanged'} 附 requestId 原样回报。
  async function runMode(task, input) {
    const mode = reqString(input.mode);
    if (!['build', 'guarded', 'yolo'].includes(mode)) throw controlled(CODE.INVALID_INPUT);
    const out = {
      sessionId: toSessionId(reqString(input.session)),
      mode,
      requestId: reqString(task.requestId),
    };
    const res = await callSession('setPermissionMode', out);
    return res && typeof res === 'object' && typeof res.requestId !== 'string'
      ? { ...res, requestId: task.requestId }
      : res;
  }

  // rename → ctx.sessions.renameSession；回执 {status:'applied'|'rejected'|'unknown', requestId, reason?}。
  async function runRename(task, input) {
    const title = reqString(input.title).trim();
    if (!title) throw controlled(CODE.INVALID_INPUT);
    if (typeof ctx.sessions?.renameSession !== 'function') throw controlled('unsupported');
    const res = await callSession('renameSession', {
      sessionId: toSessionId(reqString(input.session)),
      title,
      requestId: reqString(task.requestId),
    });
    const out = res && typeof res === 'object' ? res : { status: 'unknown' };
    return { ...out, requestId: typeof out.requestId === 'string' ? out.requestId : task.requestId, session: toHostSessionRef(toSessionId(input.session)) };
  }

  // ---- 0.4.0 新动作 ----------------------------------------------------------
  function mutationOf(task, res, sessionId) {
    const out = res && typeof res === 'object' ? res : { status: 'unknown' };
    return {
      ...out,
      requestId: typeof out.requestId === 'string' ? out.requestId : task.requestId,
      session: toHostSessionRef(sessionId),
    };
  }

  // interrupt：先读摘要拿 executionId（interruptSession 要它防止打断到下一轮）；没有就是没在跑。
  async function runInterrupt(task, input) {
    const sessionId = toSessionId(reqString(input.session));
    const read = await readSummary(sessionId);
    const executionId = read?.summary?.executionId;
    if (typeof executionId !== 'string' || !executionId) {
      return { status: 'rejected', reason: 'not-running', requestId: task.requestId, session: toHostSessionRef(sessionId) };
    }
    const res = await callSession('interruptSession', {
      sessionId, expectedExecutionId: executionId, requestId: reqString(task.requestId),
    });
    return mutationOf(task, res, sessionId);
  }

  async function runOpen(input) {
    const sessionId = toSessionId(reqString(input.session));
    const res = await callSession('openSession', { sessionId });
    const status = res?.status === 'opened' || res?.status === 'unavailable' ? res.status : 'unknown';
    return { status, session: toHostSessionRef(sessionId) };
  }

  async function runAnswer(task, input) {
    const sessionId = toSessionId(reqString(input.session));
    const answer = {};
    if (optString(input.optionId) !== undefined) answer.optionId = input.optionId;
    if (typeof input.freeText === 'string') answer.freeText = input.freeText;
    if (['accept', 'decline', 'cancel'].includes(input.action)) answer.action = input.action;
    if (Object.keys(answer).length === 0) throw controlled(CODE.INVALID_INPUT);
    // ZCode 的权限审批不认 action:'decline'（回 invalid-input），要选它自己的“拒绝”选项。
    if (answer.action === 'decline' && answer.optionId === undefined) {
      const deny = await denyOptionOf(sessionId, input.interactionId);
      if (deny) {
        delete answer.action;
        answer.optionId = deny;
      }
    }
    const res = await callSession('resolveInteraction', {
      sessionId, interactionId: reqString(input.interactionId), answer, requestId: reqString(task.requestId),
    });
    const status = res?.status === 'accepted' || res?.status === 'stale' ? res.status : 'unknown';
    return { status, interactionId: input.interactionId, requestId: task.requestId, session: toHostSessionRef(sessionId) };
  }

  /** 某个待处理审批的“拒绝”选项 id（deny / reject…）；找不到或读不到返回 null。 */
  async function denyOptionOf(sessionId, interactionId) {
    let ev;
    try {
      ev = await interactionsOf(sessionId);
    } catch {
      return null;
    }
    const list = Array.isArray(ev?.interactions) ? ev.interactions : [];
    const it = list.find((i) => String(i?.interactionId ?? '') === interactionId);
    const options = Array.isArray(it?.payload?.options) ? it.payload.options : [];
    const deny = options.find((o) => /^(deny|reject)/i.test(String(o?.kind ?? '')) || /^(deny|reject)/i.test(String(o?.optionId ?? '')));
    return deny ? String(deny.optionId) : null;
  }

  async function runFlag(task, input, method, field) {
    const sessionId = toSessionId(reqString(input.session));
    if (typeof input[field] !== 'boolean') throw controlled(CODE.INVALID_INPUT);
    const res = await callSession(method, { sessionId, [field]: input[field], requestId: reqString(task.requestId) });
    return mutationOf(task, res, sessionId);
  }

  // toast：宿主系统通知（标题由宿主加插件名前缀；窗口在前台、限额、关了通知时不弹，返回原因）。
  async function runToast(input) {
    if (typeof ctx?.notifications?.show !== 'function') throw controlled('unsupported');
    const title = clip(reqString(input.title), 64);
    const body = clip(reqString(input.body), 240);
    let res;
    try {
      res = await ctx.notifications.show({ title, body });
    } catch (err) {
      throw asSessionError(err?.code);
    }
    const reasons = ['muted', 'rate-limited', 'disabled', 'focused', 'unsupported'];
    return {
      shown: res?.shown === true,
      ...(typeof res?.reason === 'string' && reasons.includes(res.reason) ? { reason: res.reason } : {}),
    };
  }

  function waitOperationOf(op) {
    if (!op || typeof op !== 'object') throw controlled(CODE.INVALID_INPUT);
    const commandId = optString(op.commandId);
    if (!commandId) throw controlled(CODE.INVALID_INPUT);
    let rawId = null;
    if (typeof op.sessionId === 'string' && op.sessionId) rawId = op.sessionId;
    else if (typeof op.session === 'string' && op.session) rawId = op.session;
    else if (op.session && typeof op.session === 'object' && typeof op.session.sessionId === 'string') {
      rawId = op.session.sessionId;
    }
    if (!rawId) throw controlled(CODE.INVALID_INPUT);
    return { sessionId: toSessionId(rawId), commandId };
  }

  async function runWait(input) {
    if (!Array.isArray(input.operations) || input.operations.length === 0) {
      throw controlled(CODE.INVALID_INPUT);
    }
    const mode = input.mode === undefined ? 'all' : input.mode;
    if (mode !== 'all' && mode !== 'any') throw controlled(CODE.INVALID_INPUT);
    const rawTimeout = Number(input.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(0, Math.min(Math.trunc(rawTimeout), timings.waitMaxMs))
      : timings.waitMaxMs;
    const out = {
      operations: input.operations.map(waitOperationOf), // 完整 JSON 回放 → 还原宿主引用
      mode,
      timeoutMs,
    };
    return callSession('waitSessions', out);
  }

  async function runAction(task) {
    const input = task?.input && typeof task.input === 'object' ? task.input : {};
    switch (task?.action) {
      case 'projects':
        return runProjects(input);
      case 'models':
        return runModels();
      case 'list':
        return runList(input);
      case 'read':
        return runRead(input);
      case 'create':
        return runCreate(task, input);
      case 'send':
        return runSend(task, input);
      case 'mode':
        return runMode(task, input);
      case 'rename':
        return runRename(task, input);
      case 'wait':
        return runWait(input);
      case 'interrupt':
        return runInterrupt(task, input);
      case 'open':
        return runOpen(input);
      case 'answer':
        return runAnswer(task, input);
      case 'archive':
        return runFlag(task, input, 'setSessionArchived', 'archived');
      case 'pin':
        return runFlag(task, input, 'setSessionPinned', 'pinned');
      case 'toast':
        return runToast(input);
      default:
        throw controlled(CODE.UNKNOWN_ACTION);
    }
  }

  // ---- 执行与回报 -----------------------------------------------------------
  // result 基础对象统一附当前领取的 requestId（B2 复审裁定：成功与失败一致），
  // hub 据此用 attempt 校验忽略迟到结果——旧执行的迟到失败不终结重派后的
  // 新 attempt。桥不自行生成新 id 重试——重派与冷启动重试归 hub。
  async function executeTask(cfg, task) {
    const startedAt = Date.now();
    const taskId = typeof task?.taskId === 'string' ? task.taskId : '';
    let ok = true;
    let result = null;
    let errorCode = null;
    try {
      result = await runAction(task);
    } catch (err) {
      ok = false;
      errorCode = err instanceof ControlledError ? err.code : CODE.INTERNAL;
    }
    logInfo(
      ok
        ? `${task?.action} ok in ${Date.now() - startedAt}ms`
        : `${task?.action} failed code=${errorCode}`,
    );
    const base = { bridgeId: BRIDGE_ID, taskId, ok, requestId: task.requestId };
    const body = ok
      ? { ...base, result }
      : { ...base, error: { code: errorCode ?? CODE.INTERNAL } };
    try {
      await postJson(cfg, '/bridge/result', body, timings.helloTimeoutMs, core.aborts);
    } catch (err) {
      // 回报失败不重试：任务保持 claimed，hub 按领取超时以原 requestId 重派。
      logWarn(`result-report-failed code=${err?.code ?? CODE.INTERNAL}`);
    }
  }

  async function executeTasks(cfg, tasks) {
    const queue = [...tasks];
    const workerCount = Math.min(timings.maxInFlight, queue.length);
    const worker = async () => {
      while (queue.length > 0 && !core.stopped) {
        const task = queue.shift();
        core.inFlight += 1;
        try {
          await executeTask(cfg, task);
        } finally {
          core.inFlight -= 1;
        }
      }
    };
    const workers = [];
    for (let i = 0; i < workerCount; i += 1) workers.push(worker());
    await Promise.all(workers);
  }

  // ---- 连接循环 -------------------------------------------------------------
  async function helloOnce(cfg) {
    const res = await postJson(
      cfg,
      '/bridge/hello',
      {
        host: HOST_NAME, bridgeId: BRIDGE_ID, version: PLUGIN_VERSION, capabilities: CAPABILITIES,
        actions: declaredActions(), events: declaredEvents(),
        ...(Number.isInteger(core.hostPid) && core.hostPid > 0 ? { hostPid: core.hostPid } : {}),
      },
      timings.helloTimeoutMs,
      core.aborts,
    );
    if (Number.isFinite(res?.hostStartedAt)) core.hostStartedAt = res.hostStartedAt;
  }

  async function pullCycle(cfg) {
    while (!core.stopped) {
      const body = await post(
        '/bridge/pull',
        { bridgeId: BRIDGE_ID, waitMs: timings.pullWaitMs },
        timings.pullWaitMs + timings.requestTimeoutMarginMs,
      );
      if (core.stopped) return;
      const tasks = Array.isArray(body?.tasks) ? body.tasks : [];
      if (tasks.length > 0) await executeTasks(cfg, tasks);
    }
  }

  async function runLoop() {
    let backoffMs = timings.backoffInitialMs;
    while (!core.stopped) {
      let cfg;
      try {
        cfg = readHubConfig(configPath);
      } catch (err) {
        logWarn(`hub-config code=${err?.code ?? CODE.INTERNAL}${err?.kind ? ` kind=${err.kind}` : ''}`);
        await interruptibleSleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, timings.backoffMaxMs);
        continue;
      }
      try {
        await helloOnce(cfg);
        core.cfg = cfg;
        core.connected = true;
        logInfo('hub-hello');
        backoffMs = timings.backoffInitialMs;
        await pullCycle(cfg);
      } catch (err) {
        if (!core.stopped) logWarn(`hub-disconnected code=${err?.code ?? CODE.INTERNAL}`);
      } finally {
        core.connected = false;
        core.cfg = null;
      }
      if (core.stopped) break;
      await interruptibleSleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, timings.backoffMaxMs);
    }
    core.loopSettled = true;
    logInfo('bridge-stopped');
  }

  // ---- 事件订阅（首个 snapshot 只建基线；delta 增量上报） --------------------
  function rowSessionId(row) {
    const ref = row?.session;
    if (ref && typeof ref === 'object' && typeof ref.sessionId === 'string') return ref.sessionId;
    if (typeof ref === 'string' && ref) return toSessionId(ref);
    return null;
  }

  function transitionEvent(prev, next) {
    if (prev === undefined || prev === next) return null;
    if (prev === 'running' && next === 'idle') return EVENT_TYPES.SESSION_IDLE;
    if (next === 'needs_attention') return EVENT_TYPES.SESSION_NEEDS_ATTENTION;
    return null;
  }

  /** 停下时还在跑几个后台任务、结束状态（正常/中断/报错）与最后一句短摘要；读不到返回 undefined（hub 按真停下处理）。 */
  async function idleData(sessionId) {
    let timer;
    try {
      const res = await Promise.race([
        readRowsDeep((q) => ctx.sessions.readRows(q), sessionId, {
          deadline: Date.now() + timings.idleRowsTimeoutMs - 1_000,
        }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timings.idleRowsTimeoutMs); }),
      ]);
      const sum = summarizeRows(res?.rows, { since: core.hostStartedAt });
      const kind = sum.turnState === 'failed' ? 'error'
        : sum.turnState === 'completedInterrupted' ? 'interrupted' : 'stop';
      const bgTasks = sum.backgroundTasks.slice(0, 5).map((t) => clip(t.name, 60)).filter(Boolean);
      const summary = sum.lastText?.text ? clip(sum.lastText.text, 160) : undefined;
      const error = kind === 'error' ? (sum.turnError || 'turn-failed') : undefined;
      return {
        kind,
        background: sum.background,
        ...(sum.backgroundUnsure > 0 ? { backgroundUnsure: sum.backgroundUnsure } : {}),
        ...(bgTasks.length ? { backgroundTasks: bgTasks } : {}),
        ...(error ? { error } : {}),
        ...(summary ? { summary } : {}),
      };
    } catch {
      logWarn('idle-rows-unavailable');
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  function reportEvent(type, sessionId, data) {
    if (!Object.values(EVENT_TYPES).includes(type)) return;
    if (!core.connected || !core.cfg) {
      logWarn('event-dropped-offline');
      return;
    }
    const event = { type, session: toHostSessionRef(sessionId), at: Date.now() };
    if (data) event.data = data;
    postJson(
      core.cfg,
      '/bridge/event',
      { bridgeId: BRIDGE_ID, events: [event] },
      timings.helloTimeoutMs,
      core.aborts,
    ).catch((err) => logWarn(`event-send-failed code=${err?.code ?? CODE.INTERNAL}`));
  }

  // ---- 0.4.0 交互订阅：审批 / 提问逐条上报 ----------------------------------
  function disposeInteractions(sessionId) {
    const entry = core.interactionSubs.get(sessionId);
    if (!entry) return;
    core.interactionSubs.delete(sessionId);
    try {
      entry.sub?.dispose?.();
    } catch {
      /* 忽略 */
    }
  }

  function onInteractions(sessionId, entry, ev) {
    if (core.interactionSubs.get(sessionId) !== entry) return;
    const list = (Array.isArray(ev?.interactions) ? ev.interactions : []).filter((i) => INTERACTION_KIND[i?.kind]);
    const first = !entry.live;
    entry.live = true;
    entry.latest = ev;
    entry.usedAt = Date.now();
    const current = new Set();
    for (const i of list) {
      const id = typeof i.interactionId === 'string' ? i.interactionId : null;
      if (!id) continue;
      current.add(id);
      if (entry.ids.has(id)) continue;
      // 订阅刚建好、列表那边已经为这次等处理报过：第一份快照里的不再重报。
      if (first && entry.listReported) continue;
      logInfo(`event ${EVENT_TYPES.SESSION_NEEDS_ATTENTION} interaction`);
      const view = interactionView(i);
      const detail = view.summary || view.prompt ? clip(view.summary || view.prompt, 160) : undefined;
      const options = Array.isArray(view.options)
        ? view.options.map((o) => clip(o.label, 40)).filter(Boolean).slice(0, 5)
        : [];
      reportEvent(EVENT_TYPES.SESSION_NEEDS_ATTENTION, sessionId, {
        kind: INTERACTION_KIND[i.kind],
        interactionId: id.slice(0, 200),
        ...(view.toolName ? { tool: clip(view.toolName, 80) } : {}),
        ...(detail ? { detail } : {}),
        ...(options.length ? { options } : {}),
      });
    }
    entry.ids = current;
  }

  /** 给在跑 / 等处理的会话挂交互订阅（最多 8 个，最久没动的先退订）；订阅不了的记下不再试。 */
  function ensureInteractions(sessionId) {
    if (typeof ctx.sessions?.onDidChangeInteractions !== 'function') return null;
    if (core.noInteractions.has(sessionId)) return null;
    const existing = core.interactionSubs.get(sessionId);
    if (existing) {
      existing.usedAt = Date.now();
      return existing;
    }
    while (core.interactionSubs.size >= MAX_INTERACTION_SUBS) {
      let oldest = null;
      for (const [id, e] of core.interactionSubs) if (!oldest || e.usedAt < oldest[1].usedAt) oldest = [id, e];
      disposeInteractions(oldest[0]);
    }
    const entry = { sub: null, ids: new Set(), latest: null, live: false, listReported: false, usedAt: Date.now() };
    core.interactionSubs.set(sessionId, entry);
    try {
      entry.sub = ctx.sessions.onDidChangeInteractions(
        { sessionId },
        (ev) => {
          try {
            onInteractions(sessionId, entry, ev);
          } catch {
            logWarn('interactions-event-handling-failed');
          }
        },
        (err) => {
          // 不在插件项目里（forbidden / not-declared…）或会话没了：退订，之后照旧按列表状态报。
          if (core.interactionSubs.get(sessionId) === entry) core.interactionSubs.delete(sessionId);
          const code = typeof err?.code === 'string' && HOST_SESSION_ERROR_CODES.has(err.code) ? err.code : CODE.INTERNAL;
          if (code !== 'timeout' && code !== 'unavailable' && code !== 'busy') core.noInteractions.add(sessionId);
          logWarn(`interactions-subscription-ended code=${code}`);
        },
      );
    } catch {
      core.interactionSubs.delete(sessionId);
      core.noInteractions.add(sessionId);
      logWarn('interactions-subscribe-failed');
      return null;
    }
    return entry;
  }

  /** 交互订阅还活着就由它报，列表的 needs_attention 不再重复报。 */
  function interactionsLive(sessionId) {
    return core.interactionSubs.get(sessionId)?.live === true;
  }

  function pendingInteractionsOf(sessionId) {
    const entry = core.interactionSubs.get(sessionId);
    if (!entry?.live) return null;
    const list = Array.isArray(entry.latest?.interactions) ? entry.latest.interactions : [];
    return list.filter((i) => INTERACTION_KIND[i?.kind]).length;
  }

  /** read --interactions：有活着的订阅用它的最新快照；没有就临时订阅等第一份。 */
  async function interactionsOf(sessionId) {
    if (typeof ctx.sessions?.onDidChangeInteractions !== 'function') throw controlled('unsupported');
    const live = core.interactionSubs.get(sessionId);
    if (live?.live) {
      live.usedAt = Date.now();
      return live.latest;
    }
    return new Promise((resolve, reject) => {
      let sub = null;
      let done = false;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          sub?.dispose?.();
        } catch {
          /* 忽略 */
        }
        fn(arg);
      };
      const timer = setTimeout(() => finish(reject, controlled('timeout')), timings.interactionsTimeoutMs);
      try {
        sub = ctx.sessions.onDidChangeInteractions(
          { sessionId },
          (ev) => finish(resolve, ev),
          (err) => finish(reject, asSessionError(err?.code)),
        );
        if (done) sub?.dispose?.();
      } catch (err) {
        finish(reject, asSessionError(err?.code));
      }
    });
  }

  // ---- 0.4.0 用户输入与原生会话间消息 ----------------------------------------
  const scanning = new Set();
  async function scanInputs(sessionId) {
    if (typeof ctx.sessions?.readRows !== 'function' || scanning.has(sessionId)) return;
    scanning.add(sessionId);
    let timer;
    try {
      const res = await Promise.race([
        ctx.sessions.readRows({ sessionId, limit: 50 }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timings.inputRowsTimeoutMs); }),
      ]);
      const after = core.inputSeen.get(sessionId);
      const r = classifyInputRows(res?.rows, { after: after ?? null, since: core.startedAt });
      if (r.maxRowId !== null) core.inputSeen.set(sessionId, r.maxRowId);
      for (const from of r.peers) {
        reportEvent(EVENT_TYPES.PEER_MESSAGE, sessionId, { from: toHostSessionRef(from) });
      }
      if (r.user) {
        let focused = false;
        try {
          const visible = typeof ctx.workbench?.visibleSessions === 'function' ? await ctx.workbench.visibleSessions() : [];
          focused = Array.isArray(visible) && visible.some((v) => v?.sessionId === sessionId && v.focused === true);
        } catch {
          focused = false;
        }
        reportEvent(EVENT_TYPES.USER_INPUT, sessionId, {
          ...(r.user.inputOrigin ? { inputOrigin: r.user.inputOrigin } : {}),
          ...(focused ? { focused: true } : {}),
        });
      }
    } catch {
      logWarn('input-rows-unavailable');
    } finally {
      clearTimeout(timer);
      scanning.delete(sessionId);
    }
  }

  function handleListEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.kind === 'snapshot') {
      core.baseline = new Map();
      const rows = Array.isArray(ev.sessions) ? ev.sessions : [];
      for (const row of rows) {
        const id = rowSessionId(row);
        if (!id) continue;
        const status = typeof row.status === 'string' ? row.status : 'unknown';
        core.baseline.set(id, status);
        if (status === 'running' || status === 'needs_attention') ensureInteractions(id);
      }
      return; // 首个 snapshot 仅建基线，不报事件
    }
    if (ev.kind === 'delta') {
      const upserted = Array.isArray(ev.upserted) ? ev.upserted : [];
      for (const row of upserted) {
        const id = rowSessionId(row);
        if (!id) continue;
        const prev = core.baseline.get(id);
        const next = typeof row.status === 'string' ? row.status : 'unknown';
        core.baseline.set(id, next);
        if (prev !== next && (next === 'running' || next === 'needs_attention')) {
          const entry = ensureInteractions(id);
          // 新一轮开始：看看是谁让它动起来的（用户亲手输入 / 别的会话发来）。
          if (next === 'running') void scanInputs(id);
          if (next === 'needs_attention' && entry && !entry.live) entry.listReported = true;
        }
        if (prev !== next && next === 'idle' && prev !== undefined) void scanInputs(id);
        const type = transitionEvent(prev, next);
        if (type === EVENT_TYPES.SESSION_NEEDS_ATTENTION && interactionsLive(id)) {
          continue; // 交互订阅逐条报，列表这边不重复
        }
        if (type) {
          logInfo(`event ${type}`);
          if (type === EVENT_TYPES.SESSION_IDLE && typeof ctx.sessions?.readRows === 'function') {
            void idleData(id).then((data) => reportEvent(type, id, data));
          } else {
            reportEvent(type, id);
          }
        }
      }
      const removed = Array.isArray(ev.removed) ? ev.removed : [];
      for (const ref of removed) {
        const id =
          ref && typeof ref === 'object' && typeof ref.sessionId === 'string'
            ? ref.sessionId
            : typeof ref === 'string' && ref
              ? toSessionId(ref)
              : null;
        if (id) {
          core.baseline.delete(id); // removed 清基线
          core.inputSeen.delete(id);
          core.noInteractions.delete(id);
          disposeInteractions(id);
        }
      }
    }
  }

  function attachSubscription() {
    let sub = null;
    try {
      sub = ctx.sessions.onDidChangeList(
        (ev) => {
          core.listSeen = true;
          core.listQuietMs = 0;
          try {
            handleListEvent(ev);
          } catch {
            logWarn('list-event-handling-failed');
          }
        },
        (err) => {
          // 订阅断了（多半是授权还没给或被撤）：清掉，心跳定时器会重订。错误对象不入日志（可能含宿主文本）。
          if (core.subscription === sub) core.subscription = null;
          if (err?.code === 'not-granted' || err?.code === 'not-declared') core.grantLost = true;
          logWarn('list-subscription-ended');
        },
      );
      core.subscription = sub;
      core.listSubscribedAt = Date.now();
      core.listSeen = false;
    } catch (err) {
      core.subscription = null;
      if (err?.code === 'not-granted' || err?.code === 'not-declared') core.grantLost = true;
      logWarn('list-subscribe-failed');
    }
  }

  /** 重订会话列表；交互订阅也清掉重来（之前因为没授权订不上的会话再给一次机会）。 */
  function resubscribe(reason) {
    if (core.stopped) return;
    if (core.subscription) {
      try {
        core.subscription.dispose();
      } catch {
        /* 忽略 */
      }
      core.subscription = null;
    }
    for (const id of [...core.interactionSubs.keys()]) disposeInteractions(id);
    core.noInteractions.clear();
    logInfo(`list-resubscribe reason=${reason}`);
    attachSubscription();
  }

  // ---- 生命周期 -------------------------------------------------------------
  function start() {
    if (core.started || core.stopped) return; // 不重复启动轮询循环
    core.started = true;
    attachSubscription();
    core.heartbeat = setInterval(() => {
      if (!core.stopped && !core.subscription) attachSubscription(); // 订阅断了就重订
      else if (!core.stopped && !core.listSeen) {
        const quiet = core.listQuietMs || timings.listQuietMs;
        if (Date.now() - core.listSubscribedAt >= quiet) {
          core.listQuietMs = Math.min(quiet * 2, 600_000);
          resubscribe('no-snapshot');
        }
      }
      if (core.stopped || !core.connected || !core.cfg) return;
      if (core.inFlight <= 0) return; // 空闲时 pull 本身即心跳
      helloOnce(core.cfg)
        .then(() => logInfo('hub-heartbeat'))
        .catch((err) => {
          core.connected = false;
          logWarn(`heartbeat-failed code=${err?.code ?? CODE.INTERNAL}`);
        });
    }, timings.heartbeatMs);
    if (typeof core.heartbeat.unref === 'function') core.heartbeat.unref();
    core.loopPromise = runLoop();
  }

  async function stop() {
    if (!core.started || core.stopped) return;
    core.stopped = true;
    if (core.subscription) {
      try {
        core.subscription.dispose();
      } catch {
        /* 忽略 */
      }
      core.subscription = null;
    }
    for (const id of [...core.interactionSubs.keys()]) disposeInteractions(id);
    if (core.heartbeat) {
      clearInterval(core.heartbeat);
      core.heartbeat = null;
    }
    abortAll(CODE.REQUEST_ABORTED);
    core.connected = false;
    core.cfg = null;
    if (core.loopPromise) {
      // 轮询循环此刻会退出；但在途执行（如 60s waitSessions）跨 RPC 不可取消，
      // 只等待有限宽限，超时后由其在后台收尾（结果仍会回报 hub）。
      await Promise.race([
        core.loopPromise.catch(() => {}),
        interruptibleSleep(timings.stopGraceMs),
      ]);
      for (const wake of [...core.sleepers]) wake(); // 清掉宽限计时器
    }
    logInfo('bridge-deactivated');
  }

  return {
    start,
    stop,
    // 测试观察面：不含任何敏感值。
    state() {
      return {
        started: core.started,
        stopped: core.stopped,
        connected: core.connected,
        inFlight: core.inFlight,
        loopSettled: core.loopSettled,
        baselineSize: core.baseline.size,
        interactionSubs: core.interactionSubs.size,
      };
    },
  };
}

// ---- 插件入口：activate 不等待 hub（注册后台循环与订阅即返回） --------------

let activeBridge = null;

export async function activate(ctx) {
  if (activeBridge) return;
  const bridge = createBridge(ctx);
  activeBridge = bridge;
  bridge.start(); // 同步启动后台循环；activate 立即返回，不阻塞等待 hub
}

export async function deactivate() {
  const bridge = activeBridge;
  activeBridge = null;
  if (bridge) await bridge.stop(); // 停轮询/定时器并释放订阅
}
