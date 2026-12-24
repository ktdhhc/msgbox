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

test('一个会话被 webhook 和两个 Claude 会话同时订阅：做完时各自收到；once 只结束自己那条', async () => {
  const env = await setup();
  const { ctx, fake } = env;
  try {
    const w1 = await ctx.post('/api/watch', { session: S });
    assert.equal(w1.body.subscriber, 'webhook');
    await ctx.post('/api/watch', { session: S, subscriber: PM, on: ['done', 'attention'], once: true });
    const w3 = await ctx.post('/api/watch', { session: S, subscriber: PM2 });
    assert.deepEqual(w3.body.subscribers, ['webhook', PM, PM2]);

    const list = await ctx.post(`/api/watches?session=${S}`, undefined, { method: 'GET' });
    assert.deepEqual(list.body.watches.map((w) => [w.subscriber, w.on, w.once]),
      [['webhook', ['done'], false], [PM, ['done', 'attention'], true], [PM2, ['done'], false]]);

    // 等审批：只有订了 attention 的 PM 收到。
    const att = ctx.hub.store.appendEvent({ type: 'session.needs_attention', sessionRef: S, at: env.clock.now(), data: { kind: 'approval' } });
    const ra = await ctx.hub.webhook.onEvent({ type: 'session.needs_attention', sessionRef: S, eventId: att, kind: 'approval' });
    assert.equal(ra.peer, true);
    assert.equal(ra.woke, false);
    assert.equal(fake.callCount, 0);
    const [a] = remindersTo(ctx, PM);
    assert.match(a.input.prompt, /^ZCode 会话 zcode:s1 在等审批（你订阅了它的等审批\/提问提醒）。/);
    assert.match(a.input.prompt, /msgbox recv --kind attention --from zcode:s1 --as claude:local_pm1\n/);
    assert.equal(ctx.hub.store.getSubscription(S, PM).once, true, 'attention 不结束含 done 的 once');

    // 做完：三方都收到；PM 的 once 结束，另外两条还在。
    const idle = ctx.hub.store.appendEvent({ type: 'session.idle', sessionRef: S, at: env.clock.now(), data: {} });
    const r = await ctx.hub.webhook.onEvent({ type: 'session.idle', sessionRef: S, eventId: idle });
    assert.equal(r.woke, true);
    assert.deepEqual(r.results.map((x) => [x.subscriber, x.result]), [['webhook', 'woke'], [PM, 'peer'], [PM2, 'peer']]);
    await fake.waitFor(1);
    assert.equal(fake.requests[0].body.session, S);
    assert.match(remindersTo(ctx, PM2)[0].input.prompt, /这一轮做完了/);
    assert.match(remindersTo(ctx, PM2)[0].input.prompt, /--kind done/);
    assert.deepEqual(ctx.hub.store.listSubscriptions(S).map((s) => s.subscriber), ['webhook', PM2]);

    // 事件记下各订阅者的结论；talks 里能看到提醒。
    const ev = ctx.hub.store.recentEvents({ limit: 5 }).find((e) => e.id === idle);
    assert.equal(ev.wake, 'woke');
    assert.equal(ev.wakeDetail.length, 3);
    const talks = await ctx.post(`/api/talks?session=${PM2}`, undefined, { method: 'GET' });
    assert.deepEqual(talks.body.talks.map((t) => t.kind), ['done']);
  } finally { await env.stop(); }
});

test('替别人挂和取消：一个会话替 webhook 接入方挂订阅；取消只动指定订阅者，--all 全取消', async () => {
  const env = await setup();
  const { ctx } = env;
  try {
    await ctx.post('/api/watch', { session: S, subscriber: 'webhook', on: ['attention'] });
    await ctx.post('/api/watch', { session: S, subscriber: PM });
    const u = await ctx.post('/api/unwatch', { session: S, subscriber: PM });
    assert.equal(u.body.removed, 1);
    assert.deepEqual(u.body.subscribers, ['webhook']);
    await ctx.post('/api/watch', { session: S, subscriber: PM2 });
    const all = await ctx.post('/api/unwatch', { session: S, all: true });
    assert.equal(all.body.removed, 2);
    assert.deepEqual(all.body.subscribers, []);

    // 订阅者不合法：不是会话、调度员宿主的会话、订阅自己。
    for (const subscriber of ['产品经理', 'webhook:x', S]) {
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
    assert.deepEqual(r.results.map((x) => [x.subscriber, x.result]), [[PM, 'absorbed'], ['webhook', 'woke']]);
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
        { sessionRef: 'zcode:old', subscriber: 'webhook', on: ['done'], once: false, createdAt: 5 });
      store.watchSession({ sessionRef: 'zcode:old', subscriber: PM, now: 6 });
      assert.equal(store.listSubscriptions('zcode:old').length, 2);
    } finally { store.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('订阅提醒携带上下文：审批工具与选项、出错中断穿透 done/attention/background>0、正常完成附摘要、后台超时附任务名', async () => {
  const clock = createClock(12_000_000);
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    clock,
    webhook: { url: fake.url, key: 'k', debounceMs: 1000, pausedFallbackMs: 1000, recheckSession: null },
  });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'z', version: '0.4.6', capabilities: [] });
    await ctx.post('/api/watch', { session: S, subscriber: PM, on: ['done'] });
    await ctx.post('/api/watch', { session: S, subscriber: PM2, on: ['attention'] });

    // 1) 审批带工具、原因与选项 → PM2 收到完整详情
    await ctx.post('/bridge/event', {
      bridgeId: 'z',
      events: [{
        type: 'session.needs_attention',
        session: S,
        at: clock.now(),
        data: { kind: 'approval', tool: 'Bash', detail: '运行 rm -rf dist', options: ['允许一次', '拒绝'] },
      }],
    });
    await new Promise((r) => setTimeout(r, 30));
    const attMsg = remindersTo(ctx, PM2)[0];
    assert.ok(attMsg);
    assert.match(attMsg.input.prompt, /在等审批/);
    assert.match(attMsg.input.prompt, /工具：Bash；说明：运行 rm -rf dist/);
    assert.match(attMsg.input.prompt, /可选项：允许一次 \/ 拒绝/);

    // 2) 模型报错中断（即使 background=2，也穿透 paused 且同时通知只订 done 的 PM 和只订 attention 的 PM2）
    clock.advance(2000);
    await ctx.post('/bridge/event', {
      bridgeId: 'z',
      events: [{
        type: 'session.idle',
        session: S,
        at: clock.now(),
        data: { kind: 'error', error: 'rate_limit_exceeded', background: 2, backgroundTasks: ['subagent:a'], summary: '刚改完一半' },
      }],
    });
    await new Promise((r) => setTimeout(r, 30));
    const pmErr = remindersTo(ctx, PM).find((t) => t.input.prompt.includes('因出错中断了'));
    const pm2Err = remindersTo(ctx, PM2).find((t) => t.input.prompt.includes('因出错中断了'));
    assert.ok(pmErr, '只订 done 的订阅者也收到出错中断');
    assert.ok(pm2Err, '只订 attention 的订阅者也收到出错中断');
    assert.match(pmErr.input.prompt, /错误原因：rate_limit_exceeded/);
    assert.match(pmErr.input.prompt, /未结束后台任务：2 个（subagent:a）/);
    assert.match(pmErr.input.prompt, /中断前最后回复：刚改完一半/);

    // 3) 正常完成带最后回复摘要
    clock.advance(2000);
    await ctx.post('/bridge/event', {
      bridgeId: 'z',
      events: [{
        type: 'session.idle',
        session: S,
        at: clock.now(),
        data: { kind: 'stop', background: 0, summary: '已修复登录并跑通 12 个测试' },
      }],
    });
    await new Promise((r) => setTimeout(r, 30));
    const doneMsg = remindersTo(ctx, PM).find((t) => t.input.prompt.includes('已修复登录并跑通 12 个测试'));
    assert.ok(doneMsg);
    assert.match(doneMsg.input.prompt, /这一轮做完了/);
    assert.match(doneMsg.input.prompt, /最后回复摘要：已修复登录并跑通 12 个测试/);

    // 4) 暂停等后台超时兜底：保留原事件里的后台任务名与最后回复摘要
    clock.advance(2000);
    await ctx.post('/bridge/event', {
      bridgeId: 'z',
      events: [{
        type: 'session.idle',
        session: S,
        at: clock.now(),
        data: { kind: 'stop', background: 2, backgroundTasks: ['subagent:research', 'Bash'], summary: '已派两个后台子代理' },
      }],
    });
    await new Promise((r) => setTimeout(r, 30));
    clock.advance(2000);
    await ctx.hub.webhook.pump();
    const staleMsg = remindersTo(ctx, PM).find((t) => t.input.prompt.includes('停下等后台任务很久了'));
    assert.ok(staleMsg);
    assert.match(staleMsg.input.prompt, /后台任务：2 个（subagent:research、Bash）/);
    assert.match(staleMsg.input.prompt, /停下前最后回复：已派两个后台子代理/);
  } finally { await ctx.stop(); await fake.stop(); }
});
