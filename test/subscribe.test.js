// subscribe.test.js — 多方订阅：一个会话可被多方订阅；谁订就提醒谁；可以替别人挂或取消。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { startFakeWebhook } from './helpers/fake-webhook.js';

const PM = 'claude:local_pm1';
const PM2 = 'claude:local_pm2';
const S = 'zcode:s1';

async function setup() {
  const clock = createClock(9_000_000);
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    clock,
    callWaitDefaultMs: 300,
    callWaitMaxMs: 2000,
    webhook: { url: fake.url, key: 'sub-key', debounceMs: 60_000, backoffMs: (n) => 50 * 2 ** (n - 1) },
  });
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }) },
  });
  const stop = async () => { bridge.stop(); await ctx.stop(); await fake.stop(); };
  return { clock, fake, ctx, bridge, stop };
}

/** hub 代送进某个会话的提醒（订阅的做完/等处理）。 */
function remindersTo(ctx, session) {
  return ctx.hub.store.peerForwards({ limit: 100 })
    .filter((t) => t.sessionRef === session && (t.peerKind === 'done' || t.peerKind === 'attention'));
}

test('一个会话被调度员和两个产品经理会话同时订阅：做完时各自收到；once 只结束自己那条', async () => {
  const env = await setup();
  const { ctx, fake } = env;
  try {
    const w1 = await ctx.post('/api/watch', { session: S });
    assert.equal(w1.body.subscriber, 'dispatcher');
    await ctx.post('/api/watch', { session: S, subscriber: PM, on: ['done', 'attention'], once: true });
    const w3 = await ctx.post('/api/watch', { session: S, subscriber: PM2 });
    assert.deepEqual(w3.body.subscribers, ['dispatcher', PM, PM2]);

    const list = await ctx.post(`/api/watches?session=${S}`, undefined, { method: 'GET' });
    assert.deepEqual(list.body.watches.map((w) => [w.subscriber, w.on, w.once]),
      [['dispatcher', ['done'], false], [PM, ['done', 'attention'], true], [PM2, ['done'], false]]);

    // 等审批：只有订了 attention 的 PM 收到。
    const att = ctx.hub.store.appendEvent({ type: 'session.needs_attention', sessionRef: S, at: env.clock.now(), data: { kind: 'approval' } });
    const ra = await ctx.hub.webhook.onEvent({ type: 'session.needs_attention', sessionRef: S, eventId: att, kind: 'approval' });
    assert.equal(ra.peer, true);
    assert.equal(ra.woke, false);
    assert.equal(fake.callCount, 0);
    const [a] = remindersTo(ctx, PM);
    assert.match(a.input.prompt, /^施工方会话 zcode:s1 在等审批（你订阅了它的等审批\/提问提醒）。/);
    assert.match(a.input.prompt, /msgbox recv --kind attention --from 施工方 --session zcode:s1 --direct --as 产品经理/);
    assert.equal(ctx.hub.store.getSubscription(S, PM).once, true, 'attention 不结束含 done 的 once');

    // 做完：三方都收到；PM 的 once 结束，另外两条还在。
    const idle = ctx.hub.store.appendEvent({ type: 'session.idle', sessionRef: S, at: env.clock.now(), data: {} });
    const r = await ctx.hub.webhook.onEvent({ type: 'session.idle', sessionRef: S, eventId: idle });
    assert.equal(r.woke, true);
    assert.deepEqual(r.results.map((x) => [x.subscriber, x.result]), [['dispatcher', 'woke'], [PM, 'peer'], [PM2, 'peer']]);
    await fake.waitFor(1);
    assert.equal(fake.requests[0].body.session, S);
    assert.match(remindersTo(ctx, PM2)[0].input.prompt, /这一轮做完了/);
    assert.match(remindersTo(ctx, PM2)[0].input.prompt, /--kind done/);
    assert.deepEqual(ctx.hub.store.listSubscriptions(S).map((s) => s.subscriber), ['dispatcher', PM2]);

    // 事件记下各订阅者的结论；talks 里能看到提醒。
    const ev = ctx.hub.store.recentEvents({ limit: 5 }).find((e) => e.id === idle);
    assert.equal(ev.wake, 'woke');
    assert.equal(ev.wakeDetail.length, 3);
    const talks = await ctx.post(`/api/talks?session=${PM2}`, undefined, { method: 'GET' });
    assert.deepEqual(talks.body.talks.map((t) => t.kind), ['done']);
  } finally { await env.stop(); }
});

test('替别人挂和取消：产品经理替调度员挂订阅；取消只动指定订阅者，--all 全取消', async () => {
  const env = await setup();
  const { ctx } = env;
  try {
    await ctx.post('/api/watch', { session: S, subscriber: 'dispatcher', on: ['attention'] });
    await ctx.post('/api/watch', { session: S, subscriber: PM });
    const u = await ctx.post('/api/unwatch', { session: S, subscriber: PM });
    assert.equal(u.body.removed, 1);
    assert.deepEqual(u.body.subscribers, ['dispatcher']);
    await ctx.post('/api/watch', { session: S, subscriber: PM2 });
    const all = await ctx.post('/api/unwatch', { session: S, all: true });
    assert.equal(all.body.removed, 2);
    assert.deepEqual(all.body.subscribers, []);

    // 订阅者不合法：不是会话、调度员宿主的会话、订阅自己。
    for (const subscriber of ['产品经理', 'grok:x', S]) {
      const bad = await ctx.post('/api/watch', { session: S, subscriber });
      assert.equal(bad.status, 400, subscriber);
    }
  } finally { await env.stop(); }
});

test('去重按订阅者：施工方已回报过产品经理，做完不再提醒产品经理，调度员照常', async () => {
  const env = await setup();
  const { ctx, fake } = env;
  try {
    // 产品经理直接派活，并带 notifyOn：订阅者就是产品经理自己的会话。
    const sent = await ctx.post('/api/call', {
      host: 'zcode', action: 'send', input: { session: S, prompt: '修登录' },
      from: 'pm', fromSession: PM, notifyOn: ['done'], waitMs: 2000,
    });
    assert.equal(sent.body.status, 'done');
    assert.equal(ctx.hub.store.getSubscription(S, PM).once, true);
    assert.equal(ctx.hub.store.getSubscription(S), null, '没给调度员挂');
    await ctx.post('/api/watch', { session: S }); // 调度员也订

    const n = await ctx.post('/api/notify', { message: '修好了', session: S });
    assert.equal(n.body.routedTo, PM);
    const idle = ctx.hub.store.appendEvent({ type: 'session.idle', sessionRef: S, at: env.clock.now(), data: {} });
    const r = await ctx.hub.webhook.onEvent({ type: 'session.idle', sessionRef: S, eventId: idle });
    assert.deepEqual(r.results.map((x) => [x.subscriber, x.result]), [[PM, 'absorbed'], ['dispatcher', 'woke']]);
    await fake.waitFor(1);
    assert.equal(remindersTo(ctx, PM).length, 0);
  } finally { await env.stop(); }
});

test('暂停不提醒任何订阅者，兜底时各自提醒一次', async () => {
  const clock = createClock(9_000_000);
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    clock,
    webhook: { url: fake.url, key: 'k', debounceMs: 60_000, pausedFallbackMs: 1000, recheckSession: null },
  });
  try {
    ctx.hub.store.watchSession({ sessionRef: S, subscriber: PM, now: clock.now() });
    const id = ctx.hub.store.appendEvent({ type: 'session.idle', sessionRef: S, at: clock.now(), data: { background: 2 } });
    const r = await ctx.hub.webhook.onEvent({ type: 'session.idle', sessionRef: S, eventId: id, background: 2 });
    assert.equal(r.reason, 'paused');
    clock.advance(2000);
    await ctx.hub.webhook.pump();
    const [rem] = remindersTo(ctx, PM);
    assert.match(rem.input.prompt, /停下等后台任务很久了/);
    assert.equal(ctx.hub.store.recentEvents({ limit: 3 }).find((e) => e.id === id).wake, 'stale-peer');
    assert.equal(fake.callCount, 0);
  } finally { await ctx.stop(); await fake.stop(); }
});

test('旧库升级：单主键订阅表迁成 (会话, 订阅者)，旧订阅归调度员', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-sub-'));
  const dbPath = path.join(dir, 'old.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE watched_sessions (sessionRef TEXT PRIMARY KEY, createdAt INTEGER NOT NULL);
      INSERT INTO watched_sessions VALUES ('zcode:old', 5);`);
    db.close();
    const store = new Store({ dbPath });
    try {
      assert.deepEqual(store.getSubscription('zcode:old'),
        { sessionRef: 'zcode:old', subscriber: 'dispatcher', on: ['done'], once: false, createdAt: 5 });
      store.watchSession({ sessionRef: 'zcode:old', subscriber: PM, now: 6 });
      assert.equal(store.listSubscriptions('zcode:old').length, 2);
    } finally { store.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
