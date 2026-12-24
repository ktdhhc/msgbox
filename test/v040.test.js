// v040.test.js — 0.4.0 新机制：给用户（待通知 → 最近输入的会话转告 → 已完成）、防死循环（按触发来源分链、
// 连续条数与间隔、扣下、放行 / 丢弃）、停稳、宿主原生会话间消息的提醒、新事件只收受控字段。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { startFakeWebhook } from './helpers/fake-webhook.js';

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
  return startHub({ ...SHORT_WAIT, clock: createClock(20_000_000), config: { loop: { senderMax: 100, ...loop } } });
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

test('防死循环：沿链计连续条数，快到上限加收口，超过上限扣下并告诉用户；放行后重新计数、丢弃', async () => {
  const ctx = await loopHub({ autoMax: 3 });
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
    assert.equal(h4.heldReason, 'auto');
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
    assert.match(note.text, /连续自动来回到第 4 条（上限 3 条）/);

    const rel = await ctx.post('/api/release', { taskId: h4.taskId });
    assert.equal(rel.status, 200);
    for (let i = 0; i < 100 && !bridge.received.some((t) => t.taskId === h4.taskId); i += 1) await flush();
    assert.ok(bridge.received.some((t) => t.taskId === h4.taskId), '放行后照常派发');
    assert.equal(ctx.hub.store.getNotice(note.id).doneBy, 'released');
    assert.equal((await ctx.post('/api/release', { taskId: h4.taskId })).status, 409);
    assert.equal((await ctx.post('/api/drop', { taskId: 'nope' })).status, 404);

    // 放行等于用户参与了：回放行那条的消息从头计数，不会马上又被扣。
    const after = await send(ctx, 'zcode:a', 'zcode:b');
    assert.equal(after.status, 'done');
    assert.equal(after.hop, 2);
    assert.equal(after.chainId, g.chainId);

    // webhook 接入方带 --chain 接上原链：接最近一条的条数，超过上限照样扣下，再丢弃。
    const cont = await send(ctx, 'zcode:d', null, { chain: g.chainId });
    assert.equal(cont.hop, 3);
    const cont2 = await send(ctx, 'zcode:d', null, { chain: g.chainId });
    assert.equal(cont2.status, 'held');
    assert.equal(cont2.hop, 4);
    const drop = await ctx.post('/api/drop', { taskId: cont2.taskId });
    assert.equal(drop.body.task.delivery, 'dropped');
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('防死循环：用户亲手输入后发的算新链；离上一条超过间隔不算连续；后台没停稳也不影响', async () => {
  const ctx = await loopHub({ autoMax: 3 });
  const bridge = okBridge(ctx);
  const tick = () => ctx.clock.advance(1000);
  try {
    const g = await send(ctx, 'zcode:a', null);
    const h2 = await send(ctx, 'zcode:b', 'zcode:a');
    assert.equal(h2.hop, 2);
    // b 停下时后台还挂着任务（从没停稳），用户在 b 里打字交代了新活：b 再发出去的是新链第 1 条。
    tick();
    await bridge.postEvent([{ type: 'session.idle', session: 'zcode:b', at: ctx.clock.now(), data: { background: 2 } }]);
    tick();
    await bridge.postEvent([{ type: 'user.input', session: 'zcode:b', at: ctx.clock.now(), data: {} }]);
    tick();
    const fresh = await send(ctx, 'zcode:c', 'zcode:b');
    assert.equal(fresh.hop, 1);
    assert.notEqual(fresh.chainId, g.chainId);
    // 用户打字之后又有消息送进 b：b 这一轮算那条消息叫起来的，接那条链。
    tick();
    const into = await send(ctx, 'zcode:b', 'zcode:c');
    assert.equal(into.hop, 2);
    tick();
    const reply = await send(ctx, 'zcode:c', 'zcode:b');
    assert.equal(reply.hop, 3);
    assert.equal(reply.chainId, fresh.chainId);

    // c 隔了 31 分钟才回：不算连续，从 1 算（链不变）。
    ctx.clock.advance(31 * MIN);
    const slow = await send(ctx, 'zcode:b', 'zcode:c');
    assert.equal(slow.status, 'done');
    assert.equal(slow.hop, 1);
    assert.equal(slow.chainId, fresh.chainId);
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('防死循环：订阅提醒不计数，也不当作叫起订阅方的消息', async () => {
  const fake = await startFakeWebhook();
  const ctx = await startHub({
    ...SHORT_WAIT, clock: createClock(25_000_000), config: { loop: { autoMax: 3 } },
    webhook: { url: fake.url, key: 'k', debounceMs: 60_000 },
  });
  const bridge = okBridge(ctx);
  try {
    // 派活方 p 给 w 派活（第 1 条），订阅 w 的做完提醒。
    const job = await send(ctx, 'zcode:w', 'zcode:p');
    assert.equal(job.hop, 1);
    const sub = await ctx.post('/api/watch', { session: 'zcode:w', subscriber: 'zcode:p', on: ['done'] });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    ctx.clock.advance(40 * MIN);
    const idle = ctx.hub.store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:w', at: ctx.clock.now(), data: { background: 0 } });
    const r = await ctx.hub.webhook.onEvent({ type: 'session.idle', sessionRef: 'zcode:w', eventId: idle });
    assert.equal(r.peer, true);
    const [reminder] = tasksInto(ctx, 'zcode:p', 'done');
    for (let i = 0; i < 100 && !ctx.hub.getTask(reminder.taskId).ok; i += 1) await flush();
    assert.equal(ctx.hub.getTask(reminder.taskId).ok, true, '做完提醒送进了派活方');
    // p 被提醒叫起来后再派活：提醒本身不算叫起它的消息，p 没收到过别的消息 → 新链第 1 条。
    ctx.clock.advance(1000);
    const next = await send(ctx, 'zcode:w', 'zcode:p');
    assert.equal(next.hop, 1);
    assert.notEqual(next.chainId, job.chainId);
  } finally {
    bridge.stop();
    await ctx.stop();
    await fake.stop();
  }
});

test('防死循环：一个会话短时间发得过多扣下；窗口过了恢复', async () => {
  const ctx = await loopHub({ senderMax: 3 });
  const bridge = okBridge(ctx);
  try {
    await send(ctx, 'zcode:x1', 'zcode:r');
    await send(ctx, 'zcode:x2', 'zcode:r');
    await send(ctx, 'zcode:x3', 'zcode:r');
    const rate = await send(ctx, 'zcode:x4', 'zcode:r');
    assert.equal(rate.heldReason, 'rate');
    ctx.clock.advance(11 * MIN);
    const later = await send(ctx, 'zcode:x5', 'zcode:r');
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

test('防死循环（会话对独立分链）：总控同时带 A 和 B，A 即将超限不连坐 B，create 也不传染', async () => {
  const ctx = await loopHub({ autoMax: 3 });
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: {
      send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }),
      create: () => ({ ok: true, result: { creation: 'created', session: 'zcode:new_c', status: 'accepted' } }),
    },
  });
  try {
    // M ↔ A 聊到第 3 跳（即将超限，autoMax=3）
    const ma1 = await send(ctx, 'zcode:a', 'zcode:m');
    assert.equal(ma1.hop, 1);
    const am2 = await send(ctx, 'zcode:m', 'zcode:a');
    assert.equal(am2.hop, 2);
    const ma3 = await send(ctx, 'zcode:a', 'zcode:m');
    assert.equal(ma3.hop, 3);
    // A 再回 M，准备触发下一跳超限（hop 4 被扣），或者先看 A 刚到第 3 跳时：
    // 换成 M 收到 A 的第 3 跳：
    const ctx2 = await loopHub({ autoMax: 3 });
    const b2 = startFakeBridge({
      hub: { port: ctx2.port, token: ctx2.token },
      handlers: {
        send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }),
        create: () => ({ ok: true, result: { creation: 'created', session: 'zcode:c_fresh', status: 'accepted' } }),
      },
    });
    try {
      const s1 = await send(ctx2, 'zcode:m', 'zcode:a'); // A→M hop 1
      assert.equal(s1.hop, 1);
      const s2 = await send(ctx2, 'zcode:a', 'zcode:m'); // M→A hop 2
      assert.equal(s2.hop, 2);
      const s3 = await send(ctx2, 'zcode:m', 'zcode:a'); // A→M hop 3（M 最新收到 A 的第 3 跳！）
      assert.equal(s3.hop, 3);

      // 此时 M 给 B 派活：不能继承 A 的第 3 跳，而是 M↔B 独立新链 hop 1
      const mb1 = await send(ctx2, 'zcode:b', 'zcode:m');
      assert.equal(mb1.status, 'done');
      assert.equal(mb1.hop, 1);
      assert.notEqual(mb1.chainId, s3.chainId);

      // B 正常汇报给 M：只接 M↔B 自己的链（hop 2），绝不被扣
      const bm2 = await send(ctx2, 'zcode:m', 'zcode:b');
      assert.equal(bm2.status, 'done');
      assert.equal(bm2.hop, 2);
      assert.equal(bm2.chainId, mb1.chainId);

      // M 新建会话也不承接 A 的高跳数
      const created = await ctx2.post('/api/call', {
        host: 'zcode', action: 'create', input: { prompt: '新任务' }, fromSession: 'zcode:m', waitMs: 3000,
      });
      assert.equal(created.body.status, 'done');
      assert.equal(created.body.hop, 1);

      // 而 M 再回 A，依然精准接上 M↔A 的第 3 跳 → 第 4 跳被扣下
      const ma4 = await send(ctx2, 'zcode:a', 'zcode:m');
      assert.equal(ma4.status, 'held');
      assert.equal(ma4.heldReason, 'auto');
      assert.equal(ma4.hop, 4);
      assert.equal(ma4.chainId, s3.chainId);
    } finally {
      b2.stop();
      await ctx2.stop();
    }
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('防死循环（不上报 user.input 宿主兜底）：Antigravity 6 分钟间隔自动重置，快速 ping-pong 仍扣下', async () => {
  const ctx = await loopHub({ autoMax: 3, gapMs: 30 * MIN, noUserInputGapMs: 5 * MIN });
  const zBridge = okBridge(ctx);
  const agBridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    host: 'antigravity',
    bridgeId: 'antigravity-bridge',
    handlers: { send: () => ({ ok: true, result: { status: 'accepted' } }) },
  });
  const sendTo = async (host, to, fromSession) => {
    const r = await ctx.post('/api/call', {
      host, action: 'send', input: { session: to, prompt: `给 ${to}` }, fromSession, waitMs: 3000,
    });
    assert.equal(r.status, 200);
    return r.body;
  };
  try {
    // 1) 快速来回（未超 5 分钟）：照常累加并拦截
    const h1 = await sendTo('zcode', 'zcode:b', 'antigravity:ag1');
    assert.equal(h1.hop, 1);
    const h2 = await sendTo('antigravity', 'antigravity:ag1', 'zcode:b');
    assert.equal(h2.hop, 2);
    const h3 = await sendTo('zcode', 'zcode:b', 'antigravity:ag1');
    assert.equal(h3.hop, 3);
    const h4 = await sendTo('antigravity', 'antigravity:ag1', 'zcode:b');
    assert.equal(h4.status, 'held');
    assert.equal(h4.hop, 4);

    // 2) 新一对会话：过 6 分钟（超 noUserInputGapMs=5 分钟但小于普通 30 分钟），Antigravity 再发自动重置为 hop 1
    const p1 = await sendTo('zcode', 'zcode:b2', 'antigravity:ag2');
    assert.equal(p1.hop, 1);
    const p2 = await sendTo('antigravity', 'antigravity:ag2', 'zcode:b2');
    assert.equal(p2.hop, 2);
    ctx.clock.advance(6 * MIN);
    const p3 = await sendTo('zcode', 'zcode:b2', 'antigravity:ag2');
    assert.equal(p3.status, 'done');
    assert.equal(p3.hop, 1);
  } finally {
    agBridge.stop();
    zBridge.stop();
    await ctx.stop();
  }
});
