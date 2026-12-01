// v040.test.js — 0.4.0 新机制：给用户（待通知 → 最近输入的会话转告 → 已完成）、防死循环（跳数、
// 扣下、放行 / 丢弃）、停稳、宿主原生会话间消息的提醒、新事件只收受控字段。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';

const MIN = 60_000;
const SHORT_WAIT = { callWaitDefaultMs: 300, callWaitMaxMs: 3000 };

async function hello(ctx, extra = {}) {
  const r = await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'z', version: '1', capabilities: [], ...extra });
  assert.equal(r.status, 200);
}
const event = (ctx, events, bridgeId = 'z') => ctx.post('/bridge/event', { bridgeId, events });
const userInput = (ctx, session, data = {}) => event(ctx, [{ type: 'user.input', session, at: ctx.clock.now(), data }]);
const notices = (ctx) => ctx.hub.store.listNotices({ limit: 100 });
const flush = () => new Promise((r) => setTimeout(r, 20));
const tasksInto = (ctx, session, kind) => ctx.hub.store.db
  .prepare("SELECT taskId FROM tasks WHERE sessionRef = ? AND COALESCE(peerKind,'') = ? ORDER BY rowid")
  .all(session, kind).map((r) => ctx.hub.getTask(r.taskId));

test('给用户：没人输入过先叫 webhook 接入方；用户在会话里打字后，到点转进那里；接着打字记已完成', async () => {
  const clock = createClock(10_000_000);
  const ctx = await startHub({ clock });
  try {
    await hello(ctx, { actions: ['send', 'read', 'toast'] });
    const n = await ctx.post('/api/notify', { message: '活干完了', session: 'zcode:s3' });
    assert.equal(n.body.to, 'user');
    await flush();
    let x = ctx.hub.store.getNotice(n.body.noticeId);
    // 没配 webhook：叫不醒 webhook 接入方，但记已试过一次。
    assert.equal(x.status, 'notified');
    assert.equal(x.notifiedTo, 'webhook');
    assert.equal(x.attempts, 1);

    await userInput(ctx, 'zcode:u1', { inputOrigin: 'desktop' });
    await ctx.hub.notices.tick();
    assert.equal(ctx.hub.store.getNotice(x.id).attempts, 1, '还没到提醒间隔');
    clock.advance(31 * MIN);
    await ctx.hub.notices.tick();
    x = ctx.hub.store.getNotice(x.id);
    assert.equal(x.notifiedTo, 'zcode:u1');
    assert.equal(x.attempts, 2);
    const [t] = tasksInto(ctx, 'zcode:u1', 'user-notice');
    assert.match(t.input.prompt, /^【给用户的回报】来自 ZCode 会话（zcode:s3）：\n活干完了\n/);
    assert.match(t.input.prompt, new RegExp(`msgbox ack ${x.id}`));
    assert.match(t.input.prompt, /--kind user-notice --from zcode:s3 --as zcode:u1 --id \d+/);
    assert.equal(t.hop, null, '转告不算跳');
    // 对方宿主声明了 toast：顺带弹一条系统通知（正文截短，不带链接）。
    const toast = ctx.hub.store.db.prepare("SELECT taskId FROM tasks WHERE action = 'toast'").all();
    assert.equal(toast.length, 1);

    clock.advance(MIN);
    await userInput(ctx, 'zcode:u1');
    x = ctx.hub.store.getNotice(x.id);
    assert.equal(x.status, 'done');
    assert.equal(x.doneBy, 'user-input');
  } finally { await ctx.stop(); }
});

test('给用户：来源会话就是用户最近输入的地方 → 直接已完成；转进别处的可 ack；ack 不存在的 404', async () => {
  const clock = createClock(10_000_000);
  const ctx = await startHub({ clock });
  try {
    await hello(ctx);
    await userInput(ctx, 'zcode:u1');
    const a = await ctx.post('/api/ask', { message: '要哪种？', session: 'zcode:u1' });
    await flush();
    const na = ctx.hub.store.getNotice(a.body.noticeId);
    assert.equal(na.status, 'done');
    assert.equal(na.doneBy, 'seen-in-source');

    const b = await ctx.post('/api/notify', { message: '好了', session: 'zcode:s4' });
    await flush();
    const nb = ctx.hub.store.getNotice(b.body.noticeId);
    assert.equal(nb.notifiedTo, 'zcode:u1');
    const inbox = await ctx.post('/api/inbox', undefined, { method: 'GET' });
    assert.deepEqual(inbox.body.notices.map((x) => x.id), [nb.id], '默认只列没完成的');
    const ack = await ctx.post('/api/ack', { id: nb.id });
    assert.equal(ack.body.notice.status, 'done');
    assert.equal(ack.body.notice.doneBy, 'ack');
    assert.equal((await ctx.post('/api/ack', { id: 9999 })).status, 404);
    assert.equal((await ctx.post('/api/ack', { id: 'x' })).status, 400);
    const all = await ctx.post('/api/inbox?status=all', undefined, { method: 'GET' });
    assert.equal(all.body.notices.length, 2);
  } finally { await ctx.stop(); }
});

test('给用户：用户换了会话就跟过去，同一条最多提醒 3 次', async () => {
  const clock = createClock(10_000_000);
  const ctx = await startHub({ clock });
  try {
    await hello(ctx);
    await userInput(ctx, 'zcode:u1');
    const r = await ctx.post('/api/notify', { message: '看一下', session: 'zcode:s9' });
    await flush();
    const id = r.body.noticeId;
    for (const s of ['zcode:u2', 'zcode:u3', 'zcode:u4']) {
      clock.advance(MIN);
      await userInput(ctx, s);
      clock.advance(31 * MIN);
      await ctx.hub.notices.tick();
    }
    const n = ctx.hub.store.getNotice(id);
    assert.equal(n.attempts, 3);
    assert.equal(n.notifiedTo, 'zcode:u3');
    assert.equal(tasksInto(ctx, 'zcode:u4', 'user-notice').length, 0);
    // 用户回到 u3 打字：u3 那次转告算看到了。
    await userInput(ctx, 'zcode:u3');
    assert.equal(ctx.hub.store.getNotice(id).status, 'done');
  } finally { await ctx.stop(); }
});

function loopHub(loop) {
  return startHub({ ...SHORT_WAIT, clock: createClock(20_000_000), config: { loop: { pairMax: 100, senderMax: 100, ...loop } } });
}
function okBridge(ctx) {
  return startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }) },
  });
}
async function send(ctx, to, fromSession, extra = {}) {
  const r = await ctx.post('/api/call', {
    host: 'zcode', action: 'send', input: { session: to, prompt: `给 ${to}` },
    ...(fromSession ? { fromSession } : {}), waitMs: 3000, ...extra,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

test('防死循环：沿链计跳，提醒线加收口，到上限扣下并告诉用户；放行 / 丢弃', async () => {
  const ctx = await loopHub({ remindHop: 3, holdHop: 4 });
  const bridge = okBridge(ctx);
  try {
    const g = await send(ctx, 'zcode:a', null);
    assert.equal(g.hop, 1);
    const h2 = await send(ctx, 'zcode:b', 'zcode:a');
    assert.equal(h2.hop, 2);
    assert.equal(h2.chainId, g.chainId);
    const h3 = await send(ctx, 'zcode:a', 'zcode:b');
    assert.equal(h3.hop, 3);
    assert.match(ctx.hub.getTask(h3.taskId).input.prompt, /--hop 3\n.*\n已第 3 跳，请收口/);
    const h4 = await send(ctx, 'zcode:b', 'zcode:a');
    assert.equal(h4.status, 'held');
    assert.equal(h4.heldReason, 'hop');
    assert.equal(h4.hop, 4);
    assert.equal(bridge.received.filter((t) => t.taskId === h4.taskId).length, 0, '扣下的不派发');

    const ev = ctx.hub.listEvents().filter((e) => e.type === 'chain.held');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].data.taskId, h4.taskId);
    const inbox = await ctx.post('/api/inbox', undefined, { method: 'GET' });
    assert.deepEqual(inbox.body.held.map((x) => x.taskId), [h4.taskId]);
    assert.equal(inbox.body.held[0].delivery, 'held');
    const note = inbox.body.notices.find((x) => x.kind === 'held');
    assert.match(note.text, new RegExp(`msgbox release ${h4.taskId}`));

    const rel = await ctx.post('/api/release', { taskId: h4.taskId });
    assert.equal(rel.status, 200);
    for (let i = 0; i < 100 && !bridge.received.some((t) => t.taskId === h4.taskId); i += 1) await flush();
    assert.ok(bridge.received.some((t) => t.taskId === h4.taskId), '放行后照常派发');
    assert.equal(ctx.hub.store.getNotice(note.id).doneBy, 'released');
    assert.equal((await ctx.post('/api/release', { taskId: h4.taskId })).status, 409);
    assert.equal((await ctx.post('/api/drop', { taskId: 'nope' })).status, 404);

    // b 停稳后再发：算新链。
    ctx.clock.advance(1000);
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:b', at: ctx.clock.now(), data: { background: 0 } }]);
    ctx.clock.advance(1000);
    const fresh = await send(ctx, 'zcode:c', 'zcode:b');
    assert.equal(fresh.hop, 1);
    assert.notEqual(fresh.chainId, g.chainId);

    // webhook 接入方带 --chain 接上原链：原链最高跳 + 1 → 到上限照样扣下，再丢弃。
    const cont = await send(ctx, 'zcode:d', null, { chain: g.chainId });
    assert.equal(cont.status, 'held');
    assert.equal(cont.hop, 5);
    const drop = await ctx.post('/api/drop', { taskId: cont.taskId });
    assert.equal(drop.body.task.delivery, 'dropped');
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('防死循环：两会话短时间来回过多、一个会话发得过多都扣下；窗口过了恢复', async () => {
  const ctx = await loopHub({ pairMax: 2, senderMax: 3 });
  const bridge = okBridge(ctx);
  try {
    // 每次发之前让发送方停稳，跳数都是 1，只看计数。
    const settle = (s) => bridge.postEvent([{ type: 'session.idle', session: s, at: ctx.clock.now(), data: { background: 0 } }]);
    await send(ctx, 'zcode:b', 'zcode:a');
    await settle('zcode:b');
    await send(ctx, 'zcode:a', 'zcode:b');
    await settle('zcode:a');
    const third = await send(ctx, 'zcode:b', 'zcode:a');
    assert.equal(third.status, 'held');
    assert.equal(third.heldReason, 'pair');

    await send(ctx, 'zcode:x1', 'zcode:r');
    await send(ctx, 'zcode:x2', 'zcode:r');
    await send(ctx, 'zcode:x3', 'zcode:r');
    const rate = await send(ctx, 'zcode:x4', 'zcode:r');
    assert.equal(rate.heldReason, 'rate');

    // 窗口过了就恢复。
    ctx.clock.advance(16 * MIN);
    await settle('zcode:a');
    const later = await send(ctx, 'zcode:b', 'zcode:a');
    assert.equal(later.status, 'done');
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('停稳：送进去的消息之后出现 idle 且后台为 0 才算；还有排队的不算', async () => {
  const ctx = await startHub({ ...SHORT_WAIT, clock: createClock(30_000_000) });
  const bridge = okBridge(ctx);
  const state = async (s) => (await ctx.post(`/api/session-state?session=${s}`, undefined, { method: 'GET' })).body;
  try {
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:s1', at: ctx.clock.now(), data: { background: 0 } }]);
    assert.equal((await state('zcode:s1')).settled, true);
    ctx.clock.advance(1000);
    await send(ctx, 'zcode:s1', null);
    assert.equal((await state('zcode:s1')).settled, false, 'idle 早于送进去的消息');
    ctx.clock.advance(1000);
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:s1', at: ctx.clock.now(), data: { background: 2 } }]);
    assert.equal((await state('zcode:s1')).settled, false, '还有后台任务');
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:s1', at: ctx.clock.now(), data: { background: 0 } }]);
    const s = await state('zcode:s1');
    assert.equal(s.phase, 'stopped');
    assert.equal(s.settled, true);
    bridge.stop();
    await flush();
    // 读会话的任务（brief 会同时发出两条 read）排着也算停稳。
    await ctx.post('/api/call', { host: 'zcode', action: 'read', input: { session: 'zcode:s1' }, waitMs: 0 });
    assert.equal((await state('zcode:s1')).settled, true, '排着的 read 不影响停稳');
    await ctx.post('/api/call', { host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'x' }, waitMs: 0 });
    assert.equal((await state('zcode:s1')).settled, false, '还有排队的消息');
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('阶段：停下后又有输入、回报或消息送进去就算在跑，再停下才回到已停下', async () => {
  const ctx = await startHub({ ...SHORT_WAIT, clock: createClock(35_000_000) });
  const bridge = okBridge(ctx);
  const state = async (s) => (await ctx.post(`/api/session-state?session=${s}`, undefined, { method: 'GET' })).body;
  const phases = async () => (await ctx.post('/api/overview', undefined, { method: 'GET' })).body.phases;
  const tick = () => ctx.clock.advance(1000);
  try {
    // 用户在停下的会话里又输入了
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:p1', at: ctx.clock.now(), data: { background: 0 } }]);
    assert.equal((await phases())['zcode:p1'].phase, 'stopped');
    tick();
    await bridge.postEvent([{ type: 'user.input', session: 'zcode:p1', at: ctx.clock.now(), data: {} }]);
    let p = (await phases())['zcode:p1'];
    assert.equal(p.phase, 'running');
    assert.equal(p.via, 'user-input');
    const st = await state('zcode:p1');
    assert.equal(st.phase, 'running');
    assert.equal(st.settled, false, '在跑就不算停稳');
    tick();
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:p1', at: ctx.clock.now(), data: { background: 0 } }]);
    assert.equal((await phases())['zcode:p1'].phase, 'stopped');

    // 等审批之后它自己又发了回报
    await bridge.postEvent([{ type: 'session.needs_attention', session: 'zcode:p2', at: ctx.clock.now(), data: {} }]);
    assert.equal((await phases())['zcode:p2'].phase, 'waiting-you');
    tick();
    await ctx.post('/api/notify', { message: '继续干了', session: 'zcode:p2' });
    p = (await phases())['zcode:p2'];
    assert.equal(p.phase, 'running');
    assert.equal(p.via, 'agent');

    // 停下后有消息送进去
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:p3', at: ctx.clock.now(), data: { background: 0 } }]);
    tick();
    await send(ctx, 'zcode:p3', null);
    p = (await phases())['zcode:p3'];
    assert.equal(p.phase, 'running');
    assert.equal(p.via, 'delivered');
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('宿主原生的会话间消息：计入来回次数，超过时告诉用户一次；新事件只收受控字段', async () => {
  const ctx = await startHub({ clock: createClock(40_000_000), config: { loop: { pairMax: 2 } } });
  try {
    await hello(ctx);
    const peer = (to, from) => event(ctx, [{ type: 'peer.message', session: to, at: ctx.clock.now(), data: { from, text: '正文不该进库' } }]);
    await peer('zcode:a', 'zcode:b');
    await peer('zcode:b', 'zcode:a');
    assert.equal(notices(ctx).length, 0);
    await peer('zcode:a', 'zcode:b');
    await flush();
    const n = notices(ctx);
    assert.equal(n.length, 1);
    assert.equal(n[0].kind, 'held');
    assert.match(n[0].text, /msgbox interrupt zcode:a/);
    await peer('zcode:b', 'zcode:a');
    assert.equal(notices(ctx).length, 1, '同一对会话一个窗口只提醒一次');

    const bad = await event(ctx, [
      { type: 'peer.message', session: 'zcode:a', data: {} },
      { type: 'user.input', data: { inputOrigin: 'desktop' } },
      { type: 'user.input', session: 'zcode:u', data: { inputOrigin: 'evil', focused: true, text: '用户原话' } },
      { type: 'chain.held', session: 'zcode:a', data: {} },
    ]);
    assert.equal(bad.body.accepted, 1, '没发送方 / 没会话 / hub 专用的都丢掉');
    const ev = ctx.hub.listEvents();
    assert.ok(ev.filter((e) => e.type === 'peer.message').every((e) => Object.keys(e.data).join() === 'from'));
    assert.deepEqual(ev.find((e) => e.type === 'user.input').data, { focused: true });
  } finally { await ctx.stop(); }
});

test('webhook 接入方带 --user-active：用户最近在 webhook；whoami 报出来', async () => {
  const ctx = await startHub({ clock: createClock(50_000_000) });
  try {
    const r = await ctx.post('/api/user-input', { address: 'webhook' });
    assert.equal(r.status, 200);
    assert.equal((await ctx.post('/api/user-input', { address: 'nope' })).status, 400);
    const who = await ctx.post('/api/whoami', undefined, { method: 'GET' });
    assert.deepEqual(who.body.user, { lastInputAt: 50_000_000, lastInput: 'webhook' });
  } finally { await ctx.stop(); }
});
