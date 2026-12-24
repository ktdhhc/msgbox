// webhook.js — 事件叫醒 webhook 接入方：配置读取、唤醒门槛、防抖、发送与持久化重试。
//
// 安全约束（票02 02.6/02.7 与共同约束）：
//  - 配置仅运行时读取：Windows 逐项以 HKCU\Environment（reg query）为准，
//    缺失回退进程环境；非 Windows 只读进程环境。注入值（测试）逐项最优先。
//    URL/key 绝不打印、绝不写日志、绝不入发送队列（队列只存 POST 正文）。
//  - 配置缓存寿命 ≤60 秒；任一次发送非 2xx 或网络错误立即作废缓存，
//    下一次发送（含重试/同批后条）重新读取，使换地址/换密钥能生效。
//  - 日志只有动作、受控事件类型、次数、HTTP 状态码；异常原文一律不落日志。
//  - 未配置时只记受控日志，不报错、不发 POST，事件照常入库。
//
// 行为（2026-11-18 用户裁定：叫醒只按用户要求来）：
//  - agent.ask / agent.notify：agent 主动调用，一律叫醒。
//  - session.idle / session.needs_attention：只在会话有订阅（msgbox watch，
//    或 create/send --notify-on）且订阅了 done / attention 时叫醒；派活本身不再叫醒。
//  - 多方订阅（2026-11-23）：一个会话可被多方订阅，逐个订阅者各自判断。订阅者是调度员走
//    webhook；是某个会话（产品经理/施工方）由 hub 把提醒作为一条消息送进那个会话（deliverToSession）。
//  - 去重：本轮已有 agent.ask/notify 送到过这个订阅者时，同会话的「做完」不再提醒它。
//  - 暂停（2026-11-19）：idle 的 data.background>0 表示主 agent 停下等后台任务回流，
//    不叫醒、不消耗 once；去重的「上一轮」边界只算真停下的 idle。暂停超过
//    pausedFallbackMs 仍没有新状态事件时由 pump() 兜底叫醒一次。
//  - bridge.* 不叫醒。
//  - 防抖键 = 会话引用 + 事件类型，窗口默认 60 秒；合并发送不删事件历史。
//  - 发送失败入 SQLite 队列，指数退避重试同一队列项，重复事件不生平行项；
//    24 小时自首次入队算起，到期放弃并记受控日志；重启后由 pump() 补发。

import { execFileSync } from 'node:child_process';
import {
  DEFAULTS,
  EVENTS,
  WAKE_SUMMARY,
  ATTENTION_SUMMARY,
  PAUSED_STALE_SUMMARY,
  HOST_RESTART_SUMMARY,
  IDLE_ERROR_SUMMARY,
  IDLE_INTERRUPTED_SUMMARY,
  hostStuckSummary,
  sanitizeNotifySummary,
  FREE_TEXT_WAKE_TYPES,
  isWakeType,
  exponentialBackoffMs,
} from './protocol.js';

export const WEBHOOK_ENV_NAMES = Object.freeze({
  url: 'MSGBOX_WEBHOOK_URL',
  key: 'MSGBOX_WEBHOOK_KEY',
});

/**
 * 从 HKCU\Environment 读取一个用户环境变量值。仅在 win32 上执行 reg query；
 * 任何失败（值不存在、reg 不可用、超时）都返回 null，绝不抛出、绝不记录输出。
 * 返回的值只进入发送逻辑，调用方不得打印或记录。
 */
export function createRegistryReader({ execFile = execFileSync } = {}) {
  return function readRegistryValue(name) {
    if (process.platform !== 'win32') return null;
    if (!/^[A-Za-z0-9_]+$/.test(name)) return null; // 变量名白名单，防注入
    let out = '';
    try {
      out = String(
        execFile('reg', ['query', 'HKCU\\Environment', '/v', name], {
          stdio: ['ignore', 'pipe', 'ignore'],
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true,
        }),
      );
    } catch {
      return null;
    }
    // 输出形如：`    NAME    REG_SZ    value`。值可含空格，取类型标记后的整段。
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith(name)) continue;
      const m = /^Reg_(?:SZ|EXPAND_SZ)\s+([\s\S]*)$/i.exec(
        trimmed.slice(name.length).trimStart(),
      );
      const value = m ? m[1].trim() : '';
      return value.length > 0 ? value : null;
    }
    return null;
  };
}

/**
 * 配置解析（补充单 A）：注入值逐项最优先；Windows 上逐项以 HKCU\Environment
 * 为准、缺失回退进程环境；非 Windows 只读进程环境（绝不调用 readRegistry）。
 * 两项齐备返回 { url, key }；任一缺失返回 null（不报错）。只读取比较，不打印值。
 * platform 显式可注入，便于测试覆盖两条分支而不依赖真实平台/注册表/环境变量。
 */
export function resolveWebhookConfig({
  env = process.env,
  readRegistry = createRegistryReader(),
  platform = process.platform,
  url = null,
  key = null,
} = {}) {
  const isWin = platform === 'win32';
  const pickOne = (name) => {
    if (isWin && typeof readRegistry === 'function') {
      let reg = null;
      try {
        reg = readRegistry(name) || null;
      } catch {
        reg = null;
      }
      if (reg) return reg;
    }
    return env && typeof env[name] === 'string' && env[name].length > 0 ? env[name] : null;
  };
  const pick = (name, injected) => {
    if (typeof injected === 'string' && injected.length > 0) return injected;
    return pickOne(name);
  };
  const resolvedUrl = pick(WEBHOOK_ENV_NAMES.url, url);
  const resolvedKey = pick(WEBHOOK_ENV_NAMES.key, key);
  return resolvedUrl && resolvedKey ? { url: resolvedUrl, key: resolvedKey } : null;
}

/**
 * 管理页「接入」用：逐项说明地址、密钥有没有设、来自新名字还是旧名字。不返回值本身，
 * 地址只给出 scheme://host（解析不了就是 null）。
 */
export function describeWebhookConfig(opts = {}) {
  const { env = process.env, readRegistry = createRegistryReader(), platform = process.platform, url = null, key = null } = opts;
  const isWin = platform === 'win32';
  const pickOne = (name) => {
    if (isWin && typeof readRegistry === 'function') {
      try {
        const reg = readRegistry(name);
        if (reg) return reg;
      } catch { /* 忽略 */ }
    }
    return env && typeof env[name] === 'string' && env[name].length > 0 ? env[name] : null;
  };
  const one = (name, injected) => {
    if (typeof injected === 'string' && injected.length > 0) return { value: injected, source: 'injected' };
    const v = pickOne(name);
    return v ? { value: v, source: 'current' } : { value: null, source: null };
  };
  const u = one(WEBHOOK_ENV_NAMES.url, url);
  const k = one(WEBHOOK_ENV_NAMES.key, key);
  let urlOrigin = null;
  if (u.value) {
    try {
      const parsed = new URL(u.value);
      urlOrigin = `${parsed.protocol}//${parsed.host}`;
    } catch { urlOrigin = null; }
  }
  return {
    urlSet: Boolean(u.value),
    keySet: Boolean(k.value),
    urlOrigin,
    urlHttps: Boolean(u.value) && /^https:\/\//i.test(u.value),
  };
}

/** 测试推送的失败分类：只看受控的错误码，不碰 message（可能含地址）。 */
function classifySendError(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  const code = err?.cause?.code || err?.code || '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ECONNREFUSED') return 'refused';
  if (/CERT|SSL|TLS|SELF_SIGNED|ALTNAME/i.test(String(code))) return 'tls';
  return 'network';
}

export const TEST_SUMMARY = 'msgbox 接入测试：用户在管理页点了“发测试推送”。告诉用户“收到 msgbox 测试”即可，不用执行任何命令。';

// 指定 4xx：不按指数退避重试 24 小时，有限重试后进入受控终态。
const CLIENT_ERROR_STATUSES = new Set([400, 401, 403, 404]);
function isClientErrorStatus(status) {
  return Number.isInteger(status) && CLIENT_ERROR_STATUSES.has(status);
}

function suggestedActionFor(type, sessionRef, eventId) {
  if (type === EVENTS.AGENT_ASK || type === EVENTS.AGENT_NOTIFY) {
    // B3（复审）/票06：events 查询为排他游标（只返回 id > since），
    // 建议游标取 eventId-1，让 webhook 接入方 执行建议命令时能取回该事件本身。
    return Number.isInteger(eventId) && eventId > 0
      ? `msgbox events --since ${eventId - 1}`
      : 'msgbox events';
  }
  if (type === EVENTS.HOST_STUCK) return 'msgbox status';
  if (type === EVENTS.USER_REPORT || type === EVENTS.USER_ASK || type === EVENTS.CHAIN_HELD) return 'msgbox inbox';
  return sessionRef ? `msgbox read ${sessionRef}` : 'msgbox hosts';
}

/**
 * 创建 webhook 管线。url/key 直接注入时（测试）不读环境与注册表。
 * now() 与 store 共用 hub 的注入时钟；backoffMs(attempts) 可注入以便短时测试。
 */
export function createWebhook({
  store,
  log,
  url = null,
  key = null,
  reader = null,
  env = process.env,
  platform = process.platform,
  now = Date.now,
  debounceMs = DEFAULTS.WARMUP_DEBOUNCE_MS,
  backoffMs = (attempts) => exponentialBackoffMs(attempts),
  giveUpMs = DEFAULTS.WEBHOOK_GIVE_UP_MS,
  configTtlMs = DEFAULTS.WEBHOOK_CONFIG_TTL_MS,
  clientMaxAttempts = DEFAULTS.WEBHOOK_CLIENT_MAX_ATTEMPTS,
  pausedFallbackMs = DEFAULTS.PAUSED_FALLBACK_MS,
  // 复查：(sessionRef) => Promise<{ background, status } | null>，由 hub 向桥实时读取；不给则不复查。
  recheckSession = null,
  recheckAfterMs = 10 * 60 * 1000,
  recheckEveryMs = 10 * 60 * 1000,
  sendTimeoutMs = DEFAULTS.WEBHOOK_SEND_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  // 订阅者是会话时的送达：({ subscriber, type, sessionRef, eventId, kind, stale }) => boolean，由 hub 提供。
  deliverToSession = null,
  hostStuckAfterMs = DEFAULTS.HOST_STUCK_AFTER_MS,
  hostStuckRepeatMs = DEFAULTS.HOST_STUCK_REPEAT_MS,
} = {}) {
  if (!store || typeof log !== 'function') {
    throw new TypeError('store and log are required');
  }

  // 缓存项含 null（首次未配置也按时效过期，便于补齐配置后恢复）。
  let cache = undefined; // { config, at }
  const lastAttemptAt = new Map(); // 防抖键 -> 上次发送/入队时刻（内存态，重启即清）
  const staleWoken = new Set(); // 本进程已兜底过的暂停事件 id（持久去重靠事件上的 stale-* 结论）
  const rechecked = new Map(); // 暂停事件 id -> 上次复查时刻（内存态，限频）
  let checking = false;
  const stuckAlertedAt = new Map(); // 宿主 -> 上次提醒「离线、任务排队」的时刻（恢复在线即清）

  function resolveConfig() {
    const t = now();
    if (cache !== undefined && t - cache.at < configTtlMs) return cache.config;
    const read = reader || createRegistryReader();
    const config = resolveWebhookConfig({ env, readRegistry: read, platform, url, key });
    cache = { config, at: t };
    return config;
  }

  function invalidateConfig() {
    cache = undefined;
  }

  async function attemptSend(payload, config) {
    try {
      const res = await fetchImpl(config.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.key}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(sendTimeoutMs),
      });
      try {
        await res.arrayBuffer(); // 排空响应体释放连接；内容不读不存
      } catch {
        /* 忽略 */
      }
      if (res.status >= 200 && res.status < 300) return { ok: true, httpStatus: res.status };
      invalidateConfig(); // 非 2xx：立即作废缓存，下次重读取当前配置
      return { ok: false, httpStatus: res.status };
    } catch {
      // 网络异常/超时：不取 err.message（可能含 URL），只按失败处理。
      invalidateConfig(); // 网络错误同样作废缓存
      return { ok: false, httpStatus: undefined };
    }
  }

  function enqueueForRetry(key, payload, eventId) {
    const t = now();
    store.enqueueWebhook({
      sourceEventId: Number.isInteger(eventId) ? eventId : null,
      dedupeKey: key,
      payload,
      now: t,
      dueAt: t + giveUpMs,
      // 首次发送已失败并计为 attempt 1；下次重试延迟 = backoff(1)。
      attempts: 1,
      nextSendAt: t + backoffMs(1),
    });
  }

  /**
   * 事件到达时的叫醒决策。返回 { woke, reason? }；永不抛错、永不阻塞调用方
   * 的业务响应（hub 以 fire-and-forget 调用，测试可直接 await）。
   */
  // 把叫醒结论记到事件上（管理页据此解释为什么叫醒/没叫醒）；记录失败不影响决策。
  function recordWake(eventId, wake, detail = null) {
    try {
      if (Number.isInteger(eventId) && typeof store.setEventWake === 'function') store.setEventWake(eventId, wake, detail);
    } catch {
      /* 忽略 */
    }
  }

  async function onEvent(ev = {}) {
    const r = await decide(ev);
    // 有订阅者被提醒时：调度员被叫醒记 woke，只送了会话记 peer；都没有记第一个原因。
    const wake = r.woke ? 'woke' : r.peer ? 'peer' : r.reason;
    const detail = Array.isArray(r.results) && r.results.length > 1 ? r.results : null;
    recordWake(ev.eventId, ev.stale ? `stale-${wake}` : wake, detail);
    return r;
  }

  async function decide(ev = {}) {
    const { type, sessionRef = null } = ev;
    try {
      if (!isWakeType(type)) return { woke: false, reason: 'type-not-wake' };
      if (type !== EVENTS.SESSION_IDLE && type !== EVENTS.SESSION_NEEDS_ATTENTION) return await wakeDispatcher(ev);

      // 只按订阅提醒：idle 需订阅 done，needs_attention 需订阅 attention；
      // 出错中断（session.idle + kind='error'）同时命中 done 和 attention 订阅，且不因后台任务数被静默暂停。
      if (!sessionRef) return { woke: false, reason: 'no-session' };
      store.clearAwaitingIdle(sessionRef); // 旧标记收尾，不再参与叫醒
      const isErrorIdle = type === EVENTS.SESSION_IDLE && ev.kind === 'error';
      const want = type === EVENTS.SESSION_IDLE ? 'done' : 'attention';
      const subs = store.listSubscriptions(sessionRef).filter((s) => (
        isErrorIdle ? (s.on.includes('done') || s.on.includes('attention')) : s.on.includes(want)
      ));
      if (subs.length === 0) return { woke: false, reason: 'no-interest' };
      // 暂停等后台回流：不是做完，谁都不提醒、不消耗 once（兜底见 pump）。出错中断除外。
      if (want === 'done' && !isErrorIdle && !ev.stale && Number.isInteger(ev.background) && ev.background > 0) {
        log('webhook.paused', { eventType: type });
        return { woke: false, reason: 'paused' };
      }
      const results = [];
      for (const sub of subs) {
        results.push({ subscriber: sub.subscriber, result: await notifySubscriber(ev, sub, want) });
      }
      const woke = results.some((r) => r.result === 'woke');
      const peer = results.some((r) => r.result === 'peer');
      return { woke, peer, reason: woke || peer ? undefined : results[0].result, results };
    } catch {
      // 决策异常不影响事件入库与业务响应；只记受控错误码。
      log('webhook.internal');
      return { woke: false, reason: 'internal' };
    }
  }

  /** 一个订阅者：处理 once、去重，然后叫醒调度员或把提醒送进订阅者会话。返回结论码。 */
  async function notifySubscriber(ev, sub, want) {
    const { type, sessionRef, eventId, stale = false } = ev;
    const isErrorIdle = type === EVENTS.SESSION_IDLE && ev.kind === 'error';
    // once：含 done 的订阅在第一次「做完」（或出错中断）后结束；只订 attention 的在第一次提醒后结束。
    const ends = !stale && sub.once && (want === 'done' || isErrorIdle || !sub.on.includes('done'));
    if (ends) store.unwatchSession({ sessionRef, subscriber: sub.subscriber });
    // 去重：本轮 agent 已主动 notify/ask 送到过这个订阅者，「做完」不再重复提醒；出错中断不吸收。
    if (want === 'done' && !isErrorIdle && !stale
      && store.agentWokeThisTurn({ sessionRef, idleEventId: eventId, subscriber: sub.subscriber, now: now() })) {
      log('webhook.absorbed', { eventType: type });
      return 'absorbed';
    }
    if (sub.subscriber === 'webhook' || sub.subscriber === 'dispatcher') {
      const r = await wakeDispatcher(ev);
      return r.woke ? 'woke' : r.reason;
    }
    if (typeof deliverToSession !== 'function') return 'internal';
    const key = `${sessionRef}|${type}${isErrorIdle ? '|error' : ''}${stale ? '|stale' : ''}|${sub.subscriber}`;
    const current = now();
    const last = lastAttemptAt.get(key);
    if (last !== undefined && current - last < debounceMs) return 'debounced';
    lastAttemptAt.set(key, current);
    const ok = deliverToSession({
      subscriber: sub.subscriber, type, sessionRef, eventId, kind: ev.kind ?? null, stale, data: ev.data ?? null,
    });
    log(ok ? 'webhook.peer' : 'webhook.internal', { eventType: type });
    return ok ? 'peer' : 'internal';
  }

  /** 叫醒调度员（webhook）：防抖、组正文、发送，失败入队重试。 */
  async function wakeDispatcher({
    type, sessionRef = null, eventId = null, at = null, summary = null, kind = null, stale = false, extra = null,
  } = {}) {
    try {
      const config = resolveConfig();
      if (!config) {
        log('webhook.unconfigured', { eventType: type });
        return { woke: false, reason: 'unconfigured' };
      }

      const key = `${sessionRef ?? ''}|${type}${stale ? '|stale' : ''}${extra?.noticeId != null ? `|n${extra.noticeId}` : ''}`;
      const current = now();
      const last = lastAttemptAt.get(key);
      if (last !== undefined && current - last < debounceMs) {
        // 窗口内同类事件合并进上一次发送/排队项；事件历史保持不动。
        return { woke: false, reason: 'debounced' };
      }
      lastAttemptAt.set(key, current);

      // 票06：仅 agent.notify 允许调用方自由文本摘要（去 Cc + 码点截 200）；
      // 未提供/无效时回退受控默认短语。其他事件一律用 WAKE_SUMMARY[type]。
      const cleanSummary = FREE_TEXT_WAKE_TYPES.has(type) ? sanitizeNotifySummary(summary) : null;
      const attentionSummary = type === EVENTS.SESSION_NEEDS_ATTENTION && ATTENTION_SUMMARY[kind]
        ? ATTENTION_SUMMARY[kind]
        : null;
      const idleKindSummary = type === EVENTS.SESSION_IDLE
        ? (kind === 'restart' ? HOST_RESTART_SUMMARY
          : kind === 'error' ? IDLE_ERROR_SUMMARY
          : kind === 'interrupted' ? IDLE_INTERRUPTED_SUMMARY : null)
        : null;
      const payload = {
        type,
        session: sessionRef ?? null,
        summary: (stale ? PAUSED_STALE_SUMMARY : null)
          || idleKindSummary
          || (type === EVENTS.HOST_STUCK && summary ? summary : null)
          || cleanSummary || attentionSummary || WAKE_SUMMARY[type],
        suggestedAction: suggestedActionFor(type, sessionRef, eventId),
        at: at ?? current,
        // 0.4.0：给用户的消息带 noticeId（转告后 msgbox ack <id>）；消息所在的对话链带 chain（接着发时 --chain）。
        ...(extra && typeof extra === 'object' ? extra : {}),
      };

      const result = await attemptSend(payload, config);
      if (result.ok) {
        log('webhook.sent', { eventType: type });
        return { woke: true };
      }
      enqueueForRetry(key, payload, eventId);
      log('webhook.queued', { eventType: type, httpStatus: result.httpStatus, attempt: 1 });
      return { woke: false, reason: 'queued' };
    } catch {
      // 决策异常不影响事件入库与业务响应；只记受控错误码。
      log('webhook.internal');
      return { woke: false, reason: 'internal' };
    }
  }

  /**
   * 补发泵：先放弃到期项（24h 自首次入队算起），再补发到期队列项。
   * hub 用真实定时器周期调用；测试可注入时钟后手动调用。
   */
  /**
   * 暂停复查与兜底（pump 每轮调用，不会并发执行）：
   * 1. 复查：暂停超过 recheckAfterMs 的会话（含没订阅的），向桥实时问一次后台数；
   *    已经没有后台任务了（旧插件误算、回流漏报），补记一条 kind=recheck 的停下事件，
   *    按正常「做完」规则处理（有订阅才叫醒），状态也随之纠正。
   * 2. 兜底：暂停超过 pausedFallbackMs 仍没继续的已订阅会话，各叫醒一次；
   *    结论落库（stale-*），hub 重启后不再重复。
   */
  async function checkPaused() {
    if (checking) return 0;
    checking = true;
    let woke = 0;
    try {
      if (typeof recheckSession === 'function') {
        const t = now();
        for (const p of store.listStalePaused({ now: t, olderThanMs: recheckAfterMs, all: true })) {
          const lastTry = rechecked.get(p.eventId);
          if (lastTry !== undefined && t - lastTry < recheckEveryMs) continue;
          rechecked.set(p.eventId, t);
          let live = null;
          try {
            live = await recheckSession(p.sessionRef);
          } catch {
            live = null;
          }
          if (!live || live.status === 'running' || live.background !== 0) continue;
          const at = now();
          const id = store.appendEvent({
            type: EVENTS.SESSION_IDLE, sessionRef: p.sessionRef, at, data: { kind: 'recheck', background: 0 },
          });
          recordWake(p.eventId, 'stale-resolved');
          log('webhook.recheck-resolved', { eventType: EVENTS.SESSION_IDLE });
          const r = await onEvent({ type: EVENTS.SESSION_IDLE, sessionRef: p.sessionRef, eventId: id, at, background: 0 });
          if (r.woke) woke += 1;
        }
      }
      for (const p of store.listStalePaused({ now: now(), olderThanMs: pausedFallbackMs })) {
        if (staleWoken.has(p.eventId)) continue;
        staleWoken.add(p.eventId);
        const r = await onEvent({
          type: EVENTS.SESSION_IDLE, sessionRef: p.sessionRef, eventId: p.eventId, at: now(), stale: true,
          data: p.data ?? null,
        });
        if (r.woke) woke += 1;
      }
    } catch {
      log('webhook.internal');
    } finally {
      checking = false;
    }
    return woke;
  }

  /** 这个宿主有没有在线的派活桥（只报事件的桥不算）。 */
  function hostHasPuller(host) {
    return store.listBridges({ now: now() }).some((b) => b.host === host && b.online
      && Array.isArray(b.capabilities) && b.capabilities.some((c) => c !== 'events'));
  }

  /**
   * 离线排队兜底（pump 每轮调用）：某宿主有任务排队超过 hostStuckAfterMs，又没有在线的派活桥，
   * 记一条 host.stuck 事件并叫醒调度员；仍没恢复时每隔 hostStuckRepeatMs 再提醒一次，恢复在线后清零。
   */
  async function checkStuckHosts() {
    let woke = 0;
    try {
      const t = now();
      const stuck = new Set();
      for (const q of store.queuedByHost({ now: t, olderThanMs: hostStuckAfterMs })) {
        if (hostHasPuller(q.host)) continue;
        stuck.add(q.host);
        const last = stuckAlertedAt.get(q.host);
        if (last !== undefined && t - last < hostStuckRepeatMs) continue;
        stuckAlertedAt.set(q.host, t);
        const data = { host: q.host, queued: q.queued, oldestAt: q.oldestAt };
        const eventId = store.appendEvent({ type: EVENTS.HOST_STUCK, sessionRef: null, at: t, data });
        log('webhook.host-stuck', { eventType: EVENTS.HOST_STUCK });
        const r = await onEvent({
          type: EVENTS.HOST_STUCK, eventId, at: t, summary: hostStuckSummary(q.host, q.queued),
        });
        if (r.woke) woke += 1;
      }
      for (const host of [...stuckAlertedAt.keys()]) if (!stuck.has(host)) stuckAlertedAt.delete(host);
    } catch {
      log('webhook.internal');
    }
    return woke;
  }

  async function pump() {
    await checkPaused();
    await checkStuckHosts();
    try {
      const t = now();
      const abandoned = store.expireDueWebhooks({ now: t });
      for (const item of abandoned) {
        log('webhook.abandoned', { attempt: item.attempts, eventCount: 1 });
        recordWake(item.sourceEventId, 'gave-up');
      }
      const initial = resolveConfig();
      if (!initial) return { abandoned: abandoned.length, sent: 0, failed: 0, skipped: 'unconfigured' };

      const due = store.listDueWebhooks({ now: t, limit: 20 });
      let sent = 0;
      let failed = 0;
      for (const item of due) {
        // 每条发送前重新取配置：前一条失败已作废缓存，使换地址/换密钥在同批内生效。
        const config = resolveConfig();
        if (!config) {
          // 批次进行中变为未配置：推迟该条，保持受控日志，不发送。
          store.markWebhookFailed(item.id, {
            now: now(), nextSendAt: now() + backoffMs(item.attempts + 1),
          });
          failed += 1;
          continue;
        }
        const payload = item.payload && typeof item.payload === 'object' ? item.payload : null;
        if (!payload) {
          // 队列项正文缺失（不应发生）：按失败推迟，保持受控日志。
          store.markWebhookFailed(item.id, { now: now(), nextSendAt: now() + backoffMs(item.attempts + 1) });
          failed += 1;
          continue;
        }
        const result = await attemptSend(payload, config);
        const t2 = now();
        const attempted = item.attempts + 1; // 本次是第几次发送（首次在 onEvent 计为 1）
        if (result.ok) {
          store.markWebhookSent(item.id, { now: t2 });
          recordWake(item.sourceEventId, 'woke-retry');
          log('webhook.sent', { attempt: attempted });
          sent += 1;
        } else if (isClientErrorStatus(result.httpStatus) && attempted >= clientMaxAttempts) {
          // 指定 4xx：有限重试耗尽 → 受控终态，后续 pump（含重启后）不再发送。
          store.markWebhookGaveUp(item.id, { now: t2, attempts: attempted });
          recordWake(item.sourceEventId, 'gave-up');
          log('webhook.gave-up', { httpStatus: result.httpStatus, attempts: attempted });
          failed += 1;
        } else {
          // 5xx / 网络错误 / 未耗尽 4xx：维持指数退避，24h 上限不变。
          store.markWebhookFailed(item.id, {
            now: t2,
            nextSendAt: t2 + backoffMs(item.attempts + 1),
          });
          log('webhook.retry-failed', { attempt: attempted, httpStatus: result.httpStatus });
          failed += 1;
        }
      }
      return { abandoned: abandoned.length, sent, failed };
    } catch {
      log('webhook.internal');
      return { abandoned: 0, sent: 0, failed: 0, error: true };
    }
  }

  /**
   * 宿主重启：host 上在 before 之前停下暂停的会话，后台任务已随宿主进程退出。
   * 各补记一条 kind=restart 的停下事件，按正常「做完」规则处理（有订阅才叫醒）。
   */
  async function resolveHostRestart({ host, before }) {
    let woke = 0;
    let resolved = 0;
    try {
      const prefix = host + ':';
      const list = store.listStalePaused({ now: now(), olderThanMs: 0, all: true })
        .filter((p) => p.sessionRef.startsWith(prefix) && p.at < before);
      for (const p of list) {
        const at = now();
        const id = store.appendEvent({
          type: EVENTS.SESSION_IDLE, sessionRef: p.sessionRef, at, data: { kind: 'restart', background: 0 },
        });
        recordWake(p.eventId, 'stale-resolved');
        resolved += 1;
        const r = await onEvent({
          type: EVENTS.SESSION_IDLE, sessionRef: p.sessionRef, eventId: id, at, background: 0, kind: 'restart',
        });
        if (r.woke) woke += 1;
      }
      if (resolved) log('webhook.restart-resolved', { eventType: EVENTS.SESSION_IDLE });
    } catch {
      log('webhook.internal');
    }
    return { resolved, woke };
  }

  /**
   * 管理页「发测试推送」：重读配置后发一条 webhook.test。不防抖、不入重试队列、不记事件；
   * 结果只有状态码、耗时和受控的失败分类。
   */
  let lastTest = null;
  async function testSend() {
    invalidateConfig();
    const config = resolveConfig();
    const t0 = Date.now();
    let result;
    if (!config) {
      result = { ok: false, failure: 'unconfigured' };
    } else {
      try {
        const res = await fetchImpl(config.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.key}` },
          body: JSON.stringify({ type: 'webhook.test', session: null, summary: TEST_SUMMARY, suggestedAction: null, at: now() }),
          signal: AbortSignal.timeout(sendTimeoutMs),
        });
        try { await res.arrayBuffer(); } catch { /* 忽略 */ }
        const ok = res.status >= 200 && res.status < 300;
        result = {
          ok,
          httpStatus: res.status,
          failure: ok ? null : res.status === 401 || res.status === 403 ? 'unauthorized' : res.status === 404 ? 'not-found' : 'http',
        };
      } catch (err) {
        result = { ok: false, failure: classifySendError(err) };
      }
      result.ms = Date.now() - t0;
    }
    if (!result.ok) invalidateConfig();
    lastTest = { ...result, at: now() };
    log('webhook.test', { status: result.ok ? 'ok' : result.failure, httpStatus: result.httpStatus });
    return lastTest;
  }

  return {
    onEvent,
    // 0.4.0：直接叫醒 webhook 接入方（给用户的消息兜底转告等），走同样的防抖、发送与失败重试。
    wake: (ev) => wakeDispatcher(ev),
    pump,
    checkPaused,
    resolveHostRestart,
    isConfigured: () => resolveConfig() !== null,
    // 0.4.2 管理页「接入」
    describe: () => describeWebhookConfig({ env, readRegistry: reader || createRegistryReader(), platform, url, key }),
    reload: () => invalidateConfig(),
    testSend,
    lastTest: () => lastTest,
  };
}

export default createWebhook;
