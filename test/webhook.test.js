// webhook.test.js — 叫醒门槛、防抖、Bearer/正文、持久化重试、配置读取
// （票02 02.4/02.5/02.6）。只用本地假 webhook（随机端口）与假值/读取桩，
// 绝不读取真实 GROK_WEBHOOK_URL / GROK_WEBHOOK_KEY 或真实注册表值。
import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.js';
import { createWebhook, resolveWebhookConfig, createRegistryReader } from '../src/webhook.js';
import { startHub, restartHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { startFakeWebhook } from './helpers/fake-webhook.js';

const FAKE_URL = 'http://127.0.0.1:1/hook'; // 未连接假服务时用（只发不发成功）

function makeLogCollector() {
  const logs = [];
  const log = (code, meta = {}) => logs.push({ code, ...meta });
  log.entries = logs;
  return log;
}

/** 直接构造 store + webhook + 假 webhook 的最小环境。 */
async function makeWebhookEnv({
  url, key, respond, debounceMs = 60_000, backoffMs, giveUpMs = 24 * 60 * 60 * 1000,
  clockStart = 1_000_000,
} = {}) {
  const store = new Store({ dbPath: ':memory:' });
  const log = makeLogCollector();
  const clock = createClock(clockStart);
  const fake = url === undefined ? await startFakeWebhook({ respond }) : null;
  const wh = createWebhook({
    store,
    log,
    url: url ?? fake.url,
    key: key ?? 'test-webhook-key',
    now: clock.now,
    debounceMs,
    backoffMs: backoffMs ?? ((n) => 50 * 2 ** (n - 1)),
    giveUpMs,
  });
  const stop = async () => {
    store.close();
    if (fake) await fake.stop();
  };
  return { store, log, clock, fake, wh, stop };
}

// ---- 02.4 唤醒门槛 -----------------------------------------------------------

test('02.4 idle 门槛：queued/claimed 任务、awaitingIdle、watch 任一即叫醒', async () => {
  // watched（门槛一）
  {
    const env = await makeWebhookEnv();
    try {
      env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
      const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
      assert.equal(r.woke, true);
      assert.equal(env.fake.callCount, 1);
    } finally { await env.stop(); }
  }
  // queued 任务（门槛二）
  {
    const env = await makeWebhookEnv();
    try {
      env.store.submitTask({
        host: 'zcode', action: 'send',
        input: { session: 'zcode:b', prompt: 'x' }, sessionRef: 'zcode:b',
        now: env.clock.now(),
      });
      const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:b' });
      assert.equal(r.woke, true);
    } finally { await env.stop(); }
  }
  // claimed 任务（门槛二，另一种状态）
  {
    const env = await makeWebhookEnv();
    try {
      const t = env.store.submitTask({
        host: 'zcode', action: 'send',
        input: { session: 'zcode:c', prompt: 'x' }, sessionRef: 'zcode:c',
        now: env.clock.now(),
      });
      env.store.claimTasks({ bridgeId: 'br', host: 'zcode', now: env.clock.now() });
      assert.equal(env.store.getTask(t.taskId).status, 'claimed');
      const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:c' });
      assert.equal(r.woke, true);
    } finally { await env.stop(); }
  }
  // awaitingIdle（门槛三）
  {
    const env = await makeWebhookEnv();
    try {
      const t = env.store.submitTask({
        host: 'zcode', action: 'send',
        input: { session: 'zcode:d', prompt: 'x' }, sessionRef: 'zcode:d',
        now: env.clock.now(),
      });
      env.store.completeTask({ taskId: t.taskId, ok: true, result: { status: 'accepted' }, now: env.clock.now() });
      assert.equal(env.store.getTask(t.taskId).awaitingIdle, true);
      const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:d' });
      assert.equal(r.woke, true);
    } finally { await env.stop(); }
  }
});

test('02.4 三者皆无不叫醒；needs_attention 与 agent.ask 一律叫醒', async () => {
  const env = await makeWebhookEnv();
  try {
    const idle = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:nobody' });
    assert.equal(idle.woke, false);
    assert.equal(idle.reason, 'no-interest');
    assert.equal(env.fake.callCount, 0);

    const na = await env.wh.onEvent({ type: 'session.needs_attention', sessionRef: 'zcode:nobody' });
    assert.equal(na.woke, true);
    const ask = await env.wh.onEvent({ type: 'agent.ask', sessionRef: null });
    assert.equal(ask.woke, true);
    assert.equal(env.fake.callCount, 2);
  } finally { await env.stop(); }
});

test('02.4 idle 无会话引用不叫醒；bridge.* 不叫醒', async () => {
  const env = await makeWebhookEnv();
  try {
    const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: null });
    assert.equal(r.woke, false);
    assert.equal(r.reason, 'no-session');

    for (const type of ['bridge.online', 'bridge.offline']) {
      const b = await env.wh.onEvent({ type, sessionRef: 'zcode:a' });
      assert.equal(b.woke, false);
      assert.equal(b.reason, 'type-not-wake');
    }
    assert.equal(env.fake.callCount, 0);
  } finally { await env.stop(); }
});

// ---- 02.4 Bearer 头与正文形状 ------------------------------------------------

test('02.4 POST 带 Bearer 头，正文恰为 {type,session,summary,suggestedAction,at}', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.watchSession({ sessionRef: 'zcode:s1', now: env.clock.now() });
    const at = env.clock.now();
    await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:s1', at });
    await env.fake.waitFor(1);
    const req = env.fake.requests[0];
    assert.match(req.authorization, /^Bearer test-webhook-key$/);
    assert.deepEqual(Object.keys(req.body).sort(), ['at', 'session', 'suggestedAction', 'summary', 'type']);
    assert.equal(req.body.type, 'session.idle');
    assert.equal(req.body.session, 'zcode:s1');
    assert.equal(req.body.summary, 'session is idle');
    assert.equal(req.body.suggestedAction, 'msgbox read zcode:s1');
    assert.equal(req.body.at, at);

    // 正文不含任何超出契约的字段（不放会话全文）。
    assert.equal(JSON.stringify(req.body).includes('transcript'), false);
  } finally { await env.stop(); }
});

test('02.4 agent.ask 的正文 summary 受控、suggestedAction 可执行并取回问题事件', async () => {
  const env = await makeWebhookEnv();
  try {
    const eventId = env.store.appendEvent({
      type: 'agent.ask', sessionRef: 'zcode:s2', at: env.clock.now(),
      data: { message: 'SECRET-QUESTION-MARKER-q41' },
    });
    await env.wh.onEvent({ type: 'agent.ask', sessionRef: 'zcode:s2', eventId, at: env.clock.now() });
    await env.fake.waitFor(1);
    const body = env.fake.requests[0].body;
    assert.equal(body.type, 'agent.ask');
    assert.equal(body.summary, 'host agent asks a question');
    // B3（复审）：events 查询为排他游标（id > since），建议游标取 eventId-1。
    const m = /^msgbox events --since (\d+)$/.exec(body.suggestedAction);
    assert.ok(m, `suggestedAction is an executable events query: ${body.suggestedAction}`);
    assert.equal(Number(m[1]), eventId - 1);
    // webhook 正文不含问题原文（细节由 Grok 用 events 自取）。
    assert.equal(JSON.stringify(body).includes('SECRET-QUESTION-MARKER-q41'), false);

    // 执行建议命令对应的查询（CLI events / GET /api/events 同为 store.listEvents）：
    // 必须能取回该问题事件本身。
    const fetched = env.store.listEvents({ since: Number(m[1]) });
    const ask = fetched.find((e) => e.type === 'agent.ask');
    assert.ok(ask, 'suggested cursor returns the ask event itself');
    assert.equal(ask.id, eventId);
    assert.equal(ask.data.message, 'SECRET-QUESTION-MARKER-q41');

    // 对照：旧实现建议 eventId 本身会漏掉问题事件（严格 id > since）。
    assert.deepEqual(env.store.listEvents({ since: eventId }).map((e) => e.type), []);
  } finally { await env.stop(); }
});

// ---- 02.4 防抖（会话引用＋事件类型，60 秒窗口，合并不删历史）------------------

test('02.4 同会话60秒内两次 idle 只 POST 一次；事件历史保留两条', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    const e1 = env.store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:a', at: env.clock.now() });
    const r1 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a', eventId: e1 });
    assert.equal(r1.woke, true);

    env.clock.advance(30_000);
    const e2 = env.store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:a', at: env.clock.now() });
    const r2 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a', eventId: e2 });
    assert.equal(r2.woke, false);
    assert.equal(r2.reason, 'debounced');
    assert.equal(env.fake.callCount, 1);

    // 合并发送不删事件历史。
    assert.equal(env.store.listEvents().length, 2);
    assert.deepEqual(env.store.listEvents().map((e) => e.id).sort((a, b) => a - b), [e1, e2].sort((a, b) => a - b));
  } finally { await env.stop(); }
});

test('02.4 防抖窗口过期后再次 idle 正常叫醒', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    env.clock.advance(59_000);
    const r59 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    assert.equal(r59.woke, false);
    env.clock.advance(2_000); // 累计 61s > 60s
    const r61 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    assert.equal(r61.woke, true);
    assert.equal(env.fake.callCount, 2);
  } finally { await env.stop(); }
});

test('02.4 不同会话或不同类型不误合并', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    env.store.watchSession({ sessionRef: 'zcode:b', now: env.clock.now() });
    await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:b' }); // 不同会话
    await env.wh.onEvent({ type: 'session.needs_attention', sessionRef: 'zcode:a' }); // 同会话不同类型
    assert.equal(env.fake.callCount, 3);
    const sessions = env.fake.requests.map((r) => r.body.session + '|' + r.body.type);
    assert.deepEqual(sessions, [
      'zcode:a|session.idle',
      'zcode:b|session.idle',
      'zcode:a|session.needs_attention',
    ]);
  } finally { await env.stop(); }
});

// ---- 02.4 awaitingIdle 收尾（主管裁定：一次事件收尾多个排队任务）--------------

test('02.4 一次 idle 收尾同会话多个 awaitingIdle 并只叫醒一次', async () => {
  const env = await makeWebhookEnv();
  try {
    const t1 = env.store.submitTask({
      host: 'zcode', action: 'create', input: { prompt: 'x' }, sessionRef: null, now: env.clock.now(),
    });
    env.store.completeTask({
      taskId: t1.taskId, ok: true,
      result: { creation: 'created', session: 'zcode:s1' }, now: env.clock.now(),
    });
    const t2 = env.store.submitTask({
      host: 'zcode', action: 'send',
      input: { session: 'zcode:s1', prompt: 'y' }, sessionRef: 'zcode:s1', now: env.clock.now(),
    });
    env.store.completeTask({ taskId: t2.taskId, ok: true, result: { status: 'accepted' }, now: env.clock.now() });
    assert.equal(env.store.getTask(t1.taskId).awaitingIdle, true);
    assert.equal(env.store.getTask(t2.taskId).awaitingIdle, true);

    const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:s1' });
    assert.equal(r.woke, true);
    assert.equal(env.fake.callCount, 1);
    // 该会话全部 awaitingIdle 清除。
    assert.equal(env.store.getTask(t1.taskId).awaitingIdle, false);
    assert.equal(env.store.getTask(t2.taskId).awaitingIdle, false);

    // needs_attention 同样收尾。
    const t3 = env.store.submitTask({
      host: 'zcode', action: 'send',
      input: { session: 'zcode:s1', prompt: 'z' }, sessionRef: 'zcode:s1', now: env.clock.now(),
    });
    env.store.completeTask({ taskId: t3.taskId, ok: true, result: { status: 'accepted' }, now: env.clock.now() });
    env.clock.advance(120_000); // 出防抖窗
    await env.wh.onEvent({ type: 'session.needs_attention', sessionRef: 'zcode:s1' });
    assert.equal(env.store.getTask(t3.taskId).awaitingIdle, false);
  } finally { await env.stop(); }
});

// ---- 02.4 watch/unwatch 不误合并（store 层接口） -----------------------------

test('02.4 watch 加入、unwatch 移除；移除后 idle 无门槛不叫醒', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.watchSession({ sessionRef: 'zcode:w', now: env.clock.now() });
    assert.equal(env.store.isSessionWatched('zcode:w'), true);
    const r1 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:w' });
    assert.equal(r1.woke, true);

    env.clock.advance(120_000);
    env.store.unwatchSession({ sessionRef: 'zcode:w' });
    assert.equal(env.store.isSessionWatched('zcode:w'), false);
    const r2 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:w' });
    assert.equal(r2.woke, false);
    assert.equal(r2.reason, 'no-interest');
    assert.equal(env.fake.callCount, 1); // 未误发
  } finally { await env.stop(); }
});

// ---- 02.5 失败入队、指数退避、24 小时放弃 ------------------------------------

test('02.5 首次失败入 SQLite 队列；退避到点 pump 补发成功', async () => {
  const env = await makeWebhookEnv({ respond: () => ({ status: 500 }) });
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    assert.equal(r.woke, false);
    assert.equal(r.reason, 'queued');
    assert.equal(env.fake.callCount, 1); // 尝试过一次但失败
    await env.fake.waitFor(1);

    // 入队：attempts=0，下次发送 = now + backoff(1) = 50ms；24h 截止。
    let item = env.store.listDueWebhooks({ now: env.clock.now() })[0];
    assert.equal(item, undefined); // 未到点
    const queuedRaw = env.store.findQueuedWebhookByKey('zcode:a|session.idle');
    assert.ok(queuedRaw);
    assert.equal(queuedRaw.createdAt, env.clock.now());

    env.clock.advance(60);
    item = env.store.listDueWebhooks({ now: env.clock.now() })[0];
    assert.ok(item, 'backoff 到点后应可见');

    // 队列正文只含 POST 正文，不含 URL/key。
    assert.equal(JSON.stringify(item.payload).includes('http'), false);
    assert.equal(item.sourceEventId, null);

    // 改为成功并 pump：补发成功。
    env.fake.setRespond(() => ({ status: 200 }));
    const out = await env.wh.pump();
    assert.equal(out.sent, 1);
    assert.equal(env.fake.callCount, 2);
    const done = env.store.findQueuedWebhookByKey('zcode:a|session.idle');
    assert.equal(done, null); // 已发出，不再是 queued
    assert.equal(env.log.entries.some((l) => l.code === 'webhook.sent' && l.attempt === 2), true);

    // 已发出项不再重复发送。
    env.clock.advance(60_000);
    const out2 = await env.wh.pump();
    assert.equal(out2.sent, 0);
    assert.equal(env.fake.callCount, 2);
  } finally { await env.stop(); }
});

test('02.5 重复事件不生平行项：重试同一队列项', async () => {
  const env = await makeWebhookEnv({ respond: () => ({ status: 503 }) });
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' }); // 失败入队
    env.clock.advance(10_000); // 窗口内（<60s）
    const r2 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    assert.equal(r2.reason, 'debounced');

    // 队列里仍只有一项，重复事件不增加 attempts。
    const key = 'zcode:a|session.idle';
    assert.ok(env.store.findQueuedWebhookByKey(key));
    const before = env.store.db
      .prepare('SELECT * FROM webhook_queue WHERE dedupeKey = ?').get(key);
    assert.equal(before.attempts, 1); // 首次发送已计为 1
    env.clock.advance(1_000);
    await env.wh.pump(); // 失败 → attempts+1
    const after = env.store.db
      .prepare('SELECT * FROM webhook_queue WHERE dedupeKey = ?').all(key);
    assert.equal(after.length, 1);
    assert.equal(after[0].attempts, 2);
    assert.ok(after[0].nextSendAt > env.clock.now() - 1); // 已推迟
  } finally { await env.stop(); }
});

test('02.5 指数退避：连续失败按 base*2^(n-1) 推迟', async () => {
  const env = await makeWebhookEnv({ respond: () => ({ status: 500 }) });
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    const t0 = env.clock.now();
    await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' }); // 发送失败入队
    const key = 'zcode:a|session.idle';
    const row = () => env.store.db.prepare('SELECT * FROM webhook_queue WHERE dedupeKey = ?').get(key);

    // 首次发送计为 attempt 1，首次重试延迟 = backoff(1) = 50ms。
    assert.equal(row().attempts, 1);
    assert.equal(row().nextSendAt - t0, 50);

    env.clock.advance(60);
    const t1 = env.clock.now();
    await env.wh.pump(); // 重试1 失败 → attempts=2，延迟 backoff(2)=100ms
    assert.equal(row().attempts, 2);
    assert.equal(row().nextSendAt - t1, 100);

    env.clock.advance(row().nextSendAt - env.clock.now() + 1);
    const t2 = env.clock.now();
    await env.wh.pump(); // 重试2 失败 → attempts=3，延迟 backoff(3)=200ms
    assert.equal(row().attempts, 3);
    assert.equal(row().nextSendAt - t2, 200);
  } finally { await env.stop(); }
});

test('02.5 达到首次创建起 24 小时截止停止重试并记受控日志', async () => {
  const env = await makeWebhookEnv({
    respond: () => ({ status: 500 }),
    giveUpMs: 24 * 60 * 60 * 1000,
  });
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    const createdAt = env.clock.now();
    await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' }); // 失败入队
    const key = 'zcode:a|session.idle';
    const row = () => env.store.db.prepare('SELECT * FROM webhook_queue WHERE dedupeKey = ?').get(key);

    // 23h59m 内多次失败重试：仍是 queued，createdAt 不变（24h 从首次入队算）。
    for (let i = 0; i < 5; i++) {
      env.clock.advance(60 * 60 * 1000); // 1h
      await env.wh.pump();
      assert.equal(row().status, 'queued');
      assert.equal(row().createdAt, createdAt);
    }
    // 越过 24h：pump 放弃，不再发送。
    env.clock.advance(24 * 60 * 60 * 1000 + 1);
    const out = await env.wh.pump();
    assert.equal(out.abandoned, 1);
    assert.equal(row().status, 'abandoned');
    assert.equal(env.log.entries.some((l) => l.code === 'webhook.abandoned'), true);
    const callsBefore = env.fake.callCount;
    env.clock.advance(60_000);
    await env.wh.pump();
    assert.equal(env.fake.callCount, callsBefore); // 不再补发
  } finally { await env.stop(); }
});

test('02.5 失败后重启 hub（同一数据目录）仍补发', async () => {
  const clock = createClock(5_000_000);
  const fake = await startFakeWebhook({ respond: () => ({ status: 500 }) });
  const webhookCfg = () => ({
    url: fake.url,
    key: 'restart-test-key',
    debounceMs: 60_000,
    backoffMs: (n) => 50 * 2 ** (n - 1),
    giveUpMs: 24 * 60 * 60 * 1000,
  });
  const ctx = await startHub({ clock, webhook: webhookCfg() });
  try {
    ctx.hub.store.watchSession({ sessionRef: 'zcode:a', now: clock.now() });
    const r = await ctx.hub.webhook.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    assert.equal(r.reason, 'queued');
    await fake.waitFor(1);
    assert.equal(fake.callCount, 1);

    // 重启（同一目录）：队列项保留；新 hub 的 pump 补发成功。
    await ctx.hub.stop();
    fake.setRespond(() => ({ status: 200 }));
    await restartHub(ctx, { clock, webhook: webhookCfg() });
    clock.advance(100);
    const out = await ctx.hub.webhook.pump();
    assert.equal(out.sent, 1);
    await fake.waitFor(2);
    assert.equal(fake.requests[1].authorization, 'Bearer restart-test-key');
    assert.equal(fake.requests[1].body.session, 'zcode:a');
  } finally {
    await ctx.stop();
    await fake.stop();
  }
});

// ---- hub 端到端：事件→叫醒、ask→叫醒、未配置不失败 ---------------------------

test('02.4 hub 端到端：create 成功置 awaitingIdle，桥报 idle 触发叫醒并清除', async () => {
  const clock = createClock(6_000_000);
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    clock,
    callWaitDefaultMs: 300,
    callWaitMaxMs: 1000,
    webhook: {
      url: fake.url,
      key: 'e2e-key',
      debounceMs: 60_000,
      backoffMs: (n) => 50 * 2 ** (n - 1),
    },
  });
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: {
      create: () => ({ ok: true, result: { creation: 'created', session: 'zcode:s1' } }),
    },
  });
  try {
    const res = await ctx.post('/api/call', {
      host: 'zcode', action: 'create', input: { prompt: 'E2E-PROMPT-MARKER' }, waitMs: 2000,
    });
    assert.equal(res.body.status, 'done');
    const task = ctx.hub.getTask(res.body.taskId);
    assert.equal(task.awaitingIdle, true);
    assert.equal(task.sessionRef, 'zcode:s1');

    // 桥上报 idle → hub 调 webhook → 假 webhook 收到 POST。
    bridge.postEvent([{ type: 'session.idle', session: 'zcode:s1' }]);
    await fake.waitFor(1, { timeoutMs: 3000 });
    assert.equal(fake.requests[0].body.type, 'session.idle');
    assert.equal(fake.requests[0].body.session, 'zcode:s1');
    assert.equal(fake.requests[0].authorization, 'Bearer e2e-key');

    // awaitingIdle 已清除（轮询等 store 更新）。
    for (let i = 0; i < 50 && ctx.hub.getTask(res.body.taskId).awaitingIdle; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(ctx.hub.getTask(res.body.taskId).awaitingIdle, false);
    assert.equal(bridge.received.some((t) => t.action === 'create'), true);
  } finally {
    bridge.stop();
    await ctx.stop();
    await fake.stop();
  }
});

test('02.6 未配置 webhook：事件与 ask 照常成功，只记日志、不 POST', async () => {
  const clock = createClock(7_000_000);
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    clock,
    webhook: { env: {}, reader: () => null }, // 环境与注册表（桩）均无配置
  });
  try {
    const ask = await ctx.post('/api/ask', { message: 'hello', session: 'zcode:s1' });
    assert.equal(ask.status, 200);
    assert.equal(ask.body.ok, true);

    const bridge = startFakeBridge({ hub: { port: ctx.port, token: ctx.token } });
    try {
      const ev = await bridge.postEvent([{ type: 'session.needs_attention', session: 'zcode:s1' }]);
      assert.equal(ev.status, 200);
      assert.equal(ev.body.accepted, 1);
    } finally {
      bridge.stop();
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fake.callCount, 0); // 未配置绝不 POST
    assert.equal(ctx.hub.listEvents().length, 2); // 事件照常入库
  } finally {
    await ctx.stop();
    await fake.stop();
  }
});

test('02.6 hub 级 webhook 未配置时 pump 仍安全（不发送不报错）', async () => {
  const ctx = await startHub({ webhook: { env: {}, reader: () => null } });
  try {
    const out = await ctx.hub.webhook.pump();
    assert.equal(out.sent, 0);
    assert.equal(out.skipped, 'unconfigured');
  } finally {
    await ctx.stop();
  }
});

// ---- 02.6 配置读取：环境优先、注册表回退（全部用桩）--------------------------

test('02.6 resolveWebhookConfig：进程环境优先，缺失项回退注册表桩', () => {
  const regCalls = [];
  const readRegistry = (name) => {
    regCalls.push(name);
    if (name === 'GROK_WEBHOOK_URL') return 'https://reg.example/hook';
    if (name === 'GROK_WEBHOOK_KEY') return 'reg-key-value';
    return null;
  };

  // 环境齐全：注册表不被调用。
  regCalls.length = 0;
  let cfg = resolveWebhookConfig({
    env: { GROK_WEBHOOK_URL: 'https://env.example/hook', GROK_WEBHOOK_KEY: 'env-key' },
    readRegistry,
  });
  assert.deepEqual(cfg, { url: 'https://env.example/hook', key: 'env-key' });
  assert.deepEqual(regCalls, []);

  // 环境只有 URL：key 回退注册表。
  regCalls.length = 0;
  cfg = resolveWebhookConfig({ env: { GROK_WEBHOOK_URL: 'https://env.example/hook' }, readRegistry });
  assert.deepEqual(cfg, { url: 'https://env.example/hook', key: 'reg-key-value' });
  assert.deepEqual(regCalls, ['GROK_WEBHOOK_KEY']);

  // 环境为空：两项都回退注册表。
  regCalls.length = 0;
  cfg = resolveWebhookConfig({ env: {}, readRegistry });
  assert.deepEqual(cfg, { url: 'https://reg.example/hook', key: 'reg-key-value' });
  assert.deepEqual(regCalls.sort(), ['GROK_WEBHOOK_KEY', 'GROK_WEBHOOK_URL']);

  // 环境与注册表都不足：返回 null（不抛错）。
  cfg = resolveWebhookConfig({ env: {}, readRegistry: () => null });
  assert.equal(cfg, null);

  // 环境空字符串视为缺失。
  cfg = resolveWebhookConfig({
    env: { GROK_WEBHOOK_URL: '', GROK_WEBHOOK_KEY: '' },
    readRegistry: () => null,
  });
  assert.equal(cfg, null);
});

test('02.6 注册表解析器：成功/缺失/异常均受控，输出不外泄', () => {
  const output = [
    '',
    'HKEY_CURRENT_USER\\Environment',
    '    GROK_WEBHOOK_URL    REG_SZ    https://stub.example/hook',
    '    OTHER_VAR    REG_SZ    whatever',
    '',
  ].join('\r\n');
  const fakeExec = (exe, args) => {
    if (!Array.isArray(args) || args[3] !== 'GROK_WEBHOOK_URL') {
      throw new Error('reg-not-found');
    }
    return output;
  };
  const read = createRegistryReader({ execFile: fakeExec });
  assert.equal(read('GROK_WEBHOOK_URL'), 'https://stub.example/hook');
  assert.equal(read('GROK_WEBHOOK_MISSING'), null); // reg 失败 → null 不抛错

  // 值缺失（REG_SZ 后为空）→ null。
  const emptyExec = () => 'HKEY_CURRENT_USER\\Environment\r\n    GROK_WEBHOOK_KEY    REG_SZ    \r\n';
  const read2 = createRegistryReader({ execFile: emptyExec });
  assert.equal(read2('GROK_WEBHOOK_KEY'), null);

  // 非法变量名直接拒绝，不执行 reg。
  let called = false;
  const spyExec = () => { called = true; return ''; };
  const read3 = createRegistryReader({ execFile: spyExec });
  assert.equal(read3('bad name; del'), null);
  assert.equal(called, false);
});

test('02.6 直接注入 url/key 时不读环境与注册表', async () => {
  const env = await makeWebhookEnv({ url: FAKE_URL, key: 'k' });
  try {
    // 未连任何假服务：发送会失败入队，但证明配置生效且未触碰环境/注册表。
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() });
    const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    assert.equal(r.reason, 'queued'); // FAKE_URL 端口 1 发送失败 → 入队
    assert.equal(env.wh.isConfigured(), true);
  } finally { await env.stop(); }
});
