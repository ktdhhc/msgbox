// v040.test.js — 桥 0.4.0：新动作（interrupt / open / answer / archive / pin / toast / read interactions /
// 摘要退回列表）、握手按宿主方法报动作、审批逐条上报、用户输入与原生会话间消息上报。
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { startHub } from '../../test/helpers/hub.js';
import { createFakeCtx } from './helpers/fake-ctx.mjs';
import { createBridge, classifyInputRows, interactionView } from '../plugins/msgbox-bridge/extension.mjs';

const TEST_TIMINGS = {
  pullWaitMs: 120, heartbeatMs: 60, backoffInitialMs: 20, backoffMaxMs: 150,
  helloTimeoutMs: 3000, requestTimeoutMarginMs: 3000, interactionsTimeoutMs: 300,
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label = 'condition', timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await sleep(10);
  }
}
const rowOf = (sessionId, status) => ({ session: { kind: 'app', sessionId, workspacePath: 'C:\\w' }, title: 'SELFTEST', status });

async function setup(fakeOptions = {}) {
  const hub = await startHub();
  const fake = createFakeCtx(fakeOptions);
  const bridge = createBridge(fake, { configPath: path.join(hub.dir, 'hub.json'), timings: TEST_TIMINGS });
  bridge.start();
  await waitFor(() => hub.hub.getBridge('zcode-bridge')?.online === true, 'bridge online');
  return {
    hub, fake, bridge,
    async run(action, input) {
      const t = hub.hub.submitTask({ host: 'zcode', action, input, sessionRef: input.session ?? null });
      await waitFor(() => ['done', 'failed'].includes(hub.hub.getTask(t.taskId).status), `${action} done`);
      return hub.hub.getTask(t.taskId);
    },
    events: (type) => hub.hub.listEvents().filter((e) => !type || e.type === type),
    async teardown() { await bridge.stop(); await hub.stop(); },
  };
}

test('握手按宿主实际有的方法报动作：旧版宿主不报 interrupt / toast 等', async () => {
  const env = await setup({ omit: ['interruptSession', 'openSession', 'notifications.show', 'onDidChangeInteractions'] });
  try {
    const b = env.hub.hub.getBridge('zcode-bridge');
    assert.ok(!b.actions.includes('interrupt') && !b.actions.includes('open') && !b.actions.includes('toast'));
    assert.ok(b.actions.includes('answer') && b.actions.includes('send'));
    assert.ok(!b.events.includes('events.interactions'));
  } finally { await env.teardown(); }
});

test('interrupt：有 executionId 才打断；没在跑回 not-running；摘要读不到退回列表行', async () => {
  const env = await setup();
  try {
    env.fake.setBehavior('readSession', (i) => ({ view: 'summary', summary: { session: { kind: 'app', sessionId: i.sessionId }, title: 't', status: 'running', availableActions: [], executionId: 'exec_9' } }));
    const t = await env.run('interrupt', { session: 'zcode:sess_1' });
    assert.equal(t.result.status, 'applied');
    assert.equal(t.result.session, 'zcode:sess_1');
    const call = env.fake.calls.find((c) => c.method === 'interruptSession');
    assert.deepEqual(call.input, { sessionId: 'sess_1', expectedExecutionId: 'exec_9', requestId: t.requestId });

    env.fake.setBehavior('readSession', () => { const e = new Error('x'); e.code = 'unavailable'; throw e; });
    env.fake.setBehavior('listSessions', () => ({ sessions: [{ ...rowOf('sess_2', 'idle'), availableActions: [] }] }));
    const idle = await env.run('interrupt', { session: 'zcode:sess_2' });
    assert.deepEqual({ status: idle.result.status, reason: idle.result.reason }, { status: 'rejected', reason: 'not-running' });

    const sum = await env.run('read', { session: 'zcode:sess_2', view: 'summary' });
    assert.equal(sum.result.fallback, 'list');
    assert.equal(sum.result.summary.status, 'idle');
    const missing = await env.run('read', { session: 'zcode:sess_404', view: 'summary' });
    assert.equal(missing.status, 'failed', '列表里也没有：照旧报错');
  } finally { await env.teardown(); }
});

test('open / answer / archive / pin / toast：入参与回执', async () => {
  const env = await setup();
  try {
    assert.deepEqual((await env.run('open', { session: 'zcode:sess_1' })).result, { status: 'opened', session: 'zcode:sess_1' });
    const a = await env.run('answer', { session: 'zcode:sess_1', interactionId: 'int_1', optionId: 'allow_once' });
    assert.equal(a.result.status, 'accepted');
    const ac = env.fake.calls.find((c) => c.method === 'resolveInteraction');
    assert.deepEqual(ac.input, { sessionId: 'sess_1', interactionId: 'int_1', answer: { optionId: 'allow_once' }, requestId: a.requestId });
    const ar = await env.run('archive', { session: 'zcode:sess_1', archived: true });
    assert.equal(ar.result.status, 'applied');
    assert.deepEqual(env.fake.calls.find((c) => c.method === 'setSessionArchived').input, { sessionId: 'sess_1', archived: true, requestId: ar.requestId });
    await env.run('pin', { session: 'zcode:sess_1', pinned: false });
    assert.equal(env.fake.calls.find((c) => c.method === 'setSessionPinned').input.pinned, false);
    const toast = await env.run('toast', { title: 'msgbox', body: '给你的消息' });
    assert.deepEqual(toast.result, { shown: true });
    env.fake.setBehavior('notifications.show', () => ({ shown: false, reason: 'focused' }));
    assert.deepEqual((await env.run('toast', { title: 'msgbox', body: 'x' })).result, { shown: false, reason: 'focused' });
  } finally { await env.teardown(); }
});

test('审批逐条上报：同一轮第二次审批也报；交互订阅活着时列表不重复报；read --interactions 给受控视图', async () => {
  const env = await setup();
  try {
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_1', 'idle')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_1', 'running')], removed: [] });
    await waitFor(() => env.fake.interactionSubscription('sess_1'), 'interactions subscribed');
    env.fake.emitInteractions('sess_1', { interactions: [] });
    const perm = (id) => ({
      interactionId: id, kind: 'permission', anchorRowId: 3, createdAt: 1,
      payload: { kind: 'permission', toolCallId: 't', toolName: 'Bash', summary: 'rm -rf build', detail: {}, options: [{ optionId: 'allow_once', label: '允许一次', kind: 'allowOnce' }] },
    });
    env.fake.emitInteractions('sess_1', { interactions: [perm('int_1')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 3, upserted: [rowOf('sess_1', 'needs_attention')], removed: [] });
    env.fake.emitInteractions('sess_1', { interactions: [] });
    env.fake.emitListEvent({ kind: 'delta', rev: 4, upserted: [rowOf('sess_1', 'running')], removed: [] });
    // 第二次审批：列表状态可能一直停在 needs_attention，旧版就漏了这一条。
    env.fake.emitInteractions('sess_1', { interactions: [perm('int_2')] });
    await waitFor(() => env.events('session.needs_attention').length === 2, 'two attention events');
    await sleep(100);
    const ev = env.events('session.needs_attention');
    assert.equal(ev.length, 2, '列表那次 needs_attention 不重复报');
    assert.deepEqual(ev.map((e) => e.data), [
      { kind: 'approval', interactionId: 'int_1', tool: 'Bash', detail: 'rm -rf build', options: ['允许一次'] },
      { kind: 'approval', interactionId: 'int_2', tool: 'Bash', detail: 'rm -rf build', options: ['允许一次'] },
    ]);

    const view = await env.run('read', { session: 'zcode:sess_1', view: 'interactions' });
    assert.equal(view.result.mode, 'build');
    assert.deepEqual(view.result.interactions, [{
      interactionId: 'int_2', kind: 'approval', createdAt: 1, toolName: 'Bash', summary: 'rm -rf build',
      options: [{ optionId: 'allow_once', label: '允许一次', kind: 'allowOnce' }],
    }]);
    const act = await env.run('read', { session: 'zcode:sess_1', view: 'activity' });
    assert.equal(act.result.pendingInteractions, 1);
  } finally { await env.teardown(); }
});

test('订阅不了交互的会话（不在插件项目里）：照旧按列表状态报；read --interactions 报受控错误码', async () => {
  const env = await setup({ interactionsBehavior: () => 'error:forbidden' });
  try {
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_x', 'idle')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_x', 'needs_attention')], removed: [] });
    await waitFor(() => env.events('session.needs_attention').length === 1, 'list attention');
    const r = await env.run('read', { session: 'zcode:sess_x', view: 'interactions' });
    assert.equal(r.status, 'failed');
    assert.equal(r.errorCode, 'forbidden');
    assert.ok(!env.fake.logs.some((l) => l.msg.includes('host free text')), '宿主原文不进日志');
  } finally { await env.teardown(); }
});

test('新一轮开始：用户亲手输入报 user.input（不带内容），别的会话发来的报 peer.message，插件代发的不报', async () => {
  const start = Date.now();
  const env = await setup({ visibleSessions: [{ sessionId: 'sess_u', workspace: {}, isDraft: false, focused: true }] });
  try {
    const rows = [
      { rowId: 1, kind: 'userInput', origin: 'realUser', text: '旧的', createdAt: start - 60_000 },
      { rowId: 5, kind: 'userInput', origin: 'realUser', text: '这是用户原话', inputOrigin: 'desktop', createdAt: Date.now() + 1 },
    ];
    env.fake.setBehavior('readRows', () => ({ rows, hasMore: false }));
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_u', 'idle')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_u', 'running')], removed: [] });
    await waitFor(() => env.events('user.input').length === 1, 'user.input');
    assert.deepEqual(env.events('user.input')[0].data, { inputOrigin: 'desktop', focused: true });
    assert.ok(!JSON.stringify(env.events()).includes('用户原话'));

    rows.push(
      { rowId: 6, kind: 'userInput', origin: 'realUser', text: 'msgbox 代发', source: { kind: 'extension', pluginId: 'msgbox-bridge' }, createdAt: Date.now() + 2 },
      { rowId: 7, kind: 'userInput', origin: 'realUser', text: '别的会话', source: { kind: 'session', sessionId: 'sess_peer' }, createdAt: Date.now() + 3 },
    );
    env.fake.emitListEvent({ kind: 'delta', rev: 3, upserted: [rowOf('sess_u', 'idle')], removed: [] });
    await waitFor(() => env.events('peer.message').length === 1, 'peer.message');
    assert.deepEqual(env.events('peer.message')[0].data, { from: 'zcode:sess_peer' });
    await sleep(100);
    assert.equal(env.events('user.input').length, 1, '插件代发的和已报过的都不再报');
  } finally { await env.teardown(); }
});

test('classifyInputRows / interactionView：纯函数口径', () => {
  const r = classifyInputRows([
    { rowId: 3, kind: 'userInput', origin: 'backgroundResult', createdAt: 10 },
    { rowId: 4, kind: 'userInput', origin: 'realUser', source: { kind: 'genUi', path: 'x' }, createdAt: 10 },
    { rowId: 2, kind: 'userInput', origin: 'mailbox', originMeta: { senderSessionId: 'sess_a' }, createdAt: 10 },
    { rowId: 9, kind: 'assistantText', text: 'x' },
  ], { after: 1 });
  assert.deepEqual(r, { user: { rowId: 4 }, peers: ['sess_a'], maxRowId: 4 });
  assert.equal(classifyInputRows([{ rowId: 4, kind: 'userInput', origin: 'realUser', createdAt: 5 }], { since: 10 }).user, null);
  const q = interactionView({ interactionId: 'q1', kind: 'userInput', createdAt: 2, payload: { kind: 'userInput', prompt: 'p'.repeat(400), freeText: true } });
  assert.equal(q.kind, 'question');
  assert.equal(q.freeText, true);
  assert.ok(q.prompt.length <= 301);
});
