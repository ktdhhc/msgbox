// hub.js — 本机 hub：HTTP 服务、鉴权/Host/体积校验、四个桥端点、任务生命周期、
// hub.json（令牌安全）与最小内部接口。
//
// 安全约束（票01 共同约束 / 关键设计决定 6/7）：
//  - 只监听 127.0.0.1；Host 头仅接受实际端口的 127.0.0.1 / localhost。
//  - Bearer 令牌先做长度检查再 timingSafeEqual。
//  - 请求体上限 1 MiB。
//  - hub.json 固定 { port, token }；token 为 32 字节随机（hex）；Windows 上
//    icacls 去继承、仅当前用户；ACL 失败即中止、删除未受保护文件。
//  - 日志只含受控字段（动作、引用、耗时、受控错误码），绝不写 prompt/
//    会话正文/令牌/webhook URL 与密钥/宿主 reason/异常 message 原文。

import http from 'node:http';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Store } from './store.js';
import { createWebhook } from './webhook.js';
import { DEFAULT_ROLES, roleById, roleForHost, splitIdentityFooter, withIdentityFooter } from './roles.js';
import {
  DEFAULTS,
  ERRORS,
  STATUS,
  RETRY,
  ACTIONS,
  EVENTS,
  statusForError,
  errorBody,
  okBody,
  clientErrorBody,
  isValidHostHeader,
  isValidEventType,
  HUB_ONLY_EVENTS,
  isValidRefValue,
  isSafeSessionRef,
  isValidAction,
  isTerminalStatus,
  classifyReceipt,
  validateCallInput,
  sessionRefForAction,
  isControlledCode,
  parseWatchKinds,
  attentionKindOf,
  backgroundOf,
  HOST_COLD_START_REASONS,
} from './protocol.js';

const LOG_FIELDS = new Set([
  'taskId',
  'bridgeId',
  'host',
  'action',
  'status',
  'httpStatus',
  'durationMs',
  'eventType',
  'eventCount',
  'sessionRef',
  'code',
  'attempt',
]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * B1（复审裁定）：/api/call 顶层 `operation` 只放宿主返回的可等待操作引用
 * （create/send 成功回执 result.operation 原样）；无引用（查询类、失败回执、
 * pending）时为 null。hub 内部派发对象 {taskId, requestId, action, input}
 * 不再以 operation 名义对外暴露。
 */
function hostOperationOf(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const op = result.operation;
  if (!op || typeof op !== 'object' || Array.isArray(op)) return null;
  return op;
}

/**
 * 票05（返工 05-1）：在 /api/call 回执构造处统一生成可复制的下一条 wait 命令。
 * 审定三分支：
 *  1. 成功（done）且含可等待 operation → `msgbox wait <session> --command <commandId> --timeout 60000`；
 *     commandId 用宿主返回值，绝不编造。真实桥的 operation.sessionId 是裸 id
 *     （桥只规范化顶层 result.session），故裸 id 用任务 host 补 `<host>:` 前缀，
 *     已有前缀原样保留，保证复制出的命令能通过 isSafeSessionRef 校验。
 *  2. pending → `msgbox wait <taskId> --timeout 60000`（只等 RPC 回执）。
 *  3. 失败/拒绝且无可等待 operation → 返回 null，调用方省略 next 字段（不制造空壳）。
 * taskId 等 RPC 回执 vs session+command 等宿主操作，两种等待语义不同。
 */
const NEXT_WAIT_TIMEOUT_MS = 60_000;
function withHostPrefix(session, host) {
  if (typeof session !== 'string' || session.length === 0) return null;
  if (session.includes(':') || typeof host !== 'string' || host.length === 0) return session;
  return `${host}:${session}`;
}
function nextWaitOf({ status, result, taskId, action, host }) {
  // 返工 05-2：仅 create/send 有 next.wait；其他 action 回执保持原契约。
  if (action !== 'create' && action !== 'send') return null;
  if (status === 'pending') {
    return taskId ? `msgbox wait ${taskId} --timeout ${NEXT_WAIT_TIMEOUT_MS}` : null;
  }
  if (status !== 'done') return null;
  const op = hostOperationOf(result);
  if (!op || typeof op.commandId !== 'string' || op.commandId.length === 0) return null;
  const session = withHostPrefix(
    (typeof op.sessionId === 'string' && op.sessionId) ||
    (typeof op.session === 'string' && op.session) ||
    (op.session && typeof op.session === 'object' && op.session.sessionId),
    host,
  );
  if (!session) return null;
  return `msgbox wait ${session} --command ${op.commandId} --timeout ${NEXT_WAIT_TIMEOUT_MS}`;
}

/** 仅当存在 next.wait 时附加 next 字段，否则原样返回回执。 */
function withNextWait(body, ctx) {
  const wait = nextWaitOf(ctx);
  if (!wait) return body;
  return { ...body, next: { wait } };
}

function defaultDataDir() {
  if (process.env.MSGBOX_DATA_DIR) return process.env.MSGBOX_DATA_DIR;
  // %USERPROFILE%\.msgbox：不在 AppData 下，避免 MSIX 打包应用（如 Claude 桌面端）启动的进程被重定向到私有目录。
  return path.join(os.homedir(), '.msgbox');
}

function resolveStartPort(optionPort, hubJson) {
  if (optionPort !== undefined && optionPort !== null) return Number(optionPort);
  if (process.env.MSGBOX_PORT !== undefined) return Number(process.env.MSGBOX_PORT);
  if (hubJson && Number.isInteger(hubJson.port)) return hubJson.port;
  return DEFAULTS.PORT;
}

/**
 * B1（复审）：真正「替换」hub.json 的 DACL，而不是截断已有文件。
 * 截断（writeFileSync ''）不改变文件身份与既有显式 ACE，对预置了
 * `Everyone:(R)` 等权限的旧文件无效。
 *
 * 做法：排他创建(wx)一个全新临时空文件 → 去继承(/inheritance:r) →
 *   仅授权当前用户(/grant:r <user>:(F)) → 写入令牌 → 原子 rename 覆盖旧路径。
 * 全新文件不带旧文件的显式 ACE，去继承后 DACL 只剩当前用户；rename 覆盖后
 * 目标路径指向这个受保护文件。任一步失败都中止并清理临时文件（令牌未落盘）。
 */
function writeSecureTokenFile(filePath, content, secure) {
  if (!secure || process.platform !== 'win32') {
    fs.writeFileSync(filePath, content, { mode: 0o600 });
    return;
  }
  const user = process.env.USERNAME || process.env.USER || 'Users';
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.hub-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  try {
    // 排他创建：若同名已存在则失败，确保是全新文件、无旧显式 ACE。
    const fd = fs.openSync(tmp, 'wx', 0o600);
    fs.closeSync(fd);
    execFileSync('icacls', [tmp, '/inheritance:r'], { stdio: 'pipe' });
    execFileSync('icacls', [tmp, '/grant:r', `${user}:(F)`], { stdio: 'pipe' });
    // DACL 已就位，才写入令牌。
    fs.writeFileSync(tmp, content);
    // 原子替换旧路径（Windows rename = MoveFileEx，覆盖已存在文件）。
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 忽略 */
    }
    throw err;
  }
}

function makeLogger({ sink, fileLog, dataDir, now }) {
  let stream = null;
  if (fileLog !== false) {
    try {
      const logsDir = path.join(dataDir, 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const day = new Date(now()).toISOString().slice(0, 10);
      stream = fs.createWriteStream(path.join(logsDir, `hub-${day}.log`), { flags: 'a' });
    } catch {
      stream = null;
    }
  }
  if (stream) {
    // stream error 受控处理：不把异常原文写进任何日志。
    stream.on('error', () => {
      stream.destroy();
    });
  }
  const log = (code, meta = {}) => {
    const safe = { code };
    for (const key of LOG_FIELDS) {
      if (meta[key] !== undefined) safe[key] = meta[key];
    }
    safe.at = now();
    if (typeof sink === 'function') {
      try {
        sink({ ...safe });
      } catch {
        /* 日志 sink 异常不影响业务 */
      }
    }
    if (stream && !stream.destroyed && !stream.writableEnded) {
      try {
        stream.write(JSON.stringify(safe) + '\n');
      } catch {
        /* 忽略写入失败 */
      }
    }
  };
  log.close = () => {
    if (stream && !stream.destroyed && !stream.writableEnded) {
      try {
        stream.end();
      } catch {
        /* 忽略关闭失败 */
      }
    }
  };
  return log;
}

// 管理页静态文件：页面本身不含任何数据，免令牌；数据经 /api/* 由页面带令牌读取。
const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
const UI_FILES = {
  '/ui': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/ui/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
};

function sendUiFile(res, entry) {
  let body;
  try {
    body = fs.readFileSync(path.join(UI_DIR, entry.file));
  } catch {
    return sendJson(res, 404, { ok: false, error: 'not-found' });
  }
  res.writeHead(200, {
    'Content-Type': entry.type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(ERRORS.BODY_TOO_LARGE);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', () => {
      if (done) return;
      done = true;
      reject(ERRORS.INTERNAL);
    });
  });
}

function parseJsonBody(buf) {
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw ERRORS.BAD_JSON;
  }
}

function bearerToken(header) {
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1] : null;
}

function tokenEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 创建 hub 实例。所有时间参数可经 config 注入，now() 可注入以便短时测试。
 */
export function createHub(options = {}) {
  const dataDir = options.dataDir || defaultDataDir();
  const hubPath = path.join(dataDir, 'hub.json');
  const config = {
    claimTimeoutMs: options.claimTimeoutMs ?? DEFAULTS.CLAIM_TIMEOUT_MS,
    taskLifetimeMs: options.taskLifetimeMs ?? DEFAULTS.TASK_LIFETIME_MS,
    coldStartRetryDelayMs: options.coldStartRetryDelayMs ?? DEFAULTS.COLD_START_RETRY_DELAY_MS,
    maxRetries: options.maxRetries ?? DEFAULTS.MAX_RETRIES,
    onlineTimeoutMs: options.onlineTimeoutMs ?? DEFAULTS.ONLINE_TIMEOUT_MS,
    pollIntervalMs: options.pollIntervalMs ?? 100,
    longPollMaxMs: options.longPollMaxMs ?? DEFAULTS.LONG_POLL_MAX_MS,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULTS.MAX_BODY_BYTES,
    // 默认按宿主：只有 zcode 做冷启动重试（Claude 的拒绝是确定性的）。
    coldStartReasons: options.coldStartReasons ?? HOST_COLD_START_REASONS,
    // 各方身份（见 roles.js）；identityFooter=false 时转发正文不附身份说明。
    roles: options.roles ?? DEFAULT_ROLES,
    identityFooter: options.identityFooter ?? true,
    // /api/call 等待（票02 02.1）：默认 30 秒、上限 60 秒，测试可注入缩短。
    callWaitDefaultMs: options.callWaitDefaultMs ?? DEFAULTS.CALL_WAIT_DEFAULT_MS,
    callWaitMaxMs: options.callWaitMaxMs ?? DEFAULTS.CALL_WAIT_MAX_MS,
    now: options.now ?? (() => Date.now()),
    secureToken: options.secureToken !== false,
    fileLog: options.fileLog !== false,
    webhookPumpIntervalMs: options.webhookPumpIntervalMs ?? 2_000,
  };

  // webhook 选项（票02）：仅当 options.webhook 为对象时启用（serve 生产路径
  // 显式传入 {}）。缺省关闭——测试不读真实环境/注册表；webhook 测试注入
  // 假读取器与本地假服务。
  const webhookOptions =
    options.webhook && typeof options.webhook === 'object' ? options.webhook : null;

  let existing = null;
  if (fs.existsSync(hubPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(hubPath, 'utf8'));
    } catch {
      existing = null;
    }
  }
  const token =
    options.token ||
    (existing && typeof existing.token === 'string' && existing.token) ||
    randomBytes(32).toString('hex');
  const requestedPort = resolveStartPort(options.port, existing);

  const store = new Store({ dataDir, config });
  const log = makeLogger({ sink: options.logger, fileLog: config.fileLog, dataDir, now: config.now });
  const webhook = webhookOptions
    ? createWebhook({
        store,
        log,
        url: webhookOptions.url ?? null,
        key: webhookOptions.key ?? null,
        reader: webhookOptions.reader ?? null,
        env: webhookOptions.env ?? process.env,
        platform: webhookOptions.platform ?? process.platform,
        configTtlMs: webhookOptions.configTtlMs,
        clientMaxAttempts: webhookOptions.clientMaxAttempts,
        now: config.now,
        debounceMs: webhookOptions.debounceMs,
        backoffMs: webhookOptions.backoffMs,
        giveUpMs: webhookOptions.giveUpMs,
        sendTimeoutMs: webhookOptions.sendTimeoutMs,
        fetchImpl: webhookOptions.fetchImpl,
        pausedFallbackMs: webhookOptions.pausedFallbackMs,
        recheckSession: webhookOptions.recheckSession === undefined
          ? (ref) => recheckSession(ref)
          : webhookOptions.recheckSession,
        recheckAfterMs: webhookOptions.recheckAfterMs,
        recheckEveryMs: webhookOptions.recheckEveryMs,
        deliverToSession: (a) => deliverSubscription(a),
        hostStuckAfterMs: webhookOptions.hostStuckAfterMs,
        hostStuckRepeatMs: webhookOptions.hostStuckRepeatMs,
      })
    : null;

  /**
   * 管理页的一条转发：谁 → 哪个会话、正文（去掉身份说明）、送达情况。
   * delivery：pending 等回执 / delivered 已送达 / rejected 被宿主拒收 / failed 出错 / expired 过期。
   */
  function forwardView(t) {
    const { body: text, fromRole: inferred } = splitIdentityFooter(t.input?.prompt, config.roles);
    const r = t.result && typeof t.result === 'object' ? t.result : {};
    const rejected = r.status === 'rejected' || r.admission === 'rejected' || r.creation === 'rejected';
    let delivery;
    if (t.status === STATUS.QUEUED || t.status === STATUS.CLAIMED) delivery = t.retries > 0 ? 'retrying' : 'pending';
    else if (t.status === STATUS.EXPIRED) delivery = 'expired';
    else if (t.status === STATUS.FAILED) delivery = t.errorCode === 'retry-exhausted' || rejected ? 'rejected' : 'failed';
    else delivery = rejected ? 'rejected' : 'delivered';
    const target = t.sessionRef ?? (typeof r.session === 'string' ? r.session : null);
    const MAX = 4000;
    return {
      taskId: t.taskId,
      at: t.createdAt,
      finishedAt: t.finishedAt,
      action: t.action,
      host: t.host,
      sessionRef: target,
      fromRole: t.fromRole ?? inferred,
      toRole: roleForHost(t.host, config.roles)?.role ?? null,
      delivery,
      retries: t.retries,
      errorCode: t.errorCode,
      // 宿主拒收原因是受控码（如 proto.sessionNotFound），可以显示。
      reason: typeof r.reason === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(r.reason) ? r.reason : null,
      text: text.length > MAX ? text.slice(0, MAX) : text,
      truncated: text.length > MAX,
    };
  }

  /** 发送方会话：格式合法、不是调度员、会话所在宿主的角色就是发送方角色，才认。 */
  function peerSessionOf(ref, fromRole) {
    if (!fromRole || fromRole === 'dispatcher' || !isSafeSessionRef(ref)) return null;
    const host = ref.slice(0, ref.indexOf(':'));
    return roleForHost(host, config.roles)?.role === fromRole ? ref : null;
  }

  /**
   * notify/ask 送给谁：送进这个会话的最近一条转发是产品经理/施工方直接发来的，就送回那个会话
   * （不抄送调度员）；否则、或调用方指定 to=dispatcher 时返回 null，照旧叫醒调度员。
   */
  function peerTargetOf(sessionRef, to) {
    if (!sessionRef || to === 'dispatcher') return null;
    const last = store.lastForwardInto(sessionRef, { now: config.now() });
    if (!last?.fromSession || !last.fromRole || last.fromRole === 'dispatcher') return null;
    if (last.fromSession === sessionRef) return null;
    return { session: last.fromSession, role: last.fromRole };
  }

  /**
   * 订阅者：'dispatcher'，或产品经理/施工方的某个会话（宿主角色不是调度员）。
   * 返回规范化的订阅者，不合法返回 null。
   */
  function subscriberOf(value) {
    if (value === undefined || value === null || value === 'dispatcher') return 'dispatcher';
    if (!isSafeSessionRef(value)) return null;
    const role = roleForHost(value.slice(0, value.indexOf(':')), config.roles)?.role ?? null;
    return role && role !== 'dispatcher' ? value : null;
  }

  /** 订阅者是会话时：把「做完 / 等处理」提醒作为一条消息送进那个会话（webhook 回调）。 */
  function deliverSubscription({ subscriber, type, sessionRef, eventId, kind, stale }) {
    try {
      const idle = type === EVENTS.SESSION_IDLE;
      const who = roleForHost(sessionRef.slice(0, sessionRef.indexOf(':')), config.roles)?.name ?? '对方';
      let what;
      if (stale) what = '停下等后台任务很久了，一直没继续';
      else if (idle) what = kind === 'restart' ? '所在宿主重启了，后台任务已结束，按做完处理' : '这一轮做完了';
      else what = kind === 'approval' ? '在等审批' : kind === 'question' ? '在问用户问题' : '在等人处理';
      const message = `${who}会话 ${sessionRef} ${what}（你订阅了它的${idle ? '做完' : '等审批/提问'}提醒）。`;
      routeToPeer({
        kind: idle ? 'done' : 'attention', sessionRef, message, target: { session: subscriber }, eventId, markWake: false,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** 把回报/提问作为一条转发送进对方会话；记录在任务表里，调度员用 msgbox talks 查。 */
  function routeToPeer({ kind, sessionRef, message, target, eventId, markWake = true }) {
    const host = target.session.slice(0, target.session.indexOf(':'));
    const fromRole = roleForHost(sessionRef.slice(0, sessionRef.indexOf(':')), config.roles)?.role ?? null;
    const prompt = config.identityFooter
      ? withIdentityFooter(message, { host, fromRole, fromSession: sessionRef, peerKind: kind }, config.roles)
      : message;
    const task = store.submitTask({
      host,
      action: 'send',
      input: { session: target.session, prompt },
      sessionRef: target.session,
      fromRole,
      fromSession: sessionRef,
      peerKind: kind,
      now: config.now(),
    });
    if (markWake) store.setEventWake(eventId, 'peer');
    log('api.peer-routed', { action: kind, host, taskId: task.taskId });
    return task;
  }

  /** 桥的角色：握手声明优先，否则按 host 默认映射。 */
  function roleOfBridge(b) {
    return b.role ?? roleForHost(b.host, config.roles)?.role ?? null;
  }

  /** 向桥下一个 read 任务并等结果（真实时钟，最多 timeoutMs）；失败/超时返回 null。 */
  async function readViaBridge(host, input, timeoutMs = 15_000) {
    const task = store.submitTask({
      host, action: 'read', input, sessionRef: input.session, now: config.now(),
    });
    const deadline = Date.now() + timeoutMs;
    let current = task;
    while (!isTerminalStatus(current.status)) {
      if (Date.now() >= deadline) return null;
      await sleep(config.pollIntervalMs);
      current = store.getTask(task.taskId, { now: config.now() });
      if (!current) return null;
    }
    return current.status === STATUS.DONE && current.result && typeof current.result === 'object'
      ? current.result
      : null;
  }

  /**
   * 暂停复查：实时问 ZCode 桥这个会话现在还有几个后台任务、是否在跑。
   * 只对在线、版本带 activity 视图（0.3.0+）的 ZCode 桥做；Claude 的后台数由 Stop 钩子直接给，不复查。
   */
  async function recheckSession(sessionRef) {
    const host = typeof sessionRef === 'string' ? sessionRef.slice(0, sessionRef.indexOf(':')) : '';
    if (host !== 'zcode') return null;
    const bridge = store.listBridges({ now: config.now() }).find((b) => b.host === 'zcode' && b.online);
    const [major, minor] = String(bridge?.version ?? '0.0').split('.').map(Number);
    if (!bridge || !(major > 0 || minor >= 3)) return null;
    const [summary, activity] = await Promise.all([
      readViaBridge(host, { session: sessionRef, view: 'summary' }),
      readViaBridge(host, { session: sessionRef, view: 'activity', limit: 200 }),
    ]);
    if (!activity || !Number.isInteger(activity.background)) return null;
    return { background: activity.background, status: summary?.summary?.status ?? summary?.status ?? null };
  }
  let server = null;
  let pumpTimer = null;
  let actualPort = requestedPort;

  async function persistHubJsonAndProtect() {
    fs.mkdirSync(dataDir, { recursive: true });
    const content = JSON.stringify({ port: actualPort, token });
    try {
      // B1（复审）：排他新建 + 受保护 DACL + 写令牌 + 原子替换；
      // 失败时临时文件被清理，令牌不落盘，也未改动旧文件。
      writeSecureTokenFile(hubPath, content, config.secureToken);
    } catch (err) {
      // 保留既有的「ACL 失败即中止启动」语义（受控错误，不含 icacls 原文）。
      const e = new Error('token-acl-failed');
      e.code = 'token-acl-failed';
      throw e;
    }
  }

  function fail(res, code, extra = {}) {
    log(code, { httpStatus: statusForError(code), ...extra });
    sendJson(res, statusForError(code), { ...errorBody(code), ...extra });
  }

  // 票02 客户端契约：/api/* 错误体为 { ok:false, error:{ code, message } }，
  // message 受控；extra 里的引用字段（taskId/session/eventId）置于顶层。
  function apiFail(res, code, extra = {}) {
    log(code, { httpStatus: statusForError(code), ...extra });
    sendJson(res, statusForError(code), { ...clientErrorBody(code), ...extra });
  }

  async function handleBridgeRequest(req, res, pathname, body) {
    // B5：bridgeId/host 作为日志引用，必须是受控白名单值，绝不记录任意正文。
    const bridgeId = isValidRefValue(body.bridgeId) ? body.bridgeId : null;
    const host = isValidRefValue(body.host) ? body.host : null;

    if (pathname === '/bridge/hello') {
      if (!bridgeId || !host) {
        return fail(res, ERRORS.INVALID_INPUT, { action: 'hello' });
      }
      store.upsertBridge({
        bridgeId,
        host,
        version: typeof body.version === 'string' ? body.version : null,
        capabilities: Array.isArray(body.capabilities) ? body.capabilities : null,
        sessions: Array.isArray(body.sessions) ? body.sessions : null,
        // 只收表内角色；没带或不认识的按 host 默认映射（见 roleOfBridge）。
        role: roleById(body.role, config.roles) ? body.role : null,
        now: config.now(),
      });
      store.markBridgesOffline({ now: config.now(), timeoutMs: config.onlineTimeoutMs });
      log('bridge.hello', { action: 'hello', bridgeId, host });
      // 宿主主进程 pid（ZCode 桥 0.3.7+）：换了就是宿主重启过，之前暂停的会话后台已被杀掉。
      let hostStartedAt = null;
      if (Number.isInteger(body.hostPid) && body.hostPid > 0) {
        const r = store.noteBridgeHostPid({ bridgeId, hostPid: body.hostPid, now: config.now() });
        hostStartedAt = r.hostStartedAt;
        if (r.restarted) {
          log('bridge.host-restarted', { action: 'hello', bridgeId, host });
          webhook?.resolveHostRestart({ host, before: r.hostStartedAt });
        }
      }
      return sendJson(res, 200, okBody(hostStartedAt == null ? {} : { hostStartedAt }));
    }

    if (pathname === '/bridge/pull') {
      if (!bridgeId) return fail(res, ERRORS.INVALID_INPUT, { action: 'pull' });
      const bridge = store.getBridge(bridgeId);
      if (!bridge) return fail(res, ERRORS.BRIDGE_NOT_FOUND, { action: 'pull', bridgeId });

      const sessions =
        Array.isArray(body.sessions) && body.sessions.length > 0
          ? body.sessions
          : Array.isArray(bridge.sessions) && bridge.sessions.length > 0
            ? bridge.sessions
            : undefined;
      // hello/pull 均更新心跳与在线状态。
      store.upsertBridge({
        bridgeId,
        host: bridge.host,
        version: bridge.version,
        capabilities: bridge.capabilities,
        sessions: Array.isArray(body.sessions) ? body.sessions : bridge.sessions,
        role: bridge.role, // 心跳不改握手声明的角色
        now: config.now(),
      });
      store.markBridgesOffline({ now: config.now(), timeoutMs: config.onlineTimeoutMs });

      const rawWait = Number.isFinite(body.waitMs) ? body.waitMs : DEFAULTS.LONG_POLL_DEFAULT_MS;
      const waitMs = Math.max(0, Math.min(rawWait, config.longPollMaxMs));
      const deadline = Date.now() + waitMs;
      do {
        const tasks = store.claimTasks({
          bridgeId,
          host: bridge.host,
          sessions,
          now: config.now(),
        });
        if (tasks.length > 0) {
          log('bridge.pull.delivered', {
            action: 'pull',
            bridgeId,
            host: bridge.host,
            taskId: tasks[0].taskId,
          });
          return sendJson(res, 200, okBody({ tasks }));
        }
        if (Date.now() >= deadline) break;
        await sleep(Math.min(config.pollIntervalMs, Math.max(1, deadline - Date.now())));
      } while (true);
      return sendJson(res, 200, okBody({ tasks: [] }));
    }

    if (pathname === '/bridge/result') {
      // taskId 作引用/回显用途，须为受控格式，绝不回显任意正文。
      if (!bridgeId || !isValidRefValue(body.taskId)) {
        return fail(res, ERRORS.INVALID_INPUT, { action: 'result' });
      }
      // B4：查询边界刷新时间状态，超期任务在此即可识别。
      const task = store.getTask(body.taskId, { now: config.now() });
      if (!task) return fail(res, ERRORS.TASK_NOT_FOUND, { action: 'result', taskId: body.taskId });
      if (task.status === STATUS.EXPIRED) {
        log('bridge.result.task-expired', { action: 'result', taskId: task.taskId });
        return fail(res, ERRORS.TASK_EXPIRED, { taskId: task.taskId });
      }
      if (STATUS_DONE_SET.has(task.status)) {
        // 终态重复结果：幂等忽略，记受控日志。
        log('bridge.result.duplicate', { action: 'result', taskId: task.taskId, status: task.status });
        return sendJson(res, 200, okBody());
      }
      if (body.requestId != null && body.requestId !== task.requestId) {
        // 带值不匹配当前 attempt：受控日志并忽略，不改变任务。
        log('bridge.result.attempt-mismatch', { action: 'result', taskId: task.taskId });
        return sendJson(res, 200, okBody());
      }

      const result = body.result && typeof body.result === 'object' ? body.result : null;
      const decision = classifyReceipt(task.action, result, {
        coldStartReasons: config.coldStartReasons,
        host: task.host,
      });
      if (decision === RETRY.NEW_REQUEST_ID) {
        // B2（复审）：把最终结构化回执传入重试方法，耗尽终结时一并保存。
        const retried = store.retryTaskWithNewRequestId({
          taskId: task.taskId,
          result,
          now: config.now(),
        });
        log('bridge.result.cold-retry', {
          action: 'result',
          taskId: task.taskId,
          status: retried.status,
          attempt: retried.task ? retried.task.retries : undefined,
        });
        return sendJson(res, 200, okBody({ retried: retried.status }));
      }

      if (decision === RETRY.SAME_REQUEST_ID) {
        // unknown / 可能已送达：不做终态、不换新 ID；保留 claimed，
        // 由领取超时以原 requestId 再派发（原 ID 对账）。
        log('bridge.result.same-id-reconcile', { action: 'result', taskId: task.taskId });
        return sendJson(res, 200, okBody({ reconciled: 'same-request-id' }));
      }

      const ok = body.ok === true;
      // 票04：桥从 createSession/setPermissionMode 异常提取的授权错误码需端到端可读。
      // 仅接受 kebab-case 形状，异常原文/自由文本一律不采信：
      //  - mode 动作：保留所有受控码（既有逻辑不动）；
      //  - create 动作且任务携带 mode（create --mode yolo 入口）：只保留
      //    not-declared / not-granted 两个授权码，其余 create 失败仍 bridge-error；
      //  - 其它动作（send/models 等）失败语义完全不变，仍 bridge-error。
      const reportedCode = body.error && typeof body.error === 'object' ? body.error.code : null;
      const AUTH_CODES = ['not-declared', 'not-granted'];
      const hasMode = task.input && typeof task.input === 'object' && task.input.mode != null;
      let errorCode = null;
      if (!ok) {
        if ((task.action === ACTIONS.MODE || task.action === ACTIONS.RENAME) && isControlledCode(reportedCode)) {
          errorCode = reportedCode;
        } else if (
          task.action === ACTIONS.CREATE && hasMode
          && isControlledCode(reportedCode) && AUTH_CODES.includes(reportedCode)
        ) {
          errorCode = reportedCode;
        } else {
          errorCode = 'bridge-error';
        }
      }
      const completed = store.completeTask({
        taskId: task.taskId,
        ok,
        // B2：无论 ok 与否都保留桥回传的结构化回执（失败/部分成功可查）。
        result,
        errorCode,
        now: config.now(),
      });
      if (completed.status === 'expired') {
        // B4：超期任务不接受结果，返回受控错误码。
        log('bridge.result.task-expired', { action: 'result', taskId: task.taskId });
        return fail(res, ERRORS.TASK_EXPIRED, { taskId: task.taskId });
      }
      log('bridge.result.completed', {
        action: 'result',
        taskId: task.taskId,
        status: completed.status,
      });
      return sendJson(res, 200, okBody());
    }

    if (pathname === '/bridge/event') {
      if (!bridgeId || !Array.isArray(body.events)) {
        return fail(res, ERRORS.INVALID_INPUT, { action: 'event' });
      }
      const bridge = store.getBridge(bridgeId);
      if (!bridge) return fail(res, ERRORS.BRIDGE_NOT_FOUND, { action: 'event', bridgeId });
      store.upsertBridge({
        bridgeId,
        host: bridge.host,
        version: bridge.version,
        capabilities: bridge.capabilities,
        sessions: bridge.sessions,
        role: bridge.role,
        now: config.now(),
      });
      let count = 0;
      let firstType;
      let firstSessionRef;
      for (const ev of body.events) {
        // B5：type 必须命中常量表；未知类型跳过，绝不原样记录或入库。
        if (!ev || !isValidEventType(ev.type) || HUB_ONLY_EVENTS.has(ev.type)) continue;
        // session 仅作引用用途，校验为受控格式；非法则丢弃引用，不记原值。
        const sessionRef = isSafeSessionRef(ev.session) ? ev.session : null;
        const at = Number.isFinite(ev.at) ? ev.at : config.now();
        const eventId = store.appendEvent({
          type: ev.type,
          sessionRef,
          at,
          data: ev.data && typeof ev.data === 'object' ? ev.data : null,
        });
        if (firstType === undefined) {
          firstType = ev.type;
          firstSessionRef = sessionRef ?? undefined;
        }
        count += 1;
        // 票02：叫醒决策不阻塞桥响应；onEvent 内部自捕获异常。
        if (webhook) {
          void webhook
            .onEvent({
              type: ev.type, sessionRef, eventId, at,
              kind: attentionKindOf(ev.data), background: backgroundOf(ev.data),
            })
            .catch(() => {});
        }
      }
      log('bridge.event', {
        action: 'event',
        bridgeId,
        eventCount: count,
        // 仅记录常量表内的受控类型与受控格式的会话引用，不含宿主自由文本。
        eventType: firstType,
        sessionRef: firstSessionRef,
      });
      return sendJson(res, 200, okBody({ accepted: count }));
    }

    return fail(res, ERRORS.INVALID_INPUT, { action: 'route' });
  }

  // ---- 客户端 /api/*（票02 02.1～02.4；交接单 CLI 命令表）------------------
  const ASK_MESSAGE_MAX = 64 * 1024;
  // notify/ask 的 to：缺省按会话自动选（直接发来的送回去，其余给调度员）；只接受 dispatcher。
  const isValidTo = (to) => to === undefined || to === null || to === 'dispatcher';
  // talks 里 hub 代送的消息类别：回报、提问、订阅的做完 / 等处理提醒。
  const PEER_KIND_TALK = { notify: 'report', ask: 'question', done: 'done', attention: 'attention' };

  async function handleApiRequest(req, res, pathname, query, method, body) {
    if (pathname === '/api/call') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-call' });
      const hostName = isValidRefValue(body.host) ? body.host : null;
      if (!hostName) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-call' });
      if (!isValidAction(body.action)) {
        return apiFail(res, ERRORS.UNKNOWN_ACTION, { action: 'api-call', host: hostName });
      }
      const invalid = validateCallInput(body.action, body.input);
      if (invalid) return apiFail(res, invalid, { action: 'api-call', host: hostName });
      // 派活时附带的一次性订阅（只限 create/send）：做完/等处理时叫醒 Grok。
      let notifyOn = null;
      if (body.notifyOn !== undefined && body.notifyOn !== null) {
        notifyOn = parseWatchKinds(body.notifyOn);
        if (!notifyOn || (body.action !== 'create' && body.action !== 'send')) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-call', host: hostName });
        }
      }

      // 离线宿主的调用照常入队，bridge.online 后补发（主规格 §5）；
      // bridge-not-found 不适用于提交路径。
      const rawWait = Number.isFinite(body.waitMs) ? body.waitMs : config.callWaitDefaultMs;
      const waitMs = Math.max(0, Math.min(rawWait, config.callWaitMaxMs));
      const sessionRef = sessionRefForAction(body.action, body.input);
      // 派活正文末尾附身份说明（谁发来的、怎么回报）；from 不认识按调度员。
      // body.identity === false 可单条关闭（如纯机器对机器的探测）。
      let input = body.input;
      const isForward = body.action === 'create' || body.action === 'send';
      const fromRole = isForward ? (roleById(body.from, config.roles) ? body.from : 'dispatcher') : null;
      // 各方直接沟通：产品经理/施工方从自己会话里发时带上会话，收件方的回报就送回这里。
      const fromSession = isForward ? peerSessionOf(body.fromSession, fromRole) : null;
      if (config.identityFooter && body.identity !== false && isForward && typeof input?.prompt === 'string') {
        input = {
          ...input,
          prompt: withIdentityFooter(input.prompt, { host: hostName, fromRole, fromSession }, config.roles),
        };
      }
      const task = store.submitTask({
        host: hostName,
        action: body.action,
        input,
        sessionRef,
        notifyOn,
        fromRole,
        fromSession,
        now: config.now(),
      });
      log('api.call.submitted', { action: 'call', host: hostName, taskId: task.taskId });

      // 与 pull 相同：deadline 用真实时钟，任务状态经注入时钟查询。
      const deadline = Date.now() + waitMs;
      let current = task;
      while (!isTerminalStatus(current.status)) {
        if (Date.now() >= deadline) {
          log('api.call.pending', { action: 'call', taskId: task.taskId });
          // pending：宿主回执未到，尚无 operation 引用。
          return sendJson(res, 200, withNextWait(
            { ok: true, status: 'pending', taskId: task.taskId, operation: null },
            { status: 'pending', result: null, taskId: task.taskId, action: body.action, host: task.host },
          ));
        }
        await sleep(Math.min(config.pollIntervalMs, Math.max(1, deadline - Date.now())));
        current = store.getTask(task.taskId, { now: config.now() });
      }
      log('api.call.completed', { action: 'call', taskId: task.taskId, status: current.status });
      const op = hostOperationOf(current.result);
      return sendJson(res, 200, withNextWait({
        ok: true,
        taskId: task.taskId,
        // B1（复审裁定）：宿主 operation 引用（回执里原样），无则 null。
        operation: op,
        status: current.status,
        result: current.result ?? null,
        errorCode: current.errorCode ?? null,
      }, {
        status: current.status, result: current.result, taskId: task.taskId,
        action: body.action, host: current.host,
      }));
    }

    if (pathname.startsWith('/api/task/')) {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-task' });
      let id = pathname.slice('/api/task/'.length);
      try {
        id = decodeURIComponent(id);
      } catch {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-task' });
      }
      if (!isValidRefValue(id)) return apiFail(res, ERRORS.TASK_NOT_FOUND, { action: 'api-task' });
      const task = store.getTask(id, { now: config.now() });
      if (!task) return apiFail(res, ERRORS.TASK_NOT_FOUND, { action: 'api-task' });
      return sendJson(res, 200, { ok: true, task });
    }

    if (pathname === '/api/hosts') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-hosts' });
      const hosts = store.listBridges().map((b) => ({
        host: b.host,
        bridgeId: b.bridgeId,
        version: b.version,
        online: b.online,
        lastSeen: b.lastSeen,
        capabilities: b.capabilities,
        sessions: b.sessions,
        role: roleOfBridge(b),
      }));
      return sendJson(res, 200, { ok: true, hosts });
    }

    // 各方身份：调用方是谁（按 host 推出角色）＋角色表（含别名、在线宿主）。
    if (pathname === '/api/whoami') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-whoami' });
      const host = query.get('host');
      const session = query.get('session');
      if ((host && !isValidRefValue(host)) || (session && !isSafeSessionRef(session))) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-whoami' });
      }
      const bridges = store.listBridges();
      const youRole = host ? roleForHost(host, config.roles) : roleById('dispatcher', config.roles);
      const roles = config.roles.map((r) => {
        // 调度员没有桥，经 webhook 叫醒：“在线”按 webhook 是否配置算。
        const viaWebhook = r.role === 'dispatcher';
        const reachable = viaWebhook && webhook ? webhook.isConfigured() : false;
        const hosts = new Map(r.hosts.map((h) => [h, reachable]));
        for (const b of bridges) {
          if (roleOfBridge(b) === r.role) hosts.set(b.host, hosts.get(b.host) || b.online);
        }
        return {
          role: r.role,
          name: r.name,
          aliases: [...r.aliases],
          duty: r.duty,
          reach: r.reach,
          hosts: [...hosts].map(([h, online]) => ({ host: h, online, via: viaWebhook ? 'webhook' : 'bridge' })),
        };
      });
      return sendJson(res, 200, {
        ok: true,
        you: {
          host: host ?? null,
          session: session ?? null,
          role: youRole?.role ?? null,
          name: youRole?.name ?? null,
        },
        roles,
      });
    }

    if (pathname === '/api/events') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-events' });
      let since = 0;
      const rawSince = query.get('since');
      if (rawSince !== null && rawSince !== '') {
        if (!/^\d+$/.test(rawSince)) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-events' });
        }
        since = Number(rawSince);
      }
      let limit = 200;
      const rawLimit = query.get('limit');
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 1000) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-events' });
        }
        limit = Number(rawLimit);
      }
      const events = store.listEvents({ since, limit });
      const lastId = events.length > 0 ? events[events.length - 1].id : since;
      return sendJson(res, 200, { ok: true, events, lastId });
    }

    if (pathname === '/api/ask') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-ask' });
      const message = typeof body.message === 'string' ? body.message : '';
      if (message.length === 0 || message.length > ASK_MESSAGE_MAX) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-ask' });
      }
      let sessionRef = null;
      if (body.session !== undefined && body.session !== null) {
        if (!isSafeSessionRef(body.session)) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-ask' });
        }
        sessionRef = body.session;
      }
      if (!isValidTo(body.to)) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-ask' });
      const target = peerTargetOf(sessionRef, body.to);
      const eventId = store.appendEvent({
        type: EVENTS.AGENT_ASK,
        sessionRef,
        at: config.now(),
        data: target ? { message, routedTo: target.session, toRole: target.role } : { message },
      });
      log('api.ask', { action: 'ask', eventCount: 1 });
      if (target) {
        const task = routeToPeer({ kind: 'ask', sessionRef, message, target, eventId });
        return sendJson(res, 200, { ok: true, eventId, to: target.role, routedTo: target.session, taskId: task.taskId });
      }
      // 叫醒 Grok 不阻塞 ask 响应；未配置时 onEvent 只记受控日志。
      if (webhook) {
        void webhook
          .onEvent({ type: EVENTS.AGENT_ASK, sessionRef, eventId, at: config.now() })
          .catch(() => {});
      }
      return sendJson(res, 200, { ok: true, eventId });
    }

    // 票06：agent 主动汇报（notify）。复用 ask 的校验与事件入库模式；
    // 与 ask 的区别：一律叫醒、summary 允许调用方文本（由 webhook 侧去 Cc + 截 200）。
    if (pathname === '/api/notify') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-notify' });
      const message = typeof body.message === 'string' ? body.message : '';
      if (message.length === 0 || message.length > ASK_MESSAGE_MAX) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-notify' });
      }
      let sessionRef = null;
      if (body.session !== undefined && body.session !== null) {
        if (!isSafeSessionRef(body.session)) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-notify' });
        }
        sessionRef = body.session;
      }
      if (!isValidTo(body.to)) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-notify' });
      const target = peerTargetOf(sessionRef, body.to);
      const eventId = store.appendEvent({
        type: EVENTS.AGENT_NOTIFY,
        sessionRef,
        at: config.now(),
        data: target ? { message, routedTo: target.session, toRole: target.role } : { message },
      });
      log('api.notify', { action: 'notify', eventCount: 1 });
      if (target) {
        const task = routeToPeer({ kind: 'notify', sessionRef, message, target, eventId });
        return sendJson(res, 200, { ok: true, eventId, to: target.role, routedTo: target.session, taskId: task.taskId });
      }
      // 叫醒不阻塞响应；未配置 webhook 时 onEvent 只记受控日志。
      if (webhook) {
        void webhook
          .onEvent({
            type: EVENTS.AGENT_NOTIFY, sessionRef, eventId, at: config.now(), summary: message,
          })
          .catch(() => {});
      }
      return sendJson(res, 200, { ok: true, eventId });
    }

    if (pathname === '/api/watch' || pathname === '/api/unwatch') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watch' });
      if (!isSafeSessionRef(body.session)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watch' });
      }
      // 订阅者：缺省调度员；也可以是产品经理/施工方的某个会话。谁都可以替别人挂或取消。
      const subscriber = subscriberOf(body.subscriber);
      if (!subscriber || subscriber === body.session) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watch' });
      }
      const watching = pathname === '/api/watch';
      if (watching) {
        // on 缺省 done（与旧关注列表同义）；once 仅接受布尔。
        const on = body.on === undefined || body.on === null ? ['done'] : parseWatchKinds(body.on);
        if (!on || (body.once !== undefined && typeof body.once !== 'boolean') || body.all !== undefined) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watch' });
        }
        const sub = store.watchSession({
          sessionRef: body.session, subscriber, on, once: body.once === true, now: config.now(),
        });
        log('api.watch', { action: 'watch' });
        return sendJson(res, 200, {
          ok: true, session: body.session, subscriber, watched: true, on: sub.on, once: sub.once,
          subscribers: store.listSubscriptions(body.session).map((s) => s.subscriber),
        });
      }
      if (body.all !== undefined && typeof body.all !== 'boolean') {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watch' });
      }
      const all = body.all === true;
      const r = store.unwatchSession({ sessionRef: body.session, subscriber, all });
      log('api.unwatch', { action: 'watch' });
      return sendJson(res, 200, {
        ok: true, session: body.session, subscriber: all ? null : subscriber, watched: false, removed: r.removed,
        subscribers: store.listSubscriptions(body.session).map((s) => s.subscriber),
      });
    }

    if (pathname === '/api/watches') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watches' });
      const session = query.get('session');
      if (session && !isSafeSessionRef(session)) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watches' });
      const watches = session ? store.listSubscriptions(session) : store.listWatchedSessions();
      return sendJson(res, 200, { ok: true, watches });
    }

    // 各方直接沟通的记录（产品经理 ↔ 施工方，不经调度员）：调度员用 msgbox talks 查。
    // 旧→新排，便于按对话读；可按会话筛（发送方或收件方是它）。
    if (pathname === '/api/talks') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-talks' });
      const session = query.get('session');
      if (session && !isSafeSessionRef(session)) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-talks' });
      let limit = 50;
      const rawLimit = query.get('limit');
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 500) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-talks' });
        }
        limit = Number(rawLimit);
      }
      const nameOf = (role) => roleById(role, config.roles)?.name ?? null;
      const talks = store.peerForwards({ limit: session ? 1000 : limit })
        .map((t) => ({ t, v: forwardView(t) }))
        .filter(({ t, v }) => !session || t.fromSession === session || v.sessionRef === session)
        .slice(0, limit)
        .reverse()
        .map(({ t, v }) => ({
          taskId: v.taskId,
          at: v.at,
          kind: PEER_KIND_TALK[t.peerKind] ?? (t.action === 'create' ? 'new-session' : 'message'),
          from: { role: v.fromRole, name: nameOf(v.fromRole), session: t.fromSession },
          to: { role: v.toRole, name: nameOf(v.toRole), session: v.sessionRef },
          delivery: v.delivery,
          reason: v.reason,
          text: v.text,
          truncated: v.truncated,
        }));
      return sendJson(res, 200, { ok: true, talks });
    }

    // 管理页一次取齐：桥、订阅、最近事件（新→旧，含叫醒结论）。
    if (pathname === '/api/overview') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-overview' });
      let limit = 300;
      const rawLimit = query.get('limit');
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 1000) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-overview' });
        }
        limit = Number(rawLimit);
      }
      const hosts = store.listBridges({ now: config.now() }).map((b) => ({
        host: b.host, bridgeId: b.bridgeId, version: b.version, online: b.online, lastSeen: b.lastSeen,
        role: roleOfBridge(b),
      }));
      return sendJson(res, 200, {
        ok: true,
        now: config.now(),
        port: actualPort,
        webhookConfigured: webhook ? webhook.isConfigured() : false,
        roles: config.roles.map((r) => ({ role: r.role, name: r.name, aliases: [...r.aliases], duty: r.duty, hosts: [...r.hosts] })),
        hosts,
        watches: store.listWatchedSessions(),
        events: store.recentEvents({ limit }),
        forwards: store.recentForwards({ limit }).map(forwardView),
      });
    }

    // 会话在 hub 眼里的阶段（由最近一次状态事件推出），供 msgbox brief 合成快照。
    if (pathname === '/api/session-state') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-session-state' });
      const sessionRef = query.get('session');
      if (!isSafeSessionRef(sessionRef)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-session-state' });
      }
      const { lastEvent, lastAgentEvent } = store.sessionState(sessionRef);
      const background = lastEvent ? backgroundOf(lastEvent.data) : null;
      let phase = 'unknown';
      if (lastEvent?.type === 'session.needs_attention') phase = 'waiting-you';
      else if (lastEvent?.type === 'session.idle') phase = background > 0 ? 'paused' : 'stopped';
      return sendJson(res, 200, {
        ok: true,
        session: sessionRef,
        phase,
        lastEvent: lastEvent
          ? { id: lastEvent.id, type: lastEvent.type, at: lastEvent.at, background, kind: attentionKindOf(lastEvent.data) }
          : null,
        lastAgentEvent: lastAgentEvent
          ? { id: lastAgentEvent.id, type: lastAgentEvent.type, at: lastAgentEvent.at }
          : null,
        subscription: store.getSubscription(sessionRef),
        subscriptions: store.listSubscriptions(sessionRef),
      });
    }

    return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-route' });
  }

  const STATUS_DONE_SET = new Set([STATUS.DONE, STATUS.FAILED, STATUS.EXPIRED]);

  const handler = async (req, res) => {
    const started = Date.now();
    let isApiRoute = false;
    try {
      let urlObj;
      try {
        urlObj = new URL(req.url, 'http://127.0.0.1');
      } catch {
        return fail(res, ERRORS.INVALID_INPUT, { action: 'route' });
      }
      const pathname = urlObj.pathname;

      const isBridgeRoute =
        pathname === '/bridge/hello' ||
        pathname === '/bridge/pull' ||
        pathname === '/bridge/result' ||
        pathname === '/bridge/event';
      isApiRoute =
        pathname === '/api/call' ||
        pathname === '/api/hosts' ||
        pathname === '/api/events' ||
        pathname === '/api/ask' ||
        pathname === '/api/notify' ||
        pathname === '/api/watch' ||
        pathname === '/api/unwatch' ||
        pathname === '/api/watches' ||
        pathname === '/api/session-state' ||
        pathname === '/api/overview' ||
        pathname === '/api/whoami' ||
        pathname === '/api/talks' ||
        pathname.startsWith('/api/task/');
      // /api/* 用客户端契约错误体 {ok:false,error:{code,message}}；
      // /bridge/* 维持票01 的 {ok:false,error:<code>}。
      const routeFail = isApiRoute ? apiFail : fail;

      if (!isValidHostHeader(req.headers.host, actualPort)) {
        return routeFail(res, ERRORS.BAD_HOST, { action: 'route' });
      }
      const uiEntry = UI_FILES[pathname === '/' ? '/ui' : pathname];
      if (uiEntry && req.method === 'GET') return sendUiFile(res, uiEntry);
      const provided = bearerToken(req.headers.authorization);
      if (!tokenEquals(provided, token)) {
        return routeFail(res, ERRORS.UNAUTHORIZED, { action: 'route' });
      }

      if (!isBridgeRoute && !isApiRoute) {
        return fail(res, ERRORS.INVALID_INPUT, { action: 'route' });
      }
      // 桥端点全部 POST；/api/* 的方法校验在 handleApiRequest 内按路由做。
      if (isBridgeRoute && req.method !== 'POST') {
        return fail(res, ERRORS.INVALID_INPUT, { action: 'route' });
      }

      const buf = await readBody(req, config.maxBodyBytes);
      const body = parseJsonBody(buf);
      if (isBridgeRoute) {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return fail(res, ERRORS.INVALID_INPUT, { action: 'route' });
        }
        await handleBridgeRequest(req, res, pathname, body);
        return;
      }
      if (req.method === 'POST' && (!body || typeof body !== 'object' || Array.isArray(body))) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-route' });
      }
      await handleApiRequest(req, res, pathname, urlObj.searchParams, req.method, body);
    } catch (code) {
      const errCode = typeof code === 'string' && statusForError(code) ? code : ERRORS.INTERNAL;
      // 绝不记录异常 message 原文。
      if (isApiRoute) {
        apiFail(res, errCode, { action: 'api-route', durationMs: Date.now() - started });
      } else {
        fail(res, errCode, { action: 'route', durationMs: Date.now() - started });
      }
    } finally {
      if (res.writableEnded === false && res.destroyed === false) {
        try {
          res.end();
        } catch {
          /* 忽略 */
        }
      }
    }
  };

  const hub = {
    config,
    store,
    webhook,
    get port() {
      return actualPort;
    },
    token,
    dataDir,
    hubPath,

    async start() {
      server = http.createServer(handler);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedPort, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      actualPort = server.address().port;
      try {
        await persistHubJsonAndProtect();
      } catch (err) {
        await new Promise((r) => server.close(r));
        store.close();
        log.close();
        server = null;
        throw err;
      }
      log('hub.started', { host: '127.0.0.1', status: 'ok' });
      // 票02：webhook 补发泵；unref 不阻止进程退出，hub 停止时清理。
      if (webhook) {
        pumpTimer = setInterval(() => {
          void webhook.pump();
        }, config.webhookPumpIntervalMs);
        if (typeof pumpTimer.unref === 'function') pumpTimer.unref();
      }
      return { port: actualPort, token };
    },

    async stop() {
      if (pumpTimer) {
        clearInterval(pumpTimer);
        pumpTimer = null;
      }
      if (server) {
        await new Promise((resolve) => server.close(() => resolve()));
        server = null;
      }
      store.close();
      log('hub.stopped', { status: 'ok' });
      log.close();
    },

    // ---- 内部/票02 模块接口 ------------------------------------------------
    submitTask({
      host,
      action,
      input,
      sessionRef = null,
      requestId,
      waitMs,
    } = {}) {
      return store.submitTask({
        host,
        action,
        input,
        sessionRef,
        requestId,
        now: config.now(),
      });
    },
    getTask: (taskId) => store.getTask(taskId, { now: config.now() }),
    listTasks: (opts) => store.listTasks({ ...opts, now: config.now() }),
    listEvents: (opts) => store.listEvents(opts),
    getBridge: (bridgeId) => store.getBridge(bridgeId, { now: config.now() }),
    listBridges: () => store.listBridges({ now: config.now() }),
    appendEvent: (ev) => store.appendEvent({ ...ev, at: ev.at ?? config.now() }),
  };

  // 校验 action 常量被引用，避免 tree-shaking 误删（语义文档用途）。
  void ACTIONS;
  return hub;
}

export default createHub;
