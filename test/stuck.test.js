// stuck.test.js — 离线排队兜底：宿主没有在线的派活桥、任务排队太久时提醒调度员（host.stuck）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { startFakeWebhook } from './helpers/fake-webhook.js';

const MIN = 60_000;

async function setup() {
  const clock = createClock(50_000_000);
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    clock,
    callWaitDefaultMs: 100,
    callWaitMaxMs: 500,
    config: { taskLifetimeMs: 24 * 60 * MIN },
    webhook: { url: fake.url, key: 'stuck-key', debounceMs: 1000, backoffMs: (n) => 50 * 2 ** (n - 1) },
  });
  return { clock, fake, ctx, stop: async () => { await ctx.stop(); await fake.stop(); } };
}

const stuckEvents = (ctx) => ctx.hub.store.recentEvents({ limit: 50 }).filter((e) => e.type === 'host.stuck');

test('Claude 没有在线的派活桥：任务排队超过 5 分钟才提醒调度员，2 小时内不重复，恢复后清零', async () => {
  const env = await setup();
  const { ctx, fake, clock } = env;
  try {
    // 只报事件的桥不算派活桥。
    await ctx.post('/bridge/hello', { host: 'claude', bridgeId: 'claude-events', version: '1', capabilities: ['events'] });
    await ctx.post('/api/call', { host: 'claude', action: 'send', input: { session: 'claude:local_a', prompt: 'hi' }, waitMs: 0 });
    await ctx.post('/api/call', { host: 'claude', action: 'send', input: { session: 'claude:local_b', prompt: 'hi' }, waitMs: 0 });

    clock.advance(4 * MIN);
    await ctx.post('/bridge/hello', { host: 'claude', bridgeId: 'claude-events', version: '1', capabilities: ['events'] });
    await ctx.hub.webhook.pump();
    assert.equal(stuckEvents(ctx).length, 0, '不到 5 分钟不提醒');

    clock.advance(2 * MIN);
    await ctx.hub.webhook.pump();
    await fake.waitFor(1);
    const [ev] = stuckEvents(ctx);
    assert.equal(ev.data.host, 'claude');
    assert.equal(ev.data.queued, 2);
    assert.equal(ev.wake, 'woke');
    const body = fake.requests[0].body;
    assert.equal(body.type, 'host.stuck');
    assert.match(body.summary, /Claude \(产品经理\) duty session is offline; 2 queued task\(s\)/);
    assert.equal(body.suggestedAction, 'msgbox status');

    clock.advance(60 * MIN);
    await ctx.hub.webhook.pump();
    assert.equal(stuckEvents(ctx).length, 1, '2 小时内不重复提醒');

    clock.advance(61 * MIN);
    await ctx.hub.webhook.pump();
    await fake.waitFor(2);
    assert.equal(stuckEvents(ctx).length, 2, '仍没恢复，2 小时后再提醒一次');

    // 派活桥上线、领走任务：不再提醒；之后再离线排队，重新计时提醒。
    const duty = startFakeBridge({
      hub: { port: ctx.port, token: ctx.token }, host: 'claude', bridgeId: 'claude-bridge',
      capabilities: ['sessions.read', 'sessions.send'],
      handlers: { send: () => ({ ok: true, result: { status: 'accepted' } }) },
    });
    const deadline = Date.now() + 3000;
    while (ctx.hub.store.queuedByHost({ now: clock.now() }).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctx.hub.store.queuedByHost({ now: clock.now() }).length, 0);
    await ctx.hub.webhook.pump();
    assert.equal(stuckEvents(ctx).length, 2);
    duty.stop();
  } finally {
    await env.stop();
  }
});

test('有在线派活桥时，排队再久也不提醒；桥不能上报 host.stuck', async () => {
  const env = await setup();
  const { ctx, clock } = env;
  try {
    // 派活桥在线（一直有心跳）但还没领：排队 10 分钟也不提醒。
    const hello = () => ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'zcode-bridge', version: '1', capabilities: ['sessions.read'] });
    await hello();
    await ctx.post('/api/call', { host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'hi' }, waitMs: 0 });
    clock.advance(10 * MIN);
    await hello();
    assert.equal(ctx.hub.store.queuedByHost({ now: clock.now() })[0]?.queued, 1);
    await ctx.hub.webhook.pump();
    assert.equal(stuckEvents(ctx).length, 0);

    const r = await ctx.post('/bridge/event', { bridgeId: 'zcode-bridge', events: [{ type: 'host.stuck', data: { host: 'zcode', queued: 9 } }] });
    assert.equal(r.status, 200);
    assert.equal(stuckEvents(ctx).length, 0, '桥上报的 host.stuck 被跳过');
  } finally {
    await env.stop();
  }
});
