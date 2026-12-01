// webhook.test.js — 叫醒门槛、防抖、Bearer/正文、持久化重试、配置读取
// （票02 02.4/02.5/02.6）。只用本地假 webhook（随机端口）与假值/读取桩，
// 绝不读取真实 MSGBOX_WEBHOOK_URL / MSGBOX_WEBHOOK_KEY 或真实注册表值。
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
  clockStart = 1_000_000, pausedFallbackMs,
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
    pausedFallbackMs,
  });
  const stop = async () => {
    store.close();
    if (fake) await fake.stop();
  };
  return { store, log, clock, fake, wh, stop };
}

// ---- 02.4 唤醒门槛 -----------------------------------------------------------

test('订阅 done：idle 叫醒；派活（queued/claimed/awaitingIdle）本身不再叫醒', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.watchSession({ sessionRef: 'zcode:a', now: env.clock.now() }); // 缺省 on=done
    const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a' });
    assert.equal(r.woke, true);

    // 有排队任务、有 awaitingIdle 但无订阅：不叫醒。
    env.store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:b', prompt: 'x' }, sessionRef: 'zcode:b',
      now: env.clock.now(),
    });
    const t = env.store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:d', prompt: 'x' }, sessionRef: 'zcode:d',
      now: env.clock.now(),
    });
    env.store.completeTask({ taskId: t.taskId, ok: true, result: { status: 'accepted' }, now: env.clock.now() });
    for (const s of ['zcode:b', 'zcode:d']) {
      const x = await env.wh.onEvent({ type: 'session.idle', sessionRef: s });
      assert.equal(x.woke, false);
      assert.equal(x.reason, 'no-interest');
    }
    assert.equal(env.fake.callCount, 1);
  } finally { await env.stop(); }
});

test('needs_attention 只在订阅 attention 时叫醒；agent.ask/notify 一律叫醒', async () => {
  const env = await makeWebhookEnv();
  try {
    const idle = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:nobody' });
    assert.equal(idle.reason, 'no-interest');
    const na = await env.wh.onEvent({ type: 'session.needs_attention', sessionRef: 'zcode:nobody' });
    assert.equal(na.woke, false);
    assert.equal(na.reason, 'no-interest');

    env.store.watchSession({ sessionRef: 'zcode:done-only', now: env.clock.now() });
    const na2 = await env.wh.onEvent({ type: 'session.needs_attention', sessionRef: 'zcode:done-only' });
    assert.equal(na2.reason, 'no-interest'); // 只订了 done

    env.store.watchSession({ sessionRef: 'zcode:att', on: ['attention'], now: env.clock.now() });
    const na3 = await env.wh.onEvent({
      type: 'session.needs_attention', sessionRef: 'zcode:att', kind: 'question',
    });
    assert.equal(na3.woke, true);
    const idle3 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:att' });
    assert.equal(idle3.reason, 'no-interest'); // 只订了 attention

    const ask = await env.wh.onEvent({ type: 'agent.ask', sessionRef: null });
    assert.equal(ask.woke, true);
    const notify = await env.wh.onEvent({ type: 'agent.notify', sessionRef: 'zcode:nobody', summary: 'hi' });
    assert.equal(notify.woke, true);
    assert.equal(env.fake.callCount, 3);
    // attention 细分进摘要（受控短语）。
    assert.equal(env.fake.requests[0].body.summary, 'session is asking the user a question');
  } finally { await env.stop(); }
});

test('once：含 done 的订阅在第一次做完后结束，期间的 attention 不结束它', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.watchSession({ sessionRef: 'zcode:o', on: ['done', 'attention'], once: true, now: env.clock.now() });
    const a = await env.wh.onEvent({ type: 'session.needs_attention', sessionRef: 'zcode:o', kind: 'approval' });
    assert.equal(a.woke, true);
    assert.equal(env.store.isSessionWatched('zcode:o'), true);
    const d = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:o' });
    assert.equal(d.woke, true);
    assert.equal(env.store.isSessionWatched('zcode:o'), false);
    env.clock.advance(120_000);
    const d2 = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:o' });
    assert.equal(d2.reason, 'no-interest');

    // 只订 attention 的 once：第一次叫醒后结束。
    env.store.watchSession({ sessionRef: 'zcode:p', on: ['attention'], once: true, now: env.clock.now() });
    await env.wh.onEvent({ type: 'session.needs_attention', sessionRef: 'zcode:p' });
    assert.equal(env.store.isSessionWatched('zcode:p'), false);
  } finally { await env.stop(); }
});

test('去重：本轮 agent 已 notify/ask，同会话订阅的「做完」不再叫醒；下一轮照常', async () => {
  const env = await makeWebhookEnv();
  try {
    const s = 'claude:local_x';
    env.store.watchSession({ sessionRef: s, now: env.clock.now() });
    // 上一轮做完（作为本轮起点）。
    const i0 = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now() });
    assert.equal((await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: i0 })).woke, true);

    env.clock.advance(120_000);
    const n = env.store.appendEvent({ type: 'agent.notify', sessionRef: s, at: env.clock.now(), data: { message: 'm' } });
    assert.equal((await env.wh.onEvent({ type: 'agent.notify', sessionRef: s, eventId: n, summary: 'm' })).woke, true);
    env.clock.advance(5_000);
    const i1 = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now() });
    const r1 = await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: i1 });
    assert.equal(r1.woke, false);
    assert.equal(r1.reason, 'absorbed');
    assert.ok(env.log.entries.some((l) => l.code === 'webhook.absorbed'));

    // 下一轮没有主动汇报：照常叫醒。
    env.clock.advance(120_000);
    const i2 = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now() });
    assert.equal((await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: i2 })).woke, true);

    // 别的会话的 notify 不影响本会话。
    env.clock.advance(120_000);
    env.store.appendEvent({ type: 'agent.notify', sessionRef: 'claude:local_other', at: env.clock.now() });
    const i3 = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now() });
    assert.equal((await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: i3 })).woke, true);
    assert.equal(env.fake.callCount, 4); // i0、notify、i2、i3
  } finally { await env.stop(); }
});

test('notifyOn：send 提交即挂一次性订阅；create 成功拿到会话后挂上', async () => {
  const env = await makeWebhookEnv();
  try {
    env.store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:s', prompt: 'x' }, sessionRef: 'zcode:s',
      notifyOn: ['done'], now: env.clock.now(),
    });
    assert.deepEqual(env.store.getSubscription('zcode:s').on, ['done']);
    assert.equal(env.store.getSubscription('zcode:s').once, true);

    const c = env.store.submitTask({
      host: 'zcode', action: 'create', input: { prompt: 'x' }, sessionRef: null,
      notifyOn: ['done', 'attention'], now: env.clock.now(),
    });
    assert.equal(env.store.listWatchedSessions().length, 1);
    env.store.completeTask({
      taskId: c.taskId, ok: true, result: { creation: 'created', session: 'zcode:new' }, now: env.clock.now(),
    });
    assert.deepEqual(env.store.getSubscription('zcode:new').on, ['done', 'attention']);
    const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:new' });
    assert.equal(r.woke, true);
    assert.equal(env.store.getSubscription('zcode:new'), null); // once 已结束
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
    // webhook 正文不含问题原文（细节由 webhook 接入方用 events 自取）。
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
    env.store.watchSession({ sessionRef: 'zcode:a', on: ['done', 'attention'], now: env.clock.now() });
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
    env.store.watchSession({ sessionRef: 'zcode:s1', on: ['done', 'attention'], now: env.clock.now() });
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

test('hub 端到端：create --notify-on done 挂订阅，桥报 idle（带 kind 的 attention 未订）只叫醒做完', async () => {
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
      notifyOn: ['done'],
    });
    assert.equal(res.body.status, 'done');
    const task = ctx.hub.getTask(res.body.taskId);
    assert.equal(task.awaitingIdle, true);
    assert.equal(task.sessionRef, 'zcode:s1');
    assert.deepEqual(ctx.hub.store.getSubscription('zcode:s1').on, ['done']);

    // notifyOn 只接受 create/send 与已知类别。
    const bad = await ctx.post('/api/call', {
      host: 'zcode', action: 'list', input: {}, waitMs: 0, notifyOn: ['done'],
    });
    assert.equal(bad.status, 400);

    // 未订 attention：审批事件不叫醒；随后 idle → 叫醒。
    await bridge.postEvent([{ type: 'session.needs_attention', session: 'zcode:s1', data: { kind: 'approval' } }]);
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
    assert.equal(fake.callCount, 1);
    assert.equal(ctx.hub.store.getSubscription('zcode:s1'), null); // once 已结束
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

// ---- 02.A 配置读取优先级：Windows 逐项注册表优先、非 Windows 只读环境（全用桩）------

test('02.A resolveWebhookConfig：Windows 注册表胜出、缺失回退环境；非 Windows 只读环境', () => {
  const regBoth = (name) => {
    if (name === 'MSGBOX_WEBHOOK_URL') return 'https://reg.example/hook';
    if (name === 'MSGBOX_WEBHOOK_KEY') return 'reg-key-value';
    return null;
  };
  const both = {
    MSGBOX_WEBHOOK_URL: 'https://env.example/hook',
    MSGBOX_WEBHOOK_KEY: 'env-key',
  };

  // Windows：两处都有值 → 注册表胜出。
  let cfg = resolveWebhookConfig({ platform: 'win32', env: both, readRegistry: regBoth });
  assert.deepEqual(cfg, { url: 'https://reg.example/hook', key: 'reg-key-value' });

  // Windows：注册表只有 URL → key 回退进程环境。
  cfg = resolveWebhookConfig({
    platform: 'win32', env: both,
    readRegistry: (name) => (name === 'MSGBOX_WEBHOOK_URL' ? 'https://reg.example/hook' : null),
  });
  assert.deepEqual(cfg, { url: 'https://reg.example/hook', key: 'env-key' });

  // 非 Windows：绝不调用注册表，只读进程环境（解析为 {url, key}）。
  let regCalled = false;
  cfg = resolveWebhookConfig({
    platform: 'linux', env: both,
    readRegistry: () => { regCalled = true; return 'https://must-not-use/hook'; },
  });
  assert.equal(regCalled, false);
  assert.deepEqual(cfg, { url: 'https://env.example/hook', key: 'env-key' });

  // 注入值（测试用）逐项优先于注册表与环境。
  cfg = resolveWebhookConfig({
    platform: 'win32', url: 'https://injected.example/hook', key: 'injected-key',
    env: both, readRegistry: regBoth,
  });
  assert.deepEqual(cfg, { url: 'https://injected.example/hook', key: 'injected-key' });

  // 都不足 → null；空串视为缺失。
  assert.equal(resolveWebhookConfig({ platform: 'win32', env: {}, readRegistry: () => null }), null);
  assert.equal(
    resolveWebhookConfig({
      platform: 'win32', env: { MSGBOX_WEBHOOK_URL: '', MSGBOX_WEBHOOK_KEY: '' },
      readRegistry: () => null,
    }),
    null,
  );
});

test('02.6 注册表解析器：成功/缺失/异常均受控，输出不外泄', () => {
  const output = [
    '',
    'HKEY_CURRENT_USER\\Environment',
    '    MSGBOX_WEBHOOK_URL    REG_SZ    https://stub.example/hook',
    '    OTHER_VAR    REG_SZ    whatever',
    '',
  ].join('\r\n');
  const fakeExec = (exe, args) => {
    if (!Array.isArray(args) || args[3] !== 'MSGBOX_WEBHOOK_URL') {
      throw new Error('reg-not-found');
    }
    return output;
  };
  const read = createRegistryReader({ execFile: fakeExec });
  assert.equal(read('MSGBOX_WEBHOOK_URL'), 'https://stub.example/hook');
  assert.equal(read('MSGBOX_WEBHOOK_MISSING'), null); // reg 失败 → null 不抛错

  // 值缺失（REG_SZ 后为空）→ null。
  const emptyExec = () => 'HKEY_CURRENT_USER\\Environment\r\n    MSGBOX_WEBHOOK_KEY    REG_SZ    \r\n';
  const read2 = createRegistryReader({ execFile: emptyExec });
  assert.equal(read2('MSGBOX_WEBHOOK_KEY'), null);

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

// ---- 02.A 配置可刷新：TTL、失败即失效、换地址、4xx 有限重试、脱敏 --------------

/** 可变配置源 + 注册表桩：改 source 即模拟用户换地址/密钥，绝不读真实注册表。 */
function mutableReader(source) {
  return (name) => {
    if (name === 'MSGBOX_WEBHOOK_URL') return source.url;
    if (name === 'MSGBOX_WEBHOOK_KEY') return source.key;
    return null;
  };
}

test('02.A 缓存 TTL：窗口内仍用旧地址，到期后下一次发送用新地址/密钥', async () => {
  const store = new Store({ dbPath: ':memory:' });
  const log = makeLogCollector();
  const clock = createClock(3_000_000);
  const a = await startFakeWebhook();
  const b = await startFakeWebhook();
  const source = { url: a.url, key: 'key-A' };
  const wh = createWebhook({
    store, log, now: clock.now, platform: 'win32', env: {},
    reader: mutableReader(source), configTtlMs: 60_000, debounceMs: 0,
  });
  try {
    const r1 = await wh.onEvent({ type: 'agent.ask' });
    assert.equal(r1.woke, true);
    assert.equal(a.callCount, 1);
    assert.equal(a.requests[0].authorization, 'Bearer key-A');

    source.url = b.url;
    source.key = 'key-B';
    const r2 = await wh.onEvent({ type: 'agent.ask' }); // TTL 内：仍缓存 A
    assert.equal(r2.woke, true);
    assert.equal(a.callCount, 2);
    assert.equal(b.callCount, 0);

    clock.advance(60_000); // 到期
    const r3 = await wh.onEvent({ type: 'agent.ask' });
    assert.equal(r3.woke, true);
    assert.equal(b.callCount, 1);
    assert.equal(b.requests[0].authorization, 'Bearer key-B');
  } finally { store.close(); await a.stop(); await b.stop(); }
});

test('02.A 首次未配置（null 缓存）到期后补齐配置可恢复', async () => {
  const store = new Store({ dbPath: ':memory:' });
  const log = makeLogCollector();
  const clock = createClock(4_000_000);
  const a = await startFakeWebhook();
  const source = { url: null, key: null };
  const wh = createWebhook({
    store, log, now: clock.now, platform: 'win32', env: {},
    reader: mutableReader(source), configTtlMs: 60_000, debounceMs: 0,
  });
  try {
    const r1 = await wh.onEvent({ type: 'agent.ask' });
    assert.equal(r1.reason, 'unconfigured');
    assert.equal(log.entries.some((l) => l.code === 'webhook.unconfigured'), true);

    source.url = a.url;
    source.key = 'k';
    const r2 = await wh.onEvent({ type: 'agent.ask' }); // TTL 内仍缓存 null
    assert.equal(r2.reason, 'unconfigured');
    assert.equal(a.callCount, 0);

    clock.advance(60_000);
    const r3 = await wh.onEvent({ type: 'agent.ask' });
    assert.equal(r3.woke, true);
    assert.equal(a.callCount, 1);
  } finally { store.close(); await a.stop(); }
});

test('02.A 400 立即作废缓存：下一次重试用替换后的地址/密钥（不受 TTL 限制）', async () => {
  const store = new Store({ dbPath: ':memory:' });
  const log = makeLogCollector();
  const clock = createClock(5_000_000);
  const a = await startFakeWebhook({ respond: () => ({ status: 400 }) });
  const b = await startFakeWebhook({ respond: () => ({ status: 200 }) });
  const source = { url: a.url, key: 'key-A' };
  const wh = createWebhook({
    store, log, now: clock.now, platform: 'win32', env: {},
    reader: mutableReader(source), configTtlMs: 600_000, debounceMs: 0,
    backoffMs: () => 10,
  });
  try {
    const r = await wh.onEvent({ type: 'agent.ask' });
    assert.equal(r.reason, 'queued');
    assert.equal(a.callCount, 1);

    source.url = b.url;
    source.key = 'key-B';
    clock.advance(10); // 到重试时间，TTL 远未到
    const out = await wh.pump();
    assert.equal(out.sent, 1);
    assert.equal(b.callCount, 1);
    assert.equal(b.requests[0].authorization, 'Bearer key-B');
  } finally { store.close(); await a.stop(); await b.stop(); }
});

test('02.A 400/401/403/404：首次失败后最多额外重试 3 次，仍失败则 gave-up 终态', async () => {
  for (const status of [400, 401, 403, 404]) {
    const store = new Store({ dbPath: ':memory:' });
    const log = makeLogCollector();
    const clock = createClock(6_000_000);
    const fake = await startFakeWebhook({ respond: () => ({ status }) });
    const wh = createWebhook({
      store, log, url: fake.url, key: 'k', now: clock.now,
      debounceMs: 0, backoffMs: () => 10, configTtlMs: 60_000,
    });
    try {
      const r = await wh.onEvent({ type: 'agent.ask' });
      assert.equal(r.reason, 'queued');
      assert.equal(fake.callCount, 1);
      for (let i = 0; i < 5; i++) { clock.advance(20); await wh.pump(); }

      assert.equal(fake.callCount, 4, `status ${status}: 首次 + 3 次重试 = 4 次发送`);
      const row = store.db.prepare('SELECT * FROM webhook_queue ORDER BY id DESC LIMIT 1').get();
      assert.equal(row.status, 'gave-up');
      const gave = log.entries.find((l) => l.code === 'webhook.gave-up');
      assert.ok(gave, '记 webhook.gave-up');
      assert.equal(gave.httpStatus, status);
      assert.equal(gave.attempts, 4);
      const calls = fake.callCount;
      clock.advance(1000);
      await wh.pump();
      assert.equal(fake.callCount, calls, 'gave-up 后不再发送');
    } finally { store.close(); await fake.stop(); }
  }
});

test('02.A 同泵批次：前一条失败后，后一条发送重新取配置', async () => {
  const store = new Store({ dbPath: ':memory:' });
  const log = makeLogCollector();
  const clock = createClock(7_000_000);
  const a = await startFakeWebhook({ respond: () => ({ status: 400 }) });
  const b = await startFakeWebhook({ respond: () => ({ status: 200 }) });
  const source = { url: a.url, key: 'key-A' };
  const wh = createWebhook({
    store, log, now: clock.now, platform: 'win32', env: {},
    reader: mutableReader(source), configTtlMs: 600_000, debounceMs: 0,
    backoffMs: () => 10,
  });
  try {
    for (const dk of ['k1', 'k2']) {
      store.enqueueWebhook({
        dedupeKey: dk, payload: { type: 'agent.ask' }, now: clock.now(),
        dueAt: clock.now() + 1000, nextSendAt: clock.now(), attempts: 1,
      });
    }
    a.setRespond(() => { source.url = b.url; source.key = 'key-B'; return { status: 400 }; });

    const out = await wh.pump();
    assert.equal(a.callCount, 1);
    assert.equal(b.callCount, 1);
    assert.equal(out.sent, 1);
    assert.equal(out.failed, 1);
    assert.equal(b.requests[0].authorization, 'Bearer key-B');
  } finally { store.close(); await a.stop(); await b.stop(); }
});

test('02.A 5xx 与网络错误也使缓存失效；异常原文不进日志与队列', async () => {
  const ERR_MARK = 'ERR-SENTINEL-02a-network';
  // 网络错误：注入 fetchImpl 抛异常（原文含哨兵），换配置后成功。
  {
    const store = new Store({ dbPath: ':memory:' });
    const log = makeLogCollector();
    const clock = createClock(8_000_000);
    const source = { url: 'http://old.invalid/hook', key: 'old-key' };
    const used = [];
    let failNext = true;
    const fetchImpl = async (u) => {
      if (failNext) { failNext = false; throw new Error(ERR_MARK); }
      used.push(u);
      return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const wh = createWebhook({
      store, log, now: clock.now, platform: 'win32', env: {},
      reader: mutableReader(source), configTtlMs: 600_000, debounceMs: 0,
      backoffMs: () => 10, fetchImpl,
    });
    try {
      const r = await wh.onEvent({ type: 'agent.ask' });
      assert.equal(r.reason, 'queued'); // 网络错误入队
      source.url = 'http://new.invalid/hook';
      clock.advance(10);
      const out = await wh.pump();
      assert.equal(out.sent, 1);
      assert.deepEqual(used, ['http://new.invalid/hook']);
      const logText = JSON.stringify(log.entries);
      assert.equal(logText.includes(ERR_MARK), false, '异常原文不进日志');
      assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM webhook_queue').all()).includes(ERR_MARK), false);
    } finally { store.close(); }
  }
  // 5xx：换地址后下一次发送使用新配置。
  {
    const store = new Store({ dbPath: ':memory:' });
    const log = makeLogCollector();
    const clock = createClock(9_000_000);
    const a = await startFakeWebhook({ respond: () => ({ status: 500 }) });
    const b = await startFakeWebhook({ respond: () => ({ status: 200 }) });
    const source = { url: a.url, key: 'key-A' };
    const wh = createWebhook({
      store, log, now: clock.now, platform: 'win32', env: {},
      reader: mutableReader(source), configTtlMs: 600_000, debounceMs: 0,
      backoffMs: () => 10,
    });
    try {
      const r = await wh.onEvent({ type: 'agent.ask' });
      assert.equal(r.reason, 'queued');
      source.url = b.url;
      clock.advance(10);
      const out = await wh.pump();
      assert.equal(out.sent, 1);
      assert.equal(b.callCount, 1);
    } finally { store.close(); await a.stop(); await b.stop(); }
  }
});

test('02.A gave-up 日志与队列脱敏：URL/key 不出现，gave-up 仅含受控字段', async () => {
  const URL_MARK = 'URL-SENTINEL-02a';
  const KEY_MARK = 'KEY-SENTINEL-02a';
  const store = new Store({ dbPath: ':memory:' });
  const log = makeLogCollector();
  const clock = createClock(10_000_000);
  const fake = await startFakeWebhook({ respond: () => ({ status: 403 }) });
  const wh = createWebhook({
    store, log, url: `${fake.url}/${URL_MARK}`, key: KEY_MARK, now: clock.now,
    debounceMs: 0, backoffMs: () => 10, configTtlMs: 60_000,
  });
  try {
    await wh.onEvent({ type: 'agent.ask' });
    for (let i = 0; i < 5; i++) { clock.advance(20); await wh.pump(); }
    const gave = log.entries.find((l) => l.code === 'webhook.gave-up');
    assert.ok(gave);
    assert.deepEqual(Object.keys(gave).sort(), ['attempts', 'code', 'httpStatus']);
    const logText = JSON.stringify(log.entries);
    assert.equal(logText.includes(URL_MARK), false);
    assert.equal(logText.includes(KEY_MARK), false);
    const qText = JSON.stringify(store.db.prepare('SELECT * FROM webhook_queue').all());
    assert.equal(qText.includes(URL_MARK), false);
    assert.equal(qText.includes(KEY_MARK), false);
  } finally { store.close(); await fake.stop(); }
});

// ---- 票06：agent.notify 叫醒与受限短摘要 -------------------------------------

test('票06 agent.notify 一律叫醒（无 watch/活跃任务），summary 为截断后调用方文本', async () => {
  const env = await makeWebhookEnv();
  try {
    const eventId = env.store.appendEvent({
      type: 'agent.notify', sessionRef: null, at: env.clock.now(),
      data: { message: 'NOTIFY-MARKER-06' },
    });
    const r = await env.wh.onEvent({
      type: 'agent.notify', eventId, at: env.clock.now(),
      summary: '  汇报进度 \u0007 你好  ',
    });
    assert.equal(r.woke, true); // 无 session、无 watch 也叫醒
    await env.fake.waitFor(1);
    const body = env.fake.requests[0].body;
    assert.equal(body.type, 'agent.notify');
    assert.equal(body.session, null);
    // Cc 控制字符 \u0007 被去除；两端空格保留还是去除取决于实现（本票只要求去 Cc + 码点截断）。
    assert.equal(body.summary.includes('\u0007'), false);
    assert.equal(body.summary, '  汇报进度  你好  ');
    // 正文不含事件里的 message 原文摘要标记（只有 summary 是被允许的计算结果）。
    assert.equal(JSON.stringify(body).includes('NOTIFY-MARKER-06'), false);
  } finally { await env.stop(); }
});

test('票06 summary 先去 Unicode Cc 再按码点截前 200，不切代理对', async () => {
  const env = await makeWebhookEnv();
  try {
    // 100 个补充平面码点（😀 = 代理对）+ Cc 控制字符 + 伯数字。
    const emoji = '\u{1F600}'.repeat(120); // 120 个码点，>200 时截断
    const withCc = `A\u0000B${emoji}\u001F`;
    await env.wh.onEvent({ type: 'agent.notify', summary: withCc, at: env.clock.now() });
    await env.fake.waitFor(1);
    const summary = env.fake.requests[0].body.summary;
    // Cc 去除后应为 AB + 120 emoji = 122 码点（未超 200，不截断）。
    assert.equal([...summary].length, 122);
    assert.equal(summary.startsWith('AB'), true);
    assert.equal(/[\u0000-\u001F\u007F-\u009F]/.test(summary), false);
    // 超长：300 个中文码点 → 截前 200，且不切代理对。
    const env2 = await makeWebhookEnv();
    try {
      await env2.wh.onEvent({ type: 'agent.notify', summary: '中'.repeat(300), at: env2.clock.now() });
      await env2.fake.waitFor(1);
      const s2 = env2.fake.requests[0].body.summary;
      assert.equal([...s2].length, 200);
      assert.equal(s2, '中'.repeat(200));
    } finally { await env2.stop(); }
    // 代理对边界：201 个 emoji → 前 200 个码点，仍是完整 emoji（不切代理对）。
    const env3 = await makeWebhookEnv();
    try {
      await env3.wh.onEvent({ type: 'agent.notify', summary: '\u{1F600}'.repeat(201), at: env3.clock.now() });
      await env3.fake.waitFor(1);
      const s3 = env3.fake.requests[0].body.summary;
      assert.equal([...s3].length, 200);
      assert.equal(s3, '\u{1F600}'.repeat(200));
    } finally { await env3.stop(); }
  } finally { await env.stop(); }
});

test('票06 管线未提供 summary 时回退 WAKE_SUMMARY 默认短语；suggestedAction 用 eventId-1', async () => {
  const env = await makeWebhookEnv();
  try {
    const eventId = env.store.appendEvent({
      type: 'agent.notify', sessionRef: 'zcode:s9', at: env.clock.now(), data: { message: 'x' },
    });
    const r = await env.wh.onEvent({ type: 'agent.notify', sessionRef: 'zcode:s9', eventId });
    assert.equal(r.woke, true);
    await env.fake.waitFor(1);
    const body = env.fake.requests[0].body;
    assert.equal(body.summary, 'host agent reports a notification');
    assert.equal(body.suggestedAction, `msgbox events --since ${eventId - 1}`);
    const fetched = env.store.listEvents({ since: eventId - 1 });
    assert.ok(fetched.find((e) => e.id === eventId && e.type === 'agent.notify'));
  } finally { await env.stop(); }
});

test('票06 agent.notify 无 eventId 时 suggestedAction 回退 msgbox events；与 ask 防抖互不合并', async () => {
  const env = await makeWebhookEnv();
  try {
    await env.wh.onEvent({ type: 'agent.notify', sessionRef: 'zcode:s1', summary: 'n1' });
    await env.fake.waitFor(1);
    assert.equal(env.fake.requests[0].body.suggestedAction, 'msgbox events');
    // 同会话同类型防抖：紧接的第二条 notify 被合并。
    const r2 = await env.wh.onEvent({ type: 'agent.notify', sessionRef: 'zcode:s1', summary: 'n2' });
    assert.equal(r2.reason, 'debounced');
    // 不同类型（ask）不被 notify 防抖合并。
    const r3 = await env.wh.onEvent({ type: 'agent.ask', sessionRef: 'zcode:s1' });
    assert.equal(r3.woke, true);
    assert.equal(env.fake.callCount, 2);
    assert.deepEqual(env.fake.requests.map((r) => r.body.type), ['agent.notify', 'agent.ask']);
  } finally { await env.stop(); }
});

test('票06 其他事件 summary 仍受控：即使传入自由文本也不带入', async () => {
  const env = await makeWebhookEnv();
  try {
    await env.wh.onEvent({ type: 'agent.ask', summary: 'FREE-TEXT-SHOULD-NOT-LEAK-06' });
    await env.fake.waitFor(1);
    const body = env.fake.requests[0].body;
    assert.equal(body.summary, 'host agent asks a question');
    assert.equal(JSON.stringify(body).includes('FREE-TEXT-SHOULD-NOT-LEAK-06'), false);
  } finally { await env.stop(); }
});

test('票06 agent.notify 失败补发使用截断后正文，重试规则同票02', async () => {
  const store = new Store({ dbPath: ':memory:' });
  const log = makeLogCollector();
  const clock = createClock(11_000_000);
  const fake = await startFakeWebhook({ respond: () => ({ status: 500 }) });
  const long = '通'.repeat(300);
  const wh = createWebhook({
    store, log, url: fake.url, key: 'k', now: clock.now,
    debounceMs: 0, backoffMs: () => 10, configTtlMs: 60_000,
  });
  try {
    const r = await wh.onEvent({ type: 'agent.notify', summary: long });
    assert.equal(r.reason, 'queued');
    await fake.waitFor(1);
    const queued = store.findQueuedWebhookByKey('|agent.notify');
    assert.ok(queued);
    const cleaned = '通'.repeat(200);
    assert.equal(queued.payload.summary, cleaned);
    assert.equal([...queued.payload.summary].length, 200);
    assert.equal(queued.payload.type, 'agent.notify');
    // 队列不含 URL/key。
    assert.equal(JSON.stringify(queued.payload).includes(fake.url), false);

    // 固化为真实补发：推进到 backoff(1)=10ms，改成功响应后 pump。
    fake.setRespond(() => ({ status: 200 }));
    clock.advance(10);
    const out = await wh.pump();
    assert.equal(out.sent, 1);
    await fake.waitFor(2);
    const retried = fake.requests[1].body;
    assert.equal(retried.type, 'agent.notify');
    assert.equal(retried.summary, cleaned, '补发正文＝首次清洗后正文');
    assert.equal([...retried.summary].length, 200);
    assert.equal(store.findQueuedWebhookByKey('|agent.notify'), null); // 已发出
  } finally { store.close(); await fake.stop(); }
});

test('票06 hub /api/notify → 入库 agent.notify → 假 webhook POST 截断后摘要', async () => {
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    webhook: {
      url: fake.url, key: 'notify-key', debounceMs: 60_000,
      backoffMs: (n) => 50 * 2 ** (n - 1),
    },
  });
  try {
    const message = '汇报：' + '进'.repeat(300) + '\u0000尾';
    const res = await ctx.post('/api/notify', { message, session: 'zcode:s1', to: 'webhook' });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    const evs = ctx.hub.listEvents();
    const notify = evs.find((e) => e.type === 'agent.notify');
    assert.ok(notify);
    assert.equal(notify.sessionRef, 'zcode:s1');
    // 原始 message（含 Cc 与超长）完整入库；webhook 侧才截断。
    assert.equal(notify.data.message, message);

    await fake.waitFor(1, { timeoutMs: 3000 });
    const body = fake.requests[0].body;
    assert.equal(body.type, 'agent.notify');
    // 去 Cc（\u0000）→ '汇报：'+'进'×300+'尾' → 码点截前 200 = '汇报：'+'进'×197。
    assert.equal(body.summary, '汇报：' + '进'.repeat(197));
    assert.equal([...body.summary].length, 200);
    assert.equal(body.suggestedAction, `msgbox events --since ${notify.id - 1}`);
  } finally {
    await ctx.stop();
    await fake.stop();
  }
});

// ---- 暂停 vs 做完（2026-11-19）--------------------------------------------------

test('暂停：idle 带 background>0 不叫醒、不消耗 once；之后真停下才叫醒并结束 once', async () => {
  const env = await makeWebhookEnv();
  try {
    const s = 'zcode:sess_p';
    env.store.watchSession({ sessionRef: s, on: ['done'], once: true, now: env.clock.now() });
    const p = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now(), data: { kind: 'stop', background: 2 } });
    const r = await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: p, background: 2 });
    assert.equal(r.woke, false);
    assert.equal(r.reason, 'paused');
    assert.ok(env.log.entries.some((l) => l.code === 'webhook.paused'));
    assert.equal(env.store.isSessionWatched(s), true, 'once not consumed by a pause');

    env.clock.advance(120_000);
    const d = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now(), data: { kind: 'stop', background: 0 } });
    assert.equal((await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: d, background: 0 })).woke, true);
    assert.equal(env.store.isSessionWatched(s), false);
    assert.equal(env.fake.callCount, 1);
  } finally { await env.stop(); }
});

test('去重边界只算真停下：暂停前的 notify 仍吸收后面那次做完', async () => {
  const env = await makeWebhookEnv();
  try {
    const s = 'zcode:sess_q';
    env.store.watchSession({ sessionRef: s, now: env.clock.now() });
    const n = env.store.appendEvent({ type: 'agent.notify', sessionRef: s, at: env.clock.now() });
    await env.wh.onEvent({ type: 'agent.notify', sessionRef: s, eventId: n, summary: '做完了' });
    env.clock.advance(1_000);
    const p = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now(), data: { background: 1 } });
    assert.equal((await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: p, background: 1 })).reason, 'paused');
    env.clock.advance(1_000);
    const d = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now() });
    assert.equal((await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: d })).reason, 'absorbed');
  } finally { await env.stop(); }
});

test('暂停兜底：停下等后台超过时长仍没新状态事件，pump 叫醒一次（专用摘要），不重复', async () => {
  const env = await makeWebhookEnv({ pausedFallbackMs: 10_000 });
  try {
    const s = 'zcode:sess_r';
    env.store.watchSession({ sessionRef: s, on: ['done'], once: true, now: env.clock.now() });
    env.store.watchSession({ sessionRef: 'zcode:sess_other', on: ['attention'], now: env.clock.now() });
    const p = env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now(), data: { background: 1 } });
    env.store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:sess_other', at: env.clock.now(), data: { background: 1 } });
    await env.wh.onEvent({ type: 'session.idle', sessionRef: s, eventId: p, background: 1 });

    env.clock.advance(9_000);
    assert.equal(await env.wh.checkPaused(), 0, 'not yet');
    env.clock.advance(2_000);
    assert.equal(await env.wh.checkPaused(), 1);
    assert.equal(env.fake.callCount, 1, 'attention-only subscriber is not woken');
    assert.equal(env.fake.requests[0].body.summary, 'session paused for background tasks and has not resumed');
    assert.equal(env.store.isSessionWatched(s), true, 'fallback does not consume once');
    env.clock.advance(120_000);
    assert.equal(await env.wh.checkPaused(), 0, 'once per paused event');

    // 有了新的状态事件（真停下）就不再算暂停。
    env.store.appendEvent({ type: 'session.idle', sessionRef: s, at: env.clock.now() });
    assert.deepEqual(env.store.listStalePaused({ now: env.clock.now() + 1e9, olderThanMs: 0 }), []);
  } finally { await env.stop(); }
});

test('hub /api/session-state：由最近状态事件推出阶段', async () => {
  const ctx = await startHub();
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'zcode-bridge' });
    const get = (ref) => ctx.post(`/api/session-state?session=${encodeURIComponent(ref)}`, undefined, { method: 'GET', raw: '' });
    assert.equal((await get('zcode:sess_s')).body.phase, 'unknown');
    await ctx.post('/bridge/event', { bridgeId: 'zcode-bridge', events: [{ type: 'session.idle', session: 'zcode:sess_s', data: { kind: 'stop', background: 3 } }] });
    let r = await get('zcode:sess_s');
    assert.equal(r.body.phase, 'paused');
    assert.equal(r.body.lastEvent.background, 3);
    await ctx.post('/bridge/event', { bridgeId: 'zcode-bridge', events: [{ type: 'session.needs_attention', session: 'zcode:sess_s' }] });
    assert.equal((await get('zcode:sess_s')).body.phase, 'waiting-you');
    await ctx.post('/bridge/event', { bridgeId: 'zcode-bridge', events: [{ type: 'session.idle', session: 'zcode:sess_s' }] });
    r = await get('zcode:sess_s');
    assert.equal(r.body.phase, 'stopped');
    assert.equal(r.body.subscription, null);
    assert.equal((await get('bad ref')).status, 400);
  } finally { await ctx.stop(); }
});
