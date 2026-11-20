// roles.test.js — 各方身份：角色表与别名、转发正文附身份说明、握手声明角色、/api/whoami。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import {
  DEFAULT_ROLES, identityFooter, resolveRole, roleForHost, withIdentityFooter,
} from '../src/roles.js';

test('角色表：正式名、别名、id 都能认出，宿主默认映射', () => {
  assert.equal(resolveRole('调度员').role, 'dispatcher');
  assert.equal(resolveRole('调度bot').role, 'dispatcher');
  assert.equal(resolveRole(' grok BOT ').role, 'dispatcher');
  assert.equal(resolveRole('产品经理').role, 'pm');
  assert.equal(resolveRole('claude code').role, 'pm');
  assert.equal(resolveRole('施工方').role, 'builder');
  assert.equal(resolveRole('builder').role, 'builder');
  assert.equal(resolveRole('路人'), null);
  assert.equal(roleForHost('zcode').name, '施工方');
  assert.equal(roleForHost('claude').name, '产品经理');
  assert.equal(roleForHost('grok').name, '调度员');
  assert.equal(roleForHost('other'), null);
});

test('身份说明：ZCode 给命令完整路径，Claude 给插件工具；只附一次', () => {
  const z = identityFooter({ host: 'zcode', fromRole: 'dispatcher' });
  assert.match(z, /这条消息由调度员经 msgbox 转发，你在 msgbox 里的身份是施工方/);
  assert.match(z, /node .+msgbox\.mjs notify/);
  assert.match(z, /whoami/);
  assert.doesNotMatch(z, /agent/i, '不点名任何宿主里的 agent');
  const c = identityFooter({ host: 'claude', fromRole: 'pm' });
  assert.match(c, /由产品经理经 msgbox 转发/);
  assert.match(c, /msgbox_notify/);
  const once = withIdentityFooter('做 X，完成后通知调度bot', { host: 'zcode', fromRole: 'dispatcher' });
  assert.equal(withIdentityFooter(once, { host: 'zcode', fromRole: 'dispatcher' }), once);
  assert.ok(once.startsWith('做 X，完成后通知调度bot\n'));
  assert.equal(DEFAULT_ROLES.find((r) => r.role === 'dispatcher').name, '调度员');
});

async function call(ctx, body) {
  const r = await ctx.post('/api/call', { waitMs: 0, ...body });
  assert.equal(r.status, 200);
  return ctx.hub.getTask(r.body.taskId);
}

test('/api/call：send/create 正文附说明，from 决定发送方；identity:false 与其他动作不附', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    const sent = await call(ctx, { host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'P' } });
    assert.ok(sent.input.prompt.startsWith('P\n'));
    assert.match(sent.input.prompt, /由调度员经 msgbox 转发/);

    const fromPm = await call(ctx, { host: 'claude', action: 'send', from: 'pm', input: { session: 'claude:local_x', prompt: 'P' } });
    assert.match(fromPm.input.prompt, /由产品经理经 msgbox 转发，你在 msgbox 里的身份是产品经理/);

    const unknownFrom = await call(ctx, { host: 'zcode', action: 'create', from: 'nobody', input: { prompt: 'P' } });
    assert.match(unknownFrom.input.prompt, /由调度员经 msgbox 转发/);

    const off = await call(ctx, { host: 'zcode', action: 'send', identity: false, input: { session: 'zcode:sess_a', prompt: 'P' } });
    assert.equal(off.input.prompt, 'P');

    const read = await call(ctx, { host: 'zcode', action: 'read', input: { session: 'zcode:sess_a', view: 'summary' } });
    assert.equal(read.input.prompt, undefined);
  } finally { await ctx.stop(); }
});

test('hub 关闭身份说明时正文原样', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000), config: { identityFooter: false } });
  try {
    const sent = await call(ctx, { host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'P' } });
    assert.equal(sent.input.prompt, 'P');
  } finally { await ctx.stop(); }
});

test('握手声明角色；/api/hosts 与 /api/whoami 给出角色、别名和在线宿主', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'zcode-bridge', version: '1', capabilities: [], role: 'builder' });
    await ctx.post('/bridge/hello', { host: 'claude', bridgeId: 'claude-bridge', version: '1', capabilities: [] });
    await ctx.post('/bridge/hello', { host: 'newhost', bridgeId: 'new-bridge', version: '1', capabilities: [], role: 'nonsense' });

    // 心跳（pull）不能把握手声明的角色抹掉。
    await ctx.post('/bridge/pull', { bridgeId: 'zcode-bridge', waitMs: 0 });
    const hosts = await ctx.post('/api/hosts', undefined, { method: 'GET' });
    const byId = Object.fromEntries(hosts.body.hosts.map((h) => [h.bridgeId, h.role]));
    assert.deepEqual(byId, { 'zcode-bridge': 'builder', 'claude-bridge': 'pm', 'new-bridge': null });

    const who = await ctx.post('/api/whoami?host=zcode&session=zcode:sess_a', undefined, { method: 'GET' });
    assert.equal(who.status, 200);
    assert.deepEqual(who.body.you, { host: 'zcode', session: 'zcode:sess_a', role: 'builder', name: '施工方' });
    const d = who.body.roles.find((r) => r.role === 'dispatcher');
    assert.equal(d.name, '调度员');
    assert.ok(d.aliases.includes('调度bot'));
    const b = who.body.roles.find((r) => r.role === 'builder');
    assert.deepEqual(b.hosts, [{ host: 'zcode', online: true, via: 'bridge' }]);
    assert.deepEqual(d.hosts, [{ host: 'grok', online: false, via: 'webhook' }], '未配置 webhook 时调度员不可达');

    const anon = await ctx.post('/api/whoami', undefined, { method: 'GET' });
    assert.equal(anon.body.you.role, 'dispatcher');

    const bad = await ctx.post('/api/whoami?session=evil%0A', undefined, { method: 'GET' });
    assert.equal(bad.status, 400);
  } finally { await ctx.stop(); }
});
