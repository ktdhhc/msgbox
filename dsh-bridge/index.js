// dsh-msgbox 0.2.1 — DeepSeek Harness (dsh) 桌面端里的 msgbox 桥，对接 msgbox 0.4.0 hub。
//
// 形态同 zcode-bridge：插件和 dsh 宿主跑在同一个 Node 进程里，读
// %USERPROFILE%\.msgbox\hub.json 主动连本机 hub（hello / 长轮询 pull / result / event），
// 本身不监听端口。日志写 %USERPROFILE%\.msgbox\logs\dsh-bridge.log。
//
// 动作映射（全部走宿主的 ctx.sessionController，见 dsh packages/api/session-controller）：
//   list     → sessionController.list()
//   projects → workspaceRegistry.list()
//   models   → sessionController.modelCatalog()
//   read     → state() + events()（view: summary | messages | activity | interactions）
//   create   → sessionController.create({cwd|workspaceId}) + prompt()
//   send     → sessionController.prompt({mode: 'queue' | 'steer'})
//   wait     → sessionController.wait()
//   mode     → permissionPresets.setPreset()：build→workspace-write，guarded→auto，yolo→danger-full-access，
//              只声明本机 catalog 里真有的档位。注意 dsh 没有“每次变更前确认”这一档，build 在工作区内写不问。
//   rename   → sessionController.rename()
//   interrupt→ sessionController.cancel()
// 送进会话的 prompt 一律用 requestId = "msgbox-<hub requestId>"：宿主按它去重，
// 桥也靠这个前缀把 msgbox 送进去的消息和用户亲手输入分开（两者 source.kind 都是 'user'）。
//
// 事件：
//   agent/status running→idle        → session.idle，data {kind:'stop', background:n}
//   session/event approval/asked     → session.needs_attention，data {kind:'approval', interactionId, tool, reason}
//   session/event approval/decided   → 只记进 activity / interactions（hub 没有“已处理”事件；会话继续跑完会报 idle）
//   user-questions/request（旁路）   → session.needs_attention，data {kind:'question'}
//   session/event user/message        → user.input {inputOrigin:'desktop'}（用户亲手输入）/
//                                       peer.message {from}（dsh 自带 session_send_message）
// 子代理会话不报（它们属于父会话；父会话停下时算进 background）。
//
// 给模型的工具（msgbox_send / notify / ask / list / watch / ack / hosts）和共用纪律见 tools.js、discipline.md。
//
// 日志只含动作、受控错误码与耗时；不记 prompt、会话正文、令牌、宿主异常原文。

import path from 'node:path';
import {
  CODE_RE, ControlledError, controlled, readHubConfig, postJson, defaultConfigPath, fileLogger,
} from './hub.js';
import { createTools, mountTools } from './tools.js';

export const name = 'dsh-msgbox';
export const inject = ['sessionController'];

export const VERSION = '0.2.3';
const BRIDGE_ID = 'dsh-bridge';
const HOST = 'dsh';
const REQUEST_PREFIX = 'msgbox-';
// 0.3.x hub 只看 capabilities（粗粒度）；0.4.0 hub 看 actions / events（按动作）。两样都报。
const LEGACY_CAPABILITIES = Object.freeze(['sessions.read', 'sessions.write', 'sessions.create', 'models']);
const EVENTS_DECLARED = Object.freeze(['events.idle', 'events.attention', 'events.userInput', 'events.peer']);
const MODE_PRESET = Object.freeze({ build: 'workspace-write', guarded: 'auto', yolo: 'danger-full-access' });

const DEFAULT_TIMINGS = Object.freeze({
  pullWaitMs: 25_000,
  requestTimeoutMarginMs: 10_000,
  helloTimeoutMs: 10_000,
  heartbeatMs: 15_000,
  backoffInitialMs: 1_000,
  backoffMaxMs: 30_000,
  waitMaxMs: 60_000,
  maxInFlight: 4,
});

const SESSION_REF_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const RECENT_MAX = 200;
const PENDING_MAX = 50;
const CONVERSATION_SOURCES = new Set(['user', 'agent-message', 'webhook', 'retry']);


/** 宿主 RemoteError 的 code 形如 'session/not-found'；只保留受控形状，其余归 internal。 */
export function hostErrorCode(err) {
  if (err instanceof ControlledError) return err.code;
  const raw = typeof err?.code === 'string' ? err.code : '';
  const kebab = raw.replace(/[/_.]/g, '-').toLowerCase();
  return CODE_RE.test(kebab) ? kebab : 'internal';
}

function reqString(v) {
  if (typeof v !== 'string' || v.trim().length === 0) throw controlled('invalid-input');
  return v;
}
const optString = (v) => (typeof v === 'string' && v.length > 0 ? v : undefined);

export function toSessionId(ref) {
  const s = reqString(ref);
  return s.startsWith(`${HOST}:`) ? s.slice(HOST.length + 1) : s;
}
export const toRef = (id) => `${HOST}:${id}`;

/** 短文字：去控制字符，按码点截断；不是字符串返回 undefined。 */
function clip(v, max) {
  if (typeof v !== 'string') return undefined;
  const s = Array.from(v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim());
  if (s.length === 0) return undefined;
  return s.length > max ? `${s.slice(0, max - 1).join('')}…` : s.join('');
}

function titleOf(row) {
  const v = row?.projections?.values ?? row?.projections;
  const t = v?.title ?? v?.sessionTitle;
  return typeof t === 'string' && t.length > 0 ? t.slice(0, 200) : undefined;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (p && p.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('');
}

/** 把宿主事件压成调试用的形状：只留结构字段，不留正文。 */
export function eventShape(event) {
  const o = { seq: event?.seq, type: event?.type, time: event?.time };
  const src = event?.data?.source;
  if (src && typeof src === 'object') {
    o.source = { kind: src.kind };
    for (const k of ['form', 'senderSessionId', 'rpcId', 'principal']) {
      if (src[k] !== undefined) o.source[k] = typeof src[k] === 'string' ? src[k].slice(0, 80) : typeof src[k];
    }
  }
  if (event?.data && typeof event.data === 'object') o.keys = Object.keys(event.data).slice(0, 20);
  return o;
}

export { readHubConfig };

// ---- 桥 ---------------------------------------------------------------------

export function createBridge(ctx, options = {}) {
  const timings = { ...DEFAULT_TIMINGS, ...(options.timings ?? {}) };
  const configPath = options.configPath ?? defaultConfigPath();
  const log = options.logger
    ?? fileLogger(options.logFile, { mirror: ctx.logger && typeof ctx.logger.info === 'function' ? ctx.logger : undefined });
  const info = (m) => { try { log.info(`[dsh-msgbox] ${m}`); } catch { /* ignore */ } };
  const warn = (m) => { try { log.warn(`[dsh-msgbox] ${m}`); } catch { /* ignore */ } };

  const core = {
    started: false,
    stopped: false,
    connected: false,
    cfg: null,
    inFlight: 0,
    aborts: new Set(),
    sleepers: new Set(),
    status: new Map(), // sessionId → 'running' | 'idle'
    recent: [], // 最近观察到的宿主事件形状（调试用，不含正文）
    pending: new Map(), // sessionId → Map(interactionId → {kind, tool, reason, at})：还没处理的审批
    turnInfo: new Map(), // sessionId → { kind?, error?, summary? }：本轮停下原因与末句摘要
    helloSig: '', // 上次 hello 报的动作 / 事件；档位等变了就重新 hello
    loop: null,
    heartbeat: null,
  };

  const svc = (key) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
    } catch {
      return undefined;
    }
  };
  const controller = () => {
    const c = ctx.sessionController ?? svc('sessionController');
    if (!c) throw controlled('unavailable');
    return c;
  };

  const sleep = (ms) => new Promise((resolve) => {
    const t = setTimeout(() => { core.sleepers.delete(wake); resolve(); }, ms);
    const wake = () => { clearTimeout(t); core.sleepers.delete(wake); resolve(); };
    core.sleepers.add(wake);
  });

  const withTimeout = (promise, ms) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    return { signal: ac.signal, done: () => clearTimeout(timer), promise };
  };

  async function call(method, request, ms = 30_000) {
    const c = controller();
    if (typeof c[method] !== 'function') throw controlled('unsupported');
    const t = withTimeout(null, ms);
    try {
      return await c[method](request, t.signal);
    } catch (err) {
      throw controlled(hostErrorCode(err));
    } finally {
      t.done();
    }
  }

  function remember(entry) {
    core.recent.push({ at: Date.now(), ...entry });
    if (core.recent.length > RECENT_MAX) core.recent.splice(0, core.recent.length - RECENT_MAX);
  }

  // ---- 后台计数 -------------------------------------------------------------
  function isSubagent(agent) {
    try {
      const subagents = svc('subagents');
      if (subagents && typeof subagents.rootOf === 'function') return subagents.rootOf(agent) !== agent;
    } catch { /* 不是树成员或运行时不在：按普通会话 */ }
    return false;
  }

  /** 停下时仍在跑的后台工作：子代理占用的槽位 + 本会话名下未结束的后台任务。读不到返回 undefined。 */
  function backgroundOf(agent) {
    let n = 0;
    let known = false;
    try {
      const subagents = svc('subagents');
      if (subagents && typeof subagents.capacityOf === 'function') {
        const cap = subagents.capacityOf(agent);
        if (Number.isInteger(cap?.running)) { n += cap.running; known = true; }
      }
    } catch { /* ignore */ }
    try {
      const jobs = svc('jobs');
      if (jobs && typeof jobs.list === 'function') {
        const list = jobs.list(agent.id);
        if (Array.isArray(list)) {
          n += list.filter((j) => j?.owner === agent.id && (j.status === 'running' || j.status === 'stopping')).length;
          known = true;
        }
      }
    } catch { /* ignore */ }
    return known ? n : undefined;
  }

  /** 停下时仍在跑的后台任务名称（最多 5 条，受控截短），供订阅提醒说明。 */
  function backgroundTasksOf(agent) {
    const names = [];
    try {
      const subagents = svc('subagents');
      if (subagents && typeof subagents.capacityOf === 'function') {
        const cap = subagents.capacityOf(agent);
        if (Number.isInteger(cap?.running) && cap.running > 0) {
          names.push(`子代理×${cap.running}`);
        }
      }
    } catch { /* ignore */ }
    try {
      const jobs = svc('jobs');
      if (jobs && typeof jobs.list === 'function') {
        const list = jobs.list(agent.id);
        if (Array.isArray(list)) {
          for (const j of list) {
            if (j?.owner === agent.id && (j.status === 'running' || j.status === 'stopping')) {
              const label = clip(j.label ?? j.name ?? j.command ?? j.id, 60) ?? '后台任务';
              names.push(label);
              if (names.length >= 5) break;
            }
          }
        }
      }
    } catch { /* ignore */ }
    return names.slice(0, 5);
  }

  function noteTurn(sessionId, patch) {
    const prev = core.turnInfo.get(sessionId) ?? {};
    core.turnInfo.set(sessionId, { ...prev, ...patch });
  }

  function onAgentError(payload) {
    try {
      const agent = payload?.agent;
      const id = typeof agent?.id === 'string' ? agent.id : (typeof payload?.sessionId === 'string' ? payload.sessionId : null);
      if (!id || (agent && isSubagent(agent))) return;
      const raw = payload?.error?.code ?? payload?.error?.message ?? payload?.message ?? payload?.reason ?? 'agent-error';
      const err = clip(String(raw), 160) ?? 'agent-error';
      remember({ session: id, agentError: true });
      noteTurn(id, { kind: 'error', error: err });
    } catch {
      warn('agent-error-handling-failed');
    }
  }

  // ---- 事件 -----------------------------------------------------------------
  function report(type, sessionId, data) {
    remember({ reported: type, session: sessionId, data });
    if (!core.connected || !core.cfg) return;
    const ref = toRef(sessionId);
    if (!SESSION_REF_RE.test(ref)) return;
    const event = { type, session: ref, at: Date.now(), ...(data ? { data } : {}) };
    postJson(core.cfg, '/bridge/event', { bridgeId: BRIDGE_ID, events: [event] }, timings.helloTimeoutMs, core.aborts)
      .catch((err) => warn(`event-send-failed code=${err?.code ?? 'internal'}`));
  }

  function onStatus(payload) {
    try {
      const agent = payload?.agent;
      const id = agent?.id;
      if (typeof id !== 'string') return;
      const prev = core.status.get(id);
      const next = payload.status;
      core.status.set(id, next);
      remember({ status: next, session: id, subagent: isSubagent(agent) });
      if (next === 'running') core.turnInfo.delete(id); // 新一轮开始，清上一轮缓存
      if (next === 'idle') core.pending.delete(id); // 一轮结束时不会还有挂着的审批
      if (prev === 'running' && next === 'idle' && !isSubagent(agent)) {
        const background = backgroundOf(agent);
        const backgroundTasks = background > 0 ? backgroundTasksOf(agent) : [];
        const ti = core.turnInfo.get(id);
        core.turnInfo.delete(id);
        const kind = ti?.kind ?? 'stop';
        const data = {
          kind,
          ...(background !== undefined ? { background } : {}),
          ...(backgroundTasks.length ? { backgroundTasks } : {}),
          ...(ti?.error ? { error: ti.error } : {}),
          ...(ti?.summary ? { summary: ti.summary } : {}),
        };
        report('session.idle', id, data);
      }
    } catch {
      warn('status-handling-failed');
    }
  }

  function onSessionEvent(session, event) {
    try {
      const id = session?.id;
      if (typeof id !== 'string' || !event || typeof event.type !== 'string') return;
      if (event.type === 'user/message' || event.type.startsWith('approval/') || event.type === 'turn/end') {
        remember({ session: id, event: eventShape(event) });
      }
      if (event.type === 'assistant/message') {
        const text = clip(textOf(event.data?.content ?? event.data?.message?.content), 160);
        if (text) noteTurn(id, { summary: text });
        return;
      }
      if (event.type === 'turn/end') {
        const reason = String(event.data?.reason ?? '').toLowerCase();
        if (reason === 'error' || reason === 'failed') {
          const errRaw = event.data?.error?.message ?? event.data?.error?.code ?? event.data?.error ?? event.data?.code ?? reason;
          noteTurn(id, { kind: 'error', error: clip(String(errRaw), 160) ?? 'turn-error' });
        } else if (reason === 'cancelled' || reason === 'canceled' || reason === 'interrupted' || reason === 'aborted') {
          noteTurn(id, { kind: 'interrupted' });
        }
        return;
      }
      if (event.type === 'approval/asked') {
        const d = event.data ?? {};
        const interactionId = typeof d.id === 'string' ? d.id.slice(0, 200) : undefined;
        const entry = { kind: 'approval', tool: clip(d.toolName, 80), reason: clip(d.reason, 200), at: Date.now() };
        if (interactionId) {
          const m = core.pending.get(id) ?? new Map();
          m.set(interactionId, entry);
          if (m.size > PENDING_MAX) m.delete(m.keys().next().value);
          core.pending.set(id, m);
        }
        report('session.needs_attention', id, {
          kind: 'approval',
          ...(interactionId ? { interactionId } : {}),
          ...(entry.tool ? { tool: entry.tool } : {}),
          ...(entry.reason ? { reason: entry.reason } : {}),
        });
        return;
      }
      if (event.type === 'approval/decided') {
        const iid = typeof event.data?.id === 'string' ? event.data.id.slice(0, 200) : undefined;
        const m = core.pending.get(id);
        if (iid && m) {
          m.delete(iid);
          if (m.size === 0) core.pending.delete(id);
        }
        return;
      }
      if (event.type !== 'user/message') return;
      const src = event.data?.source;
      if (!src || typeof src !== 'object') return;
      if (src.kind === 'user') {
        const rpc = typeof src.rpcId === 'string' ? src.rpcId : '';
        if (rpc.startsWith(REQUEST_PREFIX)) return; // msgbox 自己送进去的
        if (src.principal !== undefined) return; // 非本机所有者（远程访问者）
        report('user.input', id, { inputOrigin: 'desktop' });
      } else if (src.kind === 'agent-message' && typeof src.senderSessionId === 'string') {
        report('peer.message', id, { from: toRef(src.senderSessionId) });
      }
    } catch {
      warn('session-event-handling-failed');
    }
  }

  function onQuestion(request, next) {
    try {
      const id = request?.agent?.id;
      if (typeof id === 'string' && !isSubagent(request.agent)) {
        remember({ session: id, question: true });
        const q0 = Array.isArray(request?.questions) ? request.questions[0] : null;
        const detail = clip(request?.question ?? request?.prompt ?? request?.title ?? q0?.question ?? q0?.prompt, 160);
        const rawOpts = Array.isArray(request?.options) ? request.options : (Array.isArray(q0?.options) ? q0.options : []);
        const options = rawOpts.map((o) => clip(typeof o === 'string' ? o : (o?.label ?? o?.title), 40)).filter(Boolean).slice(0, 5);
        report('session.needs_attention', id, {
          kind: 'question',
          ...(detail ? { detail } : {}),
          ...(options.length ? { options } : {}),
        });
      }
    } catch { /* ignore */ }
    return next();
  }

  // ---- 动作 -----------------------------------------------------------------
  const promptContent = (text) => [{ type: 'text', text }];

  async function runList(input) {
    const res = await call('list', {});
    let items = Array.isArray(res?.items) ? res.items : [];
    items = items.filter((s) => s && s.origin !== 'subagent');
    const q = optString(input.query);
    if (q) {
      items = items.filter((s) => {
        const title = titleOf(s);
        return String(s.sessionId).includes(q) || (typeof title === 'string' && title.includes(q))
          || (typeof s.cwd === 'string' && s.cwd.includes(q));
      });
    }
    items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const limit = Number.isInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 200) : 50;
    return {
      sessions: items.slice(0, limit).map((s) => ({
        session: toRef(s.sessionId),
        title: titleOf(s),
        status: s.running === true ? 'running' : 'idle',
        running: s.running === true,
        blank: s.blank === true,
        loaded: s.agentAvailable === true,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
      })),
    };
  }

  async function runProjects(input) {
    const reg = svc('workspaceRegistry');
    if (!reg || typeof reg.list !== 'function') throw controlled('unsupported');
    let list = reg.list().map((w) => ({ id: w.id, title: w.title, path: w.path }));
    const q = optString(input.query);
    if (q) list = list.filter((w) => w.title?.includes(q) || w.path?.includes(q) || w.id === q);
    return { projects: list };
  }

  async function runModels() {
    const catalog = await call('modelCatalog', undefined);
    return { models: catalog };
  }

  function pendingOf(sessionId) {
    const m = core.pending.get(sessionId);
    return m ? [...m.entries()].map(([interactionId, e]) => ({ interactionId, ...e })) : [];
  }

  async function readMessages(sessionId, limit) {
    const page = await call('events', { address: { kind: 'session', sessionId }, maxMessages: limit });
    const records = Array.isArray(page?.records) ? page.records : [];
    const messages = records
      .map((r) => r?.event ?? r)
      .filter((e) => e?.type === 'user/message' || e?.type === 'assistant/message')
      .map((e) => ({
        seq: e.seq,
        role: e.type === 'user/message' ? 'user' : 'assistant',
        source: e.data?.source?.kind,
        text: textOf(e.data?.content ?? e.data?.message?.content).slice(0, 4000),
      }))
      // 宿主注入的上下文（runtime-context / skill-catalog / time-context …）和只有工具调用的空回复不算对话。
      .filter((m) => (m.role === 'assistant' ? m.text.trim().length > 0 : CONVERSATION_SOURCES.has(m.source)));
    return { messages, hasMore: page?.hasMore === true };
  }

  /**
   * read 的视图（与 hub 0.4.0 校验的一致）：
   *   summary（缺省）  摘要：标题、状态（running / needs_attention / idle）、排队数、待处理
   *   messages         最近的对话（去掉宿主注入的上下文）
   *   activity         后台数、待处理审批、最近观察到的宿主事件形状（只结构字段，调试用）
   *   interactions     还没处理的审批（工具名、理由摘要）
   */
  async function runRead(input) {
    const sessionId = toSessionId(input.session);
    const view = input.view ?? 'summary';
    const limit = Number.isInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 200) : 20;
    if (view === 'interactions') {
      return { session: toRef(sessionId), view, interactions: pendingOf(sessionId) };
    }
    if (view === 'activity' || view === 'shapes') {
      let agent;
      try {
        const r = await controller().resolveAgent?.(sessionId);
        agent = r && !('error' in r) ? r.agent : undefined;
      } catch { /* 没加载的会话：没有后台 */ }
      const pending = pendingOf(sessionId);
      return {
        session: toRef(sessionId),
        view: 'activity',
        running: core.status.get(sessionId) === 'running',
        background: agent ? backgroundOf(agent) ?? null : 0,
        pendingInteractions: pending.length,
        interactions: pending,
        recent: core.recent.filter((r) => r.session === sessionId).slice(-Math.min(limit, 50)),
      };
    }
    if (view === 'messages') {
      return { session: toRef(sessionId), view, ...(await readMessages(sessionId, limit)) };
    }
    if (view !== 'summary' && view !== 'state') throw controlled('invalid-input');
    const state = await call('state', { sessionId });
    let row;
    try {
      const res = await call('list', {}, 10_000);
      row = (Array.isArray(res?.items) ? res.items : []).find((s) => s?.sessionId === sessionId);
    } catch { /* 列表读不到就不带标题 */ }
    const pendingInput = Array.isArray(state?.pendingInput) ? state.pendingInput : [];
    const status = pendingInput.length > 0 || pendingOf(sessionId).length > 0
      ? 'needs_attention'
      : state?.running === true ? 'running' : 'idle';
    return {
      session: toRef(sessionId),
      view: 'summary',
      summary: {
        title: row ? titleOf(row) ?? null : null,
        status,
        updatedAt: row?.updatedAt ?? null,
        cwd: row?.cwd ?? null,
        queued: Array.isArray(state?.queue) ? state.queue.length : null,
        pendingInput,
      },
      // 0.1.0 的字段，旧调用方还在读。
      state: {
        running: state?.running === true,
        active: state?.active === true,
        cursor: state?.cursor,
        queued: Array.isArray(state?.queue) ? state.queue.length : null,
        pendingInput,
      },
    };
  }

  async function resolveCwd(project) {
    if (project === undefined || project === null) return {};
    const reg = svc('workspaceRegistry');
    const key = typeof project === 'string' ? project : project?.id;
    if (typeof key !== 'string') throw controlled('invalid-input');
    const ws = reg?.list?.().find((w) => w.id === key || w.title === key || w.path === key);
    if (ws) return { workspaceId: ws.id };
    if (path.isAbsolute(key)) return { cwd: key };
    throw controlled('project-not-found');
  }

  async function runCreate(task, input) {
    const prompt = reqString(input.prompt);
    const placement = await resolveCwd(input.project);
    if (!placement.workspaceId && !placement.cwd) {
      const reg = svc('workspaceRegistry');
      const first = reg?.list?.()[0];
      if (first) placement.workspaceId = first.id;
    }
    const created = await call('create', placement);
    const sessionId = created?.sessionId;
    if (typeof sessionId !== 'string') return { creation: 'rejected', reason: 'no-session' };
    const result = { creation: 'created', session: toRef(sessionId), sessionId: toRef(sessionId) };
    try {
      if (input.mode !== undefined) await setMode(sessionId, input.mode);
      if (optString(input.model) || optString(input.effort)) {
        await selectModel(sessionId, optString(input.model), optString(input.effort));
      }
      await call('prompt', {
        requestId: `${REQUEST_PREFIX}${reqString(task.requestId)}`,
        sessionId,
        mode: 'queue',
        content: promptContent(prompt),
      });
      return { ...result, status: 'accepted' };
    } catch (err) {
      return { ...result, status: 'rejected', reason: err?.code ?? 'internal' };
    }
  }

  /** 解析会话当前模型（仅在只传 effort 未传 model 时用来补齐 provider/model）。 */
  async function currentModelOf(sessionId) {
    try {
      const c = controller();
      if (typeof c.resolveAgent === 'function') {
        const r = await c.resolveAgent(sessionId);
        const cur = r && !('error' in r) ? r.agent?.model?.current?.() : null;
        if (cur && typeof cur.provider === 'string' && typeof cur.model === 'string') {
          return { provider: cur.provider, model: cur.model };
        }
      }
    } catch { /* 回退到默认模型 */ }
    try {
      const catalog = await call('modelCatalog', undefined);
      const def = catalog?.default;
      if (def && typeof def.provider === 'string' && typeof def.model === 'string') {
        return { provider: def.provider, model: def.model };
      }
    } catch { /* 无可用默认模型 */ }
    return null;
  }

  async function selectModel(sessionId, model, effort) {
    let sel;
    if (model) {
      // 约定 id 形如 "<provider>/<model>"；没有斜杠就只给 model。
      const i = model.indexOf('/');
      sel = i > 0 ? { provider: model.slice(0, i), model: model.slice(i + 1) } : { model };
    } else {
      sel = await currentModelOf(sessionId);
      if (!sel) throw controlled('model-required');
    }
    await call('selectModel', { sessionId, ...sel, ...(effort ? { reasoningEffort: effort } : {}) });
  }

  async function runSend(task, input) {
    const sessionId = toSessionId(input.session);
    const prompt = reqString(input.prompt);
    if (optString(input.model) || optString(input.effort)) {
      try {
        await selectModel(sessionId, optString(input.model), optString(input.effort));
      } catch (err) {
        return { status: 'rejected', reason: 'model-invalid', detail: err?.code };
      }
    }
    let running = false;
    try {
      running = (await call('state', { sessionId }, 5_000))?.running === true;
    } catch { /* 读不到状态就按排队算 */ }
    const mode = input.delivery === 'steer' ? 'steer' : 'queue';
    try {
      await call('prompt', {
        requestId: `${REQUEST_PREFIX}${reqString(task.requestId)}`,
        sessionId,
        mode,
        content: promptContent(prompt),
      });
    } catch (err) {
      return { status: 'rejected', reason: err?.code ?? 'internal', session: toRef(sessionId) };
    }
    return { status: running ? 'queued' : 'start_now', delivery: mode, session: toRef(sessionId) };
  }

  /** 本机真有的档位：permissionPresets.catalog() 里出现的预设对应的 msgbox 档位。读不到 catalog 就按三档都在。 */
  function availableModes() {
    const presets = svc('permissionPresets');
    if (!presets || typeof presets.setPreset !== 'function') return [];
    let values = null;
    try {
      const cat = typeof presets.catalog === 'function' ? presets.catalog() : null;
      if (Array.isArray(cat?.options)) values = new Set(cat.options.map((o) => o?.value));
    } catch { /* 按三档都在 */ }
    return Object.keys(MODE_PRESET).filter((m) => !values || values.has(MODE_PRESET[m]));
  }

  async function setMode(sessionId, mode) {
    const preset = MODE_PRESET[mode];
    if (!preset) throw controlled('invalid-input');
    const presets = svc('permissionPresets');
    if (!presets || typeof presets.setPreset !== 'function') throw controlled('unsupported');
    if (!availableModes().includes(mode)) throw controlled('mode-unavailable');
    // setPreset 只接受已加载的会话：先读一次状态把它拉起来不行（state 不激活），用 resolveAgent。
    const c = controller();
    if (typeof c.resolveAgent === 'function') {
      const r = await c.resolveAgent(sessionId);
      if (r && 'error' in r) throw controlled(hostErrorCode(r.error));
    }
    try {
      return presets.setPreset({ sessionId, preset });
    } catch (err) {
      const code = hostErrorCode(err);
      throw controlled(code === 'gateway-bad-request' && mode === 'guarded' ? 'mode-unavailable' : code);
    }
  }

  async function runMode(input) {
    const sessionId = toSessionId(input.session);
    const sel = await setMode(sessionId, input.mode);
    return { status: 'applied', session: toRef(sessionId), mode: input.mode, preset: sel?.currentValue ?? sel?.preset ?? MODE_PRESET[input.mode] };
  }

  async function runRename(input) {
    const sessionId = toSessionId(input.session);
    const res = await call('rename', { sessionId, title: reqString(input.title).trim() });
    return { status: 'applied', session: toRef(sessionId), title: res?.title };
  }

  async function runInterrupt(input) {
    const sessionId = toSessionId(input.session);
    await call('cancel', { sessionId });
    return { status: 'accepted', session: toRef(sessionId) };
  }

  async function runWait(input) {
    const raw = input.operations?.[0]?.session ?? input.operations?.[0]?.sessionId ?? input.session;
    const sessionId = toSessionId(raw);
    const timeoutMs = Number.isFinite(Number(input.timeoutMs))
      ? Math.max(0, Math.min(Math.trunc(Number(input.timeoutMs)), timings.waitMaxMs))
      : 30_000;
    const res = await call('wait', { sessionId, timeoutMs, maxMessages: 5 }, timeoutMs + 5_000);
    return {
      session: toRef(sessionId),
      reason: res?.reason,
      running: res?.state?.running === true,
      pendingInput: res?.state?.pendingInput ?? [],
    };
  }

  async function runAction(task) {
    const input = task?.input && typeof task.input === 'object' ? task.input : {};
    switch (task?.action) {
      case 'list': return runList(input);
      case 'projects': return runProjects(input);
      case 'models': return runModels();
      case 'read': return runRead(input);
      case 'create': return runCreate(task, input);
      case 'send': return runSend(task, input);
      case 'mode': return runMode(input);
      case 'rename': return runRename(input);
      case 'interrupt': return runInterrupt(input);
      case 'wait': return runWait(input);
      default: throw controlled('unknown-action');
    }
  }

  async function executeTask(cfg, task) {
    const started = Date.now();
    let body;
    try {
      const result = await runAction(task);
      body = { bridgeId: BRIDGE_ID, taskId: task.taskId, requestId: task.requestId, ok: true, result };
      info(`${task.action} ok in ${Date.now() - started}ms`);
    } catch (err) {
      const code = err instanceof ControlledError ? err.code : 'internal';
      body = { bridgeId: BRIDGE_ID, taskId: task.taskId, requestId: task.requestId, ok: false, error: { code } };
      info(`${task.action} failed code=${code}`);
    }
    try {
      await postJson(cfg, '/bridge/result', body, timings.helloTimeoutMs, core.aborts);
    } catch (err) {
      warn(`result-report-failed code=${err?.code ?? 'internal'}`);
    }
  }

  async function executeTasks(cfg, tasks) {
    const queue = [...tasks];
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
    await Promise.all(Array.from({ length: Math.min(timings.maxInFlight, queue.length) }, worker));
  }

  // ---- 连接循环 -------------------------------------------------------------
  // 动作 → 宿主上要有的方法（sessionController 上的，或服务）。握手只报真能做的。
  const ACTION_NEEDS = Object.freeze({
    list: ['list'], read: ['state', 'events'], send: ['prompt'], create: ['create', 'prompt'],
    models: ['modelCatalog'], rename: ['rename'], interrupt: ['cancel'], wait: ['wait'],
  });

  function declaredActions() {
    let c;
    try { c = controller(); } catch { return []; }
    const out = Object.entries(ACTION_NEEDS)
      .filter(([, need]) => need.every((m) => typeof c[m] === 'function'))
      .map(([a]) => a);
    // 0.2.1：send 能插进正在跑的那一轮（prompt 的 mode: 'steer'）。hub 只对声明了 steer 的宿主收 delivery=steer。
    if (out.includes('send')) out.push('steer');
    // 0.2.2：create / send 支持 --effort（传给 selectModel.reasoningEffort）。
    if (typeof c.selectModel === 'function') out.push('effort');
    if (typeof svc('workspaceRegistry')?.list === 'function') out.push('projects');
    if (availableModes().length > 0) out.push('mode');
    return out;
  }

  function declaration() {
    return { actions: declaredActions(), events: [...EVENTS_DECLARED], modes: availableModes() };
  }

  const hello = (cfg) => {
    const d = declaration();
    core.helloSig = JSON.stringify(d);
    return postJson(cfg, '/bridge/hello', {
      host: HOST,
      bridgeId: BRIDGE_ID,
      version: VERSION,
      capabilities: [...LEGACY_CAPABILITIES, ...(d.actions.includes('mode') ? ['mode'] : [])],
      actions: d.actions,
      events: d.events,
      modes: d.modes, // hub 0.4.0 不认这个字段，只是给 msgbox hosts 以后用
      hostPid: process.pid,
    }, timings.helloTimeoutMs, core.aborts);
  };

  async function runLoop() {
    let backoff = timings.backoffInitialMs;
    while (!core.stopped) {
      try {
        const cfg = readHubConfig(configPath);
        await hello(cfg);
        core.cfg = cfg;
        core.connected = true;
        info('hub-hello');
        backoff = timings.backoffInitialMs;
        while (!core.stopped) {
          const res = await postJson(cfg, '/bridge/pull', { bridgeId: BRIDGE_ID, waitMs: timings.pullWaitMs },
            timings.pullWaitMs + timings.requestTimeoutMarginMs, core.aborts);
          if (core.stopped) break;
          const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
          if (tasks.length > 0) void executeTasks(cfg, tasks);
          // 档位或服务变了（比如装了 Auto 评审插件），重新 hello 让 hub 拿到新的动作表。
          if (JSON.stringify(declaration()) !== core.helloSig) {
            await hello(cfg);
            info('hub-hello declaration-changed');
          }
        }
      } catch (err) {
        if (!core.stopped) warn(`hub-disconnected code=${err?.code ?? 'internal'}`);
      } finally {
        core.connected = false;
        core.cfg = null;
      }
      if (core.stopped) break;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, timings.backoffMaxMs);
    }
  }

  function start() {
    if (core.started) return;
    core.started = true;
    core.heartbeat = setInterval(() => {
      if (!core.connected || !core.cfg || core.inFlight <= 0) return;
      hello(core.cfg).catch(() => { /* 下一轮 pull 会发现 */ });
    }, timings.heartbeatMs);
    core.heartbeat.unref?.();
    core.loop = runLoop();
    info(`started ${VERSION}`);
  }

  async function stop() {
    if (!core.started || core.stopped) return;
    core.stopped = true;
    clearInterval(core.heartbeat);
    for (const ac of core.aborts) ac.abort();
    for (const wake of [...core.sleepers]) wake();
    await Promise.race([core.loop?.catch(() => {}), sleep(2_000)]);
    for (const wake of [...core.sleepers]) wake();
    info('stopped');
  }

  /** 工具调用方的地址：子代理算到它所属的主会话上。 */
  function sessionOf(agent) {
    if (!agent || typeof agent.id !== 'string') return undefined;
    let root = agent;
    try {
      const subagents = svc('subagents');
      if (subagents && typeof subagents.rootOf === 'function') root = subagents.rootOf(agent) ?? agent;
    } catch { /* 不是树成员：就是它自己 */ }
    const ref = toRef(typeof root?.id === 'string' ? root.id : agent.id);
    return SESSION_REF_RE.test(ref) ? ref : undefined;
  }

  return {
    start, stop, onStatus, onSessionEvent, onQuestion, onAgentError, runAction, sessionOf, declaration, info, warn, log,
    state: () => ({ started: core.started, stopped: core.stopped, connected: core.connected, inFlight: core.inFlight }),
  };
}

// ---- Cordis 入口 --------------------------------------------------------------

export function apply(ctx) {
  const bridge = createBridge(ctx);
  ctx.on('agent/status', (payload) => bridge.onStatus(payload));
  ctx.on('session/event', (session, event) => bridge.onSessionEvent(session, event));
  try {
    ctx.on('agent/error', (payload) => bridge.onAgentError(payload));
  } catch { /* 宿主未开放 agent/error 时跳过 */ }
  try {
    ctx.on('user-questions/request', (request, next) => bridge.onQuestion(request, next));
  } catch { /* 没有提问服务的组合 */ }
  ctx.effect(() => {
    bridge.start();
    return () => bridge.stop();
  }, 'dsh-msgbox: hub loop');
  // 给模型的工具和纪律放在子插件里：tools / systemPrompt 不在时只是没有工具，桥照样跑。
  try {
    const tools = createTools({ sessionOf: (agent) => bridge.sessionOf(agent) });
    ctx.plugin({
      name: 'dsh-msgbox-tools',
      inject: ['tools', 'systemPrompt'],
      apply(inner) {
        mountTools(inner, { tools, log: { info: bridge.info, warn: bridge.warn } });
        bridge.info(`tools mounted ${tools.defs.length}`);
      },
    });
  } catch {
    bridge.warn('tools-mount-failed');
  }
}
