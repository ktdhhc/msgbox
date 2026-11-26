// fake-ctx.mjs — 假 ZCode 扩展 ctx 桩（票据 03 测试隔离约定）：
//  - 记录 sessions.* 调用入参（深拷贝），默认行为为形状正确的真实回执；
//  - 可按方法注入回执或异常（支持门控 Promise 观察长等待）；
//  - onDidChangeList 返回可释放订阅，测试可手动发 snapshot/delta/订阅错误；
//  - log 全量留存在内存中，供日志哨兵断言（不落盘）。
// 桩内不触碰真实 %USERPROFILE%\.msgbox，也不监听任何端口。

const SESSION_METHODS = [
  'listProjects',
  'listSessions',
  'readSession',
  'waitSessions',
  'createSession',
  'sendToSession',
  'setPermissionMode',
  'readRows',
  'renameSession',
  // 0.4.0（ZCode 4.0 插件接口）
  'interruptSession',
  'openSession',
  'resolveInteraction',
  'setSessionArchived',
  'setSessionPinned',
];

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const WORKSPACE = 'C:\\msgbox-selftest';

function appRef(sessionId) {
  return { kind: 'app', sessionId, workspacePath: WORKSPACE };
}

function operationRef(sessionId, commandId) {
  return { session: appRef(sessionId), sessionId, commandId };
}

/** 与上游回执形状一致的默认行为（票据 03 设计决定 4：真实回执形状）。 */
const DEFAULT_BEHAVIORS = {
  listProjects: () => ({
    projects: [],
    searchScope: { scopes: [], unavailableSources: [] },
  }),
  listSessions: () => ({
    sessions: [],
    searchScope: { scopes: [], unavailableSources: [] },
  }),
  readSession: (input) => {
    const id = typeof input.sessionId === 'string' ? input.sessionId : 'sess_unknown';
    if (input.view === 'messages') {
      return { view: 'messages', session: appRef(id), messages: [] };
    }
    return {
      view: 'summary',
      summary: {
        session: appRef(id),
        title: 'SELFTEST session',
        status: 'idle',
        updatedAt: new Date().toISOString(),
      },
    };
  },
  waitSessions: () => ({ status: 'completed', operations: [] }),
  createSession: (input) => ({
    requestId: input.requestId,
    creation: 'created',
    firstInput: 'accepted',
    delivery: 'start_now',
    session: appRef('sess_created_1'),
    operation: operationRef('sess_created_1', 'cmd_create_1'),
  }),
  sendToSession: (input) => ({
    requestId: input.requestId,
    session: appRef(input.sessionId),
    operation: operationRef(input.sessionId, 'cmd_send_1'),
    admission: 'accepted',
    delivery: 'start_now',
  }),
  setPermissionMode: (input) => ({ status: input.mode === 'build' ? 'unchanged' : 'accepted' }),
  renameSession: (input) => ({ status: 'applied', requestId: input.requestId }),
  interruptSession: (input) => ({ status: 'applied', requestId: input.requestId }),
  openSession: () => ({ status: 'opened' }),
  resolveInteraction: () => ({ status: 'accepted' }),
  setSessionArchived: (input) => ({ status: 'applied', requestId: input.requestId }),
  setSessionPinned: (input) => ({ status: 'applied', requestId: input.requestId }),
  readRows: () => ({ logEpoch: 'e1', revision: 1, rows: [], hasMore: false }),
};

const DEFAULT_MODELS = [
  { id: 'openai/gpt-4', providerId: 'openai', modelId: 'gpt-4', label: 'gpt-4', providerName: 'OpenAI' },
  { id: 'vendor/glm-4.5-air', providerId: 'vendor', modelId: 'glm-4.5/air', label: 'glm-4.5/air', providerName: 'Vendor LLC' },
];

export function createFakeCtx(options = {}) {
  const logs = []; // { level, msg }
  const calls = []; // { method, input, at }
  const behaviors = new Map();
  let listListener = null;
  let listOnError = null;
  let listSub = null; // 当前这一次列表订阅 { disposed }
  let listSubscribeCount = 0;

  const sessions = {};
  const omit = new Set(options.omit ?? []); // 模拟旧版宿主：没有这些方法
  for (const method of SESSION_METHODS) {
    if (omit.has(method)) continue;
    sessions[method] = async (input) => {
      const entry = { method, input: clone(input), at: Date.now() };
      calls.push(entry);
      const behavior =
        behaviors.get(method) ?? options.defaultBehaviors?.[method] ?? DEFAULT_BEHAVIORS[method];
      return behavior(clone(input));
    };
  }

  sessions.onDidChangeList = (listener, onError) => {
    listSubscribeCount += 1;
    if (options.listSubscribeThrows?.(listSubscribeCount)) {
      throw Object.assign(new Error('host free text'), { code: options.listSubscribeThrows(listSubscribeCount) });
    }
    const sub = { disposed: false };
    listSub = sub;
    listListener = listener;
    listOnError = onError ?? null;
    return {
      get disposed() {
        return sub.disposed;
      },
      dispose() {
        sub.disposed = true;
      },
    };
  };

  // 0.4.0：onDidChangeInteractions({sessionId}, listener, onError)：每个会话一个订阅；测试经
  // emitInteractions / emitInteractionsError 发事件。interactionsBehavior(sessionId) 返回 'error:<code>'
  // 时订阅后立即报错（模拟不在插件项目里的会话）。
  const interactionSubs = new Map(); // sessionId → { listener, onError, disposed }
  if (!omit.has('onDidChangeInteractions')) {
    sessions.onDidChangeInteractions = (input, listener, onError) => {
      calls.push({ method: 'onDidChangeInteractions', input: clone(input), at: Date.now() });
      const entry = { listener, onError: onError ?? null, disposed: false };
      interactionSubs.set(input.sessionId, entry);
      const b = options.interactionsBehavior?.(input.sessionId);
      if (typeof b === 'string' && b.startsWith('error:')) {
        queueMicrotask(() => entry.onError?.({ code: b.slice(6), message: 'host free text' }));
      } else if (b && typeof b === 'object') {
        queueMicrotask(() => { if (!entry.disposed) entry.listener(clone(b)); });
      }
      return {
        get disposed() {
          return entry.disposed;
        },
        dispose() {
          entry.disposed = true;
        },
      };
    };
  }

  const notifications = omit.has('notifications.show') ? {} : {
    show: async (input) => {
      calls.push({ method: 'notifications.show', input: clone(input), at: Date.now() });
      const behavior = behaviors.get('notifications.show');
      return behavior ? behavior(clone(input)) : { shown: true };
    },
  };
  const workbench = {
    visibleSessions: async () => clone(options.visibleSessions ?? []),
  };

  // 票03：ctx.models.list() 无入参，返回数组；按 test 需要可注入回执/异常。
  const models = {
    list: async (input) => {
      calls.push({ method: 'models.list', input: clone(input), at: Date.now() });
      const behavior = behaviors.get('models.list') ?? options.defaultBehaviors?.['models.list'];
      if (behavior) return behavior(clone(input));
      return clone(DEFAULT_MODELS);
    },
  };

  const push = (level) => (...args) => {
    logs.push({ level, msg: args.map(String).join(' ') });
  };

  return {
    extension: {
      id: 'msgbox-bridge',
      version: '0.4.0',
      path: options.path ?? '<fake-path>',
      dataPath: options.dataPath ?? '<fake-dataPath>',
    },
    log: { info: push('info'), warn: push('warn'), error: push('error') },
    sessions,
    models,
    notifications,
    workbench,
    calls,
    logs,

    /** 覆盖某方法的回执/异常：fn(input) 返回值即回执，throw 即异常。 */
    setBehavior(method, fn) {
      behaviors.set(method, fn);
    },

    emitListEvent(ev) {
      if (!listListener || !listSub || listSub.disposed) throw new Error('list subscription is not active');
      listListener(ev);
    },
    emitListError(err) {
      if (!listOnError) throw new Error('no onError handler registered');
      listOnError(err);
    },
    get subscriptionDisposed() {
      return listSub ? listSub.disposed : false;
    },
    get listSubscribeCount() {
      return listSubscribeCount;
    },

    /** 交互订阅：发一份 {sessionId, logEpoch, revision, mode, interactions}。 */
    emitInteractions(sessionId, ev) {
      const entry = interactionSubs.get(sessionId);
      if (!entry || entry.disposed) throw new Error(`no active interactions subscription for ${sessionId}`);
      entry.listener(clone({ sessionId, logEpoch: 'e1', revision: 1, mode: 'build', interactions: [], ...ev }));
    },
    emitInteractionsError(sessionId, err) {
      interactionSubs.get(sessionId)?.onError?.(err);
    },
    interactionSubscription(sessionId) {
      const e = interactionSubs.get(sessionId);
      return e ? { disposed: e.disposed } : null;
    },
  };
}
