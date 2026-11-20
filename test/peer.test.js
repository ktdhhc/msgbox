// peer.test.js — 各方直接沟通：产品经理 ↔ 施工方不经调度员，回报送回发送方会话，调度员用 talks 查。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { identityFooter, splitIdentityFooter } from '../src/roles.js';

const SHORT_WAIT = { callWaitDefaultMs: 300, callWaitMaxMs: 2000 };

function api(ctx, route, opts = {}) {
  return ctx.post(route, opts.body ?? {}, { method: opts.method ?? 'POST' });
}

test('身份说明：直接发来的消息写明发送方会话与回话命令；拆得回正文和发送方', () => {
  const f = identityFooter({ host: 'zcode', fromRole: 'pm', fromSession: 'claude:local_a' });
  assert.match(f, /msgbox recv --from 产品经理 --session claude:local_a --direct --as 施工方/);
  assert.match(f, /msgbox reply notify\|ask --to claude:local_a/);
  assert.equal(f.split('\n').length, 5); // 空行 + 开标签 + 两行 + 闭标签
  const split = splitIdentityFooter(`正文\n${f}`);
  assert.equal(split.body, '正文');
  assert.equal(split.fromRole, 'pm');
  // 调度员发的、或没带会话的，仍是原来的说明。
  assert.match(identityFooter({ host: 'zcode', fromRole: 'pm' }), /msgbox recv --from 产品经理 --as 施工方\nmsgbox reply notify\|ask --to 调度员/);
  const r = identityFooter({ host: 'claude', fromRole: 'builder', fromSession: 'zcode:s1', peerKind: 'notify' });
  assert.match(r, /msgbox recv --kind report --from 施工方 --session zcode:s1 --direct --as 产品经理\nmsgbox reply send zcode:s1/);
  // 旧格式记录照样拆得开。
  const old = splitIdentityFooter('旧正文\n\n---\n[msgbox] 这条消息由施工方经 msgbox 转发，你在 msgbox 里的身份是产品经理。\n汇报…');
  assert.deepEqual(old, { body: '旧正文', fromRole: 'builder' });
  assert.equal(splitIdentityFooter(`好了\n${r}`).fromRole, 'builder');
});

test('产品经理直接派活给施工方：施工方的 notify/ask 送回产品经理会话，不叫醒调度员；talks 可查', async () => {
  const ctx = await startHub(SHORT_WAIT);
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }) },
  });
  try {
    const sent = await api(ctx, '/api/call', {
      body: {
        host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: '去修登录' },
        from: 'pm', fromSession: 'claude:local_a', waitMs: 2000,
      },
    });
    assert.equal(sent.body.status, 'done');

    const n = await api(ctx, '/api/notify', { body: { message: '登录修好了', session: 'zcode:s1' } });
    assert.equal(n.body.ok, true);
    assert.equal(n.body.to, 'pm');
    assert.equal(n.body.routedTo, 'claude:local_a');
    const q = await api(ctx, '/api/ask', { body: { message: '要不要顺便改注册？', session: 'zcode:s1' } });
    assert.equal(q.body.routedTo, 'claude:local_a');

    const events = ctx.hub.listEvents().filter((e) => e.type.startsWith('agent.'));
    assert.deepEqual(events.map((e) => e.data.routedTo), ['claude:local_a', 'claude:local_a']);

    // 调度员 to=dispatcher 强制送调度员。
    const forced = await api(ctx, '/api/notify', { body: { message: '给调度员', session: 'zcode:s1', to: 'dispatcher' } });
    assert.equal(forced.body.routedTo, undefined);
    const bad = await api(ctx, '/api/notify', { body: { message: 'x', session: 'zcode:s1', to: 'pm' } });
    assert.equal(bad.status, 400);

    const talks = await api(ctx, '/api/talks', { method: 'GET' });
    assert.equal(talks.body.ok, true);
    assert.deepEqual(talks.body.talks.map((t) => t.kind), ['message', 'report', 'question']);
    const [first, report, question] = talks.body.talks;
    assert.equal(first.from.session, 'claude:local_a');
    assert.equal(first.from.name, '产品经理');
    assert.equal(first.to.session, 'zcode:s1');
    assert.equal(first.text, '去修登录');
    assert.equal(report.to.session, 'claude:local_a');
    assert.equal(report.from.name, '施工方');
    assert.equal(report.text, '登录修好了');
    assert.equal(report.delivery, 'pending'); // 没有 Claude 值班会话：排队等送达
    assert.equal(question.text, '要不要顺便改注册？');

    const only = await api(ctx, '/api/talks?session=claude:local_b', { method: 'GET' });
    assert.deepEqual(only.body.talks, []);
  } finally {
    await bridge.stop?.();
    await ctx.stop();
  }
});

test('之后调度员又给这个会话派活：回报回到调度员；发送方会话与角色不符的不认', async () => {
  const ctx = await startHub(SHORT_WAIT);
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }) },
  });
  try {
    await api(ctx, '/api/call', {
      body: {
        host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'A' },
        from: 'pm', fromSession: 'claude:local_a', waitMs: 2000,
      },
    });
    await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'B' }, waitMs: 2000 },
    });
    const n = await api(ctx, '/api/notify', { body: { message: '做完', session: 'zcode:s1' } });
    assert.equal(n.body.routedTo, undefined);

    // 自称产品经理却给了 zcode 会话：不认发送方会话。
    await api(ctx, '/api/call', {
      body: {
        host: 'zcode', action: 'send', input: { session: 'zcode:s2', prompt: 'C' },
        from: 'pm', fromSession: 'zcode:s9', waitMs: 2000,
      },
    });
    const n2 = await api(ctx, '/api/notify', { body: { message: '做完', session: 'zcode:s2' } });
    assert.equal(n2.body.routedTo, undefined);
  } finally {
    await bridge.stop?.();
    await ctx.stop();
  }
});
