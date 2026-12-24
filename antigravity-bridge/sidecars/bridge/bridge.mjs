import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const ACTIONS = ['list', 'read', 'create', 'send', 'rename', 'archive', 'pin', 'wait', 'models'];
export const EVENTS = ['events.idle'];
export const BRIDGE_ID = 'antigravity-bridge';
const execute = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class BridgeError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new BridgeError(code); };
const idOf = (ref) => {
  const value = typeof ref === 'object' ? ref?.sessionId : ref;
  const id = String(value ?? '').replace(/^antigravity:/, '');
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(id)) fail('invalid-input');
  return id;
};
const text = (value) => {
  if (typeof value !== 'string' || !value.trim()) fail('invalid-input');
  return value;
};
function loopback(raw) {
  let url;
  try { url = new URL(raw); } catch { fail('ls-config-invalid'); }
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) fail('ls-config-invalid');
  return url;
}

export async function request(url, body, headers = {}, timeoutMs = 10000, method = 'POST') {
  let response;
  try {
    response = await fetch(url, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
  } catch { fail('connection-failed'); }
  let result;
  try { result = await response.json(); } catch { fail('bad-response'); }
  if (!response.ok || result?.ok === false) {
    if (response.status === 401 || response.status === 403) fail('authentication-failed');
    if (response.status === 404) fail('session-not-found');
    fail('remote-error');
  }
  return result;
}

export function conversationView(raw) {
  if (!raw || !raw.id) fail('bad-response');
  const runState = raw.state?.runState;
  return {
    session: 'antigravity:' + idOf(raw.id),
    title: raw.annotations?.title || raw.state?.summary || '',
    summary: raw.state?.summary || '',
    status: runState === 'RUN_STATE_IDLE' ? 'idle' : runState === 'RUN_STATE_RUNNING'
      || runState === 'RUN_STATE_CANCELLING' ? 'running' : 'unknown',
    runState, projectId: raw.metadata?.projectId,
    archived: raw.annotations?.archived === true, pinned: raw.annotations?.pinned === true,
    updatedAt: raw.state?.updateTime,
  };
}

export function createClient({ env = process.env, call = request, run = execute } = {}) {
  async function rpc(method, body) {
    if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) fail('ls-config-missing');
    const url = loopback('http://' + env.ANTIGRAVITY_LS_ADDRESS);
    url.pathname = '/product.v1.ConversationService/' + method;
    return call(url, body, {
      'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': env.ANTIGRAVITY_CSRF_TOKEN,
    });
  }
  async function get(ref) {
    const raw = await rpc('GetConversation', { conversationId: idOf(ref) });
    return raw.conversation ?? raw;
  }
  async function list(input = {}) {
    const limit = Math.min(200, Math.max(1, Number(input.limit) || 50));
    const rows = [];
    let pageToken;
    const seen = new Set();
    do {
      const res = await rpc('ListConversations', {
        pageSize: Math.min(100, limit), ...(pageToken ? { pageToken } : {}),
        ...(input.project ? { projectId: input.project } : {}),
      });
      for (const raw of res.conversations ?? []) {
        const row = conversationView(raw);
        if (!input.query || row.title.toLowerCase().includes(String(input.query).toLowerCase())) rows.push(row);
      }
      pageToken = res.nextPageToken;
      if (pageToken && seen.has(pageToken)) fail('bad-response');
      seen.add(pageToken);
    } while (pageToken && rows.length < limit);
    return { sessions: rows.slice(0, limit) };
  }
  async function send(input) {
    const session = 'antigravity:' + idOf(input.session);
    if (input.model || (input.delivery && input.delivery !== 'queue')) fail('unsupported-by-host');
    const executable = env.ANTIGRAVITY_AGENTAPI_EXE;
    if (!executable) fail('agentapi-unavailable');
    try {
      await run(executable, ['agentapi', 'send-message', '--as-user', idOf(input.session), text(input.prompt)], {
        env, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024,
      });
    } catch { fail('agentapi-failed'); }
    return { status: 'accepted', session, operation: { sessionId: session } };
  }
  async function action(name, input = {}) {
    if (!ACTIONS.includes(name)) fail('unsupported-by-host');
    if (name === 'models') return { models: ['flash_lite', 'flash', 'pro'].map((id) => ({ id, modelId: id })) };
    if (name === 'list') return list(input);
    if (name === 'send') return send(input);
    if (name === 'read') {
      if (input.view && input.view !== 'summary') fail('unsupported-by-host');
      return conversationView(await get(input.session));
    }
    if (name === 'create') {
      if (input.mode) fail('unsupported-by-host');
      const raw = await rpc('CreateConversation', {
        prompt: [{ text: text(input.prompt) }],
        ...(input.project ? { projectId: input.project } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      const view = conversationView(raw.conversation ?? raw);
      return { ...view, status: 'accepted', operation: { sessionId: view.session } };
    }
    if (name === 'wait') {
      const operations = input.operations ?? [{ session: input.session }];
      if (!Array.isArray(operations) || !operations.length) fail('invalid-input');
      const refs = operations.map((op) => idOf(op.session ?? op.sessionId));
      const timeout = Math.max(0, Math.min(60000, input.timeoutMs == null ? 30000 : Number(input.timeoutMs)));
      const until = Date.now() + timeout;
      let sessions;
      do {
        sessions = await Promise.all(refs.map(async (ref) => conversationView(await get(ref))));
        if (input.mode === 'any' ? sessions.some((s) => s.status === 'idle') : sessions.every((s) => s.status === 'idle')) {
          return { reason: 'idle', sessions };
        }
        if (Date.now() >= until) return { reason: 'timeout', sessions };
        await sleep(Math.min(500, until - Date.now()));
      } while (true);
    }
    const annotations = name === 'rename' ? { title: text(input.title).trim() }
      : name === 'archive' ? { archived: input.archived !== false && input.undo !== true }
        : { pinned: input.pinned !== false && input.undo !== true };
    const raw = await rpc('UpdateConversation', { conversationId: idOf(input.session), annotations });
    return { ...conversationView(raw.conversation ?? raw), status: 'applied' };
  }
  return { rpc, get, list, action };
}

export function readConfig(file) {
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('hub-config-missing'); }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535
    || typeof config.token !== 'string' || !config.token) fail('hub-config-invalid');
  return config;
}

export function logger(file) {
  return (code) => {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(code)) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > 1000000) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, new Date().toISOString() + ' ' + code + '\n');
    } catch { /* Logging cannot interrupt delivery. */ }
  };
}

export function createBridge({
  client = createClient(), configPath = path.join(os.homedir(), '.msgbox', 'hub.json'),
  dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
  log = logger(path.join(os.homedir(), '.msgbox', 'logs', 'antigravity-bridge.log')),
  hubCall = request, pollMs = 2000,
} = {}) {
  const states = new Map();
  const tracked = new Map();
  const cache = new Map();
  const inFlight = new Map();
  const journal = dataDir ? path.join(dataDir, 'delivery-journal.json') : null;
  let stopped = false;
  let config;
  const pendingEvents = new Map();
  const mutating = new Set(['create', 'send', 'rename', 'archive', 'pin']);
  if (journal && fs.existsSync(journal)) {
    try {
      const saved = JSON.parse(fs.readFileSync(journal, 'utf8'));
      for (const [key, value] of (Array.isArray(saved) ? saved : saved.requests)) cache.set(key, value);
      for (const [ref, state] of saved.states ?? []) {
        states.set(ref, state);
        tracked.set(ref, Date.now());
      }
      for (const [ref, event] of saved.pendingEvents ?? []) pendingEvents.set(ref, event);
    }
    catch { fail('journal-invalid'); }
  }
  function save() {
    if (!journal) return;
    fs.mkdirSync(dataDir, { recursive: true });
    const temporary = journal + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ requests: [...cache], states: [...states], pendingEvents: [...pendingEvents] }));
    fs.renameSync(temporary, journal);
  }
  function post(route, body, ms = 10000, method = 'POST') {
    return hubCall('http://127.0.0.1:' + config.port + route, body,
      { Authorization: 'Bearer ' + config.token }, ms, method);
  }
  async function refresh() {
    const recent = await client.list({ limit: 50 });
    for (const row of recent.sessions) tracked.set(row.session, Date.now());
    const watches = await post('/api/watches', undefined, 10000, 'GET');
    for (const watch of watches.watches ?? []) {
      const ref = typeof watch === 'string' ? watch : watch.session ?? watch.sessionRef;
      if (typeof ref === 'string' && ref.startsWith('antigravity:')) tracked.set(ref, Date.now());
    }
    for (const [ref, time] of tracked) {
      if (Date.now() - time > 30 * 60000) { tracked.delete(ref); states.delete(ref); continue; }
      let row;
      try { row = conversationView(await client.get(ref)); }
      catch (error) {
        if (error instanceof BridgeError && error.code === 'session-not-found') {
          tracked.delete(ref);
          states.delete(ref);
          continue;
        }
        throw error;
      }
      if (states.get(ref) === 'running' && row.status === 'idle') {
        const rawSummary = typeof row.summary === 'string'
          ? row.summary.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
          : '';
        const summary = rawSummary.length > 160 ? rawSummary.slice(0, 159) + '…' : rawSummary;
        pendingEvents.set(ref, {
          type: 'session.idle',
          session: ref,
          at: Date.now(),
          data: { kind: 'stop', background: 0, ...(summary ? { summary } : {}) },
        });
      }
      states.set(ref, row.status);
    }
    save();
    if (pendingEvents.size) {
      await post('/bridge/event', { bridgeId: BRIDGE_ID, events: [...pendingEvents.values()] });
      pendingEvents.clear();
      save();
    }
  }
  async function performTask(task) {
    const key = task.requestId ?? task.taskId;
    let body = cache.get(key);
    if (!body) {
      const mutation = mutating.has(task.action);
      const base = { bridgeId: BRIDGE_ID, taskId: task.taskId, requestId: task.requestId };
      if (mutation) {
        // A crash after the host accepts a write must never blindly replay it.
        body = { ...base, ok: false, error: { code: 'delivery-uncertain' } };
        cache.set(key, body);
        save();
      }
      try {
        const result = await client.action(task.action, task.input);
        if (result.session) {
          tracked.set(result.session, Date.now());
          if (task.action === 'send' || task.action === 'create') states.set(result.session, 'running');
        }
        body = { ...base, ok: true, result };
      } catch (error) {
        body = { ...base, ok: false, error: { code: error instanceof BridgeError ? error.code : 'internal' } };
      }
      cache.set(key, body);
      if (mutation) save();
      log(body.ok ? 'task-completed' : body.error.code);
    }
    await post('/bridge/result', body);
  }
  async function task(task) {
    const key = task.requestId ?? task.taskId;
    if (inFlight.has(key)) return inFlight.get(key);
    const pending = performTask(task);
    inFlight.set(key, pending);
    try { return await pending; } finally { inFlight.delete(key); }
  }
  async function run() {
    let delay = 1000;
    while (!stopped) {
      try {
        config = readConfig(configPath);
        // Refuse to advertise a working bridge when the language server is unavailable.
        await client.list({ limit: 1 });
        await post('/bridge/hello', {
          bridgeId: BRIDGE_ID, host: 'antigravity', version: '0.1.1', actions: ACTIONS, events: EVENTS,
        });
        delay = 1000;
        while (!stopped) {
          await refresh();
          const response = await post('/bridge/pull', { bridgeId: BRIDGE_ID, waitMs: pollMs }, pollMs + 5000);
          await Promise.all((response.tasks ?? []).map(task));
        }
      } catch (error) {
        log(error instanceof BridgeError ? error.code : 'internal');
        if (!stopped) await sleep(delay);
        delay = Math.min(30000, delay * 2);
      }
    }
  }
  return { run, stop: () => { stopped = true; }, task, refresh };
}
