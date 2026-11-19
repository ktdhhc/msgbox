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

      // 未到间隔：领不到；到间隔后重新领取。间隔逐次拉长：基准 ×1、×3、×6。
      const delay = 100 * [1, 3, 6][i - 1];
      ctx.clock.advance(delay - 1);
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

// ---- 返工：B2/B3/B4/B5 + 提交内缺口 ---------------------------------------
test('B2 部分成功回执（creation=created + firstInput rejected）完整可见，不触发整次 create 重试', async () => {
  const ctx = await startHub({ config: { coldStartReasons: ['*'] } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const partial = {
      status: 'rejected',
      reason: 'cold_start',
      creation: 'created',
      session: 'zcode:sess_partial',
      firstInput: { status: 'rejected', reason: 'cold_start' },
    };
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'create', input: {} });
    const [task] = await claim(ctx, { bridgeId: 'b-z' });
    const rid = task.requestId;
    const res = await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task.taskId,
      ok: false,
      result: partial,
    });
    assert.equal(res.status, 200);
    const finalTask = ctx.hub.getTask(t.taskId);
    // 部分成功：原样终结，不换新 ID、不重试。
    assert.equal(finalTask.status, STATUS.FAILED);
    assert.equal(finalTask.requestId, rid);
    assert.equal(finalTask.retries, 0);
    // 结构化回执完整可见（含嵌套字段与会话引用）。
    assert.deepEqual(finalTask.result, partial);
    assert.equal(finalTask.result.firstInput.status, 'rejected');
  } finally {
    await ctx.stop();
  }
});

test('B3 create 成功回执的 session 字段写入 sessionRef 与 awaitingIdle（HTTP 端到端）', async () => {
  const ctx = await startHub();
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'create', input: {} });
    const [task] = await claim(ctx, { bridgeId: 'b-z' });
    await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task.taskId,
      ok: true,
      result: { creation: 'created', session: 'zcode:sess_new_http' },
    });
    const finalTask = ctx.hub.getTask(t.taskId);
    assert.equal(finalTask.status, STATUS.DONE);
    assert.equal(finalTask.sessionRef, 'zcode:sess_new_http');
    assert.equal(finalTask.awaitingIdle, true);
  } finally {
    await ctx.stop();
  }
});

test('B4 超期任务回执被拒为 task-expired（410），不标 done', async () => {
  const ctx = await startHub({ config: { taskLifetimeMs: 1000 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const [task] = await claim(ctx, { bridgeId: 'b-z' });
    // 推进到超过总寿命后再回成功结果。
    ctx.clock.set(1_000_000 + 1001);
    const res = await ctx.post('/bridge/result', sendBody(task, { bridgeId: 'b-z' }));
    assert.equal(res.status, 410);
    assert.equal(res.body.error, ERRORS.TASK_EXPIRED);
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.EXPIRED);
  } finally {
    await ctx.stop();
  }
});

test('B4 静默离线推进时钟后查询即显示 offline（无后台调度）', async () => {
  const ctx = await startHub({ config: { onlineTimeoutMs: 1000 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    assert.equal(ctx.hub.getBridge('b-z').online, true);
    ctx.clock.advance(1001);
    // 仅通过查询触发刷新，不等待任何后台任务。
    assert.equal(ctx.hub.getBridge('b-z').online, false);
    assert.equal(ctx.hub.listBridges()[0].online, false);
  } finally {
    await ctx.stop();
  }
});

test('B5 哨兵字符串经 events/bridgeId 上报后不进入日志', async () => {
  // 含空格的自由文本：不满足引用白名单，任何路径都不应入库或记日志。
  const SENTINEL = 'SECRET SENTINEL 9f3a2b';
  const logs = [];
  const ctx = await startHub({ config: { logger: (e) => logs.push(e) } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    // 非法事件 type（哨兵）应被跳过，不入库、不记日志。
    const r1 = await ctx.post('/bridge/event', {
      bridgeId: 'b-z',
      events: [{ type: SENTINEL, session: 'zcode:s1' }],
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.accepted, 0);
    assert.equal(ctx.hub.listEvents().length, 0);

    // 合法事件，但 session 含哨兵（非法引用）应丢弃引用且不记日志。
    const r2 = await ctx.post('/bridge/event', {
      bridgeId: 'b-z',
      events: [{ type: 'session.idle', session: SENTINEL }],
    });
    assert.equal(r2.status, 200);
    assert.equal(ctx.hub.listEvents()[0].sessionRef, null);

    // 非法 bridgeId（含哨兵）应被拒绝，不进入日志。
    const r3 = await ctx.post('/bridge/event', {
      bridgeId: SENTINEL,
      events: [{ type: 'session.idle' }],
    });
    assert.equal(r3.status, 400);

    const serialized = JSON.stringify(logs);
    assert.equal(serialized.includes(SENTINEL), false);
  } finally {
    await ctx.stop();
  }
});

test('空 pull 长轮询非零等待：等待中被提交的任务可被唤醒领取', async () => {
  const ctx = await startHub({ config: { pollIntervalMs: 5, longPollMaxMs: 3000 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    // 发起一个 waitMs>0 的长轮询（不 await，稍后唤醒）。
    const pending = ctx.post('/bridge/pull', { bridgeId: 'b-z', waitMs: 2000 });
    // 等长轮询进入等待后提交任务。
    await new Promise((r) => setTimeout(r, 20));
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(res.body.tasks.length, 1);
    assert.equal(res.body.tasks[0].taskId, t.taskId);
  } finally {
    await ctx.stop();
  }
});

test('两桥并发 pull 同一任务不双领（事务领取）', async () => {
  const ctx = await startHub({ config: { pollIntervalMs: 5 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b1' });
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b2' });
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    const [r1, r2] = await Promise.all([
      ctx.post('/bridge/pull', { bridgeId: 'b1', waitMs: 0 }),
      ctx.post('/bridge/pull', { bridgeId: 'b2', waitMs: 0 }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const got = [...r1.body.tasks, ...r2.body.tasks].filter((x) => x.taskId === t.taskId);
    assert.equal(got.length, 1);
    assert.equal(ctx.hub.getTask(t.taskId).status, STATUS.CLAIMED);
  } finally {
    await ctx.stop();
  }
});

test('B2(复审) 默认通配原因表下第四次拒绝后 result 完整可见', async () => {
  const ctx = await startHub({ config: { coldStartRetryDelayMs: 50, maxRetries: 3 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'b-z' });
    const finalReceipt = {
      status: 'rejected',
      reason: 'cold_start',
      creation: 'rejected',
    };
    const t = ctx.hub.submitTask({ host: 'zcode', action: 'send', input: {} });
    // 共 4 次拒绝：3 次换新 ID 重试，第 4 次耗尽终结。
    for (let i = 0; i < 3; i++) {
      const [task] = await claim(ctx, { bridgeId: 'b-z' });
      await ctx.post('/bridge/result', {
        bridgeId: 'b-z',
        taskId: task.taskId,
        ok: false,
        result: finalReceipt,
      });
      ctx.clock.advance(50 * [1, 3, 6][i]);
    }
    const [task4] = await claim(ctx, { bridgeId: 'b-z' });
    await ctx.post('/bridge/result', {
      bridgeId: 'b-z',
      taskId: task4.taskId,
      ok: false,
      result: finalReceipt,
    });
    const final = ctx.hub.getTask(t.taskId);
    assert.equal(final.status, STATUS.FAILED);
    assert.equal(final.errorCode, 'retry-exhausted');
    // 最终结构化回执完整保留。
    assert.deepEqual(final.result, finalReceipt);
    assert.equal(final.result.reason, 'cold_start');
  } finally {
    await ctx.stop();
  }
});

// 仅 Windows 跑真实 icacls 断言；其它平台跳过并说明。
test('B1(复审) 预置 Everyone:(R) 的 hub.json 启动后 DACL 仅当前用户', { skip: process.platform !== 'win32' && 'non-Windows' }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const pathMod = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { createHub } = await import('../src/hub.js');

  const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'msgbox-acl-'));
  let hub = null;
  try {
    const hubPath = pathMod.join(dir, 'hub.json');
    // 预置一个带其它主体显式授权的文件（含一个旧令牌）。
    fs.writeFileSync(hubPath, JSON.stringify({ port: 47831, token: 'old-token' }));
    try {
      execFileSync('icacls', [hubPath, '/grant', 'Everyone:(R)'], { stdio: 'pipe' });
    } catch {
      // 某些精简版系统可能没有 Everyone 别名；跳过以免误报。
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    }
    // 用真实 ACL 启动。
    const clock = createClock();
    hub = createHub({ dataDir: dir, port: 0, fileLog: false, now: clock.now });
    await hub.start();

    const out = execFileSync('icacls', [hubPath], { encoding: 'utf8' });
    // 去掉文件名行后的授权行：应只有当前用户一条 (F)，没有 Everyone。
    const lines = out.split('\n').map((s) => s.trim()).filter(Boolean);
    const grantLines = lines.filter((l) => l.includes(':('));
    const user = process.env.USERNAME || process.env.USER || 'Users';
    assert.equal(grantLines.length, 1, `期望仅一条授权，实际:\n${out}`);
    assert.equal(grantLines[0].toLowerCase().includes(`${user.toLowerCase()}:(f)`), true, grantLines[0]);
    assert.equal(/everyone/i.test(out), false);
    // hub.json 结构正确；正常重启沿用原 token（不随意更换），实际端口已写入。
    const json = JSON.parse(fs.readFileSync(hubPath, 'utf8'));
    assert.deepEqual(Object.keys(json).sort(), ['port', 'token']);
    assert.equal(json.port, hub.port);
    assert.equal(json.token, 'old-token');
  } finally {
    if (hub) await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
