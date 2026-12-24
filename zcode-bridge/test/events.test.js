// events.test.js — 会话列表事件（票据 03.5、03.6 事件面、03.7 部分）：
// 首个 snapshot 只建基线不报事件；delta 的 running→idle 报 session.idle、
// 转入 needs_attention 报 session.needs_attention；状态不变不重复报；
// removed 清基线；离线期间事件丢弃（不缓存正文、不持久化）。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../../test/helpers/hub.js';
import { createFakeCtx } from './helpers/fake-ctx.mjs';
import { createBridge } from '../plugins/msgbox-bridge/extension.mjs';

const TEST_TIMINGS = {
  pullWaitMs: 120,
  heartbeatMs: 60,
  backoffInitialMs: 20,
  backoffMaxMs: 150,
  helloTimeoutMs: 3000,
  requestTimeoutMarginMs: 3000,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label = 'condition', timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await sleep(10);
  }
}

const logMsgs = (fake) => fake.logs.map((l) => l.msg);

function rowOf(sessionId, status) {
  return {
    session: { kind: 'app', sessionId, workspacePath: 'C:\\w' },
    title: `SELFTEST ${sessionId}`,
    status,
    sourceAvailability: 'online',
  };
}

/** 等 hub 侧出现指定事件序列（按 type+sessionRef 匹配）。 */
function eventsOf(hub) {
  return hub.hub.listEvents().map((e) => ({ type: e.type, sessionRef: e.sessionRef }));
}

async function setup() {
  const hub = await startHub();
  const fake = createFakeCtx();
  const bridge = createBridge(fake, { configPath: path.join(hub.dir, 'hub.json'), timings: TEST_TIMINGS });
  bridge.start();
  return {
    hub,
    fake,
    bridge,
    async teardown() {
      await bridge.stop();
      await hub.stop();
    },
    async waitOnline() {
      await waitFor(
        () => hub.hub.getBridge('zcode-bridge')?.online === true && bridge.state().connected === true,
        'bridge online',
      );
    },
  };
}

test('03.5 首个 snapshot（含 idle/needs_attention）仅建基线，不报任何事件', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.emitListEvent({
      kind: 'snapshot',
      rev: 1,
      sessions: [rowOf('sess_1', 'idle'), rowOf('sess_2', 'needs_attention'), rowOf('sess_3', 'running')],
    });
    await sleep(200);
    assert.deepEqual(eventsOf(env.hub), []);
    assert.equal(env.bridge.state().baselineSize, 3);
  } finally {
    await env.teardown();
  }
});

test('03.5 delta 转换：running→idle 报 session.idle；转 needs_attention 报；不变不重复报', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.emitListEvent({
      kind: 'snapshot',
      rev: 1,
      sessions: [rowOf('sess_1', 'idle'), rowOf('sess_2', 'needs_attention'), rowOf('sess_3', 'running')],
    });

    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_3', 'idle')], removed: [] });
    await waitFor(() => eventsOf(env.hub).length === 1, 'idle event');
    assert.deepEqual(eventsOf(env.hub)[0], { type: 'session.idle', sessionRef: 'zcode:sess_3' });

    env.fake.emitListEvent({
      kind: 'delta',
      rev: 3,
      upserted: [rowOf('sess_1', 'needs_attention')],
      removed: [],
    });
    await waitFor(() => eventsOf(env.hub).length === 2, 'needs_attention event');
    assert.deepEqual(eventsOf(env.hub)[1], {
      type: 'session.needs_attention',
      sessionRef: 'zcode:sess_1',
    });

    // 不变状态重复出现：不重复报。
    env.fake.emitListEvent({
      kind: 'delta',
      rev: 4,
      upserted: [rowOf('sess_1', 'needs_attention'), rowOf('sess_3', 'idle'), rowOf('sess_4', 'running')],
      removed: [],
    });
    await sleep(200);
    assert.equal(eventsOf(env.hub).length, 2);
    assert.equal(env.bridge.state().baselineSize, 4, 'new session s4 only joins the baseline');
  } finally {
    await env.teardown();
  }
});

test('03.5 removed 清基线：重新出现先建基线，之后的 running→idle 再次上报', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_3', 'running')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_3', 'idle')], removed: [] });
    await waitFor(() => eventsOf(env.hub).length === 1, 'first idle');

    env.fake.emitListEvent({
      kind: 'delta',
      rev: 3,
      upserted: [],
      removed: [{ kind: 'app', sessionId: 'sess_3', workspacePath: 'C:\\w' }],
    });
    assert.equal(env.bridge.state().baselineSize, 0, 'removed clears the baseline');

    // removed 后以 idle 重新出现：只建基线，不报（等价首个观测）。
    env.fake.emitListEvent({ kind: 'delta', rev: 4, upserted: [rowOf('sess_3', 'idle')], removed: [] });
    await sleep(200);
    assert.equal(eventsOf(env.hub).length, 1);

    env.fake.emitListEvent({ kind: 'delta', rev: 5, upserted: [rowOf('sess_3', 'running')], removed: [] });
    await sleep(100);
    assert.equal(eventsOf(env.hub).length, 1);

    env.fake.emitListEvent({ kind: 'delta', rev: 6, upserted: [rowOf('sess_3', 'idle')], removed: [] });
    await waitFor(() => eventsOf(env.hub).length === 2, 'idle after re-add');
    assert.deepEqual(eventsOf(env.hub)[1], { type: 'session.idle', sessionRef: 'zcode:sess_3' });
  } finally {
    await env.teardown();
  }
});

test('03.5 离线期间事件丢弃（受控日志），重连后恢复上报', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-bridge-ev-'));
  const fake = createFakeCtx();
  const bridge = createBridge(fake, { configPath: path.join(dir, 'hub.json'), timings: TEST_TIMINGS });
  try {
    bridge.start();
    await sleep(120);
    assert.ok(!fake.calls.length);

    // hub 尚不存在：snapshot 建基线，delta 转换被丢弃并记受控日志。
    fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_5', 'running')] });
    fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_5', 'idle')], removed: [] });
    await sleep(100);
    assert.ok(logMsgs(fake).includes('event-dropped-offline'));

    const hub = await startHub({ config: { dataDir: dir } });
    try {
      await waitFor(() => hub.hub.getBridge('zcode-bridge')?.online === true, 'late connect');
      fake.emitListEvent({ kind: 'delta', rev: 3, upserted: [rowOf('sess_5', 'running')], removed: [] });
      await sleep(120);
      assert.deepEqual(hub.hub.listEvents(), [], 'no replay of offline transitions');
      fake.emitListEvent({ kind: 'delta', rev: 4, upserted: [rowOf('sess_5', 'idle')], removed: [] });
      await waitFor(() => hub.hub.listEvents().length === 1, 'online event delivered');
      assert.deepEqual(
        hub.hub.listEvents().map((e) => ({ type: e.type, sessionRef: e.sessionRef })),
        [{ type: 'session.idle', sessionRef: 'zcode:sess_5' }],
      );
    } finally {
      await bridge.stop();
      await hub.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('03.5 订阅错误经 onError 记受控日志；事件类型只取自常量表', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.emitListError({ code: 'not-granted', message: 'should-not-be-logged-detail' });
    assert.ok(logMsgs(env.fake).includes('list-subscription-ended'));
    const all = logMsgs(env.fake).join('\n');
    assert.ok(!all.includes('should-not-be-logged-detail'), 'subscription error text never logged');

    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_7', 'running')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_7', 'idle')], removed: [] });
    await waitFor(() => eventsOf(env.hub).length === 1, 'event delivered');
    const types = eventsOf(env.hub).map((e) => e.type);
    for (const t of types) {
      assert.ok(t === 'session.idle' || t === 'session.needs_attention', `type from constant table: ${t}`);
    }
  } finally {
    await env.teardown();
  }
});

test('0.3.0 idle 时读 readRows：报 data.background = 仍在跑的后台任务数', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('readRows', () => ({
      logEpoch: 'e', revision: 3, hasMore: false,
      rows: [
        { rowId: 1, kind: 'assistantText', text: '派出两个子 agent', createdAt: '2026-11-19T06:00:00Z' },
        { rowId: 2, kind: 'subagent', subagentType: 'hy', status: 'running', backgrounded: true, summaryText: 's' },
        { rowId: 3, kind: 'toolCall', toolName: 'Bash', status: 'running', backgrounded: true },
        { rowId: 4, kind: 'subagent', subagentType: 'general', status: 'success', backgrounded: true },
      ],
    }));
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_8', 'running')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_8', 'idle')], removed: [] });
    await waitFor(() => env.hub.hub.listEvents().length === 1, 'idle event');
    const ev = env.hub.hub.listEvents()[0];
    assert.equal(ev.type, 'session.idle');
    assert.deepEqual(ev.data, {
      kind: 'stop',
      background: 2,
      backgroundTasks: ['subagent:hy', 'Bash'],
      summary: '派出两个子 agent',
    });
  } finally {
    await env.teardown();
  }
});

test('0.4.6 idle 时识别 turnHeader.state=failed / completedInterrupted 上报 error / interrupted', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('readRows', () => ({
      logEpoch: 'e', revision: 4, hasMore: false,
      rows: [
        { rowId: 1, kind: 'turnHeader', state: 'failed', errorMessage: 'model overloaded' },
        { rowId: 2, kind: 'assistantText', text: '准备写入文件', createdAt: '2026-11-19T06:00:00Z' },
      ],
    }));
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_err', 'running')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_err', 'idle')], removed: [] });
    await waitFor(() => env.hub.hub.listEvents().length === 1, 'error idle event');
    assert.deepEqual(env.hub.hub.listEvents()[0].data, {
      kind: 'error',
      background: 0,
      error: 'model overloaded',
      summary: '准备写入文件',
    });
  } finally {
    await env.teardown();
  }
});

test('0.3.0 readRows 失败：idle 照报，不带 data', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('readRows', () => { throw Object.assign(new Error('x'), { code: 'unavailable' }); });
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_9', 'running')] });
    env.fake.emitListEvent({ kind: 'delta', rev: 2, upserted: [rowOf('sess_9', 'idle')], removed: [] });
    await waitFor(() => env.hub.hub.listEvents().length === 1, 'idle event');
    assert.equal(env.hub.hub.listEvents()[0].data ?? null, null);
  } finally {
    await env.teardown();
  }
});

test('0.4.3 list 结果用 onDidChangeList 的实时状态覆盖 listSessions 的保存状态', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    // listSessions 的状态来自上一轮结果，永远不会是 running。
    env.fake.setBehavior('listSessions', () => ({
      sessions: [rowOf('sess_live', 'idle'), rowOf('sess_wait', 'idle'), rowOf('sess_old', 'idle')],
    }));
    env.fake.emitListEvent({ kind: 'snapshot', rev: 1, sessions: [rowOf('sess_live', 'running'), rowOf('sess_wait', 'needs_attention')] });
    const task = env.hub.hub.submitTask({ host: 'zcode', action: 'list', input: { limit: 5 } });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'list done');
    const rows = env.hub.hub.getTask(task.taskId).result.sessions.map((r) => [r.session.sessionId, r.status, r.statusSource]);
    assert.deepEqual(rows, [
      ['sess_live', 'running', 'live'],
      ['sess_wait', 'needs_attention', 'live'],
      ['sess_old', 'idle', 'saved'],
    ]);
  } finally {
    await env.teardown();
  }
});
