// v041.test.js — 桥 0.4.2：授权被撤又恢复后重订会话列表；answer --decline 对权限审批改选“拒绝”选项。
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { startHub } from '../../test/helpers/hub.js';
import { createFakeCtx } from './helpers/fake-ctx.mjs';
import { createBridge } from '../plugins/msgbox-bridge/extension.mjs';

const TEST_TIMINGS = {
  pullWaitMs: 120, heartbeatMs: 60, backoffInitialMs: 20, backoffMaxMs: 150,
  helloTimeoutMs: 3000, requestTimeoutMarginMs: 3000, interactionsTimeoutMs: 300, listQuietMs: 200,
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


test('授权被撤后列表订阅断了：心跳重订，授权回来后事件照常上报', async () => {
  const env = await setup();
  try {
    assert.equal(env.fake.listSubscribeCount, 1);
    env.fake.emitListError({ code: 'not-granted', message: 'host free text' });
    await waitFor(() => env.fake.listSubscribeCount >= 2, 'resubscribed by heartbeat');
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_1', 'running')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_1', 'idle')], removed: [] });
    await waitFor(() => env.events('session.idle').length === 1, 'idle event after resubscribe');
  } finally { await env.teardown(); }
});

test('订阅时就没授权（抛 not-granted）：之后心跳重订', async () => {
  const env = await setup({ listSubscribeThrows: (n) => (n === 1 ? 'not-granted' : null) });
  try {
    await waitFor(() => env.fake.listSubscribeCount >= 2, 'resubscribed');
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_1', 'idle')] });
  } finally { await env.teardown(); }
});

test('会话接口回过 not-granted、之后又成功：重订列表（订阅可能还活着但收不到东西）', async () => {
  const env = await setup();
  try {
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [] }); // 订阅有动静：排除“没动静就重订”
    env.fake.setBehavior('listSessions', () => { throw Object.assign(new Error('x'), { code: 'not-granted' }); });
    const denied = await env.run('list', {});
    assert.equal(denied.status, 'failed');
    const before = env.fake.listSubscribeCount;
    env.fake.setBehavior('listSessions', () => ({ sessions: [] }));
    const ok = await env.run('list', {});
    assert.equal(ok.status, 'done');
    await waitFor(() => env.fake.listSubscribeCount > before, 'resubscribed after grant restored');
    assert.ok(env.fake.subscriptionDisposed === false);
  } finally { await env.teardown(); }
});

test('订阅后连首个快照都没来（没授权时订上的、宿主不报错）：过一阵重订', async () => {
  const env = await setup();
  try {
    await waitFor(() => env.fake.listSubscribeCount >= 2, 'resubscribed after quiet period', 3000);
    // 收到事件后不再重订。
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [] });
    const n = env.fake.listSubscribeCount;
    await sleep(400);
    assert.equal(env.fake.listSubscribeCount, n);
  } finally { await env.teardown(); }
});

test('answer --decline：权限审批改选它自己的“拒绝”选项；问题类没有拒绝选项时照旧发 decline', async () => {
  const perm = {
    interactionId: 'perm_1', kind: 'permission', anchorRowId: 3, createdAt: 1,
    payload: { kind: 'permission', toolCallId: 't', toolName: 'Bash', summary: 'ping', detail: {}, options: [
      { optionId: 'allowOnce', label: '允许一次', kind: 'allowOnce' },
      { optionId: 'deny', label: '拒绝', kind: 'rejectOnce' },
    ] },
  };
  const env = await setup({ interactionsBehavior: () => ({ sessionId: 'sess_1', logEpoch: 'e1', revision: 1, mode: 'build', interactions: [perm] }) });
  try {
    const d = await env.run('answer', { session: 'zcode:sess_1', interactionId: 'perm_1', action: 'decline' });
    assert.equal(d.result.status, 'accepted');
    const call = env.fake.calls.filter((c) => c.method === 'resolveInteraction').at(-1);
    assert.deepEqual(call.input.answer, { optionId: 'deny' });
    const q = await env.run('answer', { session: 'zcode:sess_1', interactionId: 'ask_9', action: 'decline' });
    assert.equal(q.result.status, 'accepted');
    assert.deepEqual(env.fake.calls.filter((c) => c.method === 'resolveInteraction').at(-1).input.answer, { action: 'decline' });
  } finally { await env.teardown(); }
});
