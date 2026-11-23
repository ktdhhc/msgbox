// msgbox-bridge v0.3.11 — 正式桥：主动连接本机 msgbox hub 并执行会话调度任务。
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
const PLUGIN_VERSION = '0.3.11';
const ROLE = 'builder'; // 本宿主在 msgbox 里的角色：施工方
const SESSION_NOT_FOUND = 'proto.sessionNotFound'; // 宿主冷会话拒收码（0.3.5 实测）
// hosts 输出报告的是「清单声明的能力」，不是已授权状态：
// fullAccess 声明后仍需用户在 ZCode 重新授权，yolo 才真正可用。
const CAPABILITIES = ['sessions.read', 'sessions.write', 'sessions.fullAccess'];

// 事件类型：与 hub src/protocol.js 的 EVENTS 常量保持一致（hub 只接受表内类型）。
const EVENT_TYPES = Object.freeze({
  SESSION_IDLE: 'session.idle',
  SESSION_NEEDS_ATTENTION: 'session.needs_attention',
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
  stopGraceMs: 1_000, // deactivate 等待在途执行收尾的最长时间（waitSessions 跨 RPC 不可取消）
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
      if (r.output && typeof r.output === 'object' && typeof r.output.kind === 'string') {
        o.outputKind = r.output.kind;
        if (typeof r.output.taskStatus === 'string') o.taskStatus = r.output.taskStatus;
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
  // 后台结果回流（2026-11-19 实测）：结果回来时会话开新一轮，turnHeader 的
  // origin 为 backgroundResult，originMeta 带 backgroundSource 与 workId。
  const returns = list.filter((r) => r.originMeta && typeof r.originMeta === 'object'
    && (r.origin === 'backgroundResult' || r.origin === 'mailbox'));
  const returnedIds = new Set(returns.map((r) => r.originMeta.workId).filter((w) => typeof w === 'string'));
  const FINISHED_BAD = new Set(['error', 'cancelled', 'failed']);
  // 后台命令的 Bash 行一启动就是 success，且不带 backgrounded/workId，只能看入参。
  const launchedInBackground = (r) => r.kind === 'toolCall' && !FINISHED_BAD.has(r.status)
    && !AGENT_LAUNCH_TOOLS.has(r.toolName) && (
    r.backgrounded === true
    || (r.input && typeof r.input === 'object' && r.input.run_in_background === true)
    || (typeof r.inputText === 'string' && /"run_in_background"\s*:\s*true/.test(r.inputText)));
  // 没有 workId 的启动按「回来的 bash 结果里对不上已知 workId 的条数」逐个抵消。
  const knownIds = new Set(list.map((r) => r.workId).filter((w) => typeof w === 'string'));
  let unmatchedBashReturns = returns.filter((r) => r.originMeta.backgroundSource === 'bash'
    && !(typeof r.originMeta.workId === 'string' && knownIds.has(r.originMeta.workId))).length;
  const inFlight = (r) => {
    if (r.status === 'running') return true;
    if (r.kind === 'subagent') return false;
    if (typeof r.workId === 'string') return !returnedIds.has(r.workId);
    if (unmatchedBashReturns > 0) { unmatchedBashReturns -= 1; return false; }
    const started = Number(r.startedAt ?? r.createdAt);
    if (Number.isFinite(started) && now - started > maxBashAgeMs) return false;
    return true;
  };
  const background = [];
  const running = [];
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
      if (bg ? (!startedBeforeHost(r) && inFlight(r)) : r.status === 'running') {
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
    backgroundTasks: background.slice(0, 10),
    running: running.slice(0, 10),
    lastText,
    lastActivityAt,
    toolCallsSinceText: after.length,
    recentTools: after.slice(-5).map(nameOf),
  };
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
    started: false,
    stopped: false,
    connected: false,
    loopSettled: false,
    loopPromise: null,
    heartbeat: null,
    subscription: null,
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
    try {
      return await ctx.sessions[method](input);
    } catch (err) {
      throw asSessionError(err?.code);
    }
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
    return callSession('listSessions', out);
  }

  async function runRead(input) {
    const out = {
      sessionId: toSessionId(reqString(input.session)),
      view: input.view,
    };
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
        ...(input.debug === true ? { rowShapes: rowShapes(res.rows) } : {}),
      };
    }
    if (out.view !== 'summary' && out.view !== 'messages') {
      throw controlled(CODE.INVALID_INPUT);
    }
    const limit = optLimit(input.limit);
    if (limit !== undefined) out.limit = limit;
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
        host: HOST_NAME, bridgeId: BRIDGE_ID, version: PLUGIN_VERSION, capabilities: CAPABILITIES, role: ROLE,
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

  /** 停下时还在跑几个后台任务；读不到返回 undefined（hub 按真停下处理）。 */
  async function idleData(sessionId) {
    let timer;
    try {
      const res = await Promise.race([
        readRowsDeep((q) => ctx.sessions.readRows(q), sessionId, {
          deadline: Date.now() + timings.idleRowsTimeoutMs - 1_000,
        }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timings.idleRowsTimeoutMs); }),
      ]);
      return { kind: 'stop', background: summarizeRows(res?.rows, { since: core.hostStartedAt }).background };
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

  function handleListEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.kind === 'snapshot') {
      core.baseline = new Map();
      const rows = Array.isArray(ev.sessions) ? ev.sessions : [];
      for (const row of rows) {
        const id = rowSessionId(row);
        if (id) core.baseline.set(id, typeof row.status === 'string' ? row.status : 'unknown');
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
        const type = transitionEvent(prev, next);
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
        if (id) core.baseline.delete(id); // removed 清基线
      }
    }
  }

  function attachSubscription() {
    try {
      core.subscription = ctx.sessions.onDidChangeList(
        (ev) => {
          try {
            handleListEvent(ev);
          } catch {
            logWarn('list-event-handling-failed');
          }
        },
        () => logWarn('list-subscription-ended'), // 错误对象不入日志（可能含宿主文本）
      );
    } catch {
      logWarn('list-subscribe-failed');
    }
  }

  // ---- 生命周期 -------------------------------------------------------------
  function start() {
    if (core.started || core.stopped) return; // 不重复启动轮询循环
    core.started = true;
    attachSubscription();
    core.heartbeat = setInterval(() => {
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
