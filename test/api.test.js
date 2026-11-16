// api.test.js — 客户端 /api/* 五端点与 watch/unwatch（票02 02.1，02.4 接口侧）。
// 每个用例独立临时目录 + 真 hub + 假桥，全部随机端口；webhook 不参与本文件。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { STATUS } from '../src/protocol.js';

// 短等待配置：默认等 300ms、上限 1s；显式传 waitMs 的用例同样受上限约束。
const SHORT_WAIT = { callWaitDefaultMs: 300, callWaitMaxMs: 1000 };

// 以客户端身份调用 /api/*（复用假桥的 post：Bearer + 正确 Host）。
function api(ctx, route, opts = {}) {
  return ctx.post(route, opts.body ?? {}, {
    method: opts.method ?? 'POST',
    token: opts.token,
    host: opts.host,
  });
}

// ---- 02.1 create / send / list / read 全流程，projects 也可路由 ------------

test('02.1 /api/call 走通 create→send→list→read，projects 也可路由', async () => {
  const ctx = await startHub({ ...SHORT_WAIT, clock: createClock(2_000_000) });
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: {
      create: () => ({ ok: true, result: { creation: 'created', session: 'zcode:s1' } }),
      send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }),
      list: () => ({ ok: true, result: { sessions: [{ id: 's1', title: 't', status: 'idle', project: null }] } }),
      read: () => ({ ok: true, result: { summary: 'hello', messages: [] } }),
      projects: () => ({ ok: true, result: { projects: [{ id: 'p1', name: 'proj' }] } }),
    },
  });
  try {
    const created = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'create', input: { prompt: 'P1' }, waitMs: 2000 },
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.equal(created.body.status, 'done');
    assert.equal(typeof created.body.taskId, 'string');
    // 创建/发送回执同时含 taskId 与 operation（主管裁定）。
    assert.deepEqual(Object.keys(created.body.operation).sort(), ['action', 'input', 'requestId', 'taskId']);
    assert.equal(created.body.operation.action, 'create');
    assert.deepEqual(created.body.operation.input, { prompt: 'P1' });
    assert.deepEqual(created.body.result, { creation: 'created', session: 'zcode:s1' });

    const sent = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'send', input: { session: 'zcode:s1', prompt: 'P2' }, waitMs: 2000 },
    });
    assert.equal(sent.body.status, 'done');
    assert.equal(sent.body.operation.action, 'send');
    assert.deepEqual(sent.body.operation.input, { session: 'zcode:s1', prompt: 'P2' });

    const listed = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'list', input: { limit: 5 }, waitMs: 2000 },
    });
    assert.equal(listed.body.status, 'done');
    assert.deepEqual(listed.body.result, {
      sessions: [{ id: 's1', title: 't', status: 'idle', project: null }],
    });

    const read = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'read', input: { session: 'zcode:s1' }, waitMs: 2000 },
    });
    assert.equal(read.body.status, 'done');
    assert.deepEqual(read.body.result, { summary: 'hello', messages: [] });

    const projects = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'projects', input: {}, waitMs: 2000 },
    });
    assert.equal(projects.body.status, 'done');
    assert.deepEqual(projects.body.result, { projects: [{ id: 'p1', name: 'proj' }] });

    // 假桥确实收到预期动作与正文。
    assert.deepEqual(
      bridge.received.map((t) => t.action).sort(),
      ['create', 'list', 'projects', 'read', 'send'],
    );
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('02.1 无结果时等到上限返回 {status:"pending",taskId}；随后 /api/task/:id 查同一任务', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    // 无桥在线：任务排队，等待到期。
    const res = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'send', input: { session: 'zcode:s9', prompt: 'x' }, waitMs: 100 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, 'pending');
    assert.equal(typeof res.body.taskId, 'string');
    assert.equal(res.body.operation.action, 'send');

    // 同一任务可查，不新建任务。
    const task = await api(ctx, `/api/task/${res.body.taskId}`, { method: 'GET' });
    assert.equal(task.status, 200);
    assert.equal(task.body.ok, true);
    assert.equal(task.body.task.taskId, res.body.taskId);
    assert.equal(task.body.task.status, STATUS.QUEUED);
    const tasks1 = ctx.hub.listTasks();
    assert.equal(tasks1.length, 1);

    // 桥上线补发后任务完成；再次查询同一 taskId 看到终态。
    const bridge = startFakeBridge({
      hub: { port: ctx.port, token: ctx.token },
      handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'queued' } }) },
    });
    try {
      for (let i = 0; i < 50; i++) {
        const t = ctx.hub.getTask(res.body.taskId);
        if (t.status === STATUS.DONE) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const after = await api(ctx, `/api/task/${res.body.taskId}`, { method: 'GET' });
      assert.equal(after.body.task.status, STATUS.DONE);
      assert.equal(ctx.hub.listTasks().length, 1); // 全程未新建任务
    } finally {
      bridge.stop();
    }
  } finally {
    await ctx.stop();
  }
});

test('02.1 /api/call 默认等待使用可注入短配置，超限截断到上限', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    const started = Date.now();
    const res = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'list', input: {} }, // 不传 waitMs → 默认 300ms
    });
    assert.equal(res.body.status, 'pending');
    assert.ok(Date.now() - started < 2500, `default wait took ${Date.now() - started}ms`);

    const res2 = await api(ctx, '/api/call', {
      body: { host: 'zcode', action: 'list', input: {}, waitMs: 999_999 }, // 上限截断
    });
    assert.equal(res2.body.status, 'pending');
  } finally {
    await ctx.stop();
  }
});

// ---- 02.1 错误契约：参数错误 → {ok:false,error:{code,message}} -------------

test('02.1 /api/call 参数错误、未知 action 均为受控错误契约', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    const cases = [
      [{ action: 'list', input: {} }, 'invalid-input'], // 缺 host
      [{ host: 'zcode', action: 'bogus', input: {} }, 'unknown-action'],
      [{ host: 'zcode', action: 'list', input: 'nope' }, 'invalid-input'],
      [{ host: 'zcode', action: 'create', input: {} }, 'invalid-input'], // 缺 prompt
      [{ host: 'zcode', action: 'create', input: { prompt: '' } }, 'invalid-input'],
      [{ host: 'zcode', action: 'send', input: { session: 'no-colon', prompt: 'x' } }, 'invalid-input'],
      [{ host: 'zcode', action: 'send', input: { session: 'zcode:s1' } }, 'invalid-input'],
      [{ host: 'zcode', action: 'read', input: { session: 'zcode:s1', view: 'nope' } }, 'invalid-input'],
      [{ host: 'zcode', action: 'list', input: { limit: 0 } }, 'invalid-input'],
      [{ host: 'zcode', action: 'wait', input: { operations: [] } }, 'invalid-input'],
    ];
    for (const [body, code] of cases) {
      const res = await api(ctx, '/api/call', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, code);
      assert.equal(typeof res.body.error.message, 'string');
      assert.ok(res.body.error.message.length > 0);
    }
  } finally {
    await ctx.stop();
  }
});

test('02.1 /api/task 未知任务 404 task-not-found；方法不匹配 400', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    const missing = await api(ctx, '/api/task/00000000-0000-0000-0000-000000000000', { method: 'GET' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'task-not-found');

    const wrongMethod = await api(ctx, '/api/call', { method: 'GET' });
    assert.equal(wrongMethod.status, 400);
    assert.equal(wrongMethod.body.error.code, 'invalid-input');

    const hostsWrong = await api(ctx, '/api/hosts', { body: {} });
    assert.equal(hostsWrong.status, 400);
  } finally {
    await ctx.stop();
  }
});

test('02.1 /api/* 鉴权与 Host 校验沿用票01，错误体为客户端契约', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    const noToken = await api(ctx, '/api/hosts', { method: 'GET', token: null });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.body.error.code, 'unauthorized');
    assert.equal(typeof noToken.body.error.message, 'string');

    const badHost = await api(ctx, '/api/hosts', { method: 'GET', host: 'evil.example:1' });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.body.error.code, 'bad-host');
  } finally {
    await ctx.stop();
  }
});

// ---- hosts / events / ask / watch -------------------------------------------

test('02.1 /api/hosts 报告桥能力与在线情况', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    const empty = await api(ctx, '/api/hosts', { method: 'GET' });
    assert.deepEqual(empty.body, { ok: true, hosts: [] });

    const bridge = startFakeBridge({
      hub: { port: ctx.port, token: ctx.token },
      host: 'zcode',
      capabilities: ['sessions.read'],
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      const hosts = await api(ctx, '/api/hosts', { method: 'GET' });
      assert.equal(hosts.body.hosts.length, 1);
      const h = hosts.body.hosts[0];
      assert.equal(h.host, 'zcode');
      assert.equal(h.bridgeId, 'bridge-fake');
      assert.equal(h.online, true);
      assert.deepEqual(h.capabilities, ['sessions.read']);
      assert.deepEqual(Object.keys(h).sort(), [
        'bridgeId', 'capabilities', 'host', 'lastSeen', 'online', 'sessions', 'version',
      ]);
    } finally {
      bridge.stop();
    }
  } finally {
    await ctx.stop();
  }
});

test('02.1 /api/events?since= 用持久化递增 ID，lastId 支持续读', async () => {
  const ctx = await startHub(SHORT_WAIT);
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
  });
  try {
    bridge.postEvent([
      { type: 'session.idle', session: 'zcode:a' },
      { type: 'session.needs_attention', session: 'zcode:a' },
      { type: 'agent.ask' },
    ]);
    await new Promise((r) => setTimeout(r, 50));

    const first = await api(ctx, '/api/events?since=0', { method: 'GET' });
    assert.equal(first.status, 200);
    assert.equal(first.body.events.length, 3);
    assert.ok(first.body.lastId >= 3);
    const ids = first.body.events.map((e) => e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.ok(new Set(ids).size === ids.length);

    const rest = await api(ctx, `/api/events?since=${first.body.lastId}`, { method: 'GET' });
    assert.equal(rest.body.events.length, 0);
    assert.equal(rest.body.lastId, first.body.lastId);

    bridge.postEvent([{ type: 'session.idle', session: 'zcode:a' }]);
    await new Promise((r) => setTimeout(r, 50));
    const next = await api(ctx, `/api/events?since=${first.body.lastId}`, { method: 'GET' });
    assert.equal(next.body.events.length, 1);
    assert.ok(next.body.events[0].id > first.body.lastId);

    const bad = await api(ctx, '/api/events?since=abc', { method: 'GET' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'invalid-input');
  } finally {
    bridge.stop();
    await ctx.stop();
  }
});

test('02.1 /api/ask 记 agent.ask 事件（含正文供 events 查询）；空正文拒绝', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    const res = await api(ctx, '/api/ask', {
      body: { message: 'SECRET-ASK-MARKER-9f3', session: 'zcode:s1' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(Number.isInteger(res.body.eventId), true);

    const events = ctx.hub.listEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'agent.ask');
    assert.equal(events[0].sessionRef, 'zcode:s1');
    assert.equal(events[0].data.message, 'SECRET-ASK-MARKER-9f3');

    const empty = await api(ctx, '/api/ask', { body: { message: '' } });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error.code, 'invalid-input');

    const badSession = await api(ctx, '/api/ask', { body: { message: 'hi', session: 'bad ref' } });
    assert.equal(badSession.status, 400);
  } finally {
    await ctx.stop();
  }
});

test('02.1 /api/watch 与 /api/unwatch 增删关注列表', async () => {
  const ctx = await startHub(SHORT_WAIT);
  try {
    const w = await api(ctx, '/api/watch', { body: { session: 'zcode:s1' } });
    assert.equal(w.body.ok, true);
    assert.deepEqual(w.body, { ok: true, session: 'zcode:s1', watched: true });
    assert.equal(ctx.hub.store.isSessionWatched('zcode:s1'), true);

    const again = await api(ctx, '/api/watch', { body: { session: 'zcode:s1' } });
    assert.equal(again.body.watched, true);
    assert.equal(ctx.hub.store.listWatchedSessions().length, 1); // 幂等不重复

    const uw = await api(ctx, '/api/unwatch', { body: { session: 'zcode:s1' } });
    assert.deepEqual(uw.body, { ok: true, session: 'zcode:s1', watched: false });
    assert.equal(ctx.hub.store.isSessionWatched('zcode:s1'), false);

    const bad = await api(ctx, '/api/watch', { body: { session: 'nope' } });
    assert.equal(bad.status, 400);
  } finally {
    await ctx.stop();
  }
});
