// ui.test.js — 管理页：静态文件免令牌但校验 Host；/api/overview 要令牌；每条事件记下叫醒结论。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import { Store } from '../src/store.js';
import { createWebhook } from '../src/webhook.js';
import { startFakeWebhook } from './helpers/fake-webhook.js';

test('GET /ui 与 /ui/app.js 不需要令牌，带安全头；错误 Host 拒绝', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    const page = await ctx.post('/ui', undefined, { method: 'GET', token: null, raw: '' });
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.headers['content-security-policy'], /script-src 'self'/);
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.match(String(page.body), /msgbox 控制台/);

    const root = await ctx.post('/', undefined, { method: 'GET', token: null, raw: '' });
    assert.equal(root.status, 200);

    const js = await ctx.post('/ui/app.js', undefined, { method: 'GET', token: null, raw: '' });
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /javascript/);

    const badHost = await ctx.post('/ui', undefined, { method: 'GET', token: null, raw: '', host: 'evil.example:80' });
    assert.notEqual(badHost.status, 200);

    // 页面不提供数据：其他路径仍要令牌。
    const noTok = await ctx.post('/api/overview', undefined, { method: 'GET', token: null, raw: '' });
    assert.equal(noTok.status, 401);
  } finally { await ctx.stop(); }
});

test('/api/overview 返回桥、订阅、最近事件（新→旧）及叫醒结论', async () => {
  const fake = await startFakeWebhook();
  const ctx = await startHub({ clock: createClock(5_000_000), webhook: { url: fake.url, key: 'k' } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'zcode-bridge', version: '9.9.9', capabilities: [] });
    await ctx.post('/api/watch', { session: 'zcode:sess_a', on: ['done'] });
    await ctx.post('/bridge/event', { bridgeId: 'zcode-bridge', events: [{ type: 'session.idle', session: 'zcode:sess_a', data: { kind: 'stop', background: 2 } }] });
    await ctx.post('/bridge/event', { bridgeId: 'zcode-bridge', events: [{ type: 'session.idle', session: 'zcode:sess_b', data: { kind: 'stop', background: 0 } }] });
    // 叫醒决策是 fire-and-forget，给它一拍。
    await new Promise((r) => setTimeout(r, 50));

    const r = await ctx.post('/api/overview?limit=50', undefined, { method: 'GET', raw: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.hosts[0].version, '9.9.9');
    assert.equal(r.body.watches[0].sessionRef, 'zcode:sess_a');
    const ids = r.body.events.map((e) => e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
    const a = r.body.events.find((e) => e.sessionRef === 'zcode:sess_a');
    const b = r.body.events.find((e) => e.sessionRef === 'zcode:sess_b');
    assert.equal(a.wake, 'paused');
    assert.equal(b.wake, 'no-interest');
    assert.equal(typeof r.body.webhookConfigured, 'boolean');

    const bad = await ctx.post('/api/overview?limit=0', undefined, { method: 'GET', raw: '' });
    assert.equal(bad.status, 400);
  } finally { await ctx.stop(); await fake.stop(); }
});

test('叫醒结论落到事件上：woke / absorbed / 兜底 stale-woke', async () => {
  const store = new Store({ dbPath: ':memory:' });
  const clock = createClock(1_000_000);
  const fake = await startFakeWebhook();
  const wh = createWebhook({
    store, log: () => {}, url: fake.url, key: 'k', now: clock.now, debounceMs: 0, pausedFallbackMs: 1000,
  });
  try {
    store.watchSession({ sessionRef: 'zcode:a', on: ['done'], now: clock.now() });
    const e1 = store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:a', at: clock.now(), data: { background: 0 } });
    await wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a', eventId: e1, background: 0 });

    clock.advance(10);
    const n = store.appendEvent({ type: 'agent.notify', sessionRef: 'zcode:a', at: clock.now(), data: { message: 'hi' } });
    await wh.onEvent({ type: 'agent.notify', sessionRef: 'zcode:a', eventId: n, summary: 'hi' });
    clock.advance(10);
    const e2 = store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:a', at: clock.now(), data: { background: 0 } });
    await wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a', eventId: e2, background: 0 });

    clock.advance(10);
    const e3 = store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:a', at: clock.now(), data: { background: 1 } });
    await wh.onEvent({ type: 'session.idle', sessionRef: 'zcode:a', eventId: e3, background: 1 });
    clock.advance(5000);
    await wh.checkPaused();

    const byId = new Map(store.recentEvents({ limit: 10 }).map((e) => [e.id, e.wake]));
    assert.equal(byId.get(e1), 'woke');
    assert.equal(byId.get(n), 'woke');
    assert.equal(byId.get(e2), 'absorbed');
    assert.equal(byId.get(e3), 'stale-woke');
  } finally {
    store.close();
    await fake.stop();
  }
});

test('暂停复查：桥说后台已归零 → 补记停下事件、按做完叫醒；兜底结论落库，重启不重复', async () => {
  const store = new Store({ dbPath: ':memory:' });
  const clock = createClock(10_000_000);
  const fake = await startFakeWebhook();
  const mk = (recheckSession) => createWebhook({
    store, log: () => {}, url: fake.url, key: 'k', now: clock.now, debounceMs: 0,
    pausedFallbackMs: 60 * 60 * 1000, recheckAfterMs: 10 * 60 * 1000, recheckSession,
  });
  try {
    // A：已订阅，旧插件误报后台 6；复查说已归零。
    store.watchSession({ sessionRef: 'zcode:a', on: ['done'], now: clock.now() });
    const ea = store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:a', at: clock.now(), data: { background: 6 } });
    // B：没订阅，同样误报；复查后只纠正状态、不叫醒。
    const eb = store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:b', at: clock.now(), data: { background: 2 } });
    // C：已订阅，复查说还在跑后台 → 不动，等 60 分钟兜底。
    store.watchSession({ sessionRef: 'zcode:c', on: ['done'], now: clock.now() });
    const ec = store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:c', at: clock.now(), data: { background: 1 } });

    const asked = [];
    const wh = mk(async (ref) => { asked.push(ref); return ref === 'zcode:c' ? { background: 1, status: 'idle' } : { background: 0, status: 'idle' }; });
    clock.advance(11 * 60 * 1000);
    assert.equal(await wh.checkPaused(), 1);
    assert.deepEqual(asked.sort(), ['zcode:a', 'zcode:b', 'zcode:c']);
    const evs = store.recentEvents({ limit: 20 });
    const wake = new Map(evs.map((e) => [e.id, e.wake]));
    assert.equal(wake.get(ea), 'stale-resolved');
    assert.equal(wake.get(eb), 'stale-resolved');
    const fixA = evs.find((e) => e.sessionRef === 'zcode:a' && e.data?.kind === 'recheck');
    const fixB = evs.find((e) => e.sessionRef === 'zcode:b' && e.data?.kind === 'recheck');
    assert.equal(fixA.wake, 'woke');
    assert.equal(fixB.wake, 'no-interest');
    assert.equal(fake.callCount, 1);

    // 10 分钟内不重复问桥。
    asked.length = 0;
    await wh.checkPaused();
    assert.deepEqual(asked, []);

    // C 到 60 分钟兜底一次；换一个新 webhook 实例（模拟 hub 重启）也不再重复。
    clock.advance(60 * 60 * 1000);
    await wh.checkPaused();
    assert.equal(store.recentEvents({ limit: 20 }).find((e) => e.id === ec).wake, 'stale-woke');
    assert.equal(fake.callCount, 2);
    const wh2 = mk(async () => ({ background: 1, status: 'idle' }));
    await wh2.checkPaused();
    assert.equal(fake.callCount, 2);
  } finally {
    store.close();
    await fake.stop();
  }
});

test('ZCode 重启（握手 hostPid 变了）：之前暂停的 ZCode 会话补记停下并按订阅叫醒；插件更新（pid 不变）不动', async () => {
  const fake = await startFakeWebhook();
  const clock = createClock(5_000_000);
  const ctx = await startHub({ clock, webhook: { url: fake.url, key: 'k', debounceMs: 0, recheckSession: null } });
  const hello = (hostPid) => ctx.post('/bridge/hello', {
    host: 'zcode', bridgeId: 'zcode-bridge', version: '0.3.7', capabilities: [], role: 'builder', hostPid,
  });
  const idle = (session, background) => ctx.post('/bridge/event', {
    bridgeId: 'zcode-bridge', events: [{ type: 'session.idle', session, data: { kind: 'stop', background } }],
  });
  const tick = () => new Promise((r) => setTimeout(r, 50));
  try {
    // 第一次见到 pid：不知道 ZCode 何时启动，不回 hostStartedAt。
    const first = await hello(111);
    assert.equal(first.body.hostStartedAt, undefined);
    await ctx.post('/api/watch', { session: 'zcode:sess_a', on: ['done'] });
    await idle('zcode:sess_a', 3); // 已订阅、暂停
    await idle('zcode:sess_b', 1); // 没订阅、暂停
    await idle('zcode:sess_c', 0); // 真停下，不受影响
    await tick();
    assert.equal(fake.callCount, 0, 'sess_a 暂停、sess_b 和 sess_c 没订阅，都不叫醒');
    const before = fake.callCount;

    // 插件更新：插件进程换了，主进程 pid 不变 → 什么都不动。
    clock.advance(60_000);
    const same = await hello(111);
    assert.equal(same.body.hostStartedAt, undefined);
    await tick();
    assert.equal(fake.callCount, before);

    // ZCode 重启：pid 变了 → 回 hostStartedAt，暂停的会话补记 kind=restart 停下事件。
    clock.advance(60_000);
    const again = await hello(222);
    assert.equal(again.body.hostStartedAt, clock.now());
    await tick();
    const ov = await ctx.post('/api/overview', undefined, { method: 'GET' });
    const restartEv = (ref) => ov.body.events.find((e) => e.sessionRef === ref && e.data?.kind === 'restart');
    assert.equal(restartEv('zcode:sess_a').wake, 'woke');
    assert.equal(restartEv('zcode:sess_b').wake, 'no-interest');
    assert.equal(restartEv('zcode:sess_c'), undefined);
    const last = fake.requests.at(-1).body;
    assert.equal(last.session, 'zcode:sess_a');
    assert.match(last.summary, /host restarted/);
    assert.equal(ctx.hub.getBridge('zcode-bridge').hostPid, 222);

    // 之后的心跳 hello 继续回同一个 hostStartedAt，不重复补记。
    clock.advance(15_000);
    const beat = await hello(222);
    assert.equal(beat.body.hostStartedAt, again.body.hostStartedAt);
    await tick();
    const ov2 = await ctx.post('/api/overview', undefined, { method: 'GET' });
    assert.equal(ov2.body.events.filter((e) => e.data?.kind === 'restart').length, 2);
  } finally {
    await ctx.stop();
    await fake.stop();
  }
});
