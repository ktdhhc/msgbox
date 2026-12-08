// hosts.test.js — 0.4.0 宿主表与地址：称呼解析、显示名、转发说明 v2（三种格式都拆得开）、
// 用户自定义身份、握手声明能力、/api/hosts 与 /api/whoami。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import {
  DEFAULT_HOSTS, WEBHOOK, USER, displayName, footerV2, hasFooter, hostOf, isAddress, legacyRoleAddress,
  resolveName, splitFooter, withFooter,
} from '../src/hosts.js';

test('称呼解析：地址原样；不默认认角色名；用户；只说宿主的只给宿主', () => {
  assert.deepEqual(resolveName('zcode:sess_a'), { address: 'zcode:sess_a' });
  assert.equal(resolveName('调度员'), null, '不再默认把角色名指到某一方');
  assert.deepEqual(resolveName(' Web Hook '), { address: WEBHOOK });
  assert.deepEqual(resolveName('用户'), { address: USER });
  assert.equal(resolveName('产品经理'), null);
  assert.deepEqual(resolveName('claude code'), { host: 'claude' });
  assert.equal(resolveName('施工方'), null);
  assert.deepEqual(resolveName('dsh'), { host: 'dsh' });
  assert.deepEqual(resolveName('agy'), { host: 'antigravity' });
  assert.deepEqual(resolveName('Antigravity'), { host: 'antigravity' });
  assert.equal(displayName('antigravity:conv-1'), 'Antigravity 会话');
  assert.equal(DEFAULT_HOSTS.find((h) => h.host === 'antigravity').via, 'bridge');
  assert.equal(resolveName('路人'), null);
  assert.equal(resolveName(''), null);
  assert.equal(legacyRoleAddress('dispatcher'), WEBHOOK);
  assert.equal(legacyRoleAddress('pm'), 'claude');
  assert.equal(hostOf('claude:local_x'), 'claude');
  assert.equal(hostOf(WEBHOOK), WEBHOOK);
  assert.equal(hostOf('nope'), null);
  assert.ok(isAddress(USER) && isAddress(WEBHOOK) && isAddress('zcode:s1'));
  assert.ok(!isAddress('产品经理'));
  assert.equal(DEFAULT_HOSTS.find((h) => h.host === WEBHOOK).via, 'webhook');
});

test('用户自定义身份优先，可以层层指向；显示名用身份名', () => {
  const identities = [
    { name: '调度员', aliases: ['总管'], target: 'zcode:sess_boss' },
    { name: '前端', aliases: [], target: '调度员' },
    { name: '坏的', aliases: [], target: '坏的' },
  ];
  assert.deepEqual(resolveName('调度员', { identities }), { address: 'zcode:sess_boss', identity: '调度员' });
  assert.deepEqual(resolveName('总管', { identities }), { address: 'zcode:sess_boss', identity: '调度员' });
  assert.equal(resolveName('前端', { identities }).address, 'zcode:sess_boss');
  // 自己指自己：层数用完后按宿主表认不出 → null，不会死循环。
  assert.equal(resolveName('坏的', { identities }), null);
  assert.equal(displayName('zcode:sess_boss', { identities }), '调度员');
  assert.equal(displayName('zcode:sess_x'), 'ZCode 会话');
  assert.equal(displayName(WEBHOOK), 'Webhook 接入');
  assert.equal(displayName(USER), '用户');
});

test('说明 v2：发送方、收件方、种类、跳数、回话方式、CLI 写法；只附一次', () => {
  const f = footerV2({ from: WEBHOOK, to: 'zcode:sess_a', cli: 'node "/x/msgbox.mjs"' });
  assert.equal(f, [
    '', '<msgbox_reminder>',
    'msgbox recv --from webhook --as zcode:sess_a',
    'msgbox reply notify|ask   # 要求回报时才回',
    'msgbox := node "/x/msgbox.mjs"',
    '</msgbox_reminder>',
  ].join('\n'));
  assert.doesNotMatch(f, /agent/i, '不点名任何宿主里的 agent');

  const p = footerV2({ from: 'claude:local_a', to: 'zcode:s1', hop: 6, wrapUp: true });
  assert.match(p, /msgbox recv --from claude:local_a --as zcode:s1 --hop 6\nmsgbox reply send claude:local_a/);
  assert.match(p, /已第 6 跳，请收口/);

  const r = footerV2({ from: 'zcode:s1', to: 'claude:local_a', kind: 'notify', identities: [{ name: '施工A', target: 'zcode:s1' }] });
  assert.match(r, /msgbox recv --kind report --from zcode:s1（施工A） --as claude:local_a/);
  assert.match(r, /知会，不用回/);

  const u = footerV2({ from: 'zcode:s1', to: 'claude:local_a', kind: 'user-notice', noticeId: 7 });
  assert.match(u, /--kind user-notice .* --id 7/);
  assert.match(u, /msgbox reply ack 7/);
  assert.match(footerV2({ from: USER, to: 'zcode:s1' }), /--to 用户/);

  const once = withFooter('做 X', { from: WEBHOOK, to: 'zcode:s1' });
  assert.equal(withFooter(once, { from: WEBHOOK, to: 'zcode:s1' }), once);
  assert.ok(hasFooter(once));
});

test('拆说明：v2、v1（旧角色名）、更早的 [msgbox] 格式都拆得回正文和发送方', () => {
  const v2 = splitFooter(withFooter('正文', { from: 'claude:local_a', to: 'zcode:s1' }));
  assert.deepEqual(v2, { body: '正文', from: 'claude:local_a' });
  const v2name = splitFooter(withFooter('好', { from: 'zcode:s1', to: 'claude:x', identities: [{ name: '甲', target: 'zcode:s1' }] }));
  assert.equal(v2name.from, 'zcode:s1');
  const v1 = splitFooter('做 X\n\n<msgbox_reminder>\nmsgbox recv --from 调度员 --as 施工方\nmsgbox reply notify|ask --to 调度员\n</msgbox_reminder>');
  assert.deepEqual(v1, { body: '做 X', from: WEBHOOK });
  const v1pm = splitFooter('Y\n\n<msgbox_reminder>\nmsgbox recv --from 产品经理 --session claude:local_a --direct --as 施工方\n</msgbox_reminder>');
  assert.equal(v1pm.from, 'claude');
  const old = splitFooter('旧正文\n\n---\n[msgbox] 这条消息由施工方经 msgbox 转发，你在 msgbox 里的身份是产品经理。\n汇报…');
  assert.deepEqual(old, { body: '旧正文', from: 'zcode' });
  assert.deepEqual(splitFooter('没有说明'), { body: '没有说明', from: null });
});

async function call(ctx, body) {
  const r = await ctx.post('/api/call', { waitMs: 0, ...body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return ctx.hub.getTask(r.body.taskId);
}

test('/api/call：send/create 附说明 v2；发送方按 fromSession，否则 webhook / 用户；identity:false 与其他动作不附', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000), config: { cli: 'node "/x/msgbox.mjs"' } });
  try {
    const sent = await call(ctx, { host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'P' } });
    assert.ok(sent.input.prompt.startsWith('P\n'));
    assert.match(sent.input.prompt, /<msgbox_reminder>\nmsgbox recv --from webhook --as zcode:sess_a\n/);
    assert.match(sent.input.prompt, /msgbox := node "\/x\/msgbox.mjs"/);
    assert.equal(sent.fromAddr, WEBHOOK);
    assert.equal(sent.hop, 1);
    assert.ok(sent.chainId);

    const fromPm = await call(ctx, { host: 'claude', action: 'send', fromSession: 'claude:local_x', input: { session: 'claude:local_y', prompt: 'P' } });
    assert.match(fromPm.input.prompt, /msgbox recv --from claude:local_x --as claude:local_y/);
    assert.equal(fromPm.fromAddr, 'claude:local_x');

    const fromUser = await call(ctx, { host: 'zcode', action: 'create', from: '用户', input: { prompt: 'P' } });
    assert.match(fromUser.input.prompt, /msgbox recv --from user --as zcode:新会话/);

    const unknownFrom = await call(ctx, { host: 'zcode', action: 'create', from: 'nobody', input: { prompt: 'P' } });
    assert.match(unknownFrom.input.prompt, /msgbox recv --from webhook /);

    const off = await call(ctx, { host: 'zcode', action: 'send', identity: false, input: { session: 'zcode:sess_a', prompt: 'P' } });
    assert.equal(off.input.prompt, 'P');

    const read = await call(ctx, { host: 'zcode', action: 'read', input: { session: 'zcode:sess_a', view: 'summary' } });
    assert.equal(read.input.prompt, undefined);
  } finally { await ctx.stop(); }
});

test('转发记录：/api/overview 给出发送方、收件方地址与显示名、去掉说明的正文和送达情况；旧记录从正文推回', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    const a = await call(ctx, { host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: '改按钮颜色' } });
    // a 还没送达 sess_a，所以 sess_a 发出的 b 是新链第 1 跳。
    const b = await call(ctx, { host: 'claude', action: 'send', fromSession: 'zcode:sess_a', input: { session: 'claude:local_x', prompt: '验收一下' } });
    await call(ctx, { host: 'zcode', action: 'read', input: { session: 'zcode:sess_a', view: 'summary' } });

    // 模拟旧记录：没有 fromAddr / fromSession，只能从正文里的说明推回发送方。
    ctx.hub.store.db.prepare('UPDATE tasks SET fromAddr = NULL, fromSession = NULL, fromRole = NULL WHERE taskId = ?').run(b.taskId);
    ctx.hub.store.db.prepare("UPDATE tasks SET status = 'done', result = ? WHERE taskId = ?")
      .run(JSON.stringify({ status: 'rejected', reason: 'proto.sessionNotFound' }), a.taskId);

    const ov = await ctx.post('/api/overview', undefined, { method: 'GET' });
    const fw = ov.body.forwards;
    assert.equal(fw.length, 2, 'read 不算转发');
    const fa = fw.find((x) => x.taskId === a.taskId);
    const fb = fw.find((x) => x.taskId === b.taskId);
    assert.deepEqual(
      { from: fa.from, fromName: fa.fromName, to: fa.to, toName: fa.toName, text: fa.text, delivery: fa.delivery, reason: fa.reason },
      { from: WEBHOOK, fromName: 'Webhook 接入', to: 'zcode:sess_a', toName: 'ZCode 会话', text: '改按钮颜色', delivery: 'rejected', reason: 'proto.sessionNotFound' });
    assert.deepEqual(
      { from: fb.from, to: fb.to, text: fb.text, delivery: fb.delivery, hop: fb.hop },
      { from: 'zcode:sess_a', to: 'claude:local_x', text: '验收一下', delivery: 'pending', hop: 1 });
    assert.ok(Array.isArray(ov.body.table) && Array.isArray(ov.body.identities));
    assert.equal(ov.body.roles, undefined, '0.4.0 不再有角色表');
  } finally { await ctx.stop(); }
});

test('hub 关闭说明时正文原样', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000), config: { identityFooter: false } });
  try {
    const sent = await call(ctx, { host: 'zcode', action: 'send', input: { session: 'zcode:sess_a', prompt: 'P' } });
    assert.equal(sent.input.prompt, 'P');
  } finally { await ctx.stop(); }
});

test('身份：设置、按名字发、显示名、删除；指向认不出的拒绝', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    const set = await ctx.post('/api/identity', { name: '调度员', aliases: ['总管'], target: 'zcode:sess_boss', description: '统筹' });
    assert.equal(set.status, 200);
    assert.equal(set.body.identity.target, 'zcode:sess_boss');
    const host = await ctx.post('/api/identity', { name: '施工队', target: 'zcode' });
    assert.equal(host.body.identity.target, 'zcode', '只说宿主的存宿主');
    assert.equal((await ctx.post('/api/identity', { name: 'x', target: '不存在的谁' })).status, 400);
    assert.equal((await ctx.post('/api/identity', { name: '', target: 'webhook' })).status, 400);
    assert.equal((await ctx.post('/api/identity', { name: 'y', aliases: 'nope' })).status, 400);

    const list = await ctx.post('/api/identities', undefined, { method: 'GET' });
    assert.deepEqual(list.body.identities.map((i) => i.name).sort(), ['施工队', '调度员'].sort());

    // 回报写 to=总管：按身份解析到那个会话。
    const n = await ctx.post('/api/notify', { message: '好了', session: 'zcode:sess_w', to: '总管' });
    assert.equal(n.status, 200);
    assert.equal(n.body.to, 'zcode:sess_boss');
    const t = ctx.hub.getTask(n.body.taskId);
    assert.match(t.input.prompt, /--as zcode:sess_boss（调度员）/);

    const who = await ctx.post('/api/whoami?session=zcode:sess_boss', undefined, { method: 'GET' });
    assert.equal(who.body.you.name, '调度员');
    assert.deepEqual(who.body.you.identities, ['调度员']);

    const rm = await ctx.post('/api/identity', { name: '调度员', remove: true });
    assert.ok(rm.body.removed);
    // 删掉后“调度员”就谁也不是了：不再默认指到某一方。
    const g = await ctx.post('/api/notify', { message: 'x', session: 'zcode:sess_w', to: '调度员' });
    assert.equal(g.status, 400);
  } finally { await ctx.stop(); }
});

test('握手声明动作与事件；/api/hosts 与 /api/whoami 给出宿主表、身份和用户最近在哪', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    await ctx.post('/bridge/hello', {
      host: 'zcode', bridgeId: 'zcode-bridge', version: '1', capabilities: [],
      actions: ['send', 'read', 'interrupt', 'BAD ONE'], events: ['events.idle', 'events.userInput'],
    });
    await ctx.post('/bridge/hello', { host: 'claude', bridgeId: 'claude-bridge', version: '1', capabilities: [] });
    await ctx.post('/bridge/hello', { host: 'newhost', bridgeId: 'new-bridge', version: '1', capabilities: [] });

    // 心跳（pull）不能把握手声明的能力抹掉。
    await ctx.post('/bridge/pull', { bridgeId: 'zcode-bridge', waitMs: 0 });
    const hosts = await ctx.post('/api/hosts', undefined, { method: 'GET' });
    const byId = Object.fromEntries(hosts.body.hosts.map((h) => [h.bridgeId, h.actions]));
    assert.deepEqual(byId['zcode-bridge'], ['send', 'read', 'interrupt']);
    assert.ok(byId['claude-bridge'].includes('send') && !byId['claude-bridge'].includes('create'), '旧 Claude 桥按默认：不能新建');
    assert.equal(byId['new-bridge'], null);
    assert.ok(hosts.body.hosts.every((h) => h.role === undefined));
    const table = Object.fromEntries(hosts.body.table.map((h) => [h.host, h]));
    assert.equal(table.zcode.online, true);
    assert.deepEqual(table.zcode.events, ['events.idle', 'events.userInput']);
    assert.equal(table.webhook.via, 'webhook');
    assert.equal(table.webhook.online, false, '未配置 webhook 时不可达');
    assert.ok(!table.webhook.aliases.includes('调度员'), '不默认认角色名');
    assert.equal(table.newhost.actions, null, '不认识的宿主不拦');

    const who = await ctx.post('/api/whoami?host=zcode&session=zcode:sess_a', undefined, { method: 'GET' });
    assert.equal(who.status, 200);
    assert.deepEqual(who.body.you, { address: 'zcode:sess_a', host: 'zcode', name: 'ZCode 会话', identities: [] });
    assert.deepEqual(who.body.user, { lastInputAt: null, lastInput: null });

    const anon = await ctx.post('/api/whoami', undefined, { method: 'GET' });
    assert.equal(anon.body.you.address, WEBHOOK);

    const bad = await ctx.post('/api/whoami?session=evil%0A', undefined, { method: 'GET' });
    assert.equal(bad.status, 400);
  } finally { await ctx.stop(); }
});

test('能力声明：对方宿主没声明的动作当场拒绝 unsupported-by-host', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    const r = await ctx.post('/api/call', { host: 'claude', action: 'create', input: { prompt: 'P' }, waitMs: 0 });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'unsupported-by-host');
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'z', version: '1', capabilities: [], actions: ['send'] });
    const i = await ctx.post('/api/call', { host: 'zcode', action: 'interrupt', input: { session: 'zcode:s1' }, waitMs: 0 });
    assert.equal(i.body.error.code, 'unsupported-by-host');
    // 旧 ZCode 桥（不报动作）按默认：没有 interrupt。
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'z', version: '1', capabilities: [] });
    const j = await ctx.post('/api/call', { host: 'zcode', action: 'interrupt', input: { session: 'zcode:s1' }, waitMs: 0 });
    assert.equal(j.body.error.code, 'unsupported-by-host');
    const ok = await ctx.post('/api/call', { host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'x' }, waitMs: 0 });
    assert.equal(ok.status, 200);
    // 不认识的宿主不拦。
    const other = await ctx.post('/api/call', { host: 'other', action: 'interrupt', input: { session: 'other:s1' }, waitMs: 0 });
    assert.equal(other.status, 200);
  } finally { await ctx.stop(); }
});

test('send 投递方式：queue 谁都行；steer 要宿主声明 steer，否则 unsupported-by-host；别的值 invalid-input', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    const call = (host, delivery) => ctx.post('/api/call', {
      host, action: 'send', input: { session: `${host}:s1`, prompt: 'x', delivery }, waitMs: 0,
    });
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'z', version: '1', capabilities: [], actions: ['send'] });
    await ctx.post('/bridge/hello', { host: 'dsh', bridgeId: 'd', version: '1', capabilities: [], actions: ['send', 'steer'] });
    assert.equal((await call('zcode', 'queue')).status, 200);
    const z = await call('zcode', 'steer');
    assert.equal(z.status, 400);
    assert.equal(z.body.error.code, 'unsupported-by-host');
    const d = await call('dsh', 'steer');
    assert.equal(d.status, 200);
    const task = await ctx.post(`/api/task/${d.body.taskId}`, undefined, { method: 'GET' });
    assert.equal(task.body.task.input.delivery, 'steer', '投递方式原样交给桥');
    const bad = await call('dsh', 'now');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'invalid-input');
  } finally { await ctx.stop(); }
});
