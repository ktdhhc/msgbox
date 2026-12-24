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
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Store } from './store.js';
import { createWebhook, WEBHOOK_ENV_NAMES } from './webhook.js';
import { createUserEnvWriter } from './userenv.js';
import { createNotices, NOTICE_EVENT } from './notices.js';
import { PLANNED, REPO_ROOT, pluginDocs, pluginOf, repoVersion } from './connect.js';
import { startCodexCompanion } from './companions.js';
import { runDoctor } from './doctor.js';
import { createInstaller, isSupportedAction } from './installer.js';
import { createHostController, isSupportedHostAction, HOST_CONTROL_STATUSES } from './host-control.js';
import {
  DEFAULT_HOSTS, DEFAULT_ACTIONS, DEFAULT_EVENTS, WEBHOOK, USER, hostOf, hostEntry, isAddress, isSessionAddress,
  legacyRoleAddress, resolveName, displayName, splitFooter, withFooter,
} from './hosts.js';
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
  idleKindOf,
  backgroundOf,
  sanitizeEventContext,
  HOST_COLD_START_REASONS,
  SESSION_ACTIONS,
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
// 安装器对外状态（与 installer.js 顶部文档一致）；日志只记这里列出的受控值。
const INSTALL_STATUSES = new Set(['done', 'manual-only', 'dsh-running', 'busy', 'blocked', 'failed']);

const isControlledName = (v) => typeof v === 'string' && /^[a-z][a-zA-Z0-9.-]{0,40}$/.test(v);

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

/** 本机 CLI 的写法：node "<仓库>/bin/msgbox.mjs"（hub 和 CLI 在同一个仓库里）。 */
function defaultCli() {
  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'msgbox.mjs');
  return `node "${bin}"`;
}

function defaultLoop() {
  return {
    autoMax: DEFAULTS.LOOP_AUTO_MAX,
    gapMs: DEFAULTS.LOOP_GAP_MS,
    noUserInputGapMs: DEFAULTS.LOOP_NO_USER_INPUT_GAP_MS,
    pairWindowMs: DEFAULTS.LOOP_PAIR_WINDOW_MS,
    pairMax: DEFAULTS.LOOP_PAIR_MAX,
    senderWindowMs: DEFAULTS.LOOP_SENDER_WINDOW_MS,
    senderMax: DEFAULTS.LOOP_SENDER_MAX,
  };
}

/** 数据目录里可选的 config.json（{ loop:{…}, notices:{…} }）；没有或读不了按空。 */
function fileConfig(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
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
const WEBHOOK_DOCS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'webhook');

/**
 * 管理页「接入」要复制给接入方的原文：常驻指令、被叫醒时的例行步骤（setup.md 两节）和技能
 * （skill.md 的 ````markdown 块）。每次现读仓库里的文件，和文档永远一致；读不到给 null。
 */
function readWebhookTexts(dir = WEBHOOK_DOCS_DIR) {
  const read = (f) => {
    try { return fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n'); } catch { return null; }
  };
  const section = (text, heading) => {
    if (!text) return null;
    const start = text.indexOf(`\n${heading}\n`);
    if (start < 0) return null;
    const rest = text.slice(start + 1);
    const end = rest.search(/\n---\n/);
    return (end < 0 ? rest : rest.slice(0, end)).trim();
  };
  const setup = read('setup.md');
  const skillDoc = read('skill.md');
  let skill = null;
  if (skillDoc) {
    const open = skillDoc.indexOf('````markdown\n');
    const close = open < 0 ? -1 : skillDoc.indexOf('\n````', open + 12);
    if (open >= 0 && close > open) skill = skillDoc.slice(open + '````markdown\n'.length, close).trim() + '\n';
  }
  return { instructions: section(setup, '## 常驻指令'), wake: section(setup, '## 被叫醒时（webhook 例行步骤）'), skill };
}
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
    // 宿主表（见 hosts.js）；identityFooter=false 时转发正文不附说明。
    hosts: options.hosts ?? DEFAULT_HOSTS,
    identityFooter: options.identityFooter ?? true,
    // 说明里附本机 CLI 的写法（msgbox := node "<路径>"），技能里不用写死路径；false 不附。
    cli: options.cli === undefined ? defaultCli() : options.cli,
    // 防死循环阈值（DEFAULTS.LOOP_*）；hub 选项 loop 或数据目录 config.json 的 loop 可改。
    loop: { ...defaultLoop(), ...(fileConfig(options.dataDir || defaultDataDir()).loop ?? {}), ...(options.loop ?? {}) },
    notices: { ...(fileConfig(options.dataDir || defaultDataDir()).notices ?? {}), ...(options.notices ?? {}) },
    // /api/call 等待（票02 02.1）：默认 30 秒、上限 60 秒，测试可注入缩短。
    callWaitDefaultMs: options.callWaitDefaultMs ?? DEFAULTS.CALL_WAIT_DEFAULT_MS,
    callWaitMaxMs: options.callWaitMaxMs ?? DEFAULTS.CALL_WAIT_MAX_MS,
    now: options.now ?? (() => Date.now()),
    secureToken: options.secureToken !== false,
    fileLog: options.fileLog !== false,
    webhookPumpIntervalMs: options.webhookPumpIntervalMs ?? 2_000,
    // 管理页「测一下」最多等多久（毫秒）。
    connectTestWaitMs: options.connectTestWaitMs ?? 15_000,
  };
  // 插件文档和清单所在的仓库（测试可注入）。
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  // 票04：体检 runner 与白名单安装器。测试可注入假替身；安装器默认实例只建一次，
  // 同一宿主的并发锁才能跨请求生效。创建本身不执行任何外部命令。
  const doctorRunner = typeof options.doctor === 'function' ? options.doctor : runDoctor;
  const installer = options.installer && typeof options.installer.run === 'function'
    ? options.installer
    : createInstaller({ repoRoot, dataDir, env: process.env, platform: process.platform });
  const hostControl = options.hostControl && typeof options.hostControl.run === 'function'
    ? options.hostControl
    : createHostController({
      repoRoot,
      dataDir,
      env: process.env,
      platform: process.platform,
      installer,
      restartCompanion: () => (companion?.restart ? companion.restart() : { ok: false, reason: 'unavailable' }),
    });
  const connectTests = new Set(); // 正在“测一下”的宿主，同一宿主一次只测一个

  // webhook 选项（票02）：仅当 options.webhook 为对象时启用（serve 生产路径
  // 显式传入 {}）。缺省关闭——测试不读真实环境/注册表；webhook 测试注入
  // 假读取器与本地假服务。
  const webhookOptions =
    options.webhook && typeof options.webhook === 'object' ? options.webhook : null;
  // 管理页「接入」保存地址和密钥：写当前用户的环境变量。测试注入假写入器。
  const userEnvWriter = typeof options.userEnvWriter === 'function' ? options.userEnvWriter : createUserEnvWriter();
  const webhookTestTimes = []; // 测试推送限频：一分钟最多 5 次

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

  const identities = () => store.listIdentities();
  const nameOf = (address) => (address ? displayName(address, { identities: identities(), hosts: config.hosts }) : null);

  /** 旧记录的发送方地址：fromAddr → fromSession → 旧角色（dispatcher 即 webhook）→ 正文说明里推回。 */
  function senderAddrOf(t, inferred = null) {
    if (t.fromAddr) return t.fromAddr;
    if (t.fromSession) return t.fromSession;
    const legacy = t.fromRole ? legacyRoleAddress(t.fromRole) : null;
    if (legacy === WEBHOOK) return WEBHOOK;
    if (inferred === WEBHOOK || inferred === USER || isSessionAddress(inferred)) return inferred;
    return legacy ?? (inferred ? (inferred === 'webhook' ? WEBHOOK : inferred) : null);
  }

  /**
   * 管理页 / talks 的一条转发：谁 → 哪个会话、正文（去掉说明）、送达情况。
   * delivery：pending 等回执 / delivered 已送达 / queued 对方忙、已进宿主排队 / held 扣下 /
   * rejected 被宿主拒收 / failed 出错 / dropped 已丢弃 / expired 过期。
   */
  function forwardView(t) {
    const { body: text, from: inferred } = splitFooter(t.input?.prompt);
    const r = t.result && typeof t.result === 'object' ? t.result : {};
    const rejected = r.status === 'rejected' || r.admission === 'rejected' || r.creation === 'rejected';
    let delivery;
    if (t.status === STATUS.HELD) delivery = 'held';
    else if (t.status === STATUS.QUEUED || t.status === STATUS.CLAIMED) delivery = t.retries > 0 ? 'retrying' : 'pending';
    else if (t.status === STATUS.EXPIRED) delivery = 'expired';
    else if (t.status === STATUS.FAILED) {
      delivery = t.errorCode === 'dropped' ? 'dropped'
        : t.errorCode === 'retry-exhausted' || rejected ? 'rejected' : 'failed';
    } else if (rejected) delivery = 'rejected';
    else delivery = r.delivery === 'queued' ? 'queued' : 'delivered';
    const target = t.sessionRef ?? (typeof r.session === 'string' ? r.session : null);
    const from = senderAddrOf(t, inferred);
    const MAX = 4000;
    return {
      taskId: t.taskId,
      at: t.createdAt,
      finishedAt: t.finishedAt,
      action: t.action,
      host: t.host,
      sessionRef: target,
      from,
      fromName: nameOf(from),
      to: target ?? `${t.host}:新会话`,
      toName: target ? nameOf(target) : hostEntry(t.host, config.hosts)?.name ?? t.host,
      kind: t.peerKind ?? null,
      chainId: t.chainId ?? null,
      hop: t.hop ?? null,
      heldReason: t.heldReason ?? null,
      delivery,
      retries: t.retries,
      errorCode: t.errorCode,
      // 宿主拒收原因是受控码（如 proto.sessionNotFound），可以显示。
      reason: typeof r.reason === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(r.reason) ? r.reason : null,
      text: text.length > MAX ? text.slice(0, MAX) : text,
      truncated: text.length > MAX,
    };
  }

  /**
   * 把一个称呼解析成地址（会话 / webhook / user），先看用户自定义身份。只说宿主、没有具体会话的
   * （如“zcode”）不是地址，返回 null。
   */
  function addressOf(value) {
    if (value === undefined || value === null) return null;
    const r = isAddress(value) ? { address: value }
      : resolveName(String(value), { identities: identities(), hosts: config.hosts });
    const addr = r?.address ?? null;
    // 经 webhook 接入的宿主（webhook）没有会话：webhook:x 这种不是地址。
    if (isSessionAddress(addr) && hostEntry(hostOf(addr), config.hosts)?.via === 'webhook') return null;
    return addr;
  }

  /** 订阅者：缺省 webhook；也可以是 user 或某个会话。不合法返回 null。 */
  function subscriberOf(value) {
    if (value === undefined || value === null) return WEBHOOK;
    return addressOf(value);
  }

  // ---- 防死循环：对话链 ---------------------------------------------------------
  /** 发送方所在宿主是否支持上报 user.input（Antigravity / Codex 不上报，采用较短续链窗口防误扣）。 */
  function hostReportsUserInput(addr) {
    if (!isSessionAddress(addr)) return true;
    const host = hostOf(addr);
    const declared = store.listBridges().filter((b) => b.host === host && Array.isArray(b.events));
    if (declared.length > 0) return declared.some((b) => b.events.includes('events.userInput'));
    return host !== 'antigravity' && host !== 'codex';
  }

  /**
   * 回 last 这条消息时是连续的第几条（hop 记的就是“没有用户参与的连续条数”）：
   *  - last 离现在超过 gapMs：不算连续，从 1 算；
   *  - last 是用户放行过的（被扣下后送达）：放行等于用户参与了，从它之后重新算；
   *  - 否则 last 的条数 + 1。
   */
  function nextHop(last, gapMs = config.loop.gapMs) {
    const deliveredAt = last.finishedAt ?? last.createdAt;
    if (config.now() - deliveredAt > gapMs) return 1;
    const base = last.heldReason ? 1 : (Number.isInteger(last.hop) ? last.hop : 1);
    return base + 1;
  }

  /**
   * 发送方 X 发给 target 的这条消息属于哪条链、连续第几条——按「会话对」独立分链，防止串链误扣：
   *  - X 是会话：
   *    1) 目标也是会话时，优先查「目标最近发给 X 的触发消息」（即 X ↔ target 这一对的对话链），
   *       避免另一个会话 A 的高跳数串到 B 身上；
   *    2) 目标没发过给 X（或已被用户亲手输入打断）时，再看送进 X 的最近一条触发消息：
   *       仅承接非会话来处（如 webhook 派活后 X 转派给目标），绝不把别的会话的跳数传染给新目标/新会话；
   *    3) 对不上报 user.input 的宿主（Antigravity / Codex），续链窗口缩为 noUserInputGapMs（默认 5 分钟），
   *       防止用户亲手下达新任务被误判成死循环。
   *  - webhook 接入方带 chain 接上原链；不带算新链（说明是用户新交代的）。
   */
  function chainFor(fromAddr, explicitChain = null, { target = null, action = 'send' } = {}) {
    if (isSessionAddress(fromAddr)) {
      const gapMs = hostReportsUserInput(fromAddr) ? config.loop.gapMs : config.loop.noUserInputGapMs;
      const userAt = store.lastUserInputAt(fromAddr);
      if (isSessionAddress(target)) {
        const pairLast = store.lastTriggerInto(fromAddr, { from: target });
        if (pairLast && userAt <= (pairLast.finishedAt ?? pairLast.createdAt)) {
          return { chainId: pairLast.chainId ?? pairLast.taskId, hop: nextHop(pairLast, gapMs) };
        }
      }
      const last = store.lastTriggerInto(fromAddr);
      if (last && userAt <= (last.finishedAt ?? last.createdAt)) {
        const lastFrom = senderAddrOf(last);
        const crossSession = isSessionAddress(lastFrom)
          && (action === 'create' || (isSessionAddress(target) && lastFrom !== target));
        if (!crossSession) {
          return { chainId: last.chainId ?? last.taskId, hop: nextHop(last, gapMs) };
        }
      }
      return { chainId: randomUUID(), hop: 1 };
    }
    if (typeof explicitChain === 'string' && explicitChain) {
      const last = store.lastInChain(explicitChain);
      if (last) return { chainId: explicitChain, hop: nextHop(last) };
    }
    return { chainId: randomUUID(), hop: 1 };
  }

  /** 订阅提醒不计数、也不当作叫起对方的消息：只为显示沿用被盯会话所在的链和条数。 */
  function reminderChainOf(watched) {
    const last = store.lastTriggerInto(watched);
    return last ? { chainId: last.chainId ?? last.taskId, hop: last.hop ?? 1 } : { chainId: randomUUID(), hop: 1 };
  }

  /** 要不要扣下：没有用户参与连续来回超过 autoMax 条，或一个会话短时间发得过多。返回原因或 null。 */
  function holdReasonOf({ fromAddr, hop }) {
    const L = config.loop;
    if (Number.isInteger(hop) && hop > L.autoMax) return 'auto';
    if (!isSessionAddress(fromAddr)) return null;
    if (store.countSentSince(fromAddr, config.now() - L.senderWindowMs) >= L.senderMax) return 'rate';
    return null;
  }

  const HELD_TEXT = Object.freeze({
    auto: (h) => `没有你参与，已连续自动来回到第 ${h} 条（上限 ${config.loop.autoMax} 条）`,
    rate: () => `同一会话 ${Math.round(config.loop.senderWindowMs / 60000)} 分钟内向外发超过 ${config.loop.senderMax} 条`,
  });

  /**
   * 统一的转发入口（create / send，以及 hub 代送的回报、提问、订阅提醒、给用户的转告）：
   * 定链与跳数、附说明、需要时扣下并告诉用户。返回 { task, held }。
   */
  function forward({
    host, action = 'send', input, target = null, fromAddr, fromSession = null, kind = null,
    notifyOn = null, explicitChain = null, chain = null, noticeId = null, identity = true,
  }) {
    const exempt = kind === 'user-notice';
    const c = exempt ? { chainId: null, hop: null } : chain ?? chainFor(fromAddr, explicitChain, { target, action });
    const reminder = kind === 'done' || kind === 'attention';
    const heldReason = exempt || reminder ? null : holdReasonOf({ fromAddr, hop: c.hop });
    let prompt = input.prompt;
    if (config.identityFooter && identity !== false && typeof prompt === 'string') {
      prompt = withFooter(prompt, {
        from: fromAddr,
        to: target ?? `${host}:新会话`,
        kind,
        hop: c.hop,
        // 离上限还剩两条起提醒收口。
        wrapUp: !reminder && Number.isInteger(c.hop) && c.hop >= config.loop.autoMax - 1,
        noticeId,
        cli: config.cli || null,
        identities: identities(),
      });
    }
    const legacy = isSessionAddress(fromAddr) ? hostEntry(hostOf(fromAddr), config.hosts)?.legacyRole ?? null
      : fromAddr === WEBHOOK ? 'dispatcher' : null;
    const task = store.submitTask({
      host,
      action,
      input: { ...input, prompt },
      sessionRef: target,
      notifyOn,
      fromRole: legacy,
      fromSession,
      peerKind: kind,
      fromAddr,
      chainId: c.chainId,
      hop: c.hop,
      heldReason,
      now: config.now(),
    });
    if (heldReason) {
      log('api.held', { action: 'held', host, taskId: task.taskId, code: heldReason });
      const text = `${nameOf(fromAddr) ?? fromAddr}（${fromAddr}）发给 ${target ? `${nameOf(target)}（${target}）` : `${host} 新会话`} 的消息被扣下：${HELD_TEXT[heldReason](c.hop)}。`
        + `要放行执行 msgbox release ${task.taskId}，要丢弃执行 msgbox drop ${task.taskId}。`;
      const eventId = store.appendEvent({
        type: EVENTS.CHAIN_HELD, sessionRef: isSessionAddress(fromAddr) ? fromAddr : null, at: config.now(),
        data: { taskId: task.taskId, reason: heldReason, hop: c.hop, chainId: c.chainId, to: target },
      });
      notices.add({
        kind: 'held', from: fromAddr, session: isSessionAddress(fromAddr) ? fromAddr : null, text, eventId,
        taskId: task.taskId, chainId: c.chainId,
      });
    }
    return { task, held: Boolean(heldReason) };
  }

  /** 把回报 / 提问 / 订阅提醒作为一条转发送进对方会话；记录在任务表里，msgbox talks 可查。 */
  function routeToPeer({ kind, sessionRef, message, target, eventId, markWake = true }) {
    const host = hostOf(target);
    const reminder = kind === 'done' || kind === 'attention';
    const r = forward({
      host,
      input: { session: target, prompt: message },
      target,
      fromAddr: sessionRef,
      fromSession: sessionRef,
      kind,
      chain: reminder ? reminderChainOf(sessionRef) : null,
    });
    if (markWake) store.setEventWake(eventId, r.held ? 'held' : 'peer');
    log('api.peer-routed', { action: kind, host, taskId: r.task.taskId });
    return r;
  }

  /** 把订阅提醒的扩展上下文拼成附加说明行（有就附，没有返回空数组，保持首句兼容）。 */
  function subscriptionDetails({ idle, kind, stale, data }) {
    if (!data || typeof data !== 'object') return [];
    const lines = [];
    if (idle) {
      const bg = backgroundOf(data);
      const tasks = Array.isArray(data.backgroundTasks) && data.backgroundTasks.length
        ? data.backgroundTasks.join('、') : null;
      if (stale && bg > 0) {
        lines.push(`后台任务：${bg} 个${tasks ? `（${tasks}）` : ''}`);
      } else if (kind === 'error') {
        if (typeof data.error === 'string' && data.error) lines.push(`错误原因：${data.error}`);
        if (bg > 0) lines.push(`未结束后台任务：${bg} 个${tasks ? `（${tasks}）` : ''}`);
      }
      if (typeof data.summary === 'string' && data.summary) {
        const label = kind === 'error' ? '中断前最后回复' : (stale || kind === 'interrupted') ? '停下前最后回复' : '最后回复摘要';
        lines.push(`${label}：${data.summary}`);
      }
    } else {
      const parts = [];
      if (typeof data.tool === 'string' && data.tool) parts.push(`工具：${data.tool}`);
      const detail = typeof data.detail === 'string' && data.detail ? data.detail
        : typeof data.reason === 'string' && data.reason ? data.reason : null;
      if (detail) parts.push(kind === 'question' ? `问题：${detail}` : `说明：${detail}`);
      if (parts.length) lines.push(`详情：${parts.join('；')}`);
      if (Array.isArray(data.options) && data.options.length) {
        lines.push(`可选项：${data.options.join(' / ')}`);
      }
    }
    return lines;
  }

  /** 订阅者是会话或用户时：把「做完 / 出错 / 等处理」提醒及上下文送进那个会话，或放进用户收件箱。 */
  function deliverSubscription({ subscriber, type, sessionRef, eventId, kind, stale, data = null }) {
    try {
      const idle = type === EVENTS.SESSION_IDLE;
      const who = nameOf(sessionRef) ?? '对方会话';
      let what;
      let whySub = idle ? '做完' : '等审批/提问';
      if (stale) what = '停下等后台任务很久了，一直没继续';
      else if (idle) {
        if (kind === 'restart') what = '所在宿主重启了，后台任务已结束，按做完处理';
        else if (kind === 'error') { what = '这一轮因出错中断了'; whySub = '状态'; }
        else if (kind === 'interrupted') what = '这一轮被打断/取消了';
        else what = '这一轮做完了（已停稳，没有后台任务）';
      } else {
        what = kind === 'approval' ? '在等审批' : kind === 'question' ? '在问用户问题' : '在等人处理';
      }
      const head = `${who} ${sessionRef} ${what}（你订阅了它的${whySub}提醒）。`;
      const details = subscriptionDetails({ idle, kind, stale, data });
      const message = details.length ? `${head}\n${details.join('\n')}` : head;
      if (subscriber === USER) {
        notices.add({
          kind: idle && kind !== 'error' ? 'done' : 'attention', from: sessionRef, session: sessionRef, eventId,
          text: message,
        });
        return true;
      }
      routeToPeer({
        kind: idle ? 'done' : 'attention', sessionRef, message, target: subscriber, eventId, markWake: false,
      });
      return true;
    } catch {
      return false;
    }
  }

  // ---- 能力声明 ---------------------------------------------------------------
  /** 只报事件的桥（Claude 每个会话的 claude-events）不算派活桥。 */
  function isEventsOnly(b) {
    return !Array.isArray(b.actions) && Array.isArray(b.capabilities) && b.capabilities.length > 0
      && b.capabilities.every((c) => c === 'events');
  }

  /** 宿主能做的动作：声明过的取并集；旧桥没报按宿主默认；不认识的宿主返回 null（不拦）。 */
  function hostActions(host) {
    const bridges = store.listBridges().filter((b) => b.host === host && !isEventsOnly(b));
    const declared = bridges.filter((b) => Array.isArray(b.actions));
    if (declared.length > 0) return [...new Set(declared.flatMap((b) => b.actions))];
    return DEFAULT_ACTIONS[host] ? [...DEFAULT_ACTIONS[host]] : null;
  }

  function hostEvents(host) {
    const bridges = store.listBridges().filter((b) => b.host === host);
    const declared = bridges.filter((b) => Array.isArray(b.events));
    if (declared.length > 0) return [...new Set(declared.flatMap((b) => b.events))];
    return DEFAULT_EVENTS[host] ? [...DEFAULT_EVENTS[host]] : [];
  }

  /** 宿主表：名字、别名、接入方式、在线、能做什么；msgbox hosts / whoami / 管理页用。 */
  function hostTable() {
    const bridges = store.listBridges({ now: config.now() });
    const ids = identities();
    const known = new Set([...config.hosts.map((h) => h.host), ...bridges.map((b) => b.host)]);
    return [...known].map((host) => {
      const h = hostEntry(host, config.hosts);
      const mine = bridges.filter((b) => b.host === host);
      const webhookHost = h?.via === 'webhook';
      return {
        host,
        name: h?.name ?? host,
        aliases: h ? [...h.aliases] : [],
        via: h?.via ?? 'bridge',
        online: webhookHost ? Boolean(webhook?.isConfigured()) : mine.some((b) => b.online && !isEventsOnly(b)),
        actions: webhookHost ? [] : hostActions(host),
        events: hostEvents(host),
        identities: ids.filter((i) => i.target === host || hostOf(i.target) === host).map((i) => i.name),
        bridges: mine.map((b) => ({
          bridgeId: b.bridgeId, version: b.version, online: b.online, lastSeen: b.lastSeen,
          eventsOnly: isEventsOnly(b),
        })),
        // 仓库里这个插件的版本：装的比它旧时管理页提示更新。
        latest: pluginOf(host) ? repoVersion(pluginOf(host), repoRoot) : null,
      };
    });
  }

  const notices = createNotices({
    store,
    log,
    now: config.now,
    remindMs: config.notices.remindMs,
    maxAttempts: config.notices.maxAttempts,
    activeWindowMs: config.notices.activeWindowMs,
    identities,
    forward: ({ target, notice, prompt }) => {
      const host = hostOf(target);
      const r = forward({
        host,
        input: { session: target, prompt },
        target,
        fromAddr: notice.from && isAddress(notice.from) ? notice.from : USER,
        fromSession: isSessionAddress(notice.from) ? notice.from : null,
        kind: 'user-notice',
        noticeId: notice.id,
      });
      // ZCode 4.0 系统通知：对方宿主声明了 toast 就顺带弹一条（窗口在前台时宿主不弹）。
      if ((hostActions(host) ?? []).includes('toast')) {
        store.submitTask({
          host, action: 'toast', now: config.now(),
          input: { title: 'msgbox：给你的消息', body: [...String(notice.text)].slice(0, 230).join('') || '有一条给你的消息' },
        });
      }
      return r.task;
    },
    wakeWebhook: async (n) => {
      if (!webhook) return false;
      const r = await webhook.wake({
        type: NOTICE_EVENT[n.kind] ?? EVENTS.USER_REPORT, sessionRef: n.session, eventId: n.eventId,
        at: config.now(), summary: n.text, extra: { noticeId: n.id, ...(n.chainId ? { chain: n.chainId } : {}) },
      });
      return Boolean(r?.woke);
    },
  });

  /** 没写收件人的回报送哪：最近一条送进这个会话的转发的发送方；没有来处给用户。 */
  function replyTargetOf(sessionRef) {
    if (!sessionRef) return USER;
    const last = store.lastForwardInto(sessionRef, { now: config.now() });
    if (!last) return USER;
    const from = senderAddrOf(last, splitFooter(last.input?.prompt).from);
    if (from === WEBHOOK || from === USER) return from;
    if (isSessionAddress(from) && from !== sessionRef) return from;
    return from ? USER : WEBHOOK;
  }

  /**
   * 宿主原生的会话间消息（ZCode SendToSession）hub 拦不住：两会话来回超过阈值时只能告诉用户
   * （每对会话每个窗口最多一次），由用户决定要不要去打断（msgbox interrupt）。
   */
  const nativeLoopAlerted = new Map();
  function checkNativeLoop(to, from, eventId) {
    const L = config.loop;
    const t = config.now();
    const key = [to, from].sort().join('|');
    const last = nativeLoopAlerted.get(key);
    if (last !== undefined && t - last < L.pairWindowMs) return;
    if (store.countPairSince(to, from, t - L.pairWindowMs) <= L.pairMax) return;
    nativeLoopAlerted.set(key, t);
    toUser({
      kind: 'held', from, session: from, eventId,
      text: `${nameOf(from)}（${from}）和 ${nameOf(to)}（${to}）用宿主自带的会话工具 ${Math.round(L.pairWindowMs / 60000)} 分钟内来回超过 ${L.pairMax} 条，msgbox 拦不住这类消息。`
        + `需要时用 msgbox interrupt ${to} 或 msgbox interrupt ${from} 打断。`,
    });
  }

  /** 记一条“给用户”的消息：事件 user.report / user.ask，再交给 notices 去送。 */
  function toUser({ kind, from, session = null, text, eventId = null, chainId = null }) {
    return notices.add({ kind, from, session, text, eventId, chainId });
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
   * 暂停复查：实时问会话所在宿主的桥，这个会话现在还有几个后台任务、是否在跑。
   * 不按宿主名单：任何在线、声明了 read 的桥都问（ZCode、dsh，以后接的宿主也一样）；
   * 桥回的不是带整数 background 的 activity 视图就当不知道。例外：Claude 的后台数由 Stop 钩子
   * 直接给，读会话要占用值班会话，不复查；0.3.0 以前的 ZCode 桥没有 activity 视图，也不问。
   */
  async function recheckSession(sessionRef) {
    const host = typeof sessionRef === 'string' ? sessionRef.slice(0, sessionRef.indexOf(':')) : '';
    if (!host || host === 'claude') return null;
    if (!(hostActions(host) ?? []).includes('read')) return null;
    const bridge = store.listBridges({ now: config.now() }).find((b) => b.host === host && b.online && !isEventsOnly(b));
    if (!bridge) return null;
    const [major, minor] = String(bridge.version ?? '0.0').split('.').map(Number);
    if (host === 'zcode' && !(major > 0 || minor >= 3)) return null;
    const [summary, activity] = await Promise.all([
      readViaBridge(host, { session: sessionRef, view: 'summary' }),
      readViaBridge(host, { session: sessionRef, view: 'activity', limit: 200 }),
    ]);
    if (!activity || !Number.isInteger(activity.background)) return null;
    return { background: activity.background, status: summary?.summary?.status ?? summary?.status ?? null };
  }
  let server = null;
  let pumpTimer = null;
  let companion = null; // msgbox serve 顺带拉起的 Codex 桥（hub 选项 companions）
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

  /**
   * cli.txt：一行本机 CLI 的写法（与转发说明里 msgbox := … 相同），不含令牌。没有收到过 msgbox 消息的
   * 会话（用户直接在里面交代的）照技能读这个文件就知道怎么调用，技能里不用写死路径。
   */
  function persistCliHint() {
    if (!config.cli) return;
    try {
      fs.writeFileSync(path.join(dataDir, 'cli.txt'), `${config.cli}\n`, 'utf8');
    } catch {
      log('cli-hint-write-failed');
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
        // 0.4.0：不再认角色（旧桥带 role 也忽略）；动作级能力 actions、事件能力 events 只收受控短名。
        role: null,
        actions: Array.isArray(body.actions) ? body.actions.filter(isControlledName).slice(0, 64) : null,
        events: Array.isArray(body.events) ? body.events.filter(isControlledName).slice(0, 64) : null,
        modes: Array.isArray(body.modes) ? body.modes.filter(isControlledName).slice(0, 16) : null,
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
        role: bridge.role, // 心跳不改握手声明
        actions: bridge.actions,
        events: bridge.events,
        modes: bridge.modes,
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
        if (PRESERVE_CODE_ACTIONS.has(task.action) && isControlledCode(reportedCode)) {
          // 0.4.0：读与新动作的失败也保留受控码（如运行中读会话的 busy / timeout），不再一律 bridge-error。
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
        actions: bridge.actions,
        events: bridge.events,
        modes: bridge.modes,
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
        let data = ev.data && typeof ev.data === 'object' ? ev.data : null;
        // 0.4.0 新事件只收受控字段：user.input 不带内容；peer.message 只带发送方会话。
        if (ev.type === EVENTS.USER_INPUT) {
          if (!sessionRef) continue;
          data = {
            ...(data?.inputOrigin === 'desktop' || data?.inputOrigin === 'mobile' ? { inputOrigin: data.inputOrigin } : {}),
            ...(data?.focused === true ? { focused: true } : {}),
          };
        } else if (ev.type === EVENTS.PEER_MESSAGE) {
          if (!sessionRef || !isSafeSessionRef(data?.from)) continue;
          data = { from: data.from };
        } else if (ev.type === EVENTS.SESSION_IDLE || ev.type === EVENTS.SESSION_NEEDS_ATTENTION) {
          data = sanitizeEventContext(ev.type, data);
        }
        const recvAt = config.now();
        const eventId = store.appendEvent({ type: ev.type, sessionRef, at, data, recvAt });
        if (ev.type === EVENTS.USER_INPUT) notices.onUserInput(sessionRef, recvAt);
        if (ev.type === EVENTS.PEER_MESSAGE) checkNativeLoop(sessionRef, data.from, eventId);
        if (firstType === undefined) {
          firstType = ev.type;
          firstSessionRef = sessionRef ?? undefined;
        }
        count += 1;
        // 票02：叫醒决策不阻塞桥响应；onEvent 内部自捕获异常。
        if (webhook) {
          const evKind = ev.type === EVENTS.SESSION_IDLE ? idleKindOf(data) : attentionKindOf(data);
          void webhook
            .onEvent({
              type: ev.type, sessionRef, eventId, at,
              kind: evKind, background: backgroundOf(data), data,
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
  // talks 里 hub 代送的消息类别：回报、提问、订阅的做完 / 等处理提醒。
  const PEER_KIND_TALK = { notify: 'report', ask: 'question', done: 'done', attention: 'attention', 'user-notice': 'user-notice' };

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
      // 派活时附带的一次性订阅（只限 create/send）：做完/等处理时叫醒 webhook 接入方。
      let notifyOn = null;
      if (body.notifyOn !== undefined && body.notifyOn !== null) {
        notifyOn = parseWatchKinds(body.notifyOn);
        if (!notifyOn || (body.action !== 'create' && body.action !== 'send')) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-call', host: hostName });
        }
      }

      // 0.4.0 能力声明：对方宿主没声明这个动作就当场拒绝（不再排队后失败，如 Claude 的 create）。
      const actions = hostActions(hostName);
      if (actions && !actions.includes(body.action)) {
        return apiFail(res, ERRORS.UNSUPPORTED_BY_HOST, { action: 'api-call', host: hostName });
      }
      // send 要引导（steer）：对方宿主得声明过 steer，否则当场拒绝，不悄悄退回排队。
      if (body.action === 'send' && body.input?.delivery === 'steer' && actions && !actions.includes('steer')) {
        return apiFail(res, ERRORS.UNSUPPORTED_BY_HOST, { action: 'api-call', host: hostName });
      }
      // create / send 指定思考强度（effort）：对方宿主得声明过 effort，否则当场拒绝，不悄悄忽略。
      if ((body.action === 'create' || body.action === 'send') && body.input?.effort != null && actions && !actions.includes('effort')) {
        return apiFail(res, ERRORS.UNSUPPORTED_BY_HOST, { action: 'api-call', host: hostName });
      }

      // 离线宿主的调用照常入队，bridge.online 后补发（主规格 §5）；
      // bridge-not-found 不适用于提交路径。
      const rawWait = Number.isFinite(body.waitMs) ? body.waitMs : config.callWaitDefaultMs;
      const waitMs = Math.max(0, Math.min(rawWait, config.callWaitMaxMs));
      const sessionRef = sessionRefForAction(body.action, body.input);
      const isForward = body.action === 'create' || body.action === 'send';
      let task;
      if (isForward) {
        // 发送方：会话地址只认 fromSession（CLI 按运行环境、Claude 插件工具自动带上）；from 只能是
        // webhook / 用户或用户起的名字；都没有按 webhook。
        const fromSession = isSafeSessionRef(body.fromSession) ? body.fromSession : null;
        let fromAddr = fromSession;
        if (!fromAddr) {
          const named = body.from === undefined || body.from === null ? null
            : addressOf(body.from);
          fromAddr = named === USER ? USER : WEBHOOK;
        }
        const r = forward({
          host: hostName,
          action: body.action,
          input: body.input,
          target: sessionRef,
          fromAddr,
          fromSession,
          notifyOn,
          explicitChain: typeof body.chain === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(body.chain) ? body.chain : null,
          identity: body.identity,
        });
        task = r.task;
        if (r.held) {
          return sendJson(res, 200, {
            ok: true, status: 'held', taskId: task.taskId, operation: null, heldReason: task.heldReason,
            chainId: task.chainId, hop: task.hop,
          });
        }
      } else {
        task = store.submitTask({
          host: hostName,
          action: body.action,
          input: body.input,
          sessionRef,
          now: config.now(),
        });
      }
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
        ...(current.chainId ? { chainId: current.chainId, hop: current.hop } : {}),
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
      // hosts：各桥（旧字段保留，供旧插件查值班桥在线）；table：宿主表（名字、别名、接入方式、能做什么）。
      const hosts = store.listBridges().map((b) => ({
        host: b.host,
        bridgeId: b.bridgeId,
        version: b.version,
        online: b.online,
        lastSeen: b.lastSeen,
        capabilities: b.capabilities,
        actions: isEventsOnly(b) ? [] : (b.actions ?? DEFAULT_ACTIONS[b.host] ?? null),
        events: b.events ?? DEFAULT_EVENTS[b.host] ?? null,
        sessions: b.sessions,
      }));
      return sendJson(res, 200, { ok: true, hosts, table: hostTable(), identities: identities() });
    }

    // 我是谁（按调用方的会话 / 宿主）、宿主表、用户自定义的身份、用户最近在哪亲手输入过。
    if (pathname === '/api/whoami') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-whoami' });
      const host = query.get('host');
      const session = query.get('session');
      if ((host && !isValidRefValue(host)) || (session && !isSafeSessionRef(session))) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-whoami' });
      }
      const ids = identities();
      const address = session ?? (host ? null : WEBHOOK);
      const last = store.lastUserInput({ since: config.now() - (config.notices.activeWindowMs ?? DEFAULTS.USER_ACTIVE_WINDOW_MS) });
      return sendJson(res, 200, {
        ok: true,
        you: {
          address,
          host: host ?? (session ? hostOf(session) : null),
          name: address ? nameOf(address) : hostEntry(host, config.hosts)?.name ?? host,
          identities: ids.filter((i) => i.target === address || (host && i.target === host)).map((i) => i.name),
        },
        hosts: hostTable(),
        identities: ids,
        user: last ? { lastInputAt: last.at, lastInput: last.address } : { lastInputAt: null, lastInput: null },
        cli: config.cli || null,
      });
    }

    // 体检（票04）：公共环境 + 五个宿主 + Webhook 的完整结果，只读。runner 可注入，
    // 默认用 src/doctor.js 的 runDoctor；结果原样返回（含 ok/level/generatedAt）。
    if (pathname === '/api/doctor') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-doctor' });
      const started = Date.now();
      const result = await doctorRunner({ repoRoot, dataDir, env: process.env, platform: process.platform });
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        log('api.doctor', { action: 'doctor', status: 'failed', durationMs: Date.now() - started });
        return apiFail(res, ERRORS.INTERNAL, { action: 'api-doctor' });
      }
      const level = ['ok', 'info', 'warn', 'error'].includes(result.level) ? result.level : 'unknown';
      log('api.doctor', { action: 'doctor', status: level, durationMs: Date.now() - started });
      return sendJson(res, 200, result);
    }

    // 管理页「接入」：每个接入方的桥、版本（装的和仓库里的）、能力、排队、装法和局限（读插件 README）。
    if (pathname === '/api/connect') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-connect' });
      companion?.recheck?.(); // 用户自己装好 Codex 插件后，不用重启 hub 就拉起桥
      const now = config.now();
      const all = store.listBridges({ now });
      const queued = new Map(store.queuedByHost({ now }).map((q) => [q.host, q]));
      const hosts = hostTable().map((h) => {
        const plugin = pluginOf(h.host);
        const known = plugin?.bridges ?? {};
        const mine = all.filter((b) => b.host === h.host);
        return {
          host: h.host,
          name: h.name,
          via: h.via,
          summary: plugin?.summary ?? null,
          pluginName: plugin?.pluginName ?? null,
          copiesOnInstall: plugin?.copiesOnInstall ?? null,
          repoVersion: plugin ? repoVersion(plugin, repoRoot) : null,
          expectedBridges: Object.entries(known).map(([bridgeId, v]) => ({ bridgeId, name: v.name, kind: v.kind })),
          bridges: mine.map((b) => ({
            bridgeId: b.bridgeId,
            name: known[b.bridgeId]?.name ?? b.bridgeId,
            kind: known[b.bridgeId]?.kind ?? (isEventsOnly(b) ? 'events' : 'main'),
            version: b.version,
            online: b.online,
            lastSeen: b.lastSeen,
            hostStartedAt: b.hostStartedAt ?? null,
            modes: b.modes ?? null,
          })),
          declared: mine.some((b) => Array.isArray(b.actions) || Array.isArray(b.events)),
          actions: h.actions,
          events: h.events,
          identities: h.identities,
          queued: queued.get(h.host)?.queued ?? 0,
          oldestQueuedAt: queued.get(h.host)?.oldestAt ?? null,
          logPath: plugin?.log ? path.join(dataDir, 'logs', plugin.log) : null,
          docs: plugin ? pluginDocs(plugin, repoRoot) : null,
          // Codex 桥由 hub 顺带拉起时的状态（开关、在不在跑、重启次数）；没开 companions 时为 null。
          companion: h.host === 'codex' && companion ? companion.status() : null,
        };
      });
      for (const p of PLANNED) {
        if (hosts.some((x) => x.host === p.host)) continue;
        hosts.push({
          host: p.host, name: p.name, via: 'planned', summary: p.summary, pluginName: null, copiesOnInstall: null,
          repoVersion: null, expectedBridges: [], bridges: [], declared: false, actions: [], events: [], identities: [],
          queued: 0, oldestQueuedAt: null, logPath: null, docs: null,
        });
      }
      return sendJson(res, 200, { ok: true, now, port: actualPort, repo: repoRoot, cli: config.cli || null, hosts });
    }

    // 「测一下」：给这个宿主的常驻桥派一个只读的 list（limit 1），看多久回来。桥不在线不派；
    // 等不到桥领走就作废，不留到桥上线后再执行。
    if (pathname === '/api/connect/test') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-connect-test' });
      const hostName = isValidRefValue(body.host) ? body.host : null;
      if (!hostName) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-connect-test' });
      const live = store.listBridges({ now: config.now() }).filter((b) => b.host === hostName && b.online && !isEventsOnly(b));
      if (!live.length) return sendJson(res, 200, { ok: true, status: 'offline' });
      const actions = hostActions(hostName);
      if (actions && !actions.includes('list')) return sendJson(res, 200, { ok: true, status: 'unsupported' });
      if (connectTests.has(hostName)) return sendJson(res, 200, { ok: true, status: 'busy' });
      connectTests.add(hostName);
      try {
        const started = Date.now();
        const task = store.submitTask({ host: hostName, action: 'list', input: { limit: 1 }, now: config.now() });
        log('api.connect.test', { action: 'connect-test', host: hostName, taskId: task.taskId });
        const deadline = started + config.connectTestWaitMs;
        let current = task;
        while (!isTerminalStatus(current.status)) {
          if (Date.now() >= deadline) {
            const dropped = store.expireQueuedTask(task.taskId, { now: config.now() });
            return sendJson(res, 200, { ok: true, status: 'timeout', claimed: !dropped });
          }
          await sleep(Math.min(config.pollIntervalMs, Math.max(1, deadline - Date.now())));
          current = store.getTask(task.taskId, { now: config.now() });
        }
        const list = current.result?.sessions;
        return sendJson(res, 200, {
          ok: true,
          status: current.status,
          ms: Date.now() - started,
          count: Array.isArray(list) ? list.length : null,
          errorCode: current.errorCode ?? null,
        });
      } finally {
        connectTests.delete(hostName);
      }
    }

    // 白名单安装/修复（票04）：只接受 { host, action }，action 缺省 install。
    // 非法 host/action/组合一律 400 且不调用安装器；请求里的命令字符串不参与执行。
    // busy/manual-only/dsh-running/受控失败保留 200 与安装器结果；异常只回受控 500。
    if (pathname === '/api/connect/install') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-connect-install' });
      const host = body.host;
      const action = body.action === undefined ? 'install' : body.action;
      if (!isSupportedAction(host, action)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-connect-install' });
      }
      const started = Date.now();
      let result;
      try {
        result = await installer.run(host, action);
      } catch {
        // 绝不回传异常原文；只记受控动作、宿主与状态。
        log('api.connect.install', { action, host, status: 'failed', durationMs: Date.now() - started });
        return apiFail(res, ERRORS.INTERNAL, { action: 'api-connect-install', host });
      }
      const r = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
      const outcome = {
        ok: r.ok === true,
        host,
        action,
        status: r.status ?? 'failed',
        steps: r.steps ?? [],
        manualSteps: r.manualSteps ?? [],
        errorCode: r.errorCode ?? null,
        message: r.message ?? '',
      };
      if (outcome.ok && host === 'codex') companion?.recheck?.();
      log('api.connect.install', {
        action,
        host,
        status: INSTALL_STATUSES.has(outcome.status) ? outcome.status : 'unknown',
        durationMs: Date.now() - started,
      });
      return sendJson(res, 200, outcome);
    }

    // 白名单宿主生命周期操作：重启宿主、dsh 退出+安装+重启、重启 Codex 伴随桥、升级 Codex CLI、打开 ZCode 市场目录。
    if (pathname === '/api/connect/host-action') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-connect-host-action' });
      const host = body.host;
      const action = body.action;
      if (!isSupportedHostAction(host, action)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-connect-host-action' });
      }
      const started = Date.now();
      let result;
      try {
        result = await hostControl.run(host, action);
      } catch {
        log('api.connect.host-action', { action, host, status: 'failed', durationMs: Date.now() - started });
        return apiFail(res, ERRORS.INTERNAL, { action: 'api-connect-host-action', host });
      }
      const r = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
      const outcome = {
        ok: r.ok === true,
        host,
        action,
        status: r.status ?? 'failed',
        steps: r.steps ?? [],
        manualSteps: r.manualSteps ?? [],
        errorCode: r.errorCode ?? null,
        message: r.message ?? '',
      };
      if (outcome.ok && host === 'codex') companion?.recheck?.();
      log('api.connect.host-action', {
        action,
        host,
        status: HOST_CONTROL_STATUSES.has(outcome.status) ? outcome.status : 'unknown',
        durationMs: Date.now() - started,
      });
      return sendJson(res, 200, outcome);
    }

    // 0.4.2 管理页「接入」：webhook 接入的状态、保存地址和密钥、发测试推送。
    // 任何接口都不返回密钥和完整地址；日志只记动作和状态码。
    if (pathname === '/api/webhook/setup') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-webhook-setup' });
      const d = webhook ? webhook.describe() : null;
      return sendJson(res, 200, {
        ok: true,
        available: Boolean(webhook),
        configured: webhook ? webhook.isConfigured() : false,
        ...(d ?? { urlSet: false, keySet: false, urlOrigin: null, urlHttps: false }),
        canSave: Boolean(webhook) && (process.platform === 'win32' || typeof options.userEnvWriter === 'function'),
        cli: config.cli || null,
        lastTest: webhook ? webhook.lastTest() : null,
        texts: readWebhookTexts(options.webhookDocsDir),
      });
    }
    if (pathname === '/api/webhook/config') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-webhook-config' });
      if (!webhook) return apiFail(res, ERRORS.UNSUPPORTED, { action: 'api-webhook-config' });
      const clean = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max && !/[\u0000-\u001f\s]/.test(v.trim()) ? v.trim() : null);
      const values = {};
      if (body.clear === true) {
        // 断开：地址和密钥一起清。
        for (const n of [WEBHOOK_ENV_NAMES.url, WEBHOOK_ENV_NAMES.key]) values[n] = null;
      } else {
        if (body.url !== undefined) {
          const u = clean(body.url, 2048);
          let okUrl = false;
          try { okUrl = Boolean(u) && new URL(u).protocol === 'https:'; } catch { okUrl = false; }
          if (!okUrl) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-webhook-config' });
          values[WEBHOOK_ENV_NAMES.url] = u;
        }
        if (body.key !== undefined) {
          const k = clean(body.key, 512);
          if (!k) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-webhook-config' });
          values[WEBHOOK_ENV_NAMES.key] = k;
        }
        if (!Object.keys(values).length) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-webhook-config' });
      }
      let r;
      try {
        r = await userEnvWriter(values);
      } catch {
        r = { ok: false, code: ERRORS.WRITE_FAILED };
      }
      webhook.reload();
      if (!r?.ok) {
        log('api.webhook-config', { action: 'webhook-config', status: r?.code || ERRORS.WRITE_FAILED });
        return apiFail(res, r?.code === 'unsupported' ? ERRORS.UNSUPPORTED : r?.code === 'invalid-input' ? ERRORS.INVALID_INPUT : ERRORS.WRITE_FAILED, { action: 'api-webhook-config' });
      }
      log('api.webhook-config', { action: 'webhook-config', status: body.clear === true ? 'cleared' : 'saved' });
      const d = webhook.describe();
      return sendJson(res, 200, { ok: true, configured: webhook.isConfigured(), ...d });
    }
    if (pathname === '/api/webhook/test') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-webhook-test' });
      if (!webhook) return apiFail(res, ERRORS.UNSUPPORTED, { action: 'api-webhook-test' });
      const t = Date.now();
      while (webhookTestTimes.length && t - webhookTestTimes[0] > 60_000) webhookTestTimes.shift();
      if (webhookTestTimes.length >= 5) return apiFail(res, ERRORS.RATE_LIMITED, { action: 'api-webhook-test' });
      webhookTestTimes.push(t);
      const result = await webhook.testSend();
      return sendJson(res, 200, { ok: true, result });
    }

    // 用户自定义身份：列出 / 设置 / 删除。名字 1–40 字，别名最多 10 个；target 是地址、宿主名或另一个身份。
    if (pathname === '/api/identities') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identities' });
      return sendJson(res, 200, { ok: true, identities: identities() });
    }
    if (pathname === '/api/identity') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identity' });
      const okName = (v) => typeof v === 'string' && v.trim().length > 0 && [...v.trim()].length <= 40 && !/[\u0000-\u001f]/.test(v);
      if (!okName(body.name)) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identity' });
      const name = body.name.trim();
      if (body.remove === true) {
        const removed = store.removeIdentity(name);
        log('api.identity', { action: 'identity', status: 'removed' });
        return sendJson(res, 200, { ok: true, removed, identities: identities() });
      }
      let renameFrom = null;
      if (body.renameFrom !== undefined && body.renameFrom !== null && body.renameFrom !== '') {
        if (!okName(body.renameFrom)) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identity' });
        renameFrom = body.renameFrom.trim();
        if (renameFrom !== name && identities().some((i) => i.name === name)) {
          return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identity' });
        }
      }
      const aliases = body.aliases === undefined ? [] : body.aliases;
      if (!Array.isArray(aliases) || aliases.length > 10 || !aliases.every(okName)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identity' });
      }
      let target = null;
      if (body.target !== undefined && body.target !== null) {
        if (typeof body.target !== 'string' || body.target.length > 128) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identity' });
        const t = body.target.trim();
        const r = resolveName(t, { identities: identities().filter((i) => i.name !== name && i.name !== renameFrom), hosts: config.hosts });
        if (!r) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-identity' });
        target = r.address ?? r.host;
      }
      const description = typeof body.description === 'string' ? body.description.trim().slice(0, 500) || null : null;
      const identity = store.setIdentity({
        name, renameFrom, aliases: aliases.map((x) => x.trim()), target, description, now: config.now(),
      });
      log('api.identity', { action: 'identity', status: 'set' });
      return sendJson(res, 200, { ok: true, identity, identities: identities() });
    }

    // 给用户的消息：收件箱（默认没完成的；status=all 全部）、确认已收到。
    if (pathname === '/api/inbox') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-inbox' });
      const status = query.get('status');
      if (status && !['all', 'open', 'pending', 'notified', 'done'].includes(status)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-inbox' });
      }
      const list = store.listNotices({ status: status === 'all' ? null : status ?? 'open', limit: 200 });
      return sendJson(res, 200, { ok: true, notices: list, held: store.heldTasks({ limit: 50 }).map(forwardView) });
    }
    if (pathname === '/api/ack') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-ack' });
      if (!Number.isInteger(body.id) || body.id < 1) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-ack' });
      const by = typeof body.by === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(body.by) ? body.by : 'ack';
      const n = notices.ack(body.id, by);
      if (!n) return apiFail(res, ERRORS.NOTICE_NOT_FOUND, { action: 'api-ack' });
      return sendJson(res, 200, { ok: true, notice: n });
    }

    // 扣下的消息：放行（照常派发）或丢弃；对应的“给用户”一并记已完成。
    if (pathname === '/api/release' || pathname === '/api/drop') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-held' });
      if (!isValidRefValue(body.taskId)) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-held' });
      const release = pathname === '/api/release';
      const t = release ? store.releaseHeld(body.taskId, { now: config.now() }) : store.dropHeld(body.taskId, { now: config.now() });
      if (!t) {
        return store.getTask(body.taskId)
          ? apiFail(res, ERRORS.NOT_HELD, { action: 'api-held' })
          : apiFail(res, ERRORS.TASK_NOT_FOUND, { action: 'api-held' });
      }
      const n = store.noticeByTask(body.taskId);
      if (n) notices.ack(n.id, release ? 'released' : 'dropped');
      log(release ? 'api.released' : 'api.dropped', { action: 'held', taskId: t.taskId });
      return sendJson(res, 200, { ok: true, task: forwardView(t) });
    }

    // webhook 接入方 因用户的聊天而执行命令时带 --user-active：记一条 user.input（地址 webhook），给用户的消息就找 webhook 接入方 转告。
    if (pathname === '/api/user-input') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-user-input' });
      const address = body.address === WEBHOOK ? WEBHOOK : isSafeSessionRef(body.address) ? body.address : null;
      if (!address) return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-user-input' });
      const t = config.now();
      const eventId = store.appendEvent({
        type: EVENTS.USER_INPUT, sessionRef: address === WEBHOOK ? null : address, at: t,
        data: address === WEBHOOK ? { address: WEBHOOK } : {}, recvAt: t,
      });
      notices.onUserInput(address, t);
      return sendJson(res, 200, { ok: true, eventId });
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

    // ask / notify：会话主动提问 / 汇报。送给谁（0.4.0 从哪来回哪去）：
    //  - 写了 to：照写的送（会话地址、webhook、用户，或用户自定义的身份名）；
    //  - 没写：送进这个会话的最近一条转发（24 小时内）是谁发的就回给谁；发送方是 webhook 就叫醒 webhook；
    //    找不到来处（用户自己在会话里交代的、或没带会话）就送“给用户”。
    if (pathname === '/api/ask' || pathname === '/api/notify') {
      const ask = pathname === '/api/ask';
      const tag = ask ? 'api-ask' : 'api-notify';
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: tag });
      const message = typeof body.message === 'string' ? body.message : '';
      if (message.length === 0 || message.length > ASK_MESSAGE_MAX) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: tag });
      }
      let sessionRef = null;
      if (body.session !== undefined && body.session !== null) {
        if (!isSafeSessionRef(body.session)) return apiFail(res, ERRORS.INVALID_INPUT, { action: tag });
        sessionRef = body.session;
      }
      let to;
      if (body.to !== undefined && body.to !== null) {
        to = addressOf(body.to);
        if (!to || to === sessionRef) return apiFail(res, ERRORS.INVALID_INPUT, { action: tag });
      } else {
        to = replyTargetOf(sessionRef);
      }
      const type = ask ? EVENTS.AGENT_ASK : EVENTS.AGENT_NOTIFY;
      const peer = isSessionAddress(to);
      const eventId = store.appendEvent({
        type,
        sessionRef,
        at: config.now(),
        data: peer ? { message, to, routedTo: to } : { message, to },
      });
      log(ask ? 'api.ask' : 'api.notify', { action: ask ? 'ask' : 'notify', eventCount: 1 });
      if (peer) {
        const r = sessionRef
          ? routeToPeer({ kind: ask ? 'ask' : 'notify', sessionRef, message, target: to, eventId })
          : {
            task: forward({
              host: hostOf(to), input: { session: to, prompt: message }, target: to, fromAddr: WEBHOOK,
              kind: ask ? 'ask' : 'notify',
            }).task,
            held: false,
          };
        return sendJson(res, 200, {
          ok: true, eventId, to, routedTo: to, taskId: r.task.taskId, ...(r.held ? { held: true } : {}),
        });
      }
      if (to === USER) {
        store.setEventWake(eventId, 'user');
        const n = toUser({ kind: ask ? 'ask' : 'report', from: sessionRef ?? WEBHOOK, session: sessionRef, text: message, eventId });
        return sendJson(res, 200, { ok: true, eventId, to, noticeId: n.id });
      }
      // webhook：叫醒不阻塞响应；未配置 webhook 时 onEvent 只记受控日志。
      if (webhook) {
        void webhook
          .onEvent({ type, sessionRef, eventId, at: config.now(), ...(ask ? {} : { summary: message }) })
          .catch(() => {});
      }
      return sendJson(res, 200, { ok: true, eventId, to });
    }

    if (pathname === '/api/watch' || pathname === '/api/unwatch') {
      if (method !== 'POST') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watch' });
      if (!isSafeSessionRef(body.session)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-watch' });
      }
      // 订阅者：缺省 webhook；也可以是 user（进用户收件箱）或某个会话（名字按用户自定义身份解析）。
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

    // 各方之间直接沟通的记录：msgbox talks 查。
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
      const talks = store.peerForwards({ limit: session ? 1000 : limit })
        .map((t) => ({ t, v: forwardView(t) }))
        .filter(({ t, v }) => !session || t.fromSession === session || v.sessionRef === session)
        .slice(0, limit)
        .reverse()
        .map(({ t, v }) => ({
          taskId: v.taskId,
          at: v.at,
          kind: PEER_KIND_TALK[t.peerKind] ?? (t.action === 'create' ? 'new-session' : 'message'),
          from: { address: v.from, name: v.fromName, session: t.fromSession },
          to: { address: v.to, name: v.toName, session: v.sessionRef },
          chainId: v.chainId,
          hop: v.hop,
          delivery: v.delivery,
          reason: v.reason,
          heldReason: v.heldReason,
          text: v.text,
          truncated: v.truncated,
        }));
      return sendJson(res, 200, { ok: true, talks });
    }

    // 会话现在的阶段：最近一次停下事件推出 waiting-you / paused / stopped；之后又有用户输入、
    // 它自己 notify/ask、或有消息送进去，就是 running（宿主重新开始跑时不报事件，只能这样推断）。
    function phaseOf(sessionRef, lastEvent = store.sessionState(sessionRef).lastEvent) {
      const background = lastEvent ? backgroundOf(lastEvent.data) : null;
      const idleKind = lastEvent?.type === 'session.idle' ? idleKindOf(lastEvent.data) : null;
      let phase = 'unknown';
      if (lastEvent?.type === 'session.needs_attention') phase = 'waiting-you';
      else if (lastEvent?.type === 'session.idle') phase = (idleKind !== 'error' && background > 0) ? 'paused' : 'stopped';
      const resumed = store.lastResumeAfter(sessionRef, {
        afterEventId: lastEvent?.id ?? 0,
        afterAt: lastEvent ? (lastEvent.recvAt ?? lastEvent.at) : 0,
      });
      if (resumed && lastEvent) phase = 'running';
      const at = resumed && lastEvent ? resumed.at : lastEvent ? (lastEvent.recvAt ?? lastEvent.at) : null;
      const u = Number(lastEvent?.data?.backgroundUnsure);
      const unsure = Number.isInteger(u) && u > 0 ? u : 0;
      return { phase, background, unsure, resumed: lastEvent ? resumed : null, at };
    }

    // 管理页一次取齐：宿主表、身份、桥、订阅、给你的、扣下的、最近事件与转发（新→旧）。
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
      }));
      const last = store.lastUserInput({ since: config.now() - (config.notices.activeWindowMs ?? DEFAULTS.USER_ACTIVE_WINDOW_MS) });
      const events = store.recentEvents({ limit });
      const forwards = store.recentForwards({ limit }).map(forwardView);
      const watches = store.listWatchedSessions();
      // 页面上出现的每个会话现在的阶段（见 phaseOf）。
      const phases = {};
      for (const ref of new Set([...events, ...forwards, ...watches].map((x) => x.sessionRef).filter(isSafeSessionRef))) {
        const p = phaseOf(ref);
        phases[ref] = { phase: p.phase, background: p.background, unsure: p.unsure, at: p.at, via: p.resumed?.via ?? null };
      }
      // 逐会话待投递消息数：只算有明确会话引用、create/send、还在排队且没过期的任务。
      const queuedBySession = {};
      for (const row of store.queuedBySession({ now: config.now() })) {
        queuedBySession[row.sessionRef] = row.queued;
      }
      return sendJson(res, 200, {
        ok: true,
        now: config.now(),
        port: actualPort,
        webhookConfigured: webhook ? webhook.isConfigured() : false,
        table: hostTable(),
        identities: identities(),
        hosts,
        user: last ? { lastInputAt: last.at, lastInput: last.address } : { lastInputAt: null, lastInput: null },
        notices: store.listNotices({ limit: 100 }),
        held: store.heldTasks({ limit: 50 }).map(forwardView),
        watches,
        events,
        forwards,
        phases,
        queuedBySession,
      });
    }

    // 会话在 hub 眼里的阶段（由最近一次状态事件推出），供 msgbox brief 与 wait --settled 用。
    // settled（停稳）：最近一次状态事件是 idle 且后台为 0，而且晚于最近一条送进它的消息，也没有还在排队的消息。
    if (pathname === '/api/session-state') {
      if (method !== 'GET') return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-session-state' });
      const sessionRef = query.get('session');
      if (!isSafeSessionRef(sessionRef)) {
        return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-session-state' });
      }
      const { lastEvent, lastAgentEvent } = store.sessionState(sessionRef);
      const { phase, background, resumed } = phaseOf(sessionRef, lastEvent);
      const lastIn = store.lastDeliveredInto(sessionRef);
      // 只看还没送进去的 create / send：brief 自己同时发出的 read 不能让它显示“没停稳”。
      const pending = store.hasPendingInput(sessionRef);
      const settled = phase === 'stopped' && !pending
        && (!lastIn || (lastEvent.recvAt ?? lastEvent.at) >= (lastIn.finishedAt ?? lastIn.createdAt));
      return sendJson(res, 200, {
        ok: true,
        session: sessionRef,
        phase,
        settled,
        lastEvent: lastEvent
          ? {
            id: lastEvent.id,
            type: lastEvent.type,
            at: lastEvent.at,
            background,
            kind: lastEvent.type === EVENTS.SESSION_IDLE ? idleKindOf(lastEvent.data) : attentionKindOf(lastEvent.data),
          }
          : null,
        lastAgentEvent: lastAgentEvent
          ? { id: lastAgentEvent.id, type: lastAgentEvent.type, at: lastAgentEvent.at }
          : null,
        resumed: resumed ? { at: resumed.at, via: resumed.via } : null,
        subscription: store.getSubscription(sessionRef),
        subscriptions: store.listSubscriptions(sessionRef),
      });
    }

    return apiFail(res, ERRORS.INVALID_INPUT, { action: 'api-route' });
  }

  const STATUS_DONE_SET = new Set([STATUS.DONE, STATUS.FAILED, STATUS.EXPIRED]);
  const PRESERVE_CODE_ACTIONS = new Set([
    ACTIONS.MODE, ACTIONS.RENAME, ACTIONS.READ, ACTIONS.LIST, ACTIONS.PROJECTS, ACTIONS.MODELS, ACTIONS.WAIT,
    ACTIONS.INTERRUPT, ACTIONS.OPEN, ACTIONS.ANSWER, ACTIONS.ARCHIVE, ACTIONS.PIN, ACTIONS.TOAST,
  ]);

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
        pathname === '/api/identities' ||
        pathname === '/api/identity' ||
        pathname === '/api/webhook/setup' ||
        pathname === '/api/doctor' ||
        pathname === '/api/connect' ||
        pathname === '/api/connect/test' ||
        pathname === '/api/connect/install' ||
        pathname === '/api/connect/host-action' ||
        pathname === '/api/webhook/config' ||
        pathname === '/api/webhook/test' ||
        pathname === '/api/inbox' ||
        pathname === '/api/ack' ||
        pathname === '/api/release' ||
        pathname === '/api/drop' ||
        pathname === '/api/user-input' ||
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
    notices,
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
        persistCliHint();
      } catch (err) {
        await new Promise((r) => server.close(r));
        store.close();
        log.close();
        server = null;
        throw err;
      }
      log('hub.started', { host: '127.0.0.1', status: 'ok' });
      // 票02：webhook 补发泵；unref 不阻止进程退出，hub 停止时清理。
      // 0.4.0：给用户的消息也由这个泵送出、到点再提醒（不依赖 webhook 是否启用）。
      pumpTimer = setInterval(() => {
        if (webhook) void webhook.pump();
        void notices.tick();
        companion?.recheck?.(); // Codex 插件刚装上（auto 模式）：拉起桥，不用重启 hub
      }, config.webhookPumpIntervalMs);
      if (typeof pumpTimer.unref === 'function') pumpTimer.unref();
      if (options.companions) {
        companion = startCodexCompanion({
          repoRoot: REPO_ROOT, dataDir, fileConfig: fileConfig(dataDir), log,
          ...(options.companionOptions ?? {}),
        });
      }
      return { port: actualPort, token };
    },

    async stop() {
      if (companion) {
        companion.stop();
        companion = null;
      }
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
