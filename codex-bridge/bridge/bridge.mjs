// bridge.mjs — msgbox 的 Codex 桥：连 hub 领任务，经官方 `codex app-server` 操作 Codex 会话。
//
// 会话地址 codex:<thread id>。投递＝thread/start 或 thread/resume ＋ turn/start；一轮做完
// （turn/completed）报 session.idle。每个会话的一轮用一个单独的 app-server 进程，做完就关，
// 把写锁还给 Codex 桌面端（见 appserver.mjs 开头）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openAppServer, AppServerError, isLockedError, isNotFoundError } from './appserver.mjs';

export const VERSION = '0.1.1';
export const BRIDGE_ID = 'codex-bridge';
export const HOST = 'codex';
export const ACTIONS = [
  'projects', 'models', 'list', 'read', 'create', 'send', 'steer', 'rename', 'wait', 'interrupt', 'archive',
];
export const EVENTS = ['events.idle'];
const MAX_TURN_MS = 6 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class BridgeError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new BridgeError(code); };

export function idOf(ref) {
  const value = typeof ref === 'object' && ref ? ref.sessionId ?? ref.session : ref;
  const id = String(value ?? '').replace(/^codex:/, '');
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(id)) fail('invalid-input');
  return id;
}
const text = (value) => {
  if (typeof value !== 'string' || !value.trim()) fail('invalid-input');
  return value;
};
const userInput = (prompt) => [{ type: 'text', text: text(prompt), text_elements: [] }];
const toMs = (t) => (Number.isFinite(t) ? (t > 1e12 ? t : t * 1000) : undefined);
const clipSummary = (v, max = 160) => {
  if (typeof v !== 'string') return undefined;
  const s = Array.from(v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim());
  if (!s.length) return undefined;
  return s.length > max ? `${s.slice(0, max - 1).join('')}…` : s.join('');
};

/** 会话是不是被某个进程（通常是 Codex 桌面端）加载着：它的锁文件打不开。 */
export function lockedByOtherProcess(codexHome, threadId) {
  if (!codexHome) return false;
  try {
    fs.readFileSync(path.join(codexHome, 'thread-writer-locks', threadId + '.lock'));
    return false;
  } catch (error) {
    return error.code === 'EBUSY' || error.code === 'EPERM';
  }
}

function lastAgentText(thread) {
  for (const turn of [...(thread.turns ?? [])].reverse()) {
    for (const item of [...(turn.items ?? [])].reverse()) {
      if (item.type === 'agentMessage' && typeof item.text === 'string') return { text: item.text, at: toMs(item.completedAtMs) };
    }
  }
  return null;
}

function messagesOf(thread, limit) {
  const out = [];
  for (const turn of thread.turns ?? []) {
    for (const item of turn.items ?? []) {
      if (item.type === 'userMessage') {
        const t = (item.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        out.push({ role: 'user', text: t, at: toMs(item.startedAtMs) });
      } else if (item.type === 'agentMessage') {
        out.push({ role: 'assistant', text: item.text, at: toMs(item.completedAtMs), phase: item.phase ?? undefined });
      }
    }
  }
  return out.slice(-limit);
}

/**
 * Codex 这一侧：把 hub 的动作翻成 app-server 调用。
 * open：起 app-server 的函数（测试注入假的）。onEvent：一轮做完时回调 { type, session, at, data }。
 */
export function createCodex({
  open = openAppServer,
  onEvent = () => {},
  defaultCwd = os.homedir(),
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  log = () => {},
} = {}) {
  const runners = new Map(); // threadId → { client, turnId, queue, waiters }

  async function withClient(fn) {
    const client = await open();
    try { return await fn(client); } finally { client.close(); }
  }

  function view(thread) {
    const runner = runners.get(thread.id);
    const openInApp = !runner && lockedByOtherProcess(codexHome, thread.id);
    return {
      session: HOST + ':' + thread.id,
      title: thread.name || (thread.preview ?? '').slice(0, 80),
      cwd: thread.cwd,
      // 桥只知道自己跑的那几轮；桌面端里在跑的看不到，只知道它开着（openInApp）。
      status: runner ? 'running' : openInApp ? 'unknown' : 'idle',
      openInApp,
      model: thread.model ?? undefined,
      createdAt: toMs(thread.createdAt),
      updatedAt: toMs(thread.updatedAt),
    };
  }

  function finishRunner(threadId, runner) {
    if (runners.get(threadId) !== runner) return;
    runner.closing = true;
    runners.delete(threadId);
    for (const w of runner.waiters) w();
    runner.waiters.length = 0;
    // 先退订再关进程：进程一退出，写锁就还给 Codex 桌面端。
    runner.client.call('thread/unsubscribe', { threadId }, 3000).catch(() => {}).finally(() => runner.client.close());
  }

  async function startTurn(runner, threadId, prompt, model) {
    runner.lastSummary = undefined;
    const res = await runner.client.call('turn/start', {
      threadId, input: userInput(prompt), ...(model ? { model } : {}),
    });
    runner.turnId = res?.turn?.id ?? null;
    runner.startedAt = Date.now();
    return runner.turnId;
  }

  function attach(runner, threadId) {
    runner.client.on('notification', (method, params) => {
      if (params?.threadId !== threadId) return;
      if (method === 'item/completed' && params?.item?.type === 'agentMessage') {
        const s = clipSummary(params.item.text, 160);
        if (s) runner.lastSummary = s;
        return;
      }
      if (method !== 'turn/completed') return;
      const status = params?.turn?.status;
      const kind = status === 'failed' ? 'error' : status === 'interrupted' ? 'interrupted' : 'stop';
      const errObj = params?.turn?.error;
      const error = kind === 'error'
        ? clipSummary(errObj?.message ?? (typeof errObj?.codexErrorInfo === 'string' ? errObj.codexErrorInfo : null) ?? 'turn-failed', 160)
        : undefined;
      const summary = runner.lastSummary;
      runner.turnId = null;
      runner.lastSummary = undefined;
      onEvent({
        type: 'session.idle',
        session: HOST + ':' + threadId,
        at: Date.now(),
        data: {
          kind,
          background: 0,
          ...(error ? { error } : {}),
          ...(summary ? { summary } : {}),
        },
      });
      const next = runner.queue.shift();
      if (next) {
        startTurn(runner, threadId, next.prompt, next.model).catch(() => finishRunner(threadId, runner));
      } else {
        finishRunner(threadId, runner);
      }
    });
    runner.client.on('exit', () => {
      if (!runner.closing && runner.turnId) {
        const summary = runner.lastSummary;
        runner.turnId = null;
        onEvent({
          type: 'session.idle',
          session: HOST + ':' + threadId,
          at: Date.now(),
          data: {
            kind: 'error',
            error: 'app-server-exited',
            background: 0,
            ...(summary ? { summary } : {}),
          },
        });
      }
      finishRunner(threadId, runner);
    });
    // 桥跑的轮次用 approvalPolicy=never，不该再有审批；万一有（提问、MCP 征询）一律拒绝，
    // 不能替用户答应。
    runner.client.onRequest(async (method) => {
      log('request-declined');
      if (method === 'item/tool/requestUserInput') return { answers: {} };
      if (method === 'mcpServer/elicitation/request') return { action: 'decline' };
      return { decision: 'decline' };
    });
    runner.timer = setTimeout(() => finishRunner(threadId, runner), MAX_TURN_MS);
    runner.timer.unref?.();
  }

  async function deliver({ threadId, prompt, model, cwd, delivery }) {
    const existing = threadId ? runners.get(threadId) : null;
    if (existing) {
      if (delivery === 'steer' && existing.turnId) {
        await existing.client.call('turn/steer', {
          threadId, input: userInput(prompt), expectedTurnId: existing.turnId,
        });
        return { status: 'accepted', how: 'steer', threadId, turnId: existing.turnId };
      }
      existing.queue.push({ prompt: text(prompt), model });
      return { status: 'queued', threadId };
    }
    text(prompt);
    const client = await open();
    const runner = { client, turnId: null, queue: [], waiters: [] };
    try {
      if (threadId) {
        await client.call('thread/resume', {
          threadId, approvalPolicy: 'never', excludeTurns: true, ...(model ? { model } : {}),
        });
      } else {
        const res = await client.call('thread/start', {
          cwd: cwd || defaultCwd, approvalPolicy: 'never', ...(model ? { model } : {}),
          experimentalRawEvents: false, persistExtendedHistory: false,
        });
        threadId = res.thread.id;
      }
      runners.set(threadId, runner);
      attach(runner, threadId);
      const turnId = await startTurn(runner, threadId, prompt, model);
      return { status: 'accepted', threadId, turnId };
    } catch (error) {
      if (runners.get(threadId) === runner) finishRunner(threadId, runner);
      else client.close();
      if (isLockedError(error)) return { status: 'rejected', reason: 'open-in-codex-app', threadId };
      if (isNotFoundError(error)) return { status: 'rejected', reason: 'session-not-found', threadId };
      throw error;
    }
  }

  async function action(name, input = {}) {
    if (!ACTIONS.includes(name)) fail('unsupported-by-host');
    if (name === 'models') {
      return withClient(async (c) => {
        const res = await c.call('model/list', {});
        return {
          models: (res.data ?? []).filter((m) => !m.hidden)
            .map((m) => ({ id: m.id, modelId: m.model ?? m.id, name: m.displayName, default: m.isDefault === true })),
        };
      });
    }
    if (name === 'list' || name === 'projects') {
      const limit = Math.min(200, Math.max(1, Number(input.limit) || (name === 'projects' ? 100 : 50)));
      return withClient(async (c) => {
        const res = await c.call('thread/list', {
          limit, sortKey: 'updated_at',
          ...(input.query && name === 'list' ? { searchTerm: String(input.query) } : {}),
          ...(input.project ? { cwd: String(input.project) } : {}),
        });
        const threads = res.data ?? [];
        if (name === 'list') return { sessions: threads.map(view) };
        const seen = new Map();
        for (const t of threads) if (t.cwd && !seen.has(t.cwd)) seen.set(t.cwd, { id: t.cwd, name: path.basename(t.cwd), updatedAt: toMs(t.updatedAt) });
        let projects = [...seen.values()];
        if (input.query) projects = projects.filter((p) => p.id.toLowerCase().includes(String(input.query).toLowerCase()));
        return { projects };
      });
    }
    if (name === 'read') {
      const threadId = idOf(input.session);
      return withClient(async (c) => {
        let res;
        try { res = await c.call('thread/read', { threadId, includeTurns: true }); }
        catch (error) { if (isNotFoundError(error)) fail('session-not-found'); throw error; }
        const thread = res.thread;
        const base = view(thread);
        const v = input.view ?? (input.messages ? 'messages' : input.activity ? 'activity' : 'summary');
        if (v === 'messages') return { ...base, messages: messagesOf(thread, Math.min(200, Math.max(1, Number(input.limit) || 20))) };
        if (v === 'activity') return { ...base, background: 0 };
        if (v !== 'summary') fail('unsupported-by-host');
        const last = lastAgentText(thread);
        return { ...base, lastMessage: last?.text?.slice(0, 4000) ?? null, lastMessageAt: last?.at ?? null, turns: (thread.turns ?? []).length };
      });
    }
    if (name === 'create') {
      if (input.mode) fail('unsupported-by-host');
      const r = await deliver({ prompt: input.prompt, model: input.model, cwd: input.project });
      if (r.status === 'rejected') return { creation: 'rejected', status: 'rejected', reason: r.reason };
      const session = HOST + ':' + r.threadId;
      return { creation: 'created', status: 'accepted', session, operation: { sessionId: session, commandId: r.turnId } };
    }
    if (name === 'send') {
      const threadId = idOf(input.session);
      if (input.delivery && !['queue', 'steer'].includes(input.delivery)) fail('invalid-input');
      const r = await deliver({ threadId, prompt: input.prompt, model: input.model, delivery: input.delivery });
      const session = HOST + ':' + threadId;
      if (r.status === 'rejected') return { status: 'rejected', reason: r.reason, session };
      return {
        status: r.status, session, ...(r.how ? { how: r.how } : {}),
        operation: { sessionId: session, ...(r.turnId ? { commandId: r.turnId } : {}) },
      };
    }
    if (name === 'rename') {
      const threadId = idOf(input.session);
      const title = text(input.title).trim();
      return withClient(async (c) => {
        await c.call('thread/name/set', { threadId, name: title });
        return { status: 'applied', session: HOST + ':' + threadId };
      });
    }
    if (name === 'archive') {
      const threadId = idOf(input.session);
      const undo = input.undo === true || input.archived === false;
      return withClient(async (c) => {
        await c.call(undo ? 'thread/unarchive' : 'thread/archive', { threadId });
        return { status: 'applied', session: HOST + ':' + threadId, archived: !undo };
      });
    }
    if (name === 'interrupt') {
      const threadId = idOf(input.session);
      const runner = runners.get(threadId);
      // 只能打断桥自己跑的那一轮；桌面端里跑的不归桥管。
      if (!runner || !runner.turnId) return { status: 'rejected', reason: 'not-running', session: HOST + ':' + threadId };
      runner.queue.length = 0;
      await runner.client.call('turn/interrupt', { threadId, turnId: runner.turnId });
      return { status: 'applied', session: HOST + ':' + threadId };
    }
    if (name === 'wait') {
      const operations = input.operations ?? [{ sessionId: input.session }];
      if (!Array.isArray(operations) || !operations.length) fail('invalid-input');
      const ids = operations.map((op) => idOf(op.sessionId ?? op.session));
      const timeout = Math.max(0, Math.min(60000, input.timeoutMs == null ? 30000 : Number(input.timeoutMs)));
      const done = (id) => !runners.has(id);
      const settled = () => (input.mode === 'any' ? ids.some(done) : ids.every(done));
      const until = Date.now() + timeout;
      while (!settled() && Date.now() < until) await sleep(Math.min(500, until - Date.now()));
      return {
        reason: settled() ? 'idle' : 'timeout',
        operations: ids.map((id) => ({ sessionId: HOST + ':' + id, status: done(id) ? 'idle' : 'running' })),
      };
    }
    fail('unsupported-by-host');
  }

  return { action, runners, closeAll: () => { for (const [id, r] of runners) finishRunner(id, r); } };
}

// ---- 和 hub 的连接（与其他桥同一套 /bridge/* 协议）-------------------------------

export function readConfig(file) {
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('hub-config-missing'); }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535
    || typeof config.token !== 'string' || !config.token) fail('hub-config-invalid');
  return config;
}

export async function request(url, body, headers = {}, timeoutMs = 10000, method = 'POST') {
  let response;
  try {
    response = await fetch(url, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
  } catch { fail('hub-unreachable'); }
  let result;
  try { result = await response.json(); } catch { fail('bad-response'); }
  if (!response.ok || result?.ok === false) fail(response.status === 401 ? 'authentication-failed' : 'hub-error');
  return result;
}

/** 只记受控短码，不记正文、路径、令牌。 */
export function logger(file) {
  return (code) => {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(code)) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > 1000000) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, new Date().toISOString() + ' ' + code + '\n');
    } catch { /* 记不了日志也不能影响投递 */ }
  };
}

export function createBridge({
  configPath = path.join(process.env.MSGBOX_DATA_DIR || path.join(os.homedir(), '.msgbox'), 'hub.json'),
  log = logger(path.join(process.env.MSGBOX_DATA_DIR || path.join(os.homedir(), '.msgbox'), 'logs', 'codex-bridge.log')),
  hubCall = request, pollMs = 25000, codexOptions = {}, codex: injected,
} = {}) {
  let stopped = false;
  let config;
  const outbox = [];
  const inFlight = new Map();
  const done = new Map(); // requestId → 回执（同一个 requestId 重派时不重复投递）
  const post = (route, body, ms = 10000) =>
    hubCall('http://127.0.0.1:' + config.port + route, body, { Authorization: 'Bearer ' + config.token }, ms);

  async function flushEvents() {
    if (!config || !outbox.length) return;
    const events = outbox.splice(0);
    try { await post('/bridge/event', { bridgeId: BRIDGE_ID, events }); }
    catch (error) { outbox.unshift(...events); log(error.code ?? 'internal'); }
  }
  const codex = injected ?? createCodex({
    ...codexOptions, log,
    onEvent: (ev) => { outbox.push(ev); void flushEvents(); },
  });

  async function perform(task) {
    const key = task.requestId ?? task.taskId;
    let body = done.get(key);
    if (!body) {
      const base = { bridgeId: BRIDGE_ID, taskId: task.taskId, requestId: task.requestId };
      try {
        body = { ...base, ok: true, result: await codex.action(task.action, task.input ?? {}) };
      } catch (error) {
        const code = error instanceof BridgeError || error instanceof AppServerError ? error.code : 'internal';
        body = { ...base, ok: false, error: { code } };
      }
      done.set(key, body);
      if (done.size > 500) done.delete(done.keys().next().value);
      log(body.ok ? 'task-' + task.action : body.error.code);
    }
    await post('/bridge/result', body);
  }
  function handle(task) {
    const key = task.requestId ?? task.taskId;
    if (inFlight.has(key)) return inFlight.get(key);
    const p = perform(task).catch((error) => log(error.code ?? 'internal')).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
    return p;
  }

  async function run() {
    let delay = 1000;
    while (!stopped) {
      try {
        config = readConfig(configPath);
        await post('/bridge/hello', {
          bridgeId: BRIDGE_ID, host: HOST, version: VERSION, actions: ACTIONS, events: EVENTS,
        });
        log('hello');
        delay = 1000;
        while (!stopped) {
          await flushEvents();
          const res = await post('/bridge/pull', { bridgeId: BRIDGE_ID, waitMs: pollMs }, pollMs + 10000);
          // 不等任务做完就回去领下一批：一轮可能跑很久，投递本身很快。
          for (const t of res.tasks ?? []) void handle(t);
        }
      } catch (error) {
        log(error.code ?? 'internal');
        if (!stopped) await sleep(delay);
        delay = Math.min(30000, delay * 2);
      }
    }
  }
  return { run, stop: () => { stopped = true; codex.closeAll?.(); }, handle, codex };
}
