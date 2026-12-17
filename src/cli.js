// cli.js — msgbox 命令行（票02 全量命令）。
//
// 契约（票02 02.2/02.3）：
//  - 每条命令输出单行 JSON 到 stdout；错误也是单行 JSON 且退出码非 0；
//    错误体 { ok:false, error:{ code, message } }，message 受控。
//  - CLI 只调用 hub：连接信息由运行目录 hub.json 发现（MSGBOX_DATA_DIR 覆盖）。
//  - create/send/list/read/projects 经 POST /api/call（默认等 30s、上限 60s）；
//    超时回 pending 表示「已提交、未完成」，CLI 不自动重建调用。
//  - wait：taskId 分支只等 RPC 回执 done/failed/expired；operation 分支把
//    宿主返回的可等待操作引用（create/send 成功回执的 operation）原样传桥
//    （多 operation 默认 mode=all，--mode any 覆盖）。
//  - prompt 三种输入：--prompt <text> / --prompt-file <path>（UTF-8）/ --prompt -（stdin）。
//  - doctor / setup（交接单工作项 4）：离线可用，在 loadHubConnection() 之前分流，
//    Hub 连接是可选依赖；输出仍是单行 JSON。run(args, deps) 可注入
//    deps.doctor / deps.installer / deps.connectTest / deps.write 供测试使用；
//    bin/msgbox.mjs 入口不传 deps（默认真实依赖）。

import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHub } from './hub.js';
import { compareVersions, FIX_TARGETS, HOST_ORDER, runDoctor } from './doctor.js';
import { createInstaller } from './installer.js';
import {
  DEFAULTS,
  ERRORS,
  CLIENT_ERRORS,
  clientErrorBody,
  isSafeSessionRef,
  isTerminalStatus,
  isValidMode,
  isValidTitle,
  parseWatchKinds,
  SEND_DELIVERIES,
} from './protocol.js';
import { resolveName, isSessionAddress } from './hosts.js';

const USAGE =
  'msgbox serve | status | hosts | projects --host <h> [--query <q>] | ' +
  'models --host <h> [--query <q>] | ' +
  'list --host <h> [--query <q>] [--project <id>] [--limit <n>] | ' +
  'read <session> [--messages | --activity [--debug]] [--limit <n>] | brief <session> | ' +
  'create --host <h> (--prompt <text> | --prompt-file <path> | --prompt -) [--project <id>] [--model <id>] [--effort <level>] [--mode <build|guarded|yolo>] [--notify-on <done,attention>] [--from <地址|身份>] [--no-identity] | ' +
  'send <session> (--prompt <text> | --prompt-file <path> | --prompt -) [--model <id>] [--effort <level>] [--delivery <queue|steer>] [--notify-on <done,attention>] [--from <地址|身份>] [--chain <链>] [--no-identity] | ' +
  'mode <session> <build|guarded|yolo> | rename <session> --title <新名字> | ' +
  'wait <taskId|operation...> [--host <h>] [--timeout <ms>] [--mode any] | ' +
  'wait <session> --command <commandId> [--timeout <ms>] | task <taskId> | ' +
  'watch <session> [--on <done,attention>] [--once] [--for <地址|身份|用户|我>] | unwatch <session> [--for <地址|身份|用户|我> | --all] | ' +
  'watches [--session <session>] | events [--since <id>] | ' +
  'ask "<问题>" [--session <session>] [--to <地址|用户|身份>] | ' +
  'notify "<内容>" [--session <session>] [--to <地址|用户|身份>] | talks [--session <session>] [--limit <n>] | whoami | ui | ' +
  'inbox [--all] | ack <id> | release <taskId> | drop <taskId> | ' +
  'doctor [--fix] [--json] | setup [--host <antigravity|codex|claude|dsh|zcode>] | ' +
  'identity <名字> [--target <地址|宿主|身份>] [--alias <a,b>] [--desc <说明>] | identity <名字> --remove | identities | ' +
  'interrupt <session> | open <session> | answer <session> --interaction <id> (--option <id> | --text <t> | --decline) | ' +
  'archive <session> [--undo] | pin <session> [--undo] | wait <session> --settled [--timeout <ms>] | ' +
  '任何命令加 --user-active：webhook 接入方 因用户的聊天而执行时带上';

const FLAG_WITH_VALUE = new Set([
  'port', 'host', 'query', 'project', 'limit', 'model', 'effort',
  'prompt', 'prompt-file', 'timeout', 'mode', 'since', 'session', 'command',
  'on', 'notify-on', 'from', 'title', 'to', 'for',
  'chain', 'target', 'alias', 'desc', 'interaction', 'option', 'text', 'delivery',
]);
const BOOL_FLAGS = new Set([
  'messages', 'once', 'all', 'activity', 'debug', 'no-identity', 'interactions',
  'settled', 'remove', 'decline', 'undo', 'user-active', 'fix', 'json',
]);

const COMMANDS = Object.freeze([
  'status', 'hosts', 'projects', 'models', 'list', 'read', 'brief', 'create', 'send', 'mode', 'rename',
  'wait', 'task', 'watch', 'unwatch', 'watches', 'events', 'ask', 'notify', 'talks', 'ui', 'whoami',
  'inbox', 'ack', 'release', 'drop', 'identity', 'identities', 'interrupt', 'open', 'answer', 'archive', 'pin',
  'doctor', 'setup',
]);

/**
 * notify/ask 未给 --session 时的会话归属：ZCode 给 agent 运行的命令设置了
 * ZCODE_SESSION_ID（sess_…），据此补 `zcode:<id>`，hub 才能与该会话的订阅去重。
 */
function defaultAgentSession() {
  // 通用写法：任何宿主的插件都可以给 agent 的命令设 MSGBOX_SESSION=<宿主>:<会话 id>，
  // 新接的宿主不用再改 CLI。下面几种是已有宿主自带的环境变量。
  const g = process.env.MSGBOX_SESSION;
  if (typeof g === 'string' && isSessionAddress(g)) return g;
  // Codex 给 agent 运行的命令设 CODEX_THREAD_ID（会话 id）。放在别的宿主前面：Codex 若是从
  // 别的宿主里启动的，那边的变量会一路继承下来，最里层的 Codex 才是真正的发送方。
  const x = process.env.CODEX_THREAD_ID;
  if (typeof x === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(x)) return `codex:${x}`;
  const z = process.env.ZCODE_SESSION_ID;
  if (typeof z === 'string' && /^sess_[A-Za-z0-9-]{1,100}$/.test(z)) return `zcode:${z}`;
  // DeepSeek Harness（dsh 插件）给 agent 的命令设 DSH_SESSION_ID。
  const d = process.env.DSH_SESSION_ID;
  if (typeof d === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(d)) return `dsh:${d}`;
  const a = process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (typeof a === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(a)) return `antigravity:${a}`;
  return undefined;
}

/**
 * 调用方在哪个宿主里：ZCode 给命令设 ZCODE_SESSION_ID，Claude Code 设 CLAUDECODE=1；
 * 都没有视为 webhook 接入方 这边（hub 本机的执行器）。只用于推断发送方，不上报环境内容。
 */
function callerHost() {
  const s = defaultAgentSession();
  if (s) return s.slice(0, s.indexOf(':'));
  if (process.env.CLAUDECODE === '1') return 'claude';
  return null;
}

/**
 * 调用方自己的会话（各方直接沟通时，收件方的回报靠它送回来）：ZCode 用 ZCODE_SESSION_ID，
 * Claude Code 桌面端用 CLAUDE_CODE_HOST_SESSION_ID（local_…，与 claude 桥的会话 id 相同）。
 */
function callerSession() {
  const z = defaultAgentSession();
  if (z) return z;
  const c = process.env.CLAUDE_CODE_HOST_SESSION_ID;
  if (process.env.CLAUDECODE === '1' && typeof c === 'string' && /^local_[A-Za-z0-9-]{1,100}$/.test(c)) {
    return `claude:${c}`;
  }
  return undefined;
}

/**
 * send/create 的 --from：只能是 webhook / 用户或用户起的名字。会话地址不由
 * --from 给，CLI 按运行环境自动带上发送方会话，不能冒充别的会话。认不出返回 null。
 */
function senderName(flags) {
  if (flags.from === undefined) return undefined;
  return resolveName(flags.from) ? flags.from : null;
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function emitError(code) {
  emit(clientErrorBody(code));
  return 1;
}

function defaultDataDir() {
  if (process.env.MSGBOX_DATA_DIR) return process.env.MSGBOX_DATA_DIR;
  // %USERPROFILE%\.msgbox：不在 AppData 下，避免 MSIX 打包应用（如 Claude 桌面端）启动的进程被重定向到私有目录。
  return path.join(os.homedir(), '.msgbox');
}

/** 读取 hub.json；缺失/损坏返回 null（统一报 hub-unreachable，不回显内容）。 */
function loadHubConnection() {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(defaultDataDir(), 'hub.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (!Number.isInteger(parsed.port) || typeof parsed.token !== 'string' || parsed.token.length === 0) {
    return null;
  }
  return { port: parsed.port, token: parsed.token };
}

function hubRequest({ conn, method, route, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {
      Host: `127.0.0.1:${conn.port}`,
      Authorization: `Bearer ${conn.token}`,
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port: conn.port, method, path: route, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('error', (err) => {
      err.clientCode = CLIENT_ERRORS.HUB_UNREACHABLE;
      reject(err);
    });
    req.setTimeout(timeoutMs, () => {
      const err = new Error('cli-request-timeout');
      err.clientCode = CLIENT_ERRORS.HUB_UNREACHABLE;
      req.destroy(err);
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** 统一把 hub 响应变成「打印 JSON + 退出码」；传输层失败归 hub-unreachable。 */
async function callHub(conn, { method, route, body, timeoutMs }) {
  let res;
  try {
    res = await hubRequest({ conn, method, route, body, timeoutMs });
  } catch (err) {
    return { ok: false, exitCode: 1, body: clientErrorBody(err.clientCode ?? ERRORS.INTERNAL) };
  }
  if (res.body === null) {
    return { ok: false, exitCode: 1, body: clientErrorBody(ERRORS.INTERNAL) };
  }
  const failed = res.status >= 400 || res.body.ok === false;
  return { ok: !failed, exitCode: failed ? 1 : 0, body: res.body };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 测试钩子：MSGBOX_CALL_WAIT_MS 缩短 /api/call 默认等待；默认 30 秒。 */
function callWaitMs() {
  const raw = process.env.MSGBOX_CALL_WAIT_MS;
  if (raw !== undefined && /^\d+$/.test(raw)) return Math.max(0, Number(raw));
  return DEFAULTS.CALL_WAIT_DEFAULT_MS;
}

function parseTimeoutMs(flags, fallback) {
  if (flags.timeout === undefined) return { value: fallback };
  if (!/^\d+$/.test(flags.timeout)) return { error: ERRORS.INVALID_INPUT };
  return { value: Math.max(0, Number(flags.timeout)) };
}

// ---- prompt 三种输入（02.3）-----------------------------------------------

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => reject(new Error('stdin')));
  });
}

/**
 * 解析 prompt 来源。多来源、缺来源、文件读取失败、空正文都返回受控错误码。
 * 正文绝不进入错误 message。
 */
async function resolvePrompt(flags) {
  const hasPrompt = flags.prompt !== undefined;
  const hasFile = flags['prompt-file'] !== undefined;
  if (hasPrompt && hasFile) return { error: ERRORS.INVALID_INPUT };
  if (!hasPrompt && !hasFile) return { error: ERRORS.INVALID_INPUT };
  let prompt;
  if (hasPrompt) {
    prompt = flags.prompt === '-' ? await readStdin() : flags.prompt;
  } else {
    try {
      prompt = fs.readFileSync(flags['prompt-file'], 'utf8');
    } catch {
      return { error: CLIENT_ERRORS.PROMPT_FILE_UNREADABLE };
    }
  }
  // Windows PowerShell 5.1 写 UTF-8 文件会带 BOM，去掉以免混进对方会话标题/正文。
  if (typeof prompt === 'string' && prompt.charCodeAt(0) === 0xfeff) prompt = prompt.slice(1);
  if (typeof prompt !== 'string' || prompt.length === 0) return { error: ERRORS.INVALID_INPUT };
  return { prompt };
}

function uiUrl(port) {
  return `http://127.0.0.1:${port}/ui`;
}

/** msgbox ui：用默认浏览器打开管理页（链接带令牌，但不打印到输出）。 */
function cmdUi(conn) {
  const url = `${uiUrl(conn.port)}#token=${encodeURIComponent(conn.token)}`;
  try {
    const [cmd, args] = process.platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    return emitError(ERRORS.INTERNAL);
  }
  emit({ ok: true, command: 'ui', opened: true, url: uiUrl(conn.port) });
  return 0;
}

// ---- serve（票01 就有；票02 打开 webhook 管线，运行日志只落文件）-----------

async function serve(rest) {
  // 生产路径启用 webhook（未配置时只记日志不发 POST）；companions：顺带拉起 Codex 桥（config.json 可关）。
  const options = { webhook: {}, companions: true };
  const portIdx = rest.indexOf('--port');
  if (portIdx >= 0 && rest[portIdx + 1] && /^\d+$/.test(rest[portIdx + 1])) {
    options.port = Number(rest[portIdx + 1]);
  }
  const hub = createHub(options);
  try {
    const { port, token } = await hub.start();
    emit({ ok: true, command: 'serve', port, state: 'listening' });
    // 管理页链接只在交互终端里打印（含令牌）；被重定向到文件/管道时不打印，避免令牌落盘。
    if (process.stdout.isTTY) {
      process.stdout.write(`管理页面：${uiUrl(port)}#token=${encodeURIComponent(token)}
`);
    }
  } catch {
    // 启动失败（含 ACL 失败中止）：受控错误码，不含异常原文。
    return emitError(ERRORS.INTERNAL);
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await hub.stop();
      emit({ ok: true, command: 'serve', state: 'stopped' });
      process.exitCode = 0;
    } catch {
      emitError(ERRORS.INTERNAL);
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return 0;
}

// ---- 查询/提交命令 ---------------------------------------------------------

async function cmdStatus(conn) {
  const r = await callHub(conn, { method: 'GET', route: '/api/hosts', timeoutMs: 10_000 });
  if (!r.ok) {
    emit(r.body);
    return r.exitCode;
  }
  const bridges = (r.body.hosts || []).map((h) => ({
    host: h.host,
    bridgeId: h.bridgeId,
    version: h.version,
    online: h.online,
    lastSeen: h.lastSeen,
  }));
  emit({ ok: true, command: 'status', hub: { port: conn.port, running: true }, bridges });
  return 0;
}

async function cmdHosts(conn) {
  const r = await callHub(conn, { method: 'GET', route: '/api/hosts', timeoutMs: 10_000 });
  emit(r.body);
  return r.exitCode;
}

/** 我是谁、各方叫什么、怎么联系（角色表来自 hub）。 */
async function cmdWhoami(conn) {
  const params = new URLSearchParams();
  const host = callerHost();
  if (host) params.set('host', host);
  const session = callerSession();
  if (session) params.set('session', session);
  const qs = params.toString();
  const r = await callHub(conn, { method: 'GET', route: `/api/whoami${qs ? `?${qs}` : ''}`, timeoutMs: 10_000 });
  emit(r.body);
  return r.exitCode;
}

async function cmdTask(conn, positional) {
  if (positional.length !== 1) return emitError(ERRORS.INVALID_INPUT);
  const r = await callHub(conn, {
    method: 'GET',
    route: `/api/task/${encodeURIComponent(positional[0])}`,
    timeoutMs: 10_000,
  });
  emit(r.body);
  return r.exitCode;
}

async function cmdEvents(conn, flags) {
  let route = '/api/events';
  if (flags.since !== undefined) {
    if (!/^\d+$/.test(flags.since)) return emitError(ERRORS.INVALID_INPUT);
    route += `?since=${flags.since}`;
  }
  const r = await callHub(conn, { method: 'GET', route, timeoutMs: 10_000 });
  emit(r.body);
  return r.exitCode;
}

/**
 * 订阅者：--for <地址或名字>、--for <会话引用>、--for 我/me（调用方自己的会话）；
 * 不写时谁订就是谁：在某个会话里运行就是那个会话，否则是 webhook 接入方。不认识返回 null。
 */
function subscriberFlag(flags) {
  const v = flags.for;
  if (v === undefined) return callerSession() ?? 'webhook';
  if (typeof v !== 'string' || v.length === 0) return null;
  if (v === '我' || v.toLowerCase() === 'me') return callerSession() ?? null;
  return v; // 地址、用户、webhook 或用户自定义的身份名，由 hub 解析
}

async function cmdWatch(conn, flags, positional, watching) {
  if (positional.length !== 1 || !isSafeSessionRef(positional[0])) {
    return emitError(ERRORS.INVALID_INPUT);
  }
  const body = { session: positional[0] };
  if (flags.all) {
    if (watching || flags.for !== undefined) return emitError(ERRORS.INVALID_INPUT);
    body.all = true;
  } else {
    const subscriber = subscriberFlag(flags);
    if (!subscriber) return emitError(ERRORS.INVALID_INPUT);
    body.subscriber = subscriber;
  }
  if (watching) {
    if (flags.on !== undefined) {
      const on = parseWatchKinds(flags.on);
      if (!on) return emitError(ERRORS.INVALID_INPUT);
      body.on = on;
    }
    if (flags.once) body.once = true;
  } else if (flags.on !== undefined || flags.once) {
    return emitError(ERRORS.INVALID_INPUT);
  }
  const r = await callHub(conn, {
    method: 'POST',
    route: watching ? '/api/watch' : '/api/unwatch',
    body,
    timeoutMs: 10_000,
  });
  emit(r.body);
  return r.exitCode;
}

async function cmdWatches(conn, flags) {
  if (flags.session !== undefined && !isSafeSessionRef(flags.session)) return emitError(ERRORS.INVALID_INPUT);
  const route = flags.session ? `/api/watches?session=${encodeURIComponent(flags.session)}` : '/api/watches';
  const r = await callHub(conn, { method: 'GET', route, timeoutMs: 10_000 });
  emit(r.body);
  return r.exitCode;
}

/**
 * ask / notify（票06 notify 复用 ask 的校验）：内容必填非空，session 可选（缺省取调用方会话）。
 * 送给谁由 hub 定（0.4.0“从哪来回哪去”）：回给最近给这个会话发消息的那一方，没有来处就给用户；
 * --to 指定收件方（地址、身份名、用户）。
 */
async function cmdAskOrNotify(conn, flags, positional, route) {
  if (positional.length !== 1 || typeof positional[0] !== 'string' || positional[0].length === 0) {
    return emitError(ERRORS.INVALID_INPUT);
  }
  if (flags.session !== undefined && !isSafeSessionRef(flags.session)) {
    return emitError(ERRORS.INVALID_INPUT);
  }
  const body = { message: positional[0] };
  const session = flags.session ?? callerSession();
  if (session !== undefined) body.session = session;
  if (flags.to !== undefined) {
    // 会话地址、webhook、用户，或用户自定义的身份名（如“前端”），由 hub 解析；认不出 hub 报 invalid-input。
    if (typeof flags.to !== 'string' || flags.to.length === 0) return emitError(ERRORS.INVALID_INPUT);
    body.to = flags.to;
  }
  const r = await callHub(conn, { method: 'POST', route, body, timeoutMs: 10_000 });
  emit(r.body);
  return r.exitCode;
}

/** 查各方之间直接沟通的记录（会话 ↔ 会话、webhook 接入方、用户）。 */
async function cmdTalks(conn, flags, positional) {
  if (positional.length > 0) return emitError(ERRORS.INVALID_INPUT);
  const params = new URLSearchParams();
  if (flags.session !== undefined) {
    if (!isSafeSessionRef(flags.session)) return emitError(ERRORS.INVALID_INPUT);
    params.set('session', flags.session);
  }
  if (flags.limit !== undefined) {
    if (!/^\d+$/.test(flags.limit) || Number(flags.limit) < 1 || Number(flags.limit) > 500) {
      return emitError(ERRORS.INVALID_INPUT);
    }
    params.set('limit', flags.limit);
  }
  const qs = params.toString();
  const r = await callHub(conn, { method: 'GET', route: `/api/talks${qs ? `?${qs}` : ''}`, timeoutMs: 10_000 });
  emit(r.body);
  return r.exitCode;
}

/** projects/list/read/create/send/models 全部走 /api/call，输出即 hub 回执。
 *  transform 可选：在 emit 前变换回执（models 的 --query 子串过滤在此执行）。 */
async function cmdCall(conn, flags, positional, action, transform = null) {
  let host = flags.host;
  if (action === 'projects' || action === 'list' || action === 'create' || action === 'models') {
    if (!host || host.length === 0) return emitError(ERRORS.INVALID_INPUT);
  }
  const input = {};

  if (action === 'read' || action === 'send') {
    if (positional.length !== 1) return emitError(ERRORS.INVALID_INPUT);
    input.session = positional[0];
    // <session> 为 <host>:<sessionId>；未显式给 --host 时从会话引用派生。
    if (host === undefined) {
      const i = positional[0].indexOf(':');
      if (i > 0) host = positional[0].slice(0, i);
    }
  }
  if (action === 'create' || action === 'send') {
    const p = await resolvePrompt(flags);
    if (p.error) return emitError(p.error);
    input.prompt = p.prompt;
  }
  if (action === 'create') {
    // 票04：ZCode 的 --mode 仅适用于插件项目，与显式 --project 互斥。
    // 带 mode 时 zcode 必须省略 --project，否则 CLI 在提交写任务前拒绝；
    // 其他宿主（如 dsh）无插件项目限制，允许同时传 --project 和 --mode。
    if (flags.mode !== undefined) {
      if (!isValidMode(flags.mode)) return emitError(ERRORS.INVALID_INPUT);
      if (host === 'zcode' && flags.project !== undefined) {
        return emitError(CLIENT_ERRORS.MODE_REQUIRES_PLUGIN_PROJECT);
      }
      input.mode = flags.mode;
    }
    if (flags.project !== undefined) input.project = flags.project;
    if (flags.model !== undefined) input.model = flags.model;
    if (flags.effort !== undefined) input.effort = flags.effort;
  }
  if (action === 'send' && flags.model !== undefined) {
    // 票03：send --model 与 create --model 同口径，原样透传到 input.model，
    // 不按斜杠拆 id；hub/桥负责送宿主 sendToSession.model。
    input.model = flags.model;
  }
  if (action === 'send' && flags.effort !== undefined) {
    input.effort = flags.effort;
  }
  if (flags.delivery !== undefined) {
    // 投递方式：queue（缺省）排在对方当前这一轮后面；steer 插进正在跑的这一轮（宿主要声明 steer）。
    if (action !== 'send' || !SEND_DELIVERIES.includes(flags.delivery)) return emitError(ERRORS.INVALID_INPUT);
    input.delivery = flags.delivery;
  }
  if (action === 'models' && flags.query !== undefined) {
    // query 只作为 CLI 侧过滤条件传入，桥仍调用无参 ctx.models.list()。
    input.query = flags.query;
  }
  if (action === 'list') {
    if (flags.query !== undefined) input.query = flags.query;
    if (flags.project !== undefined) input.project = flags.project;
    if (flags.limit !== undefined) {
      if (!/^\d+$/.test(flags.limit)) return emitError(ERRORS.INVALID_INPUT);
      const n = Number(flags.limit);
      // 与桥侧 optLimit 一致：1–200（顺手修：原 1–1000 与正式桥不符）。
      if (n < 1 || n > 200) return emitError(ERRORS.INVALID_INPUT);
      input.limit = n;
    }
  }
  if (action === 'read') {
    if ([flags.messages, flags.activity, flags.interactions].filter(Boolean).length > 1) return emitError(ERRORS.INVALID_INPUT);
    input.view = flags.messages ? 'messages' : flags.activity ? 'activity' : flags.interactions ? 'interactions' : 'summary';
    if (flags.debug) {
      if (!flags.activity) return emitError(ERRORS.INVALID_INPUT);
      input.debug = true; // 只给结构字段（ZCode 行形状），不含正文
    }
    if (flags.limit !== undefined) {
      if (!/^\d+$/.test(flags.limit)) return emitError(ERRORS.INVALID_INPUT);
      const n = Number(flags.limit);
      if (n < 1 || n > 200) return emitError(ERRORS.INVALID_INPUT); // 与桥侧一致 1–200
      input.limit = n;
    }
  }
  if (action === 'projects' && flags.query !== undefined) {
    input.query = flags.query;
  }

  // 派活时附带一次性订阅（做完/等处理时叫醒 webhook 接入方）；只有 create/send 接受。
  let notifyOn;
  if (flags['notify-on'] !== undefined) {
    if (action !== 'create' && action !== 'send') return emitError(ERRORS.INVALID_INPUT);
    notifyOn = parseWatchKinds(flags['notify-on']);
    if (!notifyOn) return emitError(ERRORS.INVALID_INPUT);
  }

  // 发送方与说明开关（hub 据此在正文末尾附说明，见 hosts.js）。
  let from;
  if (action === 'create' || action === 'send') {
    from = senderName(flags);
    if (from === null) return emitError(ERRORS.INVALID_INPUT); // --from 写了认不出的称呼
  } else if (flags.from !== undefined || flags['no-identity'] || flags.chain !== undefined) {
    return emitError(ERRORS.INVALID_INPUT);
  }

  const waitMs = callWaitMs();
  const callBody = { host, action, input, waitMs };
  if (notifyOn) callBody.notifyOn = notifyOn;
  if (from) callBody.from = from;
  // 从某个会话里发：带上这个会话（ZCODE_SESSION_ID / Claude 桌面端会话），对方的回报就送回这里。
  const mine = action === 'create' || action === 'send' ? callerSession() : undefined;
  if (mine) callBody.fromSession = mine;
  // webhook 接入方 接着一条已有的对话链发（webhook 叫醒时给了 chain）；不带算新链。
  if (flags.chain !== undefined) {
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(flags.chain)) return emitError(ERRORS.INVALID_INPUT);
    callBody.chain = flags.chain;
  }
  if (flags['no-identity']) callBody.identity = false;
  const r = await callHub(conn, {
    method: 'POST',
    route: '/api/call',
    body: callBody,
    timeoutMs: waitMs + 5_000, // 留出余量；超时不代表未提交
  });
  const body = transform ? transform(r.body, flags) : r.body;
  emit(body);
  return r.exitCode;
}

const BRIEF_HINT = Object.freeze({
  running: '正在跑，还没停下',
  'waiting-you': '在等用户审批或回答（去应用里处理）',
  paused: '主 agent 停下等后台任务回流，不算做完',
  stopped: '已停下：看 lastText 判断是做完、出错，还是在等决定',
  unknown: '看不出阶段：看 lastText',
});

function clipText(text, max) {
  const t = String(text ?? '').trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

/**
 * brief：一条命令拿到「这个会话现在到哪了」。合成三路：宿主摘要（标题/状态）、
 * hub 记下的最近状态事件（停下时的后台任务数）、会话动态（ZCode readRows：后台任务、
 * 最后一段回复文字及时间、之后又调了几次工具；Claude 用最近事件文本）。
 * phase：running / waiting-you / paused / stopped / unknown。
 */
async function cmdBrief(conn, positional) {
  if (positional.length !== 1 || !isSafeSessionRef(positional[0])) return emitError(ERRORS.INVALID_INPUT);
  const session = positional[0];
  const host = session.slice(0, session.indexOf(':'));
  const waitMs = callWaitMs();
  const read = (input) => callHub(conn, {
    method: 'POST',
    route: '/api/call',
    body: { host, action: 'read', input: { session, ...input }, waitMs },
    timeoutMs: waitMs + 5_000,
  });
  const resultOf = (r) => (r.ok && r.body?.status === 'done' && r.body.result && typeof r.body.result === 'object'
    ? r.body.result
    : null);

  const [summaryR, stateR, activityR] = await Promise.all([
    read({ view: 'summary' }),
    callHub(conn, {
      method: 'GET', route: `/api/session-state?session=${encodeURIComponent(session)}`, timeoutMs: 10_000,
    }),
    // activity 视图（后台数、最后一段文字）：不按宿主名判断，谁的桥给出来就用；Claude 没有这个视图，不问。
    host === 'claude' ? Promise.resolve(null) : read({ view: 'activity', limit: 200 }),
  ]);
  const summaryRes = resultOf(summaryR);
  if (!summaryRes) {
    emit(summaryR.body);
    return summaryR.exitCode || 1;
  }
  const summary = summaryRes.summary ?? {};
  const state = stateR.ok ? stateR.body : null;
  // 桥不认 activity 时可能回别的视图：只有真带 view: 'activity' 的才算。
  const activityRes = activityR ? resultOf(activityR) : null;
  const activity = activityRes && activityRes.view === 'activity' ? activityRes : null;

  let lastText = activity?.lastText ?? null;
  if (!lastText) {
    // activity 没给最后一段文字（旧桥、Claude、dsh 等）：从最近消息里取。
    const m = resultOf(await read({ view: 'messages', limit: host === 'claude' ? 15 : 50 }));
    if (Array.isArray(m?.messages)) {
      const last = [...m.messages].reverse().find((x) => x && x.role === 'assistant' && String(x.text ?? '').trim());
      if (last) lastText = { text: clipText(last.text, 600), at: null };
    } else if (typeof m?.text === 'string' && m.text.trim()) {
      lastText = { text: clipText(m.text, 800), at: null };
    }
  }

  const background = activity ? activity.background : (state?.lastEvent?.background ?? null);
  let phase;
  if (summary.status === 'running') phase = 'running';
  else if (summary.status === 'needs_attention') phase = 'waiting-you';
  // 0.4.0 修：等审批时宿主列表状态可能仍是 idle（例如后台子 agent 在等审批），hub 最近一次状态事件是
  // needs_attention、或桥读到待处理的交互，就是在等用户，不是“暂停等后台”。
  else if (state?.phase === 'waiting-you' || (activity && activity.pendingInteractions > 0)) phase = 'waiting-you';
  else if (background > 0) phase = 'paused';
  else if (activity || state?.phase === 'stopped' || state?.phase === 'paused') phase = 'stopped';
  else phase = state?.phase ?? 'unknown';
  const hintKey = phase;

  const out = {
    ok: true,
    session,
    title: summary.title ?? null,
    phase,
    hint: BRIEF_HINT[hintKey] ?? BRIEF_HINT.unknown,
    status: summary.status ?? null,
    background,
    lastText,
    updatedAt: summary.updatedAt ?? null,
    lastEvent: state?.lastEvent ?? null,
    settled: state?.settled ?? null,
    subscription: state?.subscription ?? null,
    checkedAt: new Date().toISOString(),
  };
  if (activity) {
    out.backgroundTasks = activity.backgroundTasks;
    out.running = activity.running;
    out.toolCallsSinceText = activity.toolCallsSinceText;
    out.recentTools = activity.recentTools;
    out.lastActivityAt = activity.lastActivityAt;
  }
  emit(out);
  return 0;
}

/** 票03：models --query 的子串过滤放在 CLI 侧。命中 providerName 或 modelId
 *  （不拆 id、不拼 label）；无 query、错误回执、非 done 一律原样返回。 */
function filterModels(body, flags) {
  if (flags.query === undefined || body?.ok === false || body?.status !== 'done') return body;
  const models = body.result && Array.isArray(body.result.models) ? body.result.models : null;
  if (!models) return body;
  const q = flags.query;
  const hit = models.filter(
    (m) => m && typeof m === 'object'
      && (String(m.providerName ?? '').includes(q) || String(m.modelId ?? '').includes(q)),
  );
  return { ...body, result: { ...body.result, models: hit } };
}

const MODE_HELP = [
  'msgbox mode <session> <build|guarded|yolo> — 切换插件项目会话的权限模式。',
  'build：默认，按规则询问、变更前确认。',
  'guarded：自主执行，普通操作免确认，危险操作前单次确认。',
  'yolo：完全访问，不再询问。',
  '仅限插件项目内的会话；yolo 需插件清单声明 sessions.fullAccess 且用户已授权。',
  '0.2.1 新增 sessions.fullAccess 后旧授权回到待授权状态，需在 ZCode 里重新授权后 yolo 才可用。',
  'plan 是宿主单独开关，插件接口不开放。',
].join(' ');

/** 票04：mode <session> <mode> → /api/call action=mode；host 由会话前缀派生。 */
async function cmdMode(conn, flags, positional) {
  if (positional.length !== 2) return emitError(ERRORS.INVALID_INPUT);
  const [session, mode] = positional;
  if (!isSafeSessionRef(session) || !isValidMode(mode)) return emitError(ERRORS.INVALID_INPUT);
  const i = session.indexOf(':');
  const host = session.slice(0, i);
  const waitMs = callWaitMs();
  const r = await callHub(conn, {
    method: 'POST',
    route: '/api/call',
    body: { host, action: 'mode', input: { session, mode }, waitMs },
    timeoutMs: waitMs + 5_000,
  });
  emit(r.body);
  return r.exitCode;
}

/** rename <session> --title <新名字> → /api/call action=rename；host 由会话前缀派生。 */
async function cmdRename(conn, flags, positional) {
  if (positional.length !== 1) return emitError(ERRORS.INVALID_INPUT);
  const [session] = positional;
  const title = typeof flags.title === 'string' ? flags.title.trim() : '';
  if (!isSafeSessionRef(session) || !isValidTitle(title)) return emitError(ERRORS.INVALID_INPUT);
  const host = session.slice(0, session.indexOf(':'));
  const waitMs = callWaitMs();
  const r = await callHub(conn, {
    method: 'POST',
    route: '/api/call',
    body: { host, action: 'rename', input: { session, title }, waitMs },
    timeoutMs: waitMs + 5_000,
  });
  emit(r.body);
  return r.exitCode;
}

// ---- wait（主管裁定：taskId 只等 RPC 回执；operation 原样传桥）-------------

/**
 * 解析 wait 位置参数。
 * 票05：--command 在分类前识别，`wait <session> --command <id>` 构造现有
 * 宿主可等待操作引用 {sessionId, commandId}，复用 operation 分支；session
 * 带 `<host>:` 前缀原样，host 由 deriveHostFromOperations 从前缀派生。
 * 旧写法（taskId / 单/多 operation JSON）不变。
 */
function parseWaitArgs(positional, commandId = undefined) {
  if (commandId !== undefined) {
    // 新写法：恰好一个位置参数 = session；commandId 非空；不与 JSON 混用。
    if (positional.length !== 1 || typeof commandId !== 'string' || commandId.length === 0
        || !isSafeSessionRef(positional[0])) {
      return { error: ERRORS.INVALID_INPUT };
    }
    return { operations: [{ sessionId: positional[0], commandId }], taskId: null };
  }
  const operations = [];
  const taskIds = [];
  for (const arg of positional) {
    let parsed = null;
    try {
      parsed = JSON.parse(arg);
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      operations.push(parsed);
    } else if (typeof arg === 'string' && arg.length > 0) {
      taskIds.push(arg);
    } else {
      return { error: ERRORS.INVALID_INPUT };
    }
  }
  if (operations.length > 0 && taskIds.length > 0) return { error: ERRORS.INVALID_INPUT };
  if (taskIds.length > 1) return { error: ERRORS.INVALID_INPUT };
  return { operations, taskId: taskIds[0] ?? null };
}

/** 从宿主 operation 引用提取宿主：首个带 `<host>:` 前缀的字符串会话
 *  （session 或 sessionId）；宿主对象引用（无前缀）推不出，需 --host。 */
function deriveHostFromOperations(operations) {
  for (const op of operations) {
    for (const cand of [op?.session, op?.sessionId]) {
      if (typeof cand === 'string') {
        const i = cand.indexOf(':');
        if (i > 0) return cand.slice(0, i);
      }
    }
  }
  return null;
}

/**
 * wait <session> --settled：等这个会话“停稳”——一轮做完、后台任务也都回来了（idle 且后台为 0，
 * 并且晚于最近一条送进它的消息）。后台结果回流开的新一轮也算在同一件事里，不会提前返回。
 */
async function cmdWaitSettled(conn, flags, positional) {
  if (positional.length !== 1 || !isSafeSessionRef(positional[0]) || flags.command !== undefined || flags.mode !== undefined) {
    return emitError(ERRORS.INVALID_INPUT);
  }
  const timeout = parseTimeoutMs(flags, 10 * 60_000);
  if (timeout.error) return emitError(timeout.error);
  const deadline = Date.now() + timeout.value;
  const route = `/api/session-state?session=${encodeURIComponent(positional[0])}`;
  while (true) {
    const r = await callHub(conn, { method: 'GET', route, timeoutMs: 10_000 });
    if (!r.ok) {
      emit(r.body);
      return r.exitCode;
    }
    // hub 说停稳了，但读不到后台数时再问一次宿主的实时状态（readSession 摘要）：主 agent 又在跑或在等审批就接着等。
    if (r.body.settled && r.body.lastEvent?.background == null) {
      const host = positional[0].slice(0, positional[0].indexOf(':'));
      const s = await callHub(conn, {
        method: 'POST', route: '/api/call',
        body: { host, action: 'read', input: { session: positional[0], view: 'summary' }, waitMs: 5_000 },
        timeoutMs: 10_000,
      });
      const summary = s.ok && s.body?.status === 'done' ? s.body.result?.summary : null;
      if (summary && (summary.status === 'running' || summary.status === 'needs_attention')) {
        r.body.settled = false;
      }
    }
    if (r.body.settled) {
      emit({ ok: true, session: positional[0], settled: true, phase: r.body.phase, lastEvent: r.body.lastEvent });
      return 0;
    }
    if (Date.now() >= deadline) return emitError(CLIENT_ERRORS.WAIT_TIMEOUT);
    await sleep(Math.min(Number(process.env.MSGBOX_SETTLED_POLL_MS) || 3_000, Math.max(1, deadline - Date.now())));
  }
}

async function cmdWait(conn, flags, positional) {
  if (flags.settled) return cmdWaitSettled(conn, flags, positional);
  const parsedArgs = parseWaitArgs(positional, flags.command);
  if (parsedArgs.error) return emitError(parsedArgs.error);
  const timeout = parseTimeoutMs(flags, callWaitMs());
  if (timeout.error) return emitError(timeout.error);

  // taskId 分支：只等 RPC 回执 done/failed/expired，不等待宿主执行完成。
  if (parsedArgs.taskId) {
    if (flags.mode !== undefined) return emitError(ERRORS.INVALID_INPUT);
    const deadline = Date.now() + timeout.value;
    while (true) {
      const r = await callHub(conn, {
        method: 'GET',
        route: `/api/task/${encodeURIComponent(parsedArgs.taskId)}`,
        timeoutMs: 10_000,
      });
      if (!r.ok) {
        emit(r.body);
        return r.exitCode;
      }
      const task = r.body.task;
      if (task && isTerminalStatus(task.status)) {
        emit({ ok: true, task });
        return 0;
      }
      if (Date.now() >= deadline) return emitError(CLIENT_ERRORS.WAIT_TIMEOUT);
      await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
    }
  }

  // operation 分支：宿主可等待操作引用（create/send 成功回执的 operation）
  // 原样放进 input.operations 传桥；结构由 hub 校验（只接受宿主引用）。
  const { operations } = parsedArgs;
  const host = flags.host !== undefined ? flags.host : deriveHostFromOperations(operations);
  if (!host || host.length === 0) return emitError(ERRORS.INVALID_INPUT);
  const mode = flags.mode === undefined ? 'all' : flags.mode;
  if (mode !== 'all' && mode !== 'any') return emitError(ERRORS.INVALID_INPUT);

  const waitMs = Math.min(timeout.value, DEFAULTS.CALL_WAIT_MAX_MS);
  const r = await callHub(conn, {
    method: 'POST',
    route: '/api/call',
    body: {
      host,
      action: 'wait',
      input: { operations, timeoutMs: timeout.value, mode },
      waitMs,
    },
    timeoutMs: waitMs + 5_000,
  });
  // 终态回执（桥的逐操作状态）或 pending（已提交，可用 msgbox task 跟进）。
  emit(r.body);
  return r.exitCode;
}

// ---- 0.4.0 新命令 ------------------------------------------------------------

/** 无复杂参数的查询 / 提交：参数不对报 invalid-input。 */
async function cmdSimple(conn, method, route, valid, body) {
  if (!valid) return emitError(ERRORS.INVALID_INPUT);
  const r = await callHub(conn, { method, route, body, timeoutMs: 10_000 });
  emit(r.body);
  return r.exitCode;
}

/** identity <名字> [--target …] [--alias a,b] [--desc …] | identity <名字> --remove */
async function cmdIdentity(conn, flags, positional) {
  if (positional.length !== 1) return emitError(ERRORS.INVALID_INPUT);
  const body = { name: positional[0] };
  if (flags.remove) {
    if (flags.target !== undefined || flags.alias !== undefined || flags.desc !== undefined) return emitError(ERRORS.INVALID_INPUT);
    body.remove = true;
  } else {
    if (flags.target !== undefined) body.target = flags.target === '我' ? callerSession() ?? flags.target : flags.target;
    if (flags.alias !== undefined) body.aliases = flags.alias.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    if (flags.desc !== undefined) body.description = flags.desc;
  }
  return cmdSimple(conn, 'POST', '/api/identity', true, body);
}

/** interrupt / open / archive / pin / answer：会话级动作，host 由会话前缀派生。 */
async function cmdSessionAction(conn, flags, positional, action) {
  if (positional.length !== 1 || !isSafeSessionRef(positional[0])) return emitError(ERRORS.INVALID_INPUT);
  const session = positional[0];
  const input = { session };
  if (action === 'archive') input.archived = !flags.undo;
  if (action === 'pin') input.pinned = !flags.undo;
  if (action === 'answer') {
    // 替用户回答审批 / 提问：只在用户明确同意时用（只限插件项目里的 ZCode 会话）。
    if (!flags.interaction) return emitError(ERRORS.INVALID_INPUT);
    input.interactionId = flags.interaction;
    const picks = [flags.option !== undefined, flags.text !== undefined, Boolean(flags.decline)].filter(Boolean).length;
    if (picks !== 1) return emitError(ERRORS.INVALID_INPUT);
    if (flags.option !== undefined) input.optionId = flags.option;
    if (flags.text !== undefined) input.freeText = flags.text;
    if (flags.decline) input.action = 'decline';
  } else if (flags.undo && action !== 'archive' && action !== 'pin') {
    return emitError(ERRORS.INVALID_INPUT);
  }
  const waitMs = callWaitMs();
  const r = await callHub(conn, {
    method: 'POST',
    route: '/api/call',
    body: { host: session.slice(0, session.indexOf(':')), action, input, waitMs },
    timeoutMs: waitMs + 5_000,
  });
  emit(r.body);
  return r.exitCode;
}

// ---- 票05：doctor / setup（交接单工作项 4）-----------------------------------
//
// 离线可用：在 loadHubConnection() 之前分流，Hub 连接是可选依赖——只有 setup 的
// 连通验证与 --user-active 会用它，不可达时照常返回结果，不启动/停止/重启 Hub。
// 输出保持单行 JSON；默认摘要、--json 全量结构、--fix 逐项修复可组合。
// 测试经 run(args, deps) 注入假 doctor/installer/connectTest/write，
// 不跑真实安装与宿主命令；bin/msgbox.mjs 入口不变（默认真实依赖）。

const SETUP_HOSTS = HOST_ORDER;
const LEVEL_RANK = Object.freeze({ ok: 0, info: 1, warn: 2, error: 3 });

/** 单行 JSON 输出：deps.write 注入时由测试收集对象，缺省 emit 到 stdout。 */
function writerOf(deps) {
  return typeof deps.write === 'function' ? deps.write : emit;
}

function writeError(write, code) {
  write(clientErrorBody(code));
  return 1;
}

/** doctor/setup 的 --user-active 与既有命令同口径；hub 未连接或不可达时静默忽略。 */
async function userActivePing(flags, conn) {
  if (!flags['user-active']) return;
  const c = conn === undefined ? loadHubConnection() : conn;
  if (!c) return;
  await callHub(c, { method: 'POST', route: '/api/user-input', body: { address: 'webhook' }, timeoutMs: 5_000 });
}

/** 缺省依赖：真实体检与白名单安装器（按需构造，测试注入假实现）。 */
function doctorFnOf(deps) {
  return typeof deps.doctor === 'function' ? deps.doctor : runDoctor;
}

function installerOf(deps) {
  return deps.installer && typeof deps.installer.run === 'function' ? deps.installer : createInstaller();
}

/** runDoctor 全量结果形状守卫：hosts 必须是数组（其余字段计数时按需读取）。 */
function isDoctorResult(result) {
  return Boolean(result) && typeof result === 'object' && Array.isArray(result.hosts);
}

/** 全部检查项（common + 五宿主 + webhook）。 */
function allChecksOf(result) {
  return [
    ...(Array.isArray(result.common) ? result.common : []),
    ...(Array.isArray(result.hosts)
      ? result.hosts.flatMap((h) => (Array.isArray(h?.checks) ? h.checks : []))
      : []),
    ...(result.webhook && Array.isArray(result.webhook.checks) ? result.webhook.checks : []),
  ];
}

function doctorCounts(result) {
  const counts = { ok: 0, warn: 0, error: 0, info: 0 };
  for (const c of allChecksOf(result)) {
    if (c && counts[c.level] !== undefined) counts[c.level] += 1;
  }
  return counts;
}

function worstCheckLevel(checks) {
  let worst = 'ok';
  for (const c of checks) {
    if ((LEVEL_RANK[c?.level] ?? 0) > LEVEL_RANK[worst]) worst = c.level;
  }
  return worst;
}

/** 各宿主一行结论：最严重一项的 label+detail；全部通过时给固定文案。 */
function doctorHostLines(result) {
  return result.hosts.map((h) => {
    const checks = Array.isArray(h?.checks) ? h.checks : [];
    const level = worstCheckLevel(checks);
    const problem = level === 'ok' ? null : checks.find((c) => c?.level === level);
    return {
      host: h?.host ?? null,
      level,
      summary: problem ? `${problem.label}：${problem.detail}` : '检查全部通过',
    };
  });
}

function doctorSummary(level, counts, extra = null) {
  const base = `体检完成：总体 ${level}；ok ${counts.ok} / warn ${counts.warn} / error ${counts.error} / info ${counts.info}`;
  return extra ? `${base}；${extra}` : base;
}

/** FIX_TARGETS 里、体检结果中 fixable 的检查项 → 按 host+action 去重的执行序列。 */
function collectFixTargets(result) {
  const seen = new Set();
  const targets = [];
  for (const c of allChecksOf(result)) {
    if (!c || c.fixable !== true) continue;
    const target = FIX_TARGETS[c.id];
    if (!target) continue;
    const key = `${target.host}/${target.action}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(target);
  }
  return targets;
}

/** 安装器逐项执行：意外异常收敛成受控 failed，不丢其余各项。 */
async function runInstallerAction(installer, host, action) {
  try {
    return await installer.run(host, action);
  } catch {
    return {
      ok: false, host, action, status: 'failed',
      steps: [], manualSteps: [], errorCode: 'install-failed', message: '安装步骤异常中止',
    };
  }
}

/** 去重保序的 manualSteps 汇总。 */
function dedupeSteps(items) {
  return [...new Set((items ?? []).map((s) => String(s)))];
}

/** 缺省连通验证：复用既有 POST /api/connect/test，收敛成受控 verification。 */
function defaultConnectTest() {
  return async (conn, host) => {
    const r = await callHub(conn, {
      method: 'POST', route: '/api/connect/test', body: { host }, timeoutMs: 10_000,
    });
    if (r.ok && r.body && r.body.ok === true) {
      return {
        ok: true,
        status: r.body.status ?? null,
        ms: r.body.ms ?? null,
        count: r.body.count ?? null,
        errorCode: r.body.errorCode ?? null,
      };
    }
    return { ok: false, error: r.body?.error?.code ?? ERRORS.INTERNAL };
  };
}

/** 连通验证：hub 未连接（无 hub.json 或不可达）时不产出 verification，结果照常返回。 */
async function verifyHost(connectTestFn, conn, host) {
  if (!conn) return null;
  try {
    return (await connectTestFn(conn, host)) ?? null;
  } catch {
    return { ok: false, error: ERRORS.INTERNAL };
  }
}

function skippedEntry(host, message, manualSteps = []) {
  return {
    ok: true, host, action: 'skip', status: 'skipped',
    steps: [], manualSteps: dedupeSteps(manualSteps), errorCode: null, message,
  };
}

/** doctor 决策口径：installedVersion < latestVersion 视为落后（任一版本缺失不算）。 */
function doctorVersionBehind(h) {
  const c = compareVersions(h.installedVersion, h.latestVersion);
  return c !== null && c < 0;
}

/** 已安装且不落后时的跳过文案：只在版本相同时称「一致」；无法比较、高于仓库分别给准确说法。 */
function doctorSkipMessage(h) {
  const c = compareVersions(h.installedVersion, h.latestVersion);
  if (c === null) return '无法比较版本，跳过自动更新';
  if (c > 0) return '已安装版本高于仓库清单，无需更新，跳过';
  return '已安装且与仓库版本一致，跳过';
}

function setupSummary(results, manualSteps) {
  const base = `setup：${results.map((r) => `${r.host}=${r.status}`).join('，')}`;
  return manualSteps.length > 0 ? `${base}；人工步骤 ${manualSteps.length} 条` : base;
}

/** msgbox doctor [--fix] [--json]：默认单行摘要；--json 出全量结构；--fix 逐项修复。 */
async function cmdDoctor(flags, positional, deps) {
  const write = writerOf(deps);
  if (positional.length > 0) return writeError(write, ERRORS.INVALID_INPUT);
  await userActivePing(flags);

  let result;
  try {
    result = await doctorFnOf(deps)();
  } catch {
    return writeError(write, ERRORS.INTERNAL);
  }
  if (!isDoctorResult(result)) return writeError(write, ERRORS.INTERNAL);

  const level = typeof result.level === 'string' ? result.level : 'ok';
  const counts = doctorCounts(result);
  const hostLines = doctorHostLines(result);

  if (flags.fix) {
    // 只修 FIX_TARGETS 白名单内的 fixable 项（PATH、Node 过低、ZCode 授权、
    // dsh 缺 guarded 不在表内，不会被当成自动修复）。
    const fixes = [];
    for (const target of collectFixTargets(result)) {
      fixes.push(await runInstallerAction(installerOf(deps), target.host, target.action));
    }
    const manualSteps = dedupeSteps(fixes.flatMap((f) => f.manualSteps ?? []));
    if (flags.json) {
      write({ ...result, fixes, manualSteps });
    } else {
      write({
        ok: true,
        command: 'doctor',
        level,
        counts,
        hosts: hostLines,
        summary: doctorSummary(level, counts, `--fix 执行 ${fixes.length} 项`),
        fixes,
        manualSteps,
      });
    }
    return 0;
  }

  if (flags.json) {
    write(result);
    return 0;
  }
  const fixableCount = collectFixTargets(result).length;
  write({
    ok: true,
    command: 'doctor',
    level,
    counts,
    hosts: hostLines,
    summary: doctorSummary(level, counts,
      fixableCount > 0 ? `可自动修复 ${fixableCount} 项（msgbox doctor --fix）` : null),
  });
  return 0;
}

/** msgbox setup [--host <h>]：指定宿主直接安装；不带 --host 按体检结果逐宿主决策。 */
async function cmdSetup(flags, positional, deps) {
  const write = writerOf(deps);
  if (positional.length > 0) return writeError(write, ERRORS.INVALID_INPUT);
  // 非法宿主在任何动作前返回受控参数错误（不构造安装器、不读连接）。
  if (flags.host !== undefined && !SETUP_HOSTS.includes(flags.host)) {
    return writeError(write, ERRORS.INVALID_INPUT);
  }

  const conn = loadHubConnection();
  await userActivePing(flags, conn);
  const connectTestFn = typeof deps.connectTest === 'function' ? deps.connectTest : defaultConnectTest();

  if (flags.host !== undefined) {
    const entry = await runInstallerAction(installerOf(deps), flags.host, 'install');
    // 安装完成（done）才做连通验证；manual-only / blocked / failed 不验证。
    if (entry.status === 'done') {
      const verification = await verifyHost(connectTestFn, conn, flags.host);
      if (verification) entry.verification = verification;
    }
    const manualSteps = dedupeSteps(entry.manualSteps ?? []);
    write({
      ok: true,
      command: 'setup',
      hosts: [entry],
      manualSteps,
      summary: setupSummary([entry], manualSteps),
    });
    return 0;
  }

  let result;
  try {
    result = await doctorFnOf(deps)();
  } catch {
    return writeError(write, ERRORS.INTERNAL);
  }
  if (!isDoctorResult(result)) return writeError(write, ERRORS.INTERNAL);

  const installer = installerOf(deps);
  const results = [];
  for (const h of result.hosts) {
    const host = h?.host;
    if (!SETUP_HOSTS.includes(host)) continue;
    let entry;
    let verify = false;
    if (h.detected !== true) {
      entry = skippedEntry(host, '未检测到宿主，跳过');
    } else if (!h.installed) {
      // 未安装 → install（ZCode 走安装器返回 manual-only，不会 done）。
      entry = await runInstallerAction(installer, host, 'install');
      verify = entry.status === 'done';
    } else if (doctorVersionBehind(h)) {
      // 已安装且版本落后 → update（ZCode 同样返回 manual-only 更新指引）。
      entry = await runInstallerAction(installer, host, 'update');
      verify = entry.status === 'done';
    } else {
      // 已安装且不落后：跳过并报告（文案按版本比较结果区分「一致/无法比较/无需更新」）；
      // 保留体检的人工步骤（值班会话、ZCode 授权等指引）；宿主已安装，仍验证连通。
      entry = skippedEntry(host, doctorSkipMessage(h), h.manualSteps);
      verify = true;
    }
    if (verify) {
      const verification = await verifyHost(connectTestFn, conn, host);
      if (verification) entry.verification = verification;
    }
    results.push(entry);
  }
  const manualSteps = dedupeSteps(results.flatMap((r) => r.manualSteps ?? []));
  write({
    ok: true,
    command: 'setup',
    hosts: results,
    manualSteps,
    summary: setupSummary(results, manualSteps),
  });
  return 0;
}

// ---- 入口 -------------------------------------------------------------------

export async function run(args = [], deps = {}) {
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === '-h') {
    emit({ ok: true, usage: USAGE });
    return 0;
  }

  if (command === 'serve') {
    return serve(rest);
  }

  // 票04：mode --help 不依赖 hub 在线（用法错误/帮助不校验连接）。
  if (command === 'mode' && rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
    emit({ ok: true, usage: MODE_HELP });
    return 0;
  }

  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (FLAG_WITH_VALUE.has(name)) {
        const v = rest[++i];
        if (v === undefined || v.startsWith('--')) return emitError(ERRORS.INVALID_INPUT);
        flags[name] = v;
      } else if (BOOL_FLAGS.has(name)) {
        flags[name] = true;
      } else {
        return emitError(ERRORS.INVALID_INPUT);
      }
    } else {
      positional.push(a);
    }
  }

  // 命令名先于 hub 连接校验：用法错误不依赖 hub 在线。
  if (!COMMANDS.includes(command)) return emitError(CLIENT_ERRORS.UNKNOWN_COMMAND);

  // 票05：doctor / setup 离线可用，在 hub 连接检查之前分流；Hub 连接是可选依赖。
  if (command === 'doctor') return cmdDoctor(flags, positional, deps);
  if (command === 'setup') return cmdSetup(flags, positional, deps);

  const conn = loadHubConnection();
  if (!conn) return emitError(CLIENT_ERRORS.HUB_UNREACHABLE);

  // webhook 接入方 因用户的聊天而执行命令：记下“用户此刻在 webhook 接入方”（给用户的消息就找 webhook 接入方 转告）；失败不影响命令本身。
  if (flags['user-active']) {
    await callHub(conn, { method: 'POST', route: '/api/user-input', body: { address: 'webhook' }, timeoutMs: 5_000 });
  }

  switch (command) {
    case 'status':
      return cmdStatus(conn);
    case 'hosts':
      return cmdHosts(conn);
    case 'projects':
      return cmdCall(conn, flags, positional, 'projects');
    case 'models':
      return cmdCall(conn, flags, positional, 'models', filterModels);
    case 'list':
      return cmdCall(conn, flags, positional, 'list');
    case 'read':
      return cmdCall(conn, flags, positional, 'read');
    case 'brief':
      return cmdBrief(conn, positional);
    case 'create':
      return cmdCall(conn, flags, positional, 'create');
    case 'send':
      return cmdCall(conn, flags, positional, 'send');
    case 'mode':
      return cmdMode(conn, flags, positional);
    case 'rename':
      return cmdRename(conn, flags, positional);
    case 'wait':
      return cmdWait(conn, flags, positional);
    case 'task':
      return cmdTask(conn, positional);
    case 'watch':
      return cmdWatch(conn, flags, positional, true);
    case 'unwatch':
      return cmdWatch(conn, flags, positional, false);
    case 'watches':
      return cmdWatches(conn, flags);
    case 'events':
      return cmdEvents(conn, flags);
    case 'ask':
      return cmdAskOrNotify(conn, flags, positional, '/api/ask');
    case 'notify':
      return cmdAskOrNotify(conn, flags, positional, '/api/notify');
    case 'talks':
      return cmdTalks(conn, flags, positional);
    case 'ui':
      return cmdUi(conn);
    case 'whoami':
      return cmdWhoami(conn);
    case 'inbox':
      return cmdSimple(conn, 'GET', `/api/inbox${flags.all ? '?status=all' : ''}`, positional.length === 0);
    case 'ack': {
      const id = Number(positional[0]);
      const by = callerSession();
      return cmdSimple(conn, 'POST', '/api/ack', positional.length === 1 && Number.isInteger(id) && id > 0,
        { id, ...(by ? { by } : {}) });
    }
    case 'release':
    case 'drop':
      return cmdSimple(conn, 'POST', `/api/${command}`, positional.length === 1, { taskId: positional[0] });
    case 'identities':
      return cmdSimple(conn, 'GET', '/api/identities', positional.length === 0);
    case 'identity':
      return cmdIdentity(conn, flags, positional);
    case 'interrupt':
    case 'open':
    case 'archive':
    case 'pin':
    case 'answer':
      return cmdSessionAction(conn, flags, positional, command);
    default:
      return emitError(CLIENT_ERRORS.UNKNOWN_COMMAND);
  }
}

export default run;
