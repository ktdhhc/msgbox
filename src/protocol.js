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
});

// 错误码 → HTTP 状态码。桥端点返回 JSON 体 { ok:false, error:<code> }。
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
});

export function statusForError(code) {
  return ERROR_STATUS[code] ?? ERROR_STATUS[ERRORS.INTERNAL];
}

// ---- 任务状态 -------------------------------------------------------------
export const STATUS = Object.freeze({
  QUEUED: 'queued',
  CLAIMED: 'claimed',
  DONE: 'done',
  FAILED: 'failed',
  EXPIRED: 'expired',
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
  READ: 'read',
  CREATE: 'create',
  SEND: 'send',
  WAIT: 'wait',
});
const ACTION_SET = new Set(Object.values(ACTIONS));

export function isValidAction(action) {
  return typeof action === 'string' && ACTION_SET.has(action);
}

// ---- 事件类型 -------------------------------------------------------------
export const EVENTS = Object.freeze({
  SESSION_IDLE: 'session.idle',
  SESSION_NEEDS_ATTENTION: 'session.needs_attention',
  AGENT_ASK: 'agent.ask',
  BRIDGE_ONLINE: 'bridge.online',
  BRIDGE_OFFLINE: 'bridge.offline',
});
const EVENT_TYPE_SET = new Set(Object.values(EVENTS));

/** 事件 type 只允许上表常量；未知类型一律跳过，绝不原样记录。 */
export function isValidEventType(type) {
  return typeof type === 'string' && EVENT_TYPE_SET.has(type);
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

// 冷启动原因表：默认通配 `*`（主管裁定）。可配置精确码表以收紧。
export const COLD_START_REASONS = Object.freeze(['*']);

export function isColdStartReason(reason, reasonTable = COLD_START_REASONS) {
  const table = Array.isArray(reasonTable) ? reasonTable : [reasonTable];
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
  const coldStartReasons = options.coldStartReasons ?? COLD_START_REASONS;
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
