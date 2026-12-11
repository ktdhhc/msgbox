// ui-02.test.js — 会话票：/api/overview 的逐会话待投递计数 queuedBySession。
// 只算有明确 sessionRef、动作 create/send、状态 queued 且未过期的 Hub 任务；
// 已领取、已结束（含宿主回执 delivery:queued 的历史记录）、已过期、没有会话引用的都不算。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';

const overview = (ctx) => ctx.post('/api/overview', undefined, { method: 'GET', raw: '' });

test('/api/overview queuedBySession 逐会话计数，领取后减少', async () => {
  const clock = createClock(1_000_000);
  const ctx = await startHub({ clock });
  const store = ctx.hub.store;
  const t0 = clock.now();
  try {
    // A 有两条待投递；第二条晚 2 秒入队，便于只领取其中一条。
    store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'p1' },
      sessionRef: 'zcode:sess_a', now: t0,
    });
    clock.advance(2000);
    const t1 = clock.now();
    store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'p2' },
      sessionRef: 'zcode:sess_a', now: t1,
    });
    // B 有一条；D 用 create（有明确 sessionRef）验证 create 也算。
    store.submitTask({
      host: 'claude', action: 'send', input: { session: 'claude:sess_b', prompt: 'p3' },
      sessionRef: 'claude:sess_b', now: t1,
    });
    store.submitTask({
      host: 'dsh', action: 'create', input: { prompt: 'p4' }, sessionRef: 'dsh:sess_d', now: t1,
    });

    // 对照：已结束（宿主回执 delivery:queued 的历史记录）不算。
    const done = store.submitTask({
      host: 'claude', action: 'send', input: { session: 'claude:sess_b', prompt: 'old' },
      sessionRef: 'claude:sess_b', now: t1,
    });
    store.completeTask({
      taskId: done.taskId, requestId: done.requestId, ok: true, result: { delivery: 'queued' }, now: t1,
    });
    // 对照：已领取（没人领回）不算。
    store.submitTask({
      host: 'codex', action: 'send', input: { session: 'codex:sess_c', prompt: 'claimed' },
      sessionRef: 'codex:sess_c', now: t1,
    });
    const claimed = store.claimTasks({
      bridgeId: 'codex-bridge', host: 'codex', sessions: ['codex:sess_c'], now: t1,
    });
    assert.equal(claimed.length, 1);
    // 对照：已过期、非 create/send、被扣下、没有会话引用都不算。
    store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'expired' },
      sessionRef: 'zcode:sess_a', now: t0 - 30_000,
    });
    store.submitTask({
      host: 'zcode', action: 'list', input: {}, sessionRef: 'zcode:sess_a', now: t1,
    });
    store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'held' },
      sessionRef: 'zcode:sess_a', heldReason: 'test', now: t1,
    });
    store.submitTask({
      host: 'zcode', action: 'create', input: { prompt: 'no-session' }, now: t1,
    });

    const first = await overview(ctx);
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.deepEqual(first.body.queuedBySession, {
      'zcode:sess_a': 2, 'claude:sess_b': 1, 'dsh:sess_d': 1,
    });
    // 既有 overview 字段照旧。
    for (const key of ['table', 'identities', 'hosts', 'watches', 'events', 'forwards', 'phases', 'notices', 'held']) {
      assert.ok(key in first.body, `overview 缺少既有字段 ${key}`);
    }

    // 领取 A 的一条（只领早入队的那条），A 的计数减到 1，B/D 不变。
    const one = store.claimTasks({
      bridgeId: 'zcode-bridge', host: 'zcode', sessions: ['zcode:sess_a'], now: t0 + 1000,
    });
    assert.equal(one.length, 1);
    const second = await overview(ctx);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body.queuedBySession, {
      'zcode:sess_a': 1, 'claude:sess_b': 1, 'dsh:sess_d': 1,
    });
  } finally {
    await ctx.stop();
  }
});

test('/api/overview 没有待投递任务时 queuedBySession 为空对象', async () => {
  const ctx = await startHub({ clock: createClock(2_000_000) });
  try {
    const r = await overview(ctx);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.queuedBySession, {});
  } finally {
    await ctx.stop();
  }
});
