// peer.test.js — 各方直接沟通（0.4.0 去角色）：会话之间直接派活，回报“从哪来回哪去”，
// 没有来处的给用户，webhook 接入方派的回 webhook；talks 可查。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';

const SHORT_WAIT = { callWaitDefaultMs: 300, callWaitMaxMs: 2000 };

function api(ctx, route, opts = {}) {
  return ctx.post(route, opts.body ?? {}, { method: opts.method ?? 'POST' });
}

test('会话直接派活：对方的 notify/ask 送回发送方会话，不叫醒 webhook 接入方；talks 可查', async () => {
  const ctx = await startHub(SHORT_WAIT);
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }) },
  });
  try {
    const sent = await api(ctx, '/api/call', {
      body: {
        host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: '去修登录' },
        fromSession: 'claude:local_a', waitMs: 2000,
      },
    });
    assert.equal(sent.body.status, 'done');
    assert.equal(sent.body.hop, 1);

    const n = await api(ctx, '/api/notify', { body: { message: '登录修好了', session: 'zcode:s1' } });
    assert.equal(n.body.ok, true);
    assert.equal(n.body.to, 'claude:local_a');
    assert.equal(n.body.routedTo, 'claude:local_a');
    const q = await api(ctx, '/api/ask', { body: { message: '要不要顺便改注册？', session: 'zcode:s1' } });
    assert.equal(q.body.routedTo, 'claude:local_a');

    const events = ctx.hub.listEvents().filter((e) => e.type.startsWith('agent.'));
    assert.deepEqual(events.map((e) => e.data.routedTo), ['claude:local_a', 'claude:local_a']);

    // to=webhook 强制送 webhook 接入方；旧角色名和只说宿主没有会话的都不是地址。
    const forced = await api(ctx, '/api/notify', { body: { message: '给 webhook', session: 'zcode:s1', to: 'webhook' } });
    assert.equal((await api(ctx, '/api/notify', { body: { message: 'x', session: 'zcode:s1', to: 'dispatcher' } })).status, 400);
    assert.equal(forced.body.to, 'webhook');
    assert.equal(forced.body.routedTo, undefined);
    const bad = await api(ctx, '/api/notify', { body: { message: 'x', session: 'zcode:s1', to: 'pm' } });
    assert.equal(bad.status, 400);
    const self = await api(ctx, '/api/notify', { body: { message: 'x', session: 'zcode:s1', to: 'zcode:s1' } });
    assert.equal(self.status, 400, '不能回报给自己');

    const talks = await api(ctx, '/api/talks', { method: 'GET' });
    assert.equal(talks.body.ok, true);
    assert.deepEqual(talks.body.talks.map((t) => t.kind), ['message', 'report', 'question']);
    const [first, report, question] = talks.body.talks;
    assert.equal(first.from.address, 'claude:local_a');
    assert.equal(first.from.name, 'Claude Code 会话');
    assert.equal(first.to.session, 'zcode:s1');
    assert.equal(first.text, '去修登录');
    assert.equal(report.to.session, 'claude:local_a');
    assert.equal(report.from.address, 'zcode:s1');
    assert.equal(report.from.name, 'ZCode 会话');
    assert.equal(report.text, '登录修好了');
    assert.equal(report.hop, 2, '回报是原链的下一跳');
    assert.equal(report.chainId, first.chainId);
    assert.equal(report.delivery, 'pending'); // 没有 Claude 桥：排队等送达
    assert.equal(question.text, '要不要顺便改注册？');

    const only = await api(ctx, '/api/talks?session=claude:local_b', { method: 'GET' });
    assert.deepEqual(only.body.talks, []);
  } finally {
    await bridge.stop?.();
    await ctx.stop();
  }
});

test('之后 webhook 接入方又给这个会话派活：回报回到 webhook；没有来处的回报给用户', async () => {
  const ctx = await startHub(SHORT_WAIT);
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }) },
  });
  try {
    await api(ctx, '/api/call', {
      body: {
        host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'A' },
        fromSession: 'claude:local_a', waitMs: 2000,
      },
    });
    await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'B' }, waitMs: 2000 },
    });
    const n = await api(ctx, '/api/notify', { body: { message: '做完', session: 'zcode:s1' } });
    assert.equal(n.body.to, 'webhook');
    assert.equal(n.body.routedTo, undefined);

    // 用户交代的（from 用户）回给用户。
    await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'send', from: '用户', input: { session: 'zcode:s2', prompt: 'C' }, waitMs: 2000 },
    });
    const n2 = await api(ctx, '/api/notify', { body: { message: '做完', session: 'zcode:s2' } });
    assert.equal(n2.body.to, 'user');
    assert.ok(Number.isInteger(n2.body.noticeId));

    // 从没收到过转发的会话（用户自己在里面交代的）：给用户。
    const n3 = await api(ctx, '/api/ask', { body: { message: '要哪种？', session: 'zcode:s3' } });
    assert.equal(n3.body.to, 'user');
    // 没带会话的回报也给用户。
    const n4 = await api(ctx, '/api/notify', { body: { message: '无来处' } });
    assert.equal(n4.body.to, 'user');

    const inbox = await api(ctx, '/api/inbox', { method: 'GET' });
    assert.deepEqual(inbox.body.notices.map((x) => x.kind).sort(), ['ask', 'report', 'report']);
  } finally {
    await bridge.stop?.();
    await ctx.stop();
  }
});
