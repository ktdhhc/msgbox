// protocol.js — 统一消息格式、校验、常量与受控错误码（票01 关键设计决定 3/6/7）。
//
// 约定：
//  - 所有对外错误码为小写 kebab-case，日志与错误响应只使用这里的常量，
//    绝不回显宿主自由文本 reason、异常 message、令牌或会话正文。
//  - 时间/重试等默认值集中于此，hub 工厂可注入覆盖以便短时测试。

import { randomUUID } from 'node:crypto';

// ---- 受控错误码 -----------------------------------------------------------
export const ERRORS = Object.freeze({
  UNAUTHORIZED: 'unauthorized',
  BAD_HOST: 'bad-host',
  BAD_JSON: 'bad-json',
  BODY_TOO_LARGE: 'body-too-large',
  INVALID_INPUT: 'invalid-input',
  UNKNOWN_ACTION: 'unknown-action',
  TASK_NOT_FOUND: 'task-not-found',
  BRIDGE_NOT_FOUND: 'bridge-not-found',
  TASK_EXPIRED: 'task-expired',
  INTERNAL: 'internal',
  // 0.4.0：对方宿主没声明这个动作，hub 当场拒绝，不再排队后失败。
  UNSUPPORTED_BY_HOST: 'unsupported-by-host',
  NOTICE_NOT_FOUND: 'notice-not-found',
  NOT_HELD: 'not-held',
  // 0.4.2 管理页「接入」：这台电脑不能由 hub 代写环境变量 / 写入失败 / 测试推送太频繁。
  UNSUPPORTED: 'unsupported',
  WRITE_FAILED: 'write-failed',
  RATE_LIMITED: 'rate-limited',
});

// 错误码 → HTTP 状态码。桥端点返回 JSON 体 { ok:false, error:<code> }；
// 客户端 /api/* 与 CLI 返回 { ok:false, error:{ code, message } }（票02 契约）。
export const ERROR_STATUS = Object.freeze({
  [ERRORS.UNAUTHORIZED]: 401,
  [ERRORS.BAD_HOST]: 403,
  [ERRORS.BAD_JSON]: 400,
  [ERRORS.BODY_TOO_LARGE]: 413,
  [ERRORS.INVALID_INPUT]: 400,
  [ERRORS.UNKNOWN_ACTION]: 400,
  [ERRORS.TASK_NOT_FOUND]: 404,
  [ERRORS.BRIDGE_NOT_FOUND]: 404,
  [ERRORS.TASK_EXPIRED]: 410,
  [ERRORS.INTERNAL]: 500,
  [ERRORS.UNSUPPORTED_BY_HOST]: 400,
  [ERRORS.NOTICE_NOT_FOUND]: 404,
  [ERRORS.NOT_HELD]: 409,
  [ERRORS.UNSUPPORTED]: 400,
  [ERRORS.WRITE_FAILED]: 500,
  [ERRORS.RATE_LIMITED]: 429,
});

// 票02 追加的错误码（同一受控表，仍为小写 kebab-case）。
export const CLIENT_ERRORS = Object.freeze({
  HUB_UNREACHABLE: 'hub-unreachable',
  WAIT_TIMEOUT: 'wait-timeout',
  PROMPT_FILE_UNREADABLE: 'prompt-file-unreadable',
  UNKNOWN_COMMAND: 'unknown-command',
  // 票04：--mode 与显式 --project 互斥；CLI 在提交写任务前拒绝。
  MODE_REQUIRES_PLUGIN_PROJECT: 'mode-requires-plugin-project',
});

export const ALL_ERRORS = Object.freeze({ ...ERRORS, ...CLIENT_ERRORS });

// 受控错误文案（票02 契约：message 受控、不回显秘密或正文）。
export const ERROR_MESSAGES = Object.freeze({
  [ERRORS.UNAUTHORIZED]: 'missing or invalid bearer token',
  [ERRORS.BAD_HOST]: 'Host header is not allowed',
  [ERRORS.BAD_JSON]: 'request body is not valid JSON',
  [ERRORS.BODY_TOO_LARGE]: 'request body exceeds size limit',
  [ERRORS.INVALID_INPUT]: 'invalid request parameters',
  [ERRORS.UNKNOWN_ACTION]: 'unknown action',
  [ERRORS.TASK_NOT_FOUND]: 'task not found',
  [ERRORS.BRIDGE_NOT_FOUND]: 'no bridge registered for this host',
  [ERRORS.TASK_EXPIRED]: 'task expired',
  [ERRORS.INTERNAL]: 'internal error',
  [ERRORS.UNSUPPORTED_BY_HOST]: 'the target host does not support this action (see msgbox hosts)',
  [ERRORS.NOTICE_NOT_FOUND]: 'no such message for the user',
  [ERRORS.NOT_HELD]: 'this message is not held',
  [ERRORS.UNSUPPORTED]: 'not supported on this computer',
  [ERRORS.WRITE_FAILED]: 'could not save the setting',
  [ERRORS.RATE_LIMITED]: 'too many requests, try again in a minute',
  [CLIENT_ERRORS.HUB_UNREACHABLE]: 'hub is not reachable (is msgbox serve running?)',
  [CLIENT_ERRORS.WAIT_TIMEOUT]: 'wait timed out before a terminal status',
  [CLIENT_ERRORS.PROMPT_FILE_UNREADABLE]: 'prompt file could not be read',
  [CLIENT_ERRORS.UNKNOWN_COMMAND]: 'unknown command',
  [CLIENT_ERRORS.MODE_REQUIRES_PLUGIN_PROJECT]:
    'cannot verify an explicit project is the plugin project; omit --project to use the plugin project',
});

export function statusForError(code) {
  return ERROR_STATUS[code] ?? ERROR_STATUS[ERRORS.INTERNAL];
}

/** 受控错误码形状：小写 kebab-case（与桥侧 CONTROLLED_CODE_RE 一致）。
 *  仅用于校验桥上报的 error.code 形状，不信任其自由文本。 */
const CONTROLLED_CODE_RE = /^[a-z][a-z0-9-]{0,63}$/;
export function isControlledCode(value) {
  return typeof value === 'string' && CONTROLLED_CODE_RE.test(value);
}

/** 客户端契约错误体：{ ok:false, error:{ code, message } }，message 受控。
 *  code 直接用受控错误码字符串（kebab-case 值）；未知码归 internal。 */
export function clientErrorBody(code) {
  const known = typeof code === 'string' && typeof ERROR_MESSAGES[code] === 'string';
  const c = known ? code : ERRORS.INTERNAL;
  return { ok: false, error: { code: c, message: ERROR_MESSAGES[c] } };
}

// ---- 任务状态 -------------------------------------------------------------
export const STATUS = Object.freeze({
  QUEUED: 'queued',
  CLAIMED: 'claimed',
  DONE: 'done',
  FAILED: 'failed',
  EXPIRED: 'expired',
  // 0.4.0 防死循环：扣下不送，等用户 release / drop。不是终态，也不会被派发或过期。
  HELD: 'held',
});

export const TERMINAL_STATUSES = Object.freeze([
  STATUS.DONE,
  STATUS.FAILED,
  STATUS.EXPIRED,
]);
const TERMINAL_SET = new Set(TERMINAL_STATUSES);

export function isTerminalStatus(status) {
  return TERMINAL_SET.has(status);
}

// ---- 动作 -----------------------------------------------------------------
export const ACTIONS = Object.freeze({
  LIST: 'list',
  PROJECTS: 'projects',
  MODELS: 'models',
  MODE: 'mode',
  RENAME: 'rename',
  READ: 'read',
  CREATE: 'create',
  SEND: 'send',
  WAIT: 'wait',
  // 0.4.0（ZCode 4.0 官方接口）
  INTERRUPT: 'interrupt',
  OPEN: 'open',
  ANSWER: 'answer',
  ARCHIVE: 'archive',
  PIN: 'pin',
  TOAST: 'toast',
});

/** 会话级动作（带 input.session）。 */
export const SESSION_ACTIONS = Object.freeze(new Set([
  'send', 'read', 'mode', 'rename', 'interrupt', 'open', 'answer', 'archive', 'pin',
]));
const ACTION_SET = new Set(Object.values(ACTIONS));

export function isValidAction(action) {
  return typeof action === 'string' && ACTION_SET.has(action);
}

// ---- 权限模式（票04；与上游 appClientSessionModeSchema 一致）------------------
// plan 是宿主单独开关、插件接口不开放；edit 是旧草稿回显值，也不开放。
export const MODES = Object.freeze(['build', 'guarded', 'yolo']);
const MODE_SET = new Set(MODES);

export function isValidMode(value) {
  return typeof value === 'string' && MODE_SET.has(value);
}

// ---- 会话改名 ---------------------------------------------------------------
// 标题：去首尾空白后 1–200 字（宿主上限 1024，这里收紧），不含控制字符和换行。
export const TITLE_MAX = 200;
export function isValidTitle(value) {
  if (typeof value !== 'string') return false;
  const t = value.trim();
  return t.length > 0 && [...t].length <= TITLE_MAX && !/[\u0000-\u001f\u007f]/.test(t);
}

// ---- 事件类型 -------------------------------------------------------------
export const EVENTS = Object.freeze({
  SESSION_IDLE: 'session.idle',
  SESSION_NEEDS_ATTENTION: 'session.needs_attention',
  AGENT_ASK: 'agent.ask',
  AGENT_NOTIFY: 'agent.notify',
  BRIDGE_ONLINE: 'bridge.online',
  BRIDGE_OFFLINE: 'bridge.offline',
  // hub 自己产生（桥不能上报）：某个宿主没有在线的派活桥，任务排队送不出去。
  HOST_STUCK: 'host.stuck',
  // 0.4.0：用户亲手在某个会话里输入了（只记会话和时间，不记内容）；桥上报。
  USER_INPUT: 'user.input',
  // 0.4.0：宿主原生的会话间消息（ZCode SendToSession），hub 拦不住，只记下来算进来回次数；桥上报。
  PEER_MESSAGE: 'peer.message',
  // 0.4.0：hub 自己记：给用户的回报 / 提问，消息被扣下。
  USER_REPORT: 'user.report',
  USER_ASK: 'user.ask',
  CHAIN_HELD: 'chain.held',
});
// 只能由 hub 自己记录的事件类型；桥上报这些类型一律跳过。
export const HUB_ONLY_EVENTS = Object.freeze(new Set([
  EVENTS.HOST_STUCK, EVENTS.USER_REPORT, EVENTS.USER_ASK, EVENTS.CHAIN_HELD,
]));
const EVENT_TYPE_SET = new Set(Object.values(EVENTS));

/** 事件 type 只允许上表常量；未知类型一律跳过，绝不原样记录。 */
export function isValidEventType(type) {
  return typeof type === 'string' && EVENT_TYPE_SET.has(type);
}

// ---- 叫醒类型 ----------------------------------------------------------------
// session.idle / needs_attention 只按订阅叫醒（见 webhook.js）；
// agent.ask、agent.notify 一律叫醒；bridge.* 不叫醒。
export const WAKE_TYPES = Object.freeze({
  SESSION_IDLE: EVENTS.SESSION_IDLE,
  SESSION_NEEDS_ATTENTION: EVENTS.SESSION_NEEDS_ATTENTION,
  AGENT_ASK: EVENTS.AGENT_ASK,
  AGENT_NOTIFY: EVENTS.AGENT_NOTIFY,
  HOST_STUCK: EVENTS.HOST_STUCK,
  USER_REPORT: EVENTS.USER_REPORT,
  USER_ASK: EVENTS.USER_ASK,
  CHAIN_HELD: EVENTS.CHAIN_HELD,
});
const WAKE_TYPE_SET = new Set(Object.values(WAKE_TYPES));

export function isWakeType(type) {
  return WAKE_TYPE_SET.has(type);
}

// webhook 正文 summary/suggestedAction 只用受控常量＋受控引用，绝不携带正文。
export const WAKE_SUMMARY = Object.freeze({
  [EVENTS.SESSION_IDLE]: 'session is idle',
  [EVENTS.SESSION_NEEDS_ATTENTION]: 'session needs attention',
  [EVENTS.AGENT_ASK]: 'host agent asks a question',
  [EVENTS.AGENT_NOTIFY]: 'host agent reports a notification',
  [EVENTS.HOST_STUCK]: 'host is offline; queued tasks are not being delivered',
  [EVENTS.USER_REPORT]: 'a report for the user',
  [EVENTS.USER_ASK]: 'a question for the user',
  [EVENTS.CHAIN_HELD]: 'a message was held to stop a loop; the user should release or drop it',
});
// 摘要可以带调用方文本的叫醒类型（去控制字符、截 200 码点）。
export const FREE_TEXT_WAKE_TYPES = Object.freeze(new Set([
  EVENTS.AGENT_NOTIFY, EVENTS.USER_REPORT, EVENTS.USER_ASK, EVENTS.CHAIN_HELD,
]));

/** host.stuck 的叫醒摘要：宿主名和条数都是受控值。 */
export function hostStuckSummary(host, queued) {
  const name = { claude: 'Claude Code duty session', zcode: 'ZCode bridge' }[host] ?? `host ${host}`;
  return `${name} is offline; ${queued} queued task(s) are waiting and not being delivered`;
}

// needs_attention 的细分（桥在 data.kind 里报；ZCode 非插件项目分不清时不报，用默认短语）。
export const ATTENTION_SUMMARY = Object.freeze({
  approval: 'session is waiting for approval',
  question: 'session is asking the user a question',
});
// session.idle 的细分：stop（正常停下，默认）/ error（出错中断）/ interrupted（被打断或取消）/
// restart（宿主重启）/ recheck（暂停复查纠偏）。
export const IDLE_KINDS = Object.freeze(['stop', 'error', 'interrupted', 'restart', 'recheck']);
export function idleKindOf(data) {
  const k = data && typeof data === 'object' ? data.kind : null;
  return typeof k === 'string' && IDLE_KINDS.includes(k) ? k : null;
}

/** 净化短文本：去 Unicode Cc 控制字符（换行/制表折叠为空格）、去首尾空白、按码点截断。 */
export function sanitizeShortText(text, maxCodepoints = 160) {
  if (typeof text !== 'string') return null;
  const cleaned = Array.from(text)
    .map((ch) => (ch === '\n' || ch === '\r' || ch === '\t' ? ' ' : ch))
    .filter((ch) => !/\p{Cc}/u.test(ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const cps = Array.from(cleaned);
  if (cps.length <= maxCodepoints) return cleaned;
  return `${cps.slice(0, Math.max(1, maxCodepoints - 1)).join('')}…`;
}

function sanitizeStringList(list, maxItems = 5, maxLen = 60) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    const s = sanitizeShortText(typeof item === 'string' ? item : item?.name ?? item?.label, maxLen);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : null;
}

/** 清洗桥报来的 session.idle / session.needs_attention 扩展上下文（只留受控短字段，防过长或控制字符）。 */
export function sanitizeEventContext(type, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (type === EVENTS.SESSION_IDLE) {
    const out = {};
    const kind = idleKindOf(data);
    if (kind) out.kind = kind;
    const bg = backgroundOf(data);
    if (bg !== null) out.background = bg;
    if (Number.isInteger(data.backgroundUnsure) && data.backgroundUnsure > 0 && data.backgroundUnsure <= 1000) {
      out.backgroundUnsure = data.backgroundUnsure;
    }
    const bgTasks = sanitizeStringList(data.backgroundTasks, 5, 60);
    if (bgTasks) out.backgroundTasks = bgTasks;
    const err = sanitizeShortText(data.error, 160);
    if (err) out.error = err;
    const summary = sanitizeShortText(data.summary, 160);
    if (summary) out.summary = summary;
    return Object.keys(out).length > 0 ? out : null;
  }
  if (type === EVENTS.SESSION_NEEDS_ATTENTION) {
    const out = {};
    const kind = attentionKindOf(data);
    if (kind) out.kind = kind;
    if (typeof data.interactionId === 'string' && data.interactionId.trim()) {
      const iid = sanitizeShortText(data.interactionId, 200);
      if (iid) out.interactionId = iid;
    }
    const tool = sanitizeShortText(data.tool ?? data.toolName, 80);
    if (tool) out.tool = tool;
    const detail = sanitizeShortText(data.detail ?? data.reason ?? data.prompt ?? data.summary, 160);
    if (detail) out.detail = detail;
    const options = sanitizeStringList(data.options, 5, 40);
    if (options) out.options = options;
    return Object.keys(out).length > 0 ? out : null;
  }
  return data;
}

// 暂停：桥在 session.idle 的 data.background 里报「停下时仍在跑的后台任务数」。
// >0 表示主 agent 只是停下等后台回流，不算做完；缺省或 0 按真停下处理。
export function backgroundOf(data) {
  const n = data && typeof data === 'object' ? data.background : undefined;
  return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : null;
}
// 暂停超过兜底时长仍没继续时的叫醒摘要。
export const PAUSED_STALE_SUMMARY = 'session paused for background tasks and has not resumed';
// 宿主重启（ZCode 主进程换了）：暂停中的会话后台任务已被杀掉，按停下处理时的叫醒摘要。
export const HOST_RESTART_SUMMARY = 'host restarted; background tasks of this paused session were stopped';
// 出错中断或被打断时的受控摘要。
export const IDLE_ERROR_SUMMARY = 'session stopped due to an error';
export const IDLE_INTERRUPTED_SUMMARY = 'session was interrupted or cancelled';

export function attentionKindOf(data) {
  const k = data && typeof data === 'object' ? data.kind : null;
  return typeof k === 'string' && Object.hasOwn(ATTENTION_SUMMARY, k) ? k : null;
}

// 订阅事件类别：done＝一轮做完（session.idle），attention＝等审批或提问（needs_attention）。
export const WATCH_KINDS = Object.freeze(['done', 'attention']);
/** 解析 "done,attention" 或数组；空、重复以外的未知项返回 null。 */
export function parseWatchKinds(value) {
  const parts = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(',').map((s) => s.trim()) : null;
  if (!parts || parts.length === 0) return null;
  const out = [];
  for (const p of parts) {
    if (!WATCH_KINDS.includes(p)) return null;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 票06：notify 短摘要口径——先去除 Unicode Cc 类控制字符，再按码点迭代截取
 * 前 200 个码点。用 Array.from 按码点切分，代理对（补充平面字符）不会被切开。
 * 只用于 agent.notify 的调用方文本；其他事件不使用。
 */
export const NOTIFY_SUMMARY_MAX_CODEPOINTS = 200;
export function sanitizeNotifySummary(text) {
  if (typeof text !== 'string') return null;
  const noCc = Array.from(text).filter((ch) => !/\p{Cc}/u.test(ch)).join('');
  const cps = Array.from(noCc);
  if (cps.length <= NOTIFY_SUMMARY_MAX_CODEPOINTS) return noCc;
  return cps.slice(0, NOTIFY_SUMMARY_MAX_CODEPOINTS).join('');
}

// ---- 回执字段契约 ---------------------------------------------------------
// 契约定死：桥在 create 成功回执里用 `session` 字段回传会话引用
// （带宿主前缀的字符串，如 `zcode:sess_1`）。票03 正式桥按此字段回传，
// 不得改用其它名字。hub 终结 create 任务时读取该字段写 sessionRef 与
// awaitingIdle；send 仍沿用提交时的 sessionRef。
export const SESSION_REF_FIELD = 'session';

// ---- 宿主回执 / 创建阶段 --------------------------------------------------
export const RECEIPT = Object.freeze({
  ACCEPTED: 'accepted',
  START_NOW: 'start_now',
  QUEUED: 'queued',
  REJECTED: 'rejected',
  UNKNOWN: 'unknown',
});

export const CREATION = Object.freeze({
  CREATED: 'created',
  REJECTED: 'rejected',
});

// ---- 重试决策（发送语义，主规格 §5 / 票01 01.4）---------------------------
// NEW_REQUEST_ID  : 明确未送达，可用新 requestId 整次重试（受重试上限约束）
// SAME_REQUEST_ID : unknown / 超时，只能用原 requestId 对账，绝不换新 ID
// NONE            : 原样返回，不重试（含成功、部分成功、字段不足等）
export const RETRY = Object.freeze({
  NEW_REQUEST_ID: 'new-request-id',
  SAME_REQUEST_ID: 'same-request-id',
  NONE: 'none',
});

// 冷启动原因表：通配 `*` 或精确码表。hub 默认按宿主给表（见 HOST_COLD_START_REASONS）。
export const COLD_START_REASONS = Object.freeze(['*']);

// 默认只有 ZCode 有冷启动（冷会话首发被拒、数秒后重发成功，已实测）；Claude 桥
// 的拒绝都是确定性的（如新建会话被桌面端拒绝），不重试。
export const HOST_COLD_START_REASONS = Object.freeze({ zcode: Object.freeze(['*']) });

// 明确不会自己恢复的原因：即使命中通配也不重试。
export const NON_RETRYABLE_REASONS = Object.freeze([
  'denied', 'forbidden', 'unsupported', 'not-found', 'not-granted', 'not-declared',
  'invalid-input', 'unauthorized', 'not-running', 'unsupported-by-host',
]);

/** 解析某宿主适用的原因表：数组＝对所有宿主；对象＝按宿主取，缺省为空（不重试）。 */
export function coldStartTableFor(host, reasonTable = COLD_START_REASONS) {
  if (Array.isArray(reasonTable) || typeof reasonTable === 'string') return reasonTable;
  if (reasonTable && typeof reasonTable === 'object') {
    const t = typeof host === 'string' ? reasonTable[host] : undefined;
    return Array.isArray(t) ? t : [];
  }
  return [];
}

export function isColdStartReason(reason, reasonTable = COLD_START_REASONS) {
  const table = Array.isArray(reasonTable) ? reasonTable : [reasonTable];
  if (typeof reason === 'string' && NON_RETRYABLE_REASONS.includes(reason)) return false;
  if (table.includes('*')) return true;
  return typeof reason === 'string' && table.includes(reason);
}

function normalizeReceiptStatus(result) {
  const r = result && typeof result === 'object' ? result : {};
  if (typeof r.status === 'string') return r.status;
  if (typeof r.state === 'string') return r.state;
  if (typeof r.result === 'string') return r.result;
  // { accepted: 'start_now' | 'queued' } 视为 accepted
  if (typeof r.accepted === 'string') return RECEIPT.ACCEPTED;
  return undefined;
}

/**
 * 根据动作与桥回执判定重试方式。
 *
 * - send：仅明确 rejected 且原因命中冷启动表 → NEW_REQUEST_ID；
 *         unknown → SAME_REQUEST_ID（对账，不换新 ID）；其余 → NONE。
 * - create：仅 creation=rejected（明确未创建）且原因命中 → NEW_REQUEST_ID；
 *           creation=created 但 firstInput/delivery=rejected → NONE（已建会话不可重复整建）；
 *           字段不足 → NONE（保守）。
 * - 其他动作 → NONE。
 */
export function classifyReceipt(action, result, options = {}) {
  const coldStartReasons = coldStartTableFor(options.host, options.coldStartReasons ?? COLD_START_REASONS);
  const r = result && typeof result === 'object' ? result : {};
  const reason = typeof r.reason === 'string' ? r.reason : undefined;

  if (action === ACTIONS.SEND) {
    const status = normalizeReceiptStatus(r);
    if (status === RECEIPT.REJECTED) {
      return isColdStartReason(reason, coldStartReasons)
        ? RETRY.NEW_REQUEST_ID
        : RETRY.NONE;
    }
    if (status === RECEIPT.UNKNOWN) return RETRY.SAME_REQUEST_ID;
    return RETRY.NONE;
  }

  if (action === ACTIONS.CREATE) {
    const creation = r.creation;
    if (creation === CREATION.REJECTED) {
      return isColdStartReason(reason, coldStartReasons)
        ? RETRY.NEW_REQUEST_ID
        : RETRY.NONE;
    }
    // created（含后续投递被拒）或字段不足：保守不重试，避免重复建会话。
    return RETRY.NONE;
  }

  return RETRY.NONE;
}

// ---- 默认值（票01 关键设计决定 3）----------------------------------------
export const DEFAULTS = Object.freeze({
  PORT: 47831,
  CLAIM_TIMEOUT_MS: 60_000,
  TASK_LIFETIME_MS: 24 * 60 * 60 * 1000,
  COLD_START_RETRY_DELAY_MS: 5_000,
  MAX_RETRIES: 3,
  // 桥心跳在线阈值；须大于桥心跳间隔（15s），测试可注入缩短。
  ONLINE_TIMEOUT_MS: 45_000,
  LONG_POLL_DEFAULT_MS: 25_000,
  LONG_POLL_MAX_MS: 60_000,
  MAX_BODY_BYTES: 1024 * 1024, // 1 MiB
  WARMUP_DEBOUNCE_MS: 60_000,
  // /api/call 等待（票02 02.1）：默认 30 秒、上限 60 秒，测试可注入缩短。
  CALL_WAIT_DEFAULT_MS: 30_000,
  CALL_WAIT_MAX_MS: 60_000,
  // webhook 重试退避：base * 2^(attempts-1)，封顶 5 分钟；24h 从首次入队算起。
  WEBHOOK_BACKOFF_BASE_MS: 1_000,
  WEBHOOK_BACKOFF_MAX_MS: 5 * 60_000,
  WEBHOOK_GIVE_UP_MS: 24 * 60 * 60 * 1000,
  WEBHOOK_SEND_TIMEOUT_MS: 10_000,
  // 补充单 A：配置缓存寿命上限 60 秒；指定 4xx 最多发送次数（首次 + 3 次重试）。
  WEBHOOK_CONFIG_TTL_MS: 60_000,
  WEBHOOK_CLIENT_MAX_ATTEMPTS: 4,
  // 暂停兜底：会话停下等后台任务超过这么久仍没有新的状态事件，叫醒一次。
  PAUSED_FALLBACK_MS: 60 * 60 * 1000,
  // 宿主没有在线的派活桥、最老的排队任务等了这么久，就提醒调度员；仍没恢复时每隔 HOST_STUCK_REPEAT_MS 再提醒一次。
  HOST_STUCK_AFTER_MS: 5 * 60 * 1000,
  HOST_STUCK_REPEAT_MS: 2 * 60 * 60 * 1000,
  // 防死循环（2026-12-01 改为按触发来源分链）；hub 选项 loop 或数据目录 config.json 可改。
  // autoMax：没有用户参与时一条链最多连续自动来回几条，再多就扣下问用户；
  // gapMs：一条消息离它回的那条超过这么久，就不算连续，从头计数；
  // noUserInputGapMs：不上报 user.input 的宿主（如 Antigravity / Codex）缩短续链间隔，防止用户亲手发新指令被误判成死循环。
  LOOP_AUTO_MAX: 10,
  LOOP_GAP_MS: 30 * 60 * 1000,
  LOOP_NO_USER_INPUT_GAP_MS: 5 * 60 * 1000,
  // 只用于宿主原生会话间消息（hub 拦不住）的提醒。
  LOOP_PAIR_WINDOW_MS: 15 * 60 * 1000,
  LOOP_PAIR_MAX: 8,
  LOOP_SENDER_WINDOW_MS: 10 * 60 * 1000,
  LOOP_SENDER_MAX: 20,
  // 0.4.0 给用户：没确认多久换地方再提醒、最多提醒几次、多久没亲手输入就叫醒 webhook 接入方 兜底。
  NOTICE_REMIND_MS: 30 * 60 * 1000,
  NOTICE_MAX_ATTEMPTS: 3,
  USER_ACTIVE_WINDOW_MS: 24 * 60 * 60 * 1000,
});

// ---- 校验助手 -------------------------------------------------------------

/** 会话引用形如 `<host>:<sessionId>`。 */
export function isValidSessionRef(ref) {
  if (typeof ref !== 'string') return false;
  const i = ref.indexOf(':');
  return i > 0 && i < ref.length - 1;
}

/** 引用类外部值（bridgeId / host）白名单：≤64 且仅 [A-Za-z0-9._-]。 */
const REF_VALUE_RE = /^[A-Za-z0-9._-]{1,64}$/;
export function isValidRefValue(value) {
  return typeof value === 'string' && REF_VALUE_RE.test(value);
}

/** 会话引用白名单：≤128 且仅 [A-Za-z0-9._:-]（含 <host>:<id> 的分隔冒号）。 */
const SESSION_REF_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export function isSafeSessionRef(value) {
  return isValidSessionRef(value) && SESSION_REF_RE.test(value);
}

/** Host 头仅接受实际端口的 127.0.0.1:<port> 或 localhost:<port>。 */
export function isValidHostHeader(header, port) {
  if (typeof header !== 'string') return false;
  const h = header.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

// ---- 响应体助手 -----------------------------------------------------------
export function okBody(extra = {}) {
  return { ok: true, ...extra };
}

export function errorBody(code) {
  return { ok: false, error: code };
}

/** 生成新 requestId（宿主幂等键）。 */
export function newRequestId() {
  // 仅用于任务幂等，非安全令牌；UUID 足够避免碰撞。
  return randomUUID();
}

// ---- /api/call 输入校验（票02 02.1/02.3；主规格 §4.2）----------------------

const MAX_TEXT_FIELD = 64 * 1024; // 单文本字段上限（prompt/query/project/model）

function isNonEmptyString(v, max = MAX_TEXT_FIELD) {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
}

function isOptionalString(v, max = MAX_TEXT_FIELD) {
  return v === undefined || v === null || isNonEmptyString(v, max);
}

function isOptionalLimit(v) {
  return v === undefined || v === null || (Number.isInteger(v) && v >= 1 && v <= 200);
}

/** send 的投递方式。steer 要宿主在握手 actions 里声明 'steer'。 */
export const SEND_DELIVERIES = Object.freeze(['queue', 'steer']);

/**
 * 校验 /api/call 的 input。返回 null 表示合法；否则返回受控错误码。
 * prompt 不接受空串（防止误触发宿主动作）；字段类型错误一律 invalid-input。
 */
export function validateCallInput(action, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return ERRORS.INVALID_INPUT;
  }
  switch (action) {
    case ACTIONS.CREATE: {
      if (!isNonEmptyString(input.prompt)) return ERRORS.INVALID_INPUT;
      if (!isOptionalString(input.project)) return ERRORS.INVALID_INPUT;
      if (!isOptionalString(input.model)) return ERRORS.INVALID_INPUT;
      if (!isOptionalString(input.effort, 64)) return ERRORS.INVALID_INPUT;
      // 票04：mode 可选，出现时必须是受控三档之一（plan/edit/非法值受控拒绝）。
      if (input.mode !== undefined && input.mode !== null && !isValidMode(input.mode)) {
        return ERRORS.INVALID_INPUT;
      }
      return null;
    }
    case ACTIONS.SEND: {
      if (!isSafeSessionRef(input.session)) return ERRORS.INVALID_INPUT;
      if (!isNonEmptyString(input.prompt)) return ERRORS.INVALID_INPUT;
      // 票03：send.model 与 create.model 同口径（可选非空字符串），桥原样透传
      // 给 sendToSession.model；不在此解析或按斜杠拆 id。
      if (!isOptionalString(input.model)) return ERRORS.INVALID_INPUT;
      if (!isOptionalString(input.effort, 64)) return ERRORS.INVALID_INPUT;
      // 投递方式（可选）：queue＝排在对方当前这一轮后面（缺省，各宿主原有行为）；
      // steer＝插进对方正在跑的这一轮。只有声明了 steer 的宿主能用，hub 在 /api/call 拦。
      if (input.delivery !== undefined && input.delivery !== null && !SEND_DELIVERIES.includes(input.delivery)) {
        return ERRORS.INVALID_INPUT;
      }
      return null;
    }
    case ACTIONS.READ: {
      if (!isSafeSessionRef(input.session)) return ERRORS.INVALID_INPUT;
      if (!isOptionalString(input.view)) return ERRORS.INVALID_INPUT;
      if (input.view != null && !['summary', 'messages', 'activity', 'interactions'].includes(input.view)) {
        return ERRORS.INVALID_INPUT;
      }
      if (!isOptionalLimit(input.limit)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.LIST: {
      if (!isOptionalString(input.query)) return ERRORS.INVALID_INPUT;
      if (!isOptionalString(input.project)) return ERRORS.INVALID_INPUT;
      if (!isOptionalLimit(input.limit)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.PROJECTS: {
      if (!isOptionalString(input.query)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.MODELS: {
      // 票03：models 为无参动作；--query 是 CLI 侧子串过滤，桥调无参 ctx.models.list()。
      // 这里只做类型校验，不把 query 当作模型 id 或宿主参数。
      if (!isOptionalString(input.query)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.MODE: {
      // 票04：mode 会话动作，session + 受控三档 mode 必填。
      if (!isSafeSessionRef(input.session)) return ERRORS.INVALID_INPUT;
      if (!isValidMode(input.mode)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.RENAME: {
      if (!isSafeSessionRef(input.session)) return ERRORS.INVALID_INPUT;
      if (!isValidTitle(input.title)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.INTERRUPT:
    case ACTIONS.OPEN: {
      if (!isSafeSessionRef(input.session)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.ANSWER: {
      // 回答审批 / 提问：interactionId 必填；optionId / freeText / action 至少一个。只限插件项目，用户明确同意才用。
      if (!isSafeSessionRef(input.session)) return ERRORS.INVALID_INPUT;
      if (!isNonEmptyString(input.interactionId, 200)) return ERRORS.INVALID_INPUT;
      if (!isOptionalString(input.optionId, 200) || !isOptionalString(input.freeText)) return ERRORS.INVALID_INPUT;
      if (input.action != null && !['accept', 'decline', 'cancel'].includes(input.action)) return ERRORS.INVALID_INPUT;
      if (input.optionId == null && input.freeText == null && input.action == null) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.ARCHIVE: {
      if (!isSafeSessionRef(input.session) || typeof input.archived !== 'boolean') return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.PIN: {
      if (!isSafeSessionRef(input.session) || typeof input.pinned !== 'boolean') return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.TOAST: {
      // 宿主系统通知（ZCode notifications.show）：标题 ≤64、正文 ≤240。
      if (!isNonEmptyString(input.title, 64) || !isNonEmptyString(input.body, 240)) return ERRORS.INVALID_INPUT;
      return null;
    }
    case ACTIONS.WAIT: {
      if (!Array.isArray(input.operations) || input.operations.length === 0) {
        return ERRORS.INVALID_INPUT;
      }
      for (const op of input.operations) {
        // B1（复审裁定）：operation 分支只接受宿主返回的可等待操作引用
        // （create/send 成功回执 result.operation 的原样结构，形如
        // {sessionId, commandId, …}）；hub 内部派发对象
        // {taskId, action, input} 不再被此分支接受。
        if (!isValidHostOperationRef(op)) return ERRORS.INVALID_INPUT;
      }
      if (input.timeoutMs !== undefined && input.timeoutMs !== null
        && (!Number.isFinite(input.timeoutMs) || input.timeoutMs < 0)) {
        return ERRORS.INVALID_INPUT;
      }
      if (input.mode !== undefined && input.mode !== null
        && input.mode !== 'all' && input.mode !== 'any') {
        return ERRORS.INVALID_INPUT;
      }
      return null;
    }
    default:
      return ERRORS.UNKNOWN_ACTION;
  }
}

/**
 * 宿主可等待操作引用（B1 复审裁定）：send/create 成功回执里的
 * `result.operation`，形如 `{sessionId, commandId, …}`（字段名与宿主一致，
 * 额外字段允许）。hub 只做结构校验，不改写、不重组；桥按同一结构还原。
 */
export function isValidHostOperationRef(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
  if (typeof op.commandId !== 'string' || op.commandId.length === 0) return false;
  if (typeof op.sessionId === 'string' && op.sessionId.length > 0) return true;
  if (typeof op.session === 'string' && op.session.length > 0) return true;
  if (
    op.session
    && typeof op.session === 'object'
    && !Array.isArray(op.session)
    && typeof op.session.sessionId === 'string'
    && op.session.sessionId.length > 0
  ) {
    return true;
  }
  return false;
}

/**
 * 从 call input 提取派发过滤用的会话引用：
 *  - send/read/mode：input.session；
 *  - wait：首个带 `<host>:` 前缀字符串会话的 operation（桥按会话过滤领取；
 *    session 为宿主对象引用时无前缀可取，返回 null，由 host 路由）；
 *  - list/projects/create/models：null（host 级动作，任意桥可领）。
 */
export function sessionRefForAction(action, input) {
  if (SESSION_ACTIONS.has(action)) {
    return isSafeSessionRef(input?.session) ? input.session : null;
  }
  if (action === ACTIONS.WAIT && Array.isArray(input?.operations)) {
    for (const op of input.operations) {
      const s = op && typeof op === 'object' ? op.session : null;
      if (isSafeSessionRef(s)) return s;
    }
  }
  return null;
}

/** 指数退避：base * 2^(attempts-1)，封顶 max。attempts 从 1 计。 */
export function exponentialBackoffMs(attempts, baseMs = DEFAULTS.WEBHOOK_BACKOFF_BASE_MS, maxMs = DEFAULTS.WEBHOOK_BACKOFF_MAX_MS) {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(baseMs * 2 ** (n - 1), maxMs);
}
