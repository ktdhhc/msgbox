// hub.test.js — 桥协议全流程与任务生命周期（01.1～01.7，H1/H3/H4/H5/H6）。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { startHub, restartHub, createClock } from './helpers/hub.js';
import { STATUS, ERRORS, RETRY } from '../src/protocol.js';

const sendBody = (task, extra = {}) => ({
  bridgeId: 'bridge-z1',
  taskId: task.taskId,
  ok: true,
  result: { status: 'accepted', accepted: 'start_now' },
  ...extra,
});

async function claim(ctx, opts = {}) {
  const res = await ctx.post('/bridge/pull', {
    bridgeId: opts.bridgeId ?? 'bridge-z1',
    waitMs: 0,
    ...(opts.body || {}),
  });
  assert.equal(res.status, 200);
  return res.body.tasks || [];
}

// ---- 01.1 / 01.2 鉴权、Host、体积、hub.json --------------------------------
test('01.2 无令牌 401，错误令牌 401，错误 Host 403，正确 200', async () => {
  const ctx = await startHub();
  try {
    const hello = { host: 'zcode', bridgeId: 'bridge-z1', version: '1.0', capabilities: [] };

    const noToken = await ctx.post('/bridge/hello', hello, { token: null });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.body.error, ERRORS.UNAUTHORIZED);

    const badToken = await ctx.post('/bridge/hello', hello, { token: 'wrong-token' });
    assert.equal(badToken.status, 401);

    const badHost = await ctx.post('/bridge/hello', hello, { host: 'evil.example:' + ctx.port });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.body.error, ERRORS.BAD_HOST);

    const localhostOk = await ctx.post('/bridge/hello', hello, {
      host: `localhost:${ctx.port}`,
    });
    assert.equal(localhostOk.status, 200);
    assert.deepEqual(localhostOk.body, { ok: true });

    const good = await ctx.post('/bridge/hello', hello);
    assert.equal(good.status, 200);
  } finally {
    await ctx.stop();
  }
});

test('01.2 非法 JSON 返回 JSON 错误；超过 1 MiB 请求体被拒绝', async () => {
  const ctx = await startHub();
  try {
    const bad = await ctx.post('/bridge/hello', undefined, { raw: '{not-json' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, ERRORS.BAD_JSON);

    const huge = 'x'.repeat(1024 * 1024 + 1);
    const tooBig = await ctx.post('/bridge/hello', undefined, { raw: huge });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.error, ERRORS.BODY_TOO_LARGE);
  } finally {
    await ctx.stop();
  }
});

test('01.1 hub.json 固定 {port, token}，token 32 字节随机，port 0 写入实际端口', async () => {
  const ctx = await startHub();
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'hub.json'), 'utf8'));
    assert.deepEqual(Object.keys(data).sort(), ['port', 'token']);
    assert.equal(data.port, ctx.port);
    assert.match(data.token, /^[0-9a-f]{64}$/); // 32 字节 hex
    assert.equal(data.token, ctx.token);
  } finally {
    await ctx.stop();
  }
});

test('01.1 正常重启沿用原 token（不随意更换）', async () => {
  const ctx = await startHub();
  const originalToken = ctx.token;
  try {
    await restartHub(ctx);
    assert.equal(ctx.token, originalToken);
    const data = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'hub.json'), 'utf8'));
    assert.equal(data.token, originalToken);
    assert.equal(data.port, ctx.port);
  } finally {
    await ctx.stop();
  }
});

// ---- 01.7 hello / 空 pull / 领取 / 结果 / 事件 + 心跳 ----------------------
test('01.7 假桥走通 hello→领取→成功结果→事件；事件 ID 递增；心跳与在线可查询', async () => {
  const ctx = await startHub();
  try {
    const hello = await ctx.post('/bridge/hello', {
      host: 'zcode',
      bridgeId: 'bridge-z1',
      version: '1.0',
      capabilities: ['sessions.read', 'sessions.write'],
      sessions: ['zcode:s1'],
    });
    assert.equal(hello.status, 200);
    assert.equal(ctx.hub.getBridge('bridge-z1').online, true);
    assert.equal(ctx.hub.getBridge('bridge-z1').version, '1.0');

    // 空 pull（waitMs=0）返回空数组，且刷新心跳。
    assert.deepEqual(await claim(ctx), []);

    const task = ctx.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:s1', prompt: 'SECRET-PROMPT' },
      sessionRef: 'zcode:s1',
    });
    const [delivered] = await claim(ctx);
    assert.equal(delivered.taskId, task.taskId);
    assert.equal(delivered.requestId, task.requestId);
    assert.equal(delivered.action, 'send');

    const result = await ctx.post('/bridge/result', sendBody(delivered));
    assert.equal(result.status, 200);
    const finalTask = ctx.hub.getTask(task.taskId);
    assert.equal(finalTask.status, STATUS.DONE);
    assert.equal(finalTask.ok, true);

    const ev = await ctx.post('/bridge/event', {
      bridgeId: 'bridge-z1',
      events: [
        { type: 'session.idle', session: 'zcode:s1' },
        { type: 'agent.ask' },
      ],
    });
    assert.equal(ev.status, 200);
    assert.equal(ev.body.accepted, 2);
    const events = ctx.hub.listEvents();
    assert.equal(events.length, 2);
    assert.ok(events[1].id > events[0].id);
    assert.equal(events[0].type, 'session.idle');

    // 心跳时间被 hello/pull/event 刷新（注入时钟起点）。
    assert.equal(ctx.hub.getBridge('bridge-z1').lastSeen, ctx.clock.now());
  } finally {
    await ctx.stop();
  }
});

test('01.7 终态重复结果不重复终结；不同 host 不互领任务', async () => {
  const ctx = await startHub();
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    await ctx.post('/bridge/hello', { host: 'claude', bridgeId: 'b-c' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });

    // claude 桥领不到 zcode 的任务。
    assert.deepEqual(await claim(ctx, { bridgeId: 'b-c' }), []);
    const [task] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(task.taskId, t.taskId);

    await ctx.post('/bridge/result', { ...sendBody(task), bridgeId: 'b-z' });
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.DONE);
    // 重复回失败结果不改变终态。
    await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: t.taskId,
      ok: false,
      result: { status: 'rejected', reason: 'x' },
    });
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.DONE);
  } finally {
    await ctx.stop();
  }
});

test('01.7 result 可选 requestId：缺省按当前 attempt；带值不匹配被忽略', async () => {
  const ctx = await startHub();
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const [delivered] = await claim(ctx, { bridgeId: 'b-z' });

    // 不匹配 attempt：忽略，任务仍 claimed。
    await ctx.post('/bridge/result', sendBody(delivered, { requestId: 'wrong-id' }));
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.CLAIMED);
    // 当前 attempt（缺省）：生效。
    await ctx.post('/bridge/result', sendBody(delivered));
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.DONE);
  } finally {
    await ctx.stop();
  }
});

// ---- 01.3 领取超时原 requestId 重派（H3）----------------------------------
test('01.3 领取后不回结果，超时再 pull 拿到同一 taskId/requestId；回结果后查终态', async () => {
  const ctx = await startHub({ config: { claimTimeoutMs: 1000 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const [first] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(first.taskId, t.taskId);

    // 未到超时：领不到。
    ctx.clock.advance(999);
    assert.deepEqual(await claim(ctx, { bridgeId: 'b-z' }), []);

    // 到超时：原 requestId 重派。
    ctx.clock.advance(1);
    const [second] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(second.taskId, t.taskId);
    assert.equal(second.requestId, first.requestId);

    await ctx.post('/bridge/result', sendBody(second, { bridgeId: 'b-z' }));
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.DONE);
  } finally {
    await ctx.stop();
  }
});

// ---- 01.4 冷启动新 requestId 重试（H4）------------------------------------
test('01.4 send 明确 rejected 命中原因表→延迟后新 requestId 重试，最多 3 次', async () => {
  const ctx = await startHub({
    config: { coldStartReasons: ['cold_start'], coldStartRetryDelayMs: 100, maxRetries: 3 },
  });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    let [task] = await claim(ctx, { bridgeId: 'b-z' });
    const originalRequestId = task.requestId;
    let previousRequestId = originalRequestId;

    // 首次派发之外共 3 次「换新 requestId」重试。
    for (let i = 1; i <= 3; i++) {
      const res = await ctx.post('/bridge/result', {
        bridgeId: 'b-z',
        taskId: task.taskId,
        ok: false,
        result: { status: 'rejected', reason: 'cold_start' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.retried, 'retried');
      const current = ctx.hub.getTask(t.taskId);
      assert.equal(current.retries, i);
      assert.notEqual(current.requestId, previousRequestId);
      previousRequestId = current.requestId;

      // 未到间隔：领不到；到间隔后重新领取。
      ctx.clock.advance(99);
      assert.deepEqual(await claim(ctx, { bridgeId: 'b-z' }), []);
      ctx.clock.advance(1);
      const next = await claim(ctx, { bridgeId: 'b-z' });
      assert.equal(next.length, 1);
      assert.equal(next[0].requestId, previousRequestId);
      task = next[0];
    }

    // 第 4 次拒绝：已达上限 → failed 终态，不再换新 ID。
    await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task.taskId,
      ok: false,
      result: { status: 'rejected', reason: 'cold_start' },
    });
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.FAILED);
    assert.equal(ctx.hub.getTask(t.taskId).errorCode, 'retry-exhausted');
    assert.equal(ctx.hub.getTask(t.taskId).requestId, previousRequestId);

    // 终态后再 pull 领不到。
    ctx.clock.advance(1000);
    assert.deepEqual(await claim(ctx, { bridgeId: 'b-z' }), []);
  } finally {
    await ctx.stop();
  }
});

test('01.4 不匹配原因不重试；unknown 不换新 ID；create 部分成功不重试', async () => {
  const ctx = await startHub({
    config: { coldStartReasons: ['cold_start'], coldStartRetryDelayMs: 100 },
  });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });

    // 不匹配原因：直接 failed 终态，不换新 ID。
    const t1 = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    let [task] = await claim(ctx, { bridgeId: 'b-z' });
    const rid = task.requestId;
    await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task.taskId,
      ok: false,
      result: { status: 'rejected', reason: 'permanent' },
    });
    assert.equal(ctx.hub.getTask(t1.taskId).status, STATUS.FAILED);
    assert.equal(ctx.hub.getTask(t1.taskId).requestId, rid);

    // unknown：原 ID 对账，保持 claimed。
    const t2 = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    [task] = await claim(ctx, { bridgeId: 'b-z' });
    await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task.taskId,
      ok: true,
      result: { status: 'unknown' },
    });
    assert.equal(ctx.hub.getTask(t2.taskId).status, STATUS.CLAIMED);
    assert.equal(ctx.hub.getTask(t2.taskId).requestId, task.requestId);

    // create 已创建但首条投递 rejected：会话已存在，原样返回，不换新 ID。
    const t3 = ctx.hub.submitTask({ host: 'zcode', action: 'create', input: {} });
    [task] = await claim(ctx, { bridgeId: 'b-z' });
    await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task.taskId,
      ok: false,
      result: {
        status: 'rejected',
        reason: 'cold_start',
        creation: 'created',
        firstInput: { status: 'rejected' },
      },
    });
    assert.equal(ctx.hub.getTask(t3.taskId).status, STATUS.FAILED);
    assert.equal(ctx.hub.getTask(t3.taskId).requestId, task.requestId);
  } finally {
    await ctx.stop();
  }
});

test('01.4 create 明确 creation=rejected 命中原因表 → 换新 requestId 重试', async () => {
  const ctx = await startHub({
    config: { coldStartReasons: ['cold_start'], coldStartRetryDelayMs: 100 },
  });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'create', input: {} });
    const [task] = await claim(ctx, { bridgeId: 'b-z' });
    const oldRequestId = task.requestId;

    const res = await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task.taskId,
      ok: false,
      result: { status: 'rejected', reason: 'cold_start', creation: 'rejected' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.retried, 'retried');
    const current = ctx.hub.getTask(t.taskId);
    assert.equal(current.retries, 1);
    assert.notEqual(current.requestId, oldRequestId);
    assert.equal(current.status, STATUS.QUEUED);

    ctx.clock.advance(100);
    const [next] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(next.requestId, current.requestId);
  } finally {
    await ctx.stop();
  }
});

// ---- 01.5 离线排队、上线补发、超期（H5）----------------------------------
test('01.5 目标桥离线任务保留 queued；hello 后领取；到寿命 expired 不再领', async () => {
  const ctx = await startHub({ config: { taskLifetimeMs: 10_000 } });
  try {
    // 尚无桥 hello：任务提交后留在 queued（离线缓冲）。
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.QUEUED);
    assert.equal(ctx.hub.listTasks({ status: STATUS.QUEUED }).length, 1);

    // 桥上线 hello 后领取积压任务。
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const [task] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(task.taskId, t.taskId);

    // 另一任务领取后不回结果，到总寿命 → expired，后续不再领。
    const t2 = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const [task2] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(task2.taskId, t2.taskId);
    ctx.clock.set(1_000_000 + 10_001);
    assert.deepEqual(await claim(ctx, { bridgeId: 'b-z' }), []);
    assert.equal(ctx.hub.getTask(t2.taskId).status, STATUS.EXPIRED);
  } finally {
    await ctx.stop();
  }
});

// ---- 01.6 hub 重启未完成任务保留（H6）------------------------------------
test('01.6 重启后 queued 可领取，claimed 按领取超时以原 requestId 恢复，终态不退回 queued', async () => {
  const ctx = await startHub({ config: { claimTimeoutMs: 1000 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });

    // 1) claimed 未回结果任务：领取后保持 claimed。
    const claimed = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const [claimedDelivered] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(claimedDelivered.taskId, claimed.taskId);
    assert.equal(ctx.hub.getTask(claimed.taskId).status, STATUS.CLAIMED);

    // 2) 终态任务：领取后回结果，进入 done。
    const done = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const [doneDelivered] = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(doneDelivered.taskId, done.taskId);
    await ctx.post('/bridge/result', sendBody(doneDelivered, { bridgeId: 'b-z' }));
    assert.equal(ctx.hub.getTask(done.taskId).status, STATUS.DONE);

    // 3) queued 任务：保持 queued 等待重启后领取。
    const queued = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    assert.equal(ctx.hub.getTask(queued.taskId).status, STATUS.QUEUED);

    // 停止并重启 hub（保留 DB）。
    await restartHub(ctx);
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });

    // queued 仍可领取；claimed 未到超时不重复派发；done 不退回。
    const tasks = await claim(ctx, { bridgeId: 'b-z' });
    assert.deepEqual(tasks.map((t) => t.taskId), [queued.taskId]);
    assert.equal(ctx.hub.getTask(done.taskId).status, STATUS.DONE);
    // 把重启后领到的 queued 任务回执为终态，避免它也在后续超时重派中出现。
    await ctx.post('/bridge/result', sendBody(tasks[0], { bridgeId: 'b-z' }));
    assert.equal(ctx.hub.getTask(queued.taskId).status, STATUS.DONE);

    // claimed 到领取超时后以「原 requestId」恢复派发（非终态、不退回 queued 终态）。
    ctx.clock.advance(1000);
    const afterTimeout = await claim(ctx, { bridgeId: 'b-z' });
    assert.equal(afterTimeout.length, 1);
    assert.equal(afterTimeout[0].taskId, claimed.taskId);
    assert.equal(afterTimeout[0].requestId, claimedDelivered.requestId);
    assert.equal(ctx.hub.getTask(claimed.taskId).status, STATUS.CLAIMED);
  } finally {
    await ctx.stop();
  }
});
