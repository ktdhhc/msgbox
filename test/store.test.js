// store.test.js — SQLite 表结构与事务性领取/状态更新（01.3/01.5/01.6/01.7 基础）。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { STATUS } from '../src/protocol.js';

function makeStore(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-store-'));
  const store = new Store({
    dataDir: dir,
    config: {
      claimTimeoutMs: 1000,
      taskLifetimeMs: 10_000,
      coldStartRetryDelayMs: 50,
      maxRetries: 3,
      onlineTimeoutMs: 1000,
      ...config,
    },
  });
  return { store, dir };
}

test('建表并落盘持久化：重启后任务仍在', () => {
  const { store, dir } = makeStore();
  const task = store.submitTask({
    host: 'zcode',
    action: 'send',
    input: { session: 'zcode:s1', prompt: 'SECRET-PROMPT' },
    sessionRef: 'zcode:s1',
    now: 1000,
  });
  assert.equal(task.status, STATUS.QUEUED);
  assert.equal(task.host, 'zcode');
  assert.deepEqual(task.input.prompt, 'SECRET-PROMPT');
  assert.equal(task.expiresAt, 1000 + 10_000);
  const dbPath = path.join(dir, 'msgbox.sqlite');
  store.close();

  const reopened = new Store({ dataDir: dir });
  const loaded = reopened.getTask(task.taskId);
  assert.equal(loaded.status, STATUS.QUEUED);
  assert.equal(loaded.requestId, task.requestId);
  assert.deepEqual(loaded.input, task.input);
  assert.ok(fs.existsSync(dbPath));
  reopened.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('领取超时以原 requestId 恢复派发（H3），claimed 不退回其它状态', () => {
  const { store, dir } = makeStore({ claimTimeoutMs: 1000 });
  const t = store.submitTask({
    host: 'zcode',
    action: 'send',
    input: {},
    sessionRef: 'zcode:s1',
    now: 0,
  });

  const first = store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
  assert.equal(first.length, 1);
  assert.equal(first[0].taskId, t.taskId);
  assert.equal(first[0].requestId, t.requestId);

  // 未到超时：再次 pull 领不到。
  assert.equal(store.claimTasks({ bridgeId: 'b2', host: 'zcode', now: 999 }).length, 0);

  // 到超时：原 requestId 重派。
  const second = store.claimTasks({ bridgeId: 'b2', host: 'zcode', now: 1000 });
  assert.equal(second.length, 1);
  assert.equal(second[0].taskId, t.taskId);
  assert.equal(second[0].requestId, t.requestId);
  assert.equal(store.getTask(t.taskId).claimedBy, 'b2');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('冷启动重试换新 requestId，retries+1，不重置创建时间与 24h 期限', () => {
  const { store, dir } = makeStore({ coldStartRetryDelayMs: 50, maxRetries: 3 });
  const t = store.submitTask({
    host: 'zcode',
    action: 'send',
    input: {},
    now: 1000,
  });
  const r1 = store.retryTaskWithNewRequestId({ taskId: t.taskId, now: 2000 });
  assert.equal(r1.status, 'retried');
  assert.notEqual(r1.task.requestId, t.requestId);
  assert.equal(r1.task.retries, 1);
  assert.equal(r1.task.createdAt, 1000);
  assert.equal(r1.task.expiresAt, 1000 + 10_000);
  assert.equal(r1.task.nextDispatchAt, 2000 + 50);

  store.retryTaskWithNewRequestId({ taskId: t.taskId, now: 3000 });
  store.retryTaskWithNewRequestId({ taskId: t.taskId, now: 4000 });
  const exhausted = store.retryTaskWithNewRequestId({ taskId: t.taskId, now: 5000 });
  assert.equal(exhausted.status, 'exhausted');
  assert.equal(exhausted.task.status, STATUS.FAILED);
  assert.equal(exhausted.task.errorCode, 'retry-exhausted');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('终态幂等：首个结果生效，重复结果不重复终结，attempt 不匹配被忽略', () => {
  const { store, dir } = makeStore();
  const t = store.submitTask({ host: 'zcode', action: 'send', input: {}, sessionRef: 'zcode:s1', now: 0 });
  store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });

  const first = store.completeTask({
    taskId: t.taskId,
    requestId: t.requestId,
    ok: true,
    result: { status: 'accepted' },
    now: 10,
  });
  assert.equal(first.status, 'completed');
  assert.equal(first.task.status, STATUS.DONE);
  assert.equal(first.task.awaitingIdle, true);

  const dup = store.completeTask({
    taskId: t.taskId,
    requestId: t.requestId,
    ok: false,
    result: { status: 'rejected' },
    now: 20,
  });
  assert.equal(dup.status, 'already-terminal');
  assert.equal(dup.task.status, STATUS.DONE);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('带值不匹配的 requestId 被忽略，不改变非终态任务', () => {
  const { store, dir } = makeStore();
  const t = store.submitTask({ host: 'zcode', action: 'send', input: {}, now: 0 });
  store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });

  const mismatch = store.completeTask({
    taskId: t.taskId,
    requestId: 'wrong-attempt',
    ok: false,
    now: 10,
  });
  assert.equal(mismatch.status, 'ignored-attempt-mismatch');
  assert.equal(store.getTask(t.taskId).status, STATUS.CLAIMED);

  // 缺省 requestId 的当前 attempt 首个结果生效。
  const accepted = store.completeTask({ taskId: t.taskId, ok: true, now: 20 });
  assert.equal(accepted.status, 'completed');
  assert.equal(store.getTask(t.taskId).status, STATUS.DONE);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('总寿命到期标记 expired，之后不再领取', () => {
  const { store, dir } = makeStore({ taskLifetimeMs: 1000 });
  const t = store.submitTask({ host: 'zcode', action: 'send', input: {}, now: 0 });
  const claimed = store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
  assert.equal(claimed.length, 1);
  // 到寿命且未回结果 → expired
  const after = store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 1000 });
  assert.equal(after.length, 0);
  assert.equal(store.getTask(t.taskId).status, STATUS.EXPIRED);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('不同 host 不互领任务；session 过滤生效', () => {
  const { store, dir } = makeStore();
  const t1 = store.submitTask({ host: 'zcode', action: 'send', input: {}, sessionRef: 'zcode:a', now: 0 });
  store.submitTask({ host: 'claude', action: 'send', input: {}, sessionRef: 'claude:b', now: 0 });
  const z = store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
  assert.equal(z.length, 1);
  assert.equal(z[0].taskId, t1.taskId);
  // session 过滤：不匹配则领不到。
  const filtered = store.claimTasks({ bridgeId: 'b2', host: 'zcode', sessions: ['zcode:other'], now: 2000 });
  assert.equal(filtered.length, 0);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('events 持久化递增 ID；bridges 心跳与在线状态', () => {
  const { store, dir } = makeStore({ onlineTimeoutMs: 1000 });
  const id1 = store.appendEvent({ type: 'session.idle', sessionRef: 'zcode:s1', at: 10 });
  const id2 = store.appendEvent({ type: 'agent.ask', sessionRef: null, at: 20 });
  assert.ok(id2 > id1);
  assert.equal(store.listEvents().length, 2);

  store.upsertBridge({ bridgeId: 'b1', host: 'zcode', version: '1.0', now: 100 });
  assert.equal(store.getBridge('b1').online, true);
  assert.equal(store.getBridge('b1').version, '1.0');
  store.markBridgesOffline({ now: 5000 });
  assert.equal(store.getBridge('b1').online, false);
  store.upsertBridge({ bridgeId: 'b1', host: 'zcode', now: 6000 });
  assert.equal(store.getBridge('b1').online, true);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B2 失败/部分成功回执完整保留（不因 ok=false 被丢弃）', () => {
  const { store, dir } = makeStore();
  const partial = {
    status: 'rejected',
    reason: 'cold',
    creation: 'created',
    session: 'zcode:sess_partial',
    firstInput: { status: 'rejected', reason: 'cold' },
  };
  const t = store.submitTask({ host: 'zcode', action: 'create', input: {}, now: 0 });
  store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
  const out = store.completeTask({
    taskId: t.taskId,
    ok: false,
    result: partial,
    errorCode: 'bridge-error',
    now: 10,
  });
  assert.equal(out.status, 'completed');
  assert.equal(out.task.status, STATUS.FAILED);
  // 结构化回执完整可见（含嵌套字段）。
  assert.deepEqual(out.task.result, partial);
  assert.equal(out.task.result.creation, 'created');
  assert.equal(out.task.result.firstInput.status, 'rejected');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B3 create 成功从 session 字段写 sessionRef 与 awaitingIdle', () => {
  const { store, dir } = makeStore();
  const t = store.submitTask({ host: 'zcode', action: 'create', input: {}, now: 0 });
  assert.equal(t.sessionRef, null);
  store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
  const out = store.completeTask({
    taskId: t.taskId,
    ok: true,
    result: { creation: 'created', session: 'zcode:sess_new_1' },
    now: 10,
  });
  assert.equal(out.task.sessionRef, 'zcode:sess_new_1');
  assert.equal(out.task.awaitingIdle, true);
  assert.equal(out.task.status, STATUS.DONE);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B3 send 成功沿用提交时的 sessionRef（不依赖回执字段）', () => {
  const { store, dir } = makeStore();
  const t = store.submitTask({
    host: 'zcode',
    action: 'send',
    input: {},
    sessionRef: 'zcode:sess_existing',
    now: 0,
  });
  store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
  const out = store.completeTask({
    taskId: t.taskId,
    ok: true,
    // 故意不带 session 字段，send 应沿用提交时引用。
    result: { status: 'accepted', accepted: 'start_now' },
    now: 10,
  });
  assert.equal(out.task.sessionRef, 'zcode:sess_existing');
  assert.equal(out.task.awaitingIdle, true);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B4 查询边界刷新时间状态：静默离线与超期即时可见', () => {
  const { store, dir } = makeStore({ onlineTimeoutMs: 1000, taskLifetimeMs: 2000 });
  store.upsertBridge({ bridgeId: 'b1', host: 'zcode', now: 100 });
  const t = store.submitTask({ host: 'zcode', action: 'send', input: {}, now: 100 });
  // 推进时钟超过 lastSeen+阈值与 expiresAt(100+2000=2100)，仅通过查询触发刷新。
  assert.equal(store.getBridge('b1', { now: 2200 }).online, false);
  assert.equal(store.getTask(t.taskId, { now: 2200 }).status, STATUS.EXPIRED);
  assert.equal(store.listTasks({ now: 2200 })[0].status, STATUS.EXPIRED);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B4 超期任务回执被拒为 expired（事务内再次校验 expiresAt）', () => {
  const { store, dir } = makeStore({ taskLifetimeMs: 1000 });
  const t = store.submitTask({ host: 'zcode', action: 'send', input: {}, now: 0 });
  store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
  // now 已超过 expiresAt：completeTask 应先判超期，不接受结果。
  const out = store.completeTask({
    taskId: t.taskId,
    ok: true,
    result: { status: 'accepted' },
    now: 1001,
  });
  assert.equal(out.status, 'expired');
  assert.equal(store.getTask(t.taskId).status, STATUS.EXPIRED);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('close 幂等：重复关闭不抛错', () => {
  const { store, dir } = makeStore();
  store.close();
  store.close(); // 不应抛错
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B3(复审) read/list 等非 create/send 带 sessionRef 成功也不置 awaitingIdle', () => {
  const { store, dir } = makeStore();
  for (const action of ['read', 'list', 'wait', 'projects']) {
    const t = store.submitTask({
      host: 'zcode',
      action,
      input: {},
      sessionRef: 'zcode:sess_1',
      now: 0,
    });
    store.claimTasks({ bridgeId: 'b1', host: 'zcode', now: 0 });
    const out = store.completeTask({
      taskId: t.taskId,
      ok: true,
      result: { session: 'zcode:sess_1' },
      now: 10,
    });
    assert.equal(out.task.status, STATUS.DONE, action);
    assert.equal(out.task.awaitingIdle, false, `${action} 不应置 awaitingIdle`);
  }
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('B2(复审) 重试耗尽终结时保存最终结构化回执', () => {
  const { store, dir } = makeStore({ maxRetries: 1, coldStartRetryDelayMs: 10 });
  const finalReceipt = {
    status: 'rejected',
    reason: 'cold_start',
    creation: 'rejected',
  };
  const t = store.submitTask({ host: 'zcode', action: 'send', input: {}, now: 0 });
  // 第 1 次拒绝：换新 ID 重试（retries 0 < maxRetries 1）。
  const r1 = store.retryTaskWithNewRequestId({ taskId: t.taskId, result: finalReceipt, now: 10 });
  assert.equal(r1.status, 'retried');
  // 第 2 次拒绝：retries 已达上限 → 耗尽终结，保存回执。
  const r2 = store.retryTaskWithNewRequestId({ taskId: t.taskId, result: finalReceipt, now: 20 });
  assert.equal(r2.status, 'exhausted');
  assert.equal(r2.task.status, STATUS.FAILED);
  assert.deepEqual(r2.task.result, finalReceipt);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
