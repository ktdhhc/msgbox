// bridge.test.js — 正式桥全流程（票据 03.1～03.4、03.6 部分、03.7）。
// 假 ctx（桩）＋ 真 hub（port 0 + 独立临时 MSGBOX_DATA_DIR）：读 hub.json →
// hello → 长轮询 pull → 领取 → 六动作转换 → result 回报；hub 重启重连。
// 桥自身不监听任何端口；测试不触碰真实 %USERPROFILE%\.msgbox。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, restartHub } from '../../test/helpers/hub.js';
import { createFakeCtx } from './helpers/fake-ctx.mjs';
import { createBridge } from '../plugins/msgbox-bridge/extension.mjs';

const PLUGIN_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'plugins',
  'msgbox-bridge',
);

// 测试用短节奏：长轮询 120ms、执行期心跳 60ms、退避 20ms 起步上限 150ms。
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
  let last;
  for (;;) {
    try {
      last = fn();
      if (last) return last;
    } catch {
      /* 断言条件尚未满足时允许探测函数抛错 */
    }
    if (Date.now() > deadline) {
      throw new Error(`waitFor timeout: ${label} (last=${JSON.stringify(last) ?? 'undefined'})`);
    }
    await sleep(10);
  }
}

const logMsgs = (fake) => fake.logs.map((l) => l.msg);
const countLog = (fake, exact) => logMsgs(fake).filter((m) => m === exact).length;

/** 标准起法：真 hub（写 hub.json 到自己的 dataDir）＋ 假 ctx 桥读同一 hub.json 文件。 */
async function setup(hubOverrides = {}, timings = TEST_TIMINGS) {
  const hub = await startHub(hubOverrides);
  const fake = createFakeCtx();
  const bridge = createBridge(fake, { configPath: path.join(hub.dir, 'hub.json'), timings });
  // 票1 助手时钟默认静止；以 1:1 步进近似真实时间流逝，
  // 使领取超时/冷启动延迟/在线超时按真实节奏推进。
  const ticker = setInterval(() => hub.clock.advance(25), 25);
  if (typeof ticker.unref === 'function') ticker.unref();
  bridge.start();
  return {
    hub,
    fake,
    bridge,
    async teardown() {
      await bridge.stop();
      clearInterval(ticker);
      await hub.stop();
    },
    async waitOnline() {
      await waitFor(() => hub.hub.getBridge('zcode-bridge')?.online === true, 'bridge online');
    },
  };
}

function rowOf(sessionId, status, extra = {}) {
  return {
    session: { kind: 'app', sessionId, workspacePath: 'C:\\w' },
    title: `SELFTEST ${sessionId}`,
    status,
    sourceAvailability: 'online',
    ...extra,
  };
}

// ---- 03.1 清单 ----------------------------------------------------------------

test('03.1+票04 清单与本地市场：0.4.4、fullAccess、notifications、rows:4，三处版本一致', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_DIR, '.zcode-plugin', 'plugin.json'), 'utf8'),
  );
  assert.equal(manifest.name, 'msgbox-bridge');
  assert.equal(manifest.version, '0.4.4');
  assert.equal(manifest.extension.main, 'extension.mjs');
  assert.deepEqual(manifest.extension.grants, ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications']);
  // 依据：上游 EXTENSION_PROTOCOL_VERSIONS = { sessions:1, rows:4 }；isProtocolCompatible
  // 要求清单声明等于当前版本（或缺省），声明 rows:1 会在真机网关报 incompatible，
  // 使走 rows 协议的 sessions.setPermissionMode（msgbox mode）失败。故 rows 必须为 4。
  assert.deepEqual(manifest.extension.protocols, { sessions: 1, rows: 4 });
  assert.equal(manifest.extension.engines.zcode, '^1.4.0');
  assert.deepEqual(manifest.extension.activationEvents, ['onAvailable']);
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, 'extension.mjs')));
  const raw = fs.readFileSync(path.join(PLUGIN_DIR, '.zcode-plugin', 'plugin.json'), 'utf8');
  assert.ok(raw.includes('sessions.fullAccess'));

  const market = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, '..', '..', 'marketplace.json'), 'utf8'));
  assert.equal(market.name, 'msgbox-local');
  const entry = market.plugins.find((p) => p.name === 'msgbox-bridge');
  assert.ok(entry, 'marketplace lists msgbox-bridge');
  assert.equal(entry.version, '0.4.4');
  assert.equal(entry.source, './plugins/msgbox-bridge');

  // 桥内报告版本与清单一致。
  const extSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'extension.mjs'), 'utf8');
  assert.match(extSrc, /PLUGIN_VERSION\s*=\s*['"]0.4.4['"]/);
});

// ---- 03.2 连接生命周期 ----------------------------------------------------------

test('03.2 假ctx+真hub 走通 读hub.json→hello→pull→领取→执行→result；心跳/在线可见', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const bridgeRow = env.hub.hub.getBridge('zcode-bridge');
    assert.equal(bridgeRow.online, true);
    assert.equal(bridgeRow.host, 'zcode');
    assert.equal(bridgeRow.version, '0.4.4');
    assert.equal(bridgeRow.role, null, '0.4.0 不再报角色');
    // hosts 报告 = 清单声明的能力（非已授权状态）；fullAccess / notifications 声明后仍需重新授权。
    assert.deepEqual(bridgeRow.capabilities, ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications']);
    assert.deepEqual(bridgeRow.actions, [
      'projects', 'models', 'list', 'read', 'create', 'send', 'mode', 'rename', 'wait',
      'interrupt', 'open', 'answer', 'archive', 'pin', 'toast',
    ]);
    assert.deepEqual(bridgeRow.events, ['events.idle', 'events.attention', 'events.interactions', 'events.userInput', 'events.peer']);

    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_1', prompt: 'hello there' },
      sessionRef: 'zcode:sess_1',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'send task done');
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.result.status, 'accepted');
    assert.equal(done.result.delivery, 'start_now');
    assert.equal(done.result.session, 'zcode:sess_1');
    assert.equal(done.result.requestId, task.requestId);
    assert.equal(done.sessionRef, 'zcode:sess_1');
    assert.equal(done.awaitingIdle, true);

    assert.equal(env.fake.calls.length, 1);
    assert.equal(env.fake.calls[0].method, 'sendToSession');
    assert.deepEqual(env.fake.calls[0].input, {
      sessionId: 'sess_1',
      prompt: 'hello there',
      requestId: task.requestId,
    });
  } finally {
    await env.teardown();
  }
});

test('03.2 hub 不存在：activate 立即返回不阻塞，后台退避重读配置；hub 出现后连上；start 不重复启动循环', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-bridge-cfg-'));
  const fake = createFakeCtx();
  const bridge = createBridge(fake, { configPath: path.join(dir, 'hub.json'), timings: TEST_TIMINGS });
  try {
    const t0 = Date.now();
    bridge.start();
    bridge.start(); // 重复 start 必须是 no-op
    assert.ok(Date.now() - t0 < 200, 'start() does not block waiting for hub');

    await sleep(120);
    assert.equal(fake.calls.length, 0);
    assert.ok(logMsgs(fake).some((m) => m.startsWith('hub-config code=')), 'config error logged');

    // hub 随后出现（同一目录 → hub.json 出现），桥在退避后连上。
    const hub = await startHub({ config: { dataDir: dir } });
    try {
      await waitFor(() => hub.hub.getBridge('zcode-bridge')?.online === true, 'late hub connect');
      await sleep(100);
      assert.equal(countLog(fake, 'hub-hello'), 1, 'exactly one polling loop / one hello');
      assert.equal(fake.calls.length, 0);
    } finally {
      await bridge.stop();
      await hub.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- 03.3 六动作入参/结果转换 ----------------------------------------------------

test('03.3 list→listSessions：--project 裸 id 经 listProjects 唯一匹配后透传原引用', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('listProjects', () => ({
      projects: [{ project: { kind: 'app', projectId: 'p1', sourceServerId: 'srv1' }, title: 'P One' }],
      searchScope: { scopes: [], unavailableSources: [] },
    }));
    const listResult = {
      sessions: [rowOf('sess_a', 'idle', { updatedAt: '2026-11-17T00:00:00.000Z' })],
      searchScope: { scopes: [], unavailableSources: [] },
    };
    env.fake.setBehavior('listSessions', () => listResult);

    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'list',
      input: { query: 'selftest', project: 'p1', limit: 5 },
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'list done');
    const listCall = env.fake.calls.filter((c) => c.method === 'listSessions')[0];
    assert.ok(listCall, 'listSessions called');
    assert.deepEqual(listCall.input, {
      query: 'selftest',
      project: { kind: 'app', projectId: 'p1', sourceServerId: 'srv1' },
      limit: 5,
    });
    assert.deepEqual(env.hub.hub.getTask(task.taskId).result, {
      ...listResult,
      sessions: listResult.sessions.map((row) => ({ ...row, statusSource: 'saved' })),
    }, '没收到过 onDidChangeList 的会话标 saved');
  } finally {
    await env.teardown();
  }
});

test('03.3 list 不传 project 用宿主默认；project 未找到/不唯一受控报错', async () => {
  const env = await setup();
  try {
    await env.waitOnline();

    const t1 = env.hub.hub.submitTask({ host: 'zcode', action: 'list', input: { query: 'x' } });
    await waitFor(() => env.hub.hub.getTask(t1.taskId).status === 'done', 'list no-project');
    assert.deepEqual(env.fake.calls.at(-1).input, { query: 'x' });

    env.fake.setBehavior('listProjects', () => ({
      projects: [],
      searchScope: { scopes: [], unavailableSources: [] },
    }));
    const t2 = env.hub.hub.submitTask({ host: 'zcode', action: 'list', input: { project: 'nope' } });
    await waitFor(() => env.hub.hub.getTask(t2.taskId).status === 'failed', 'project-not-found');
    assert.ok(logMsgs(env.fake).includes('list failed code=project-not-found'));

    env.fake.setBehavior('listProjects', () => ({
      projects: [
        { project: { kind: 'app', projectId: 'dup', sourceServerId: 'a' }, title: 'A' },
        { project: { kind: 'app', projectId: 'dup', sourceServerId: 'b' }, title: 'B' },
      ],
      searchScope: { scopes: [], unavailableSources: [] },
    }));
    const t3 = env.hub.hub.submitTask({ host: 'zcode', action: 'list', input: { project: 'dup' } });
    await waitFor(() => env.hub.hub.getTask(t3.taskId).status === 'failed', 'project-ambiguous');
    assert.ok(logMsgs(env.fake).includes('list failed code=project-ambiguous'));
    assert.equal(env.fake.calls.filter((c) => c.method === 'listSessions').length, 1);
  } finally {
    await env.teardown();
  }
});

test('03.3 projects→listProjects 透传 query 与结果', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const projectsResult = {
      projects: [{ project: { kind: 'app', projectId: 'p9' }, title: 'Nine' }],
      searchScope: { scopes: [], unavailableSources: [] },
    };
    env.fake.setBehavior('listProjects', () => projectsResult);
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'projects',
      input: { query: 'nine' },
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'projects done');
    assert.deepEqual(env.fake.calls[0].input, { query: 'nine' });
    assert.deepEqual(env.hub.hub.getTask(task.taskId).result, projectsResult);
  } finally {
    await env.teardown();
  }
});

test('03.3 read→readSession：剥 zcode: 前缀；旧式无前缀 sessionId 不改写；view/limit 透传', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const messagesResult = {
      view: 'messages',
      session: { kind: 'app', sessionId: 'sess_9', workspacePath: 'C:\\w' },
      messages: [{ id: 'm1', role: 'user', text: 'hi' }],
    };
    env.fake.setBehavior('readSession', (input) =>
      input.view === 'messages' ? messagesResult : { view: 'summary', summary: rowOf(input.sessionId, 'idle') },
    );

    const t1 = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'read',
      input: { session: 'zcode:sess_9', view: 'messages', limit: 3 },
    });
    await waitFor(() => env.hub.hub.getTask(t1.taskId).status === 'done', 'read messages');
    assert.deepEqual(env.fake.calls.at(-1).input, { sessionId: 'sess_9', view: 'messages', limit: 3 });
    assert.deepEqual(env.hub.hub.getTask(t1.taskId).result, messagesResult);

    const t2 = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'read',
      input: { session: 'session_legacy001', view: 'summary' },
    });
    await waitFor(() => env.hub.hub.getTask(t2.taskId).status === 'done', 'read legacy');
    assert.deepEqual(env.fake.calls.at(-1).input, { sessionId: 'session_legacy001', view: 'summary' });
  } finally {
    await env.teardown();
  }
});

test('03.3 create→createSession：写动作显式用 hub requestId；project 解析；回执补 zcode: 前缀', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('listProjects', () => ({
      projects: [{ project: { kind: 'app', projectId: 'p1', sourceServerId: 'srv1' }, title: 'P One' }],
      searchScope: { scopes: [], unavailableSources: [] },
    }));

    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'create',
      input: { prompt: 'make a thing', project: 'p1', model: 'glm-x' },
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'create done');
    const createCall = env.fake.calls.filter((c) => c.method === 'createSession')[0];
    assert.ok(createCall, 'createSession called');
    assert.deepEqual(createCall.input, {
      prompt: 'make a thing',
      requestId: task.requestId,
      project: { kind: 'app', projectId: 'p1', sourceServerId: 'srv1' },
      model: 'glm-x',
    });
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.result.creation, 'created');
    assert.equal(done.result.firstInput, 'accepted');
    assert.equal(done.result.delivery, 'start_now');
    assert.equal(done.result.session, 'zcode:sess_created_1');
    assert.equal(done.sessionRef, 'zcode:sess_created_1');
    assert.equal(done.awaitingIdle, true);

    // 不传 project/model：入参仅 prompt + requestId（宿主默认项目）。
    const t2 = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'create',
      input: { prompt: 'plain' },
    });
    await waitFor(() => env.hub.hub.getTask(t2.taskId).status === 'done', 'create default');
    assert.deepEqual(env.fake.calls.at(-1).input, { prompt: 'plain', requestId: t2.requestId });
  } finally {
    await env.teardown();
  }
});

// ---- 票04 权限模式 ------------------------------------------------------------

test('票04 create --mode：mode 原样透传 createSession.mode，requestId 一致', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'create',
      input: { prompt: 'p', mode: 'yolo' },
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'create mode done');
    const call = env.fake.calls.filter((c) => c.method === 'createSession')[0];
    assert.deepEqual(call.input, { prompt: 'p', requestId: task.requestId, mode: 'yolo' });
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.result.creation, 'created');
  } finally {
    await env.teardown();
  }
});

test('票04 mode→setPermissionMode：sessionId 去前缀、mode/requestId 透传；accepted/unchanged', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'mode',
      input: { session: 'zcode:sess_p1', mode: 'guarded' },
      sessionRef: 'zcode:sess_p1',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'mode done');
    const call = env.fake.calls.filter((c) => c.method === 'setPermissionMode')[0];
    assert.ok(call, 'setPermissionMode called');
    assert.deepEqual(call.input, { sessionId: 'sess_p1', mode: 'guarded', requestId: task.requestId });
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.result.status, 'accepted');
    assert.equal(done.result.requestId, task.requestId);

    // unchanged 分支。
    const t2 = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'mode',
      input: { session: 'zcode:sess_p2', mode: 'build' },
      sessionRef: 'zcode:sess_p2',
    });
    await waitFor(() => env.hub.hub.getTask(t2.taskId).status === 'done', 'mode unchanged');
    assert.equal(env.hub.hub.getTask(t2.taskId).result.status, 'unchanged');
  } finally {
    await env.teardown();
  }
});

test('票04 mode 错误码受控：forbidden/not-declared/not-granted 端到端保留，异常原文不外泄', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    for (const code of ['forbidden', 'not-declared', 'not-granted', 'incompatible', 'unavailable']) {
      env.fake.setBehavior('setPermissionMode', () => {
        const e = new Error('ERRMSG-MODE-SENTINEL-hidden');
        e.code = code;
        throw e;
      });
      const task = env.hub.hub.submitTask({
        host: 'zcode',
        action: 'mode',
        input: { session: 'zcode:sess_e', mode: 'yolo' },
        sessionRef: 'zcode:sess_e',
      });
      await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'failed', `${code} failed`);
      const failed = env.hub.hub.getTask(task.taskId);
      // 受控码经桥→hub 保留，不压成 bridge-error/internal。
      assert.equal(failed.errorCode, code, `errorCode for ${code}`);
      assert.ok(logMsgs(env.fake).includes(`mode failed code=${code}`));
      const all = logMsgs(env.fake).join('\n') + JSON.stringify(failed.result);
      assert.ok(!all.includes('ERRMSG-MODE-SENTINEL'), 'exception text never logged/stored');
    }
  } finally {
    await env.teardown();
  }
});

// ---- 票03 models / send --model ------------------------------------------------

test('票03 models→models.list：无参调用，字段原样返回；modelId 内斜杠不拆', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'models',
      input: { query: 'GLM' }, // query 由 CLI 侧过滤，桥不向 ctx.models.list 传参
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'models done');
    const call = env.fake.calls.filter((c) => c.method === 'models.list')[0];
    assert.ok(call, 'models.list called');
    assert.deepEqual(call.input, undefined, 'ctx.models.list() called with no arguments');
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.deepEqual(done.result, {
      models: [
        { id: 'openai/gpt-4', providerId: 'openai', modelId: 'gpt-4', label: 'gpt-4', providerName: 'OpenAI' },
        { id: 'vendor/glm-4.5-air', providerId: 'vendor', modelId: 'glm-4.5/air', label: 'glm-4.5/air', providerName: 'Vendor LLC' },
      ],
    });
    assert.equal(done.result.models[1].id, 'vendor/glm-4.5-air');
    assert.equal(done.result.models[1].modelId, 'glm-4.5/air');
  } finally {
    await env.teardown();
  }
});

test('票03 models 错误路径：上游 unavailable → 受控码，异常原文不进日志或结果', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('models.list', () => {
      const e = new Error('ERRMSG-MODEL-SENTINEL-hidden');
      e.code = 'unavailable';
      throw e;
    });
    const task = env.hub.hub.submitTask({ host: 'zcode', action: 'models', input: {} });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'failed', 'models failed');
    const failed = env.hub.hub.getTask(task.taskId);
    assert.equal(failed.ok, false);
    assert.ok(logMsgs(env.fake).includes('models failed code=unavailable'));
    const all = logMsgs(env.fake).join('\n') + JSON.stringify(failed.result);
    assert.ok(!all.includes('ERRMSG-MODEL-SENTINEL'), 'host exception text never logged/stored');
  } finally {
    await env.teardown();
  }
});

test('票03 send→sendToSession：--model 原样透传；保留 requestId 与 done 语义', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:s1', prompt: 'go', model: 'vendor/glm-4.5/air' },
      sessionRef: 'zcode:s1',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'send model done');
    const call = env.fake.calls.filter((c) => c.method === 'sendToSession')[0];
    assert.deepEqual(call.input, {
      sessionId: 's1',
      prompt: 'go',
      requestId: task.requestId,
      model: 'vendor/glm-4.5/air',
    });
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.result.status, 'accepted');
  } finally {
    await env.teardown();
  }
});

test('03.3 wait→waitSessions：operation 完整 JSON 回放并还原宿主引用；timeoutMs 钳制 ≤60s；mode 默认 all', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const waitResult = {
      status: 'completed',
      operations: [
        {
          operation: {
            session: { kind: 'app', sessionId: 'sess_w', workspacePath: 'C:\\w' },
            sessionId: 'sess_w',
            commandId: 'c1',
          },
          epoch: 'e1',
          revision: 3,
          status: 'completed',
        },
      ],
    };
    env.fake.setBehavior('waitSessions', () => waitResult);

    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'wait',
      input: {
        operations: [
          // 完整 operation JSON（create/send 回执原样）＋ 仅有 sessionId 的形态。
          { session: { kind: 'app', sessionId: 'sess_w', workspacePath: 'C:\\w' }, sessionId: 'sess_w', commandId: 'c1' },
          { sessionId: 'zcode:sess_w2', commandId: 'c2' },
        ],
        timeoutMs: 120000,
        mode: 'any',
      },
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'wait done');
    assert.deepEqual(env.fake.calls[0].input, {
      operations: [
        { sessionId: 'sess_w', commandId: 'c1' },
        { sessionId: 'sess_w2', commandId: 'c2' },
      ],
      mode: 'any',
      timeoutMs: 60000,
    });
    assert.deepEqual(env.hub.hub.getTask(task.taskId).result, waitResult);

    // 默认：mode=all、timeoutMs=60000；wait 动作不带 requestId。
    const t2 = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'wait',
      input: { operations: [{ sessionId: 'sess_w', commandId: 'c1' }] },
    });
    await waitFor(() => env.hub.hub.getTask(t2.taskId).status === 'done', 'wait defaults');
    assert.deepEqual(env.fake.calls.at(-1).input, {
      operations: [{ sessionId: 'sess_w', commandId: 'c1' }],
      mode: 'all',
      timeoutMs: 60000,
    });
  } finally {
    await env.teardown();
  }
});

test('03.3 wait 超长等待真实透传：timeoutMs 在桥上限内不被截断', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const t = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'wait',
      input: { operations: [{ sessionId: 'sess_w', commandId: 'c1' }], timeoutMs: 45000 },
    });
    await waitFor(() => env.hub.hub.getTask(t.taskId).status === 'done', 'wait 45s cap');
    assert.equal(env.fake.calls[0].input.timeoutMs, 45000);
  } finally {
    await env.teardown();
  }
});

test('03.3 在途执行并发 ≤4：六个 wait 任务最多同时执行 4 个', async () => {
  const env = await setup();
  let active = 0;
  let maxActive = 0;
  try {
    await env.waitOnline();
    env.fake.setBehavior('waitSessions', async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(80);
      active -= 1;
      return { status: 'completed', operations: [] };
    });
    const tasks = [];
    for (let i = 0; i < 6; i += 1) {
      tasks.push(
        env.hub.hub.submitTask({
          host: 'zcode',
          action: 'wait',
          input: { operations: [{ sessionId: `sess_c${i}`, commandId: `c${i}` }], timeoutMs: 60000 },
        }),
      );
    }
    await waitFor(
      () => tasks.every((t) => env.hub.hub.getTask(t.taskId).status === 'done'),
      'six waits done',
      10000,
    );
    assert.equal(env.fake.calls.length, 6);
    assert.ok(maxActive <= 4, `in-flight never exceeds 4 (observed ${maxActive})`);
    assert.ok(maxActive >= 2, `executor actually parallelizes (observed ${maxActive})`);
  } finally {
    await env.teardown();
  }
});

// ---- 03.4 回执矩阵：如实回报，不粉饰、不自造 ID 重试 -----------------------------

test('03.4 send accepted/queued 如实回传', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('sendToSession', (input) => ({
      requestId: input.requestId,
      session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
      admission: 'accepted',
      delivery: 'queued',
    }));
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_q', prompt: 'q' },
      sessionRef: 'zcode:sess_q',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'queued done');
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.result.status, 'accepted');
    assert.equal(done.result.delivery, 'queued');
    assert.equal(done.awaitingIdle, true);
  } finally {
    await env.teardown();
  }
});

test('03.4 send 明确 rejected（注入具体冷启动码）→ hub 以新 requestId 重试，桥两次都用 hub 值', async () => {
  const env = await setup({ config: { coldStartReasons: ['cold-boot'] } });
  try {
    await env.waitOnline();
    let n = 0;
    env.fake.setBehavior('sendToSession', (input) => {
      n += 1;
      if (n === 1) {
        return {
          requestId: input.requestId,
          session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
          admission: 'rejected',
          delivery: 'none',
          reason: 'cold-boot',
        };
      }
      return {
        requestId: input.requestId,
        session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
        admission: 'accepted',
        delivery: 'start_now',
      };
    });
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_c', prompt: 'c' },
      sessionRef: 'zcode:sess_c',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'cold retry done');
    assert.equal(env.fake.calls.length, 2);
    const r1 = env.fake.calls[0].input.requestId;
    const r2 = env.fake.calls[1].input.requestId;
    assert.notEqual(r1, r2, 'hub retried with a new requestId');
    assert.equal(env.fake.calls[1].input.requestId, env.hub.hub.getTask(task.taskId).requestId);
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.retries, 1);
  } finally {
    await env.teardown();
  }
});

test('03.4 send rejected 重试耗尽：reason 原样带回 hub，桥不自造 ID、不额外重试', async () => {
  // 默认原因表通配 *（主管裁定 4 的产品默认；具体码表已在上一用例注入验证）。
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('sendToSession', (input) => ({
      requestId: input.requestId,
      session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
      admission: 'rejected',
      delivery: 'none',
      reason: 'cold-boot-REASON-SENTINEL',
    }));
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_x', prompt: 'x' },
      sessionRef: 'zcode:sess_x',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'failed', 'exhausted');
    const failed = env.hub.hub.getTask(task.taskId);
    assert.equal(failed.errorCode, 'retry-exhausted');
    assert.equal(failed.result.reason, 'cold-boot-REASON-SENTINEL');
    // 初始 + 最多 3 次重试 = 4 次派发，桥恰好执行 4 次，每次都用 hub 的 requestId。
    assert.equal(env.fake.calls.length, 4);
    const ids = env.fake.calls.map((c) => c.input.requestId);
    assert.equal(new Set(ids).size, 4, 'each attempt used the hub-provided requestId');
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0));
  } finally {
    await env.teardown();
  }
});

test('03.4 send unknown → hub 以原 requestId 重派（对账），桥重派后仍用同值', async () => {
  const env = await setup({ config: { claimTimeoutMs: 300 } });
  try {
    await env.waitOnline();
    let n = 0;
    env.fake.setBehavior('sendToSession', (input) => {
      n += 1;
      if (n === 1) {
        return {
          requestId: input.requestId,
          session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
          admission: 'unknown',
          delivery: 'unknown',
        };
      }
      return {
        requestId: input.requestId,
        session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
        admission: 'accepted',
        delivery: 'start_now',
      };
    });
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_u', prompt: 'u' },
      sessionRef: 'zcode:sess_u',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'unknown reconcile done', 8000);
    assert.equal(env.fake.calls.length, 2);
    assert.equal(env.fake.calls[0].input.requestId, task.requestId);
    assert.equal(env.fake.calls[1].input.requestId, task.requestId, 're-dispatch keeps the same requestId');
    assert.equal(env.hub.hub.getTask(task.taskId).requestId, task.requestId);
  } finally {
    await env.teardown();
  }
});

test('03.4 create creation=rejected（明确未创建）→ hub 新 requestId 重试；created 后正常', async () => {
  const env = await setup({ config: { coldStartReasons: ['cold-boot'] } });
  try {
    await env.waitOnline();
    let n = 0;
    env.fake.setBehavior('createSession', (input) => {
      n += 1;
      if (n === 1) {
        return { requestId: input.requestId, creation: 'rejected', firstInput: 'rejected', delivery: 'none', reason: 'cold-boot' };
      }
      return {
        requestId: input.requestId,
        creation: 'created',
        firstInput: 'accepted',
        delivery: 'start_now',
        session: { kind: 'app', sessionId: 'sess_created_2', workspacePath: 'C:\\w' },
        operation: { session: { kind: 'app', sessionId: 'sess_created_2', workspacePath: 'C:\\w' }, sessionId: 'sess_created_2', commandId: 'cmd_2' },
      };
    });
    const task = env.hub.hub.submitTask({ host: 'zcode', action: 'create', input: { prompt: 'p' } });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'create retry done');
    assert.equal(env.fake.calls.length, 2);
    assert.notEqual(env.fake.calls[0].input.requestId, env.fake.calls[1].input.requestId);
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.result.creation, 'created');
    assert.equal(done.sessionRef, 'zcode:sess_created_2');
    assert.equal(done.awaitingIdle, true);
  } finally {
    await env.teardown();
  }
});

test('03.4 create 已创建但首条 rejected：原样返回不重试，sessionRef 仍写入', async () => {
  const env = await setup({ config: { coldStartReasons: ['*'] } });
  try {
    await env.waitOnline();
    env.fake.setBehavior('createSession', (input) => ({
      requestId: input.requestId,
      creation: 'created',
      firstInput: 'rejected',
      delivery: 'none',
      session: { kind: 'app', sessionId: 'sess_partial', workspacePath: 'C:\\w' },
      reason: 'first-input-cold',
    }));
    const task = env.hub.hub.submitTask({ host: 'zcode', action: 'create', input: { prompt: 'p' } });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'partial done');
    assert.equal(env.fake.calls.length, 1, 'no bridge-side or hub-side retry');
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.retries, 0);
    assert.equal(done.result.creation, 'created');
    assert.equal(done.result.firstInput, 'rejected');
    assert.equal(done.result.session, 'zcode:sess_partial');
    assert.equal(done.sessionRef, 'zcode:sess_partial');
  } finally {
    await env.teardown();
  }
});

test('03.4 ctx 抛错：桥如实回 ok:false，受控错误码；不重试不粉饰', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('sendToSession', () => {
      const e = new Error('ERRMSG-SENTINEL-hidden-detail');
      e.code = 'not-granted';
      throw e;
    });
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_e', prompt: 'e' },
      sessionRef: 'zcode:sess_e',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'failed', 'throw failed');
    assert.equal(env.fake.calls.length, 1, 'bridge does not retry on its own');
    const failed = env.hub.hub.getTask(task.taskId);
    assert.equal(failed.ok, false);
    assert.equal(failed.errorCode, 'bridge-error');
    assert.ok(logMsgs(env.fake).includes('send failed code=not-granted'));

    // 无受控码的异常归 internal。
    env.fake.setBehavior('sendToSession', () => {
      throw new Error('plain failure');
    });
    const t2 = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_e2', prompt: 'e2' },
      sessionRef: 'zcode:sess_e2',
    });
    await waitFor(() => env.hub.hub.getTask(t2.taskId).status === 'failed', 'internal failed');
    assert.ok(logMsgs(env.fake).includes('send failed code=internal'));

    // 顺手修（复审建议）：kebab-case 但不在已知枚举内的宿主码同样归 internal，
    // 宿主自由文本不进日志。
    env.fake.setBehavior('sendToSession', () => {
      const e = new Error('ERRMSG-SENTINEL-weird-code');
      e.code = 'weird-free-text-code';
      throw e;
    });
    const t3 = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_e3', prompt: 'e3' },
      sessionRef: 'zcode:sess_e3',
    });
    await waitFor(() => env.hub.hub.getTask(t3.taskId).status === 'failed', 'unknown code failed');
    assert.ok(logMsgs(env.fake).includes('send failed code=internal'));
    const all = logMsgs(env.fake).join('\n');
    assert.ok(!all.includes('weird-free-text-code'), 'unknown host code never logged');
  } finally {
    await env.teardown();
  }
});

// ---- B2 迟到失败不终结新 attempt ----------------------------------------------
// 复审复现场景：旧执行 A 挂起 → 领取超时以原 requestId 重派 → 重派回 rejected
// 换新 requestId → A 迟到抛错。修复前失败回报缺 requestId，hub 对缺省按当前
// attempt 接受，新 attempt 被误置 failed；修复后成功/失败回报统一附领取时的
// requestId，hub 现有 attempt 校验（不改 hub）忽略迟到结果。
// 用两座桥实例模拟 ZCode 重启前后的旧/新连接。
test('B2 旧执行迟到失败带原 requestId：hub 忽略，重派后的新 attempt 正常完成', async () => {
  const env = await setup(
    { config: { claimTimeoutMs: 400, coldStartReasons: ['cold-boot'] } },
    { ...TEST_TIMINGS, stopGraceMs: 150 },
  );
  let releaseA = null;
  let bridge2 = null;
  let fake2 = null;
  try {
    await env.waitOnline();
    // 旧桥的执行 A：挂起，测试稍后让它迟到抛错。
    env.fake.setBehavior('sendToSession', () => new Promise((_, reject) => {
      releaseA = () => reject(new Error('late failure'));
    }));
    const submitted = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_late', prompt: 'late' },
      sessionRef: 'zcode:sess_late',
    });
    const firstRequestId = submitted.requestId;

    await waitFor(() => env.fake.calls.length === 1, 'A claimed and hanging');
    await env.bridge.stop(); // 停旧桥；A 的执行在后台继续，结果仍会回报 hub

    // 新桥实例（模拟重启后的新连接）：重派回 rejected（冷启动）→ hub 换新 requestId。
    fake2 = createFakeCtx();
    fake2.setBehavior('sendToSession', (input) => {
      if (fake2.calls.length === 1) {
        return {
          requestId: input.requestId,
          session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
          admission: 'rejected',
          delivery: 'none',
          reason: 'cold-boot',
        };
      }
      return {
        requestId: input.requestId,
        session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
        admission: 'accepted',
        delivery: 'start_now',
      };
    });
    bridge2 = createBridge(fake2, {
      configPath: path.join(env.hub.dir, 'hub.json'),
      timings: TEST_TIMINGS,
    });
    bridge2.start();

    await waitFor(() => {
      const t = env.hub.hub.getTask(submitted.taskId);
      return t.retries === 1 && t.requestId !== firstRequestId;
    }, 'cold retry with new requestId', 8000);

    // 旧执行 A 迟到抛错：桥回报失败（现带领取时的原 requestId）→ hub 忽略。
    releaseA();
    await waitFor(
      () => logMsgs(env.fake).includes('send failed code=internal'),
      'late failure reported by old bridge',
      5000,
    );
    const afterLate = env.hub.hub.getTask(submitted.taskId);
    assert.notEqual(afterLate.status, 'failed', 'late failure must not terminate the new attempt');

    // 新 attempt 正常完成。
    await waitFor(() => env.hub.hub.getTask(submitted.taskId).status === 'done', 'new attempt done', 8000);
    const done = env.hub.hub.getTask(submitted.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.errorCode, null);
    assert.equal(done.result.status, 'accepted');
    assert.equal(done.retries, 1);
    assert.notEqual(done.requestId, firstRequestId, 'final attempt kept the new requestId');
    assert.equal(env.fake.calls.length, 1, 'old bridge executed only A');
    assert.equal(fake2.calls.length, 2, 'new bridge executed re-dispatch then success');
    assert.equal(fake2.calls[0].input.requestId, firstRequestId, 're-dispatch kept the same requestId');
    assert.equal(fake2.calls[1].input.requestId, done.requestId, 'cold retry used the new requestId');
  } finally {
    releaseA?.();
    if (bridge2) await bridge2.stop();
    await env.teardown();
  }
});

// ---- 03.6 重连 / 生命周期 --------------------------------------------------------

test('03.6 hub 重启（端口与令牌变化）后桥重读配置、重新 hello 并恢复领取', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const first = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_r1', prompt: 'r1' },
      sessionRef: 'zcode:sess_r1',
    });
    await waitFor(() => env.hub.hub.getTask(first.taskId).status === 'done', 'pre-restart task');
    const helloBefore = countLog(env.fake, 'hub-hello');
    assert.equal(helloBefore, 1);

    // 同目录重启：port 0 → 新端口；令牌也更换 → 桥必须重读 hub.json。
    await restartHub(env.hub, { token: 'fresh-token-0123456789abcdef' });
    assert.notEqual(env.hub.port, undefined);

    const second = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_r2', prompt: 'r2' },
      sessionRef: 'zcode:sess_r2',
    });
    await waitFor(() => env.hub.hub.getTask(second.taskId).status === 'done', 'post-restart task', 8000);
    assert.ok(logMsgs(env.fake).some((m) => m.startsWith('hub-disconnected code=')));
    assert.equal(countLog(env.fake, 'hub-hello'), 2, 'reconnected exactly once, no duplicate loop');

    // 稳定窗口内不再增长（轮询循环只有一份）。
    await sleep(300);
    assert.equal(countLog(env.fake, 'hub-hello'), 2);
  } finally {
    await env.teardown();
  }
});

test('03.6 deactivate 停轮询/定时器并释放订阅；之后不再领取任务', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    await env.bridge.stop();
    assert.equal(env.fake.subscriptionDisposed, true);
    assert.equal(env.bridge.state().loopSettled, true);
    assert.ok(logMsgs(env.fake).includes('bridge-deactivated'));

    const helloAtStop = countLog(env.fake, 'hub-hello');
    const logsAtStop = env.fake.logs.length;
    await sleep(300);
    assert.equal(countLog(env.fake, 'hub-hello'), helloAtStop, 'no reconnect after stop');
    assert.equal(env.fake.logs.length, logsAtStop, 'no timers left running');

    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_s', prompt: 's' },
      sessionRef: 'zcode:sess_s',
    });
    await sleep(400);
    assert.equal(env.hub.hub.getTask(task.taskId).status, 'queued', 'stopped bridge claims nothing');
  } finally {
    await env.teardown();
  }
});

test('03.6 长等待执行期间心跳持续推进（不被 wait 阻塞）', async () => {
  const env = await setup({ config: { claimTimeoutMs: 5000 } });
  let releaseWait;
  try {
    await env.waitOnline();
    const waitResult = { status: 'completed', operations: [] };
    env.fake.setBehavior(
      'waitSessions',
      () => new Promise((resolve) => {
        releaseWait = () => resolve(waitResult);
      }),
    );
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'wait',
      input: { operations: [{ sessionId: 'sess_w', commandId: 'c1' }], timeoutMs: 60000 },
    });
    await waitFor(() => env.fake.calls.some((c) => c.method === 'waitSessions'), 'wait claimed');

    // 执行挂起期间：无 pull，靠 hello 心跳保住在线；观察 ≥1.2 秒（> hub 在线阈值 1s）。
    await sleep(1200);
    assert.equal(env.hub.hub.getBridge('zcode-bridge').online, true, 'heartbeat kept bridge online');
    assert.equal(countLog(env.fake, 'hub-heartbeat') >= 2, true, 'heartbeat logs present');
    assert.equal(env.fake.calls.filter((c) => c.method === 'waitSessions').length, 1);
    assert.equal(env.hub.hub.getTask(task.taskId).status, 'claimed');

    releaseWait();
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'wait done');
    assert.deepEqual(env.hub.hub.getTask(task.taskId).result, waitResult);
  } finally {
    releaseWait?.();
    await env.teardown();
  }
});

test('03.6 长等待在途时 deactivate 在宽限内返回；在途结果仍回报 hub', async () => {
  const env = await setup({}, { ...TEST_TIMINGS, stopGraceMs: 150 });
  let releaseWait;
  try {
    await env.waitOnline();
    const waitResult = { status: 'completed', operations: [] };
    env.fake.setBehavior(
      'waitSessions',
      () => new Promise((resolve) => {
        releaseWait = () => resolve(waitResult);
      }),
    );
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'wait',
      input: { operations: [{ sessionId: 'sess_w', commandId: 'c1' }], timeoutMs: 60000 },
    });
    await waitFor(() => env.fake.calls.some((c) => c.method === 'waitSessions'), 'wait claimed');

    const t0 = Date.now();
    await env.bridge.stop(); // waitSessions 在途：deactivate 不得无限等待
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `deactivate returned within grace (${elapsed}ms)`);
    assert.equal(env.fake.subscriptionDisposed, true);

    releaseWait(); // 在途执行在后台收尾并回报结果
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'in-flight result reported', 8000);
    assert.deepEqual(env.hub.hub.getTask(task.taskId).result, waitResult);
    await waitFor(() => env.bridge.state().loopSettled === true, 'loop settled eventually');
  } finally {
    releaseWait?.();
    await env.teardown(); // stop 幂等
  }
});

// ---- 03.7 日志哨兵 ---------------------------------------------------------------

test('03.7 桥日志零命中：prompt 正文/令牌/自由文本 reason/异常原文；仍有动作与受控码', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const PROMPT = 'PROMPT-SENTINEL-7f3a';
    const REASON = 'REASON-SENTINEL-b82c';
    const ERRMSG = 'ERRMSG-SENTINEL-d41f';
    let n = 0;

    // 任务 A：ctx 抛错（异常原文含哨兵）→ ok:false 终态。
    env.fake.setBehavior('sendToSession', () => {
      const e = new Error(`boom ${ERRMSG}`);
      e.code = 'not-granted';
      throw e;
    });
    const taskA = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_log1', prompt: PROMPT },
      sessionRef: 'zcode:sess_log1',
    });
    await waitFor(() => env.hub.hub.getTask(taskA.taskId).status === 'failed', 'taskA failed');

    // 任务 B：rejected＋自由文本 reason 哨兵 → hub 冷启动重试后 accepted。
    env.fake.setBehavior('sendToSession', (input) => {
      n += 1;
      if (n === 1) {
        return {
          requestId: input.requestId,
          session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
          admission: 'rejected',
          delivery: 'none',
          reason: REASON,
        };
      }
      return {
        requestId: input.requestId,
        session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\\w' },
        admission: 'accepted',
        delivery: 'start_now',
      };
    });
    const taskB = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_log2', prompt: PROMPT },
      sessionRef: 'zcode:sess_log2',
    });
    await waitFor(() => env.hub.hub.getTask(taskB.taskId).status === 'done', 'taskB done');

    const token = env.hub.hub.token;
    const all = logMsgs(env.fake).join('\n');
    assert.ok(!all.includes(token), 'token never logged');
    assert.ok(!all.includes(PROMPT), 'prompt body never logged');
    assert.ok(!all.includes(REASON), 'host free-text reason never logged');
    assert.ok(!all.includes(ERRMSG), 'exception message never logged');

    assert.ok(all.includes('send failed code=not-granted'), 'action + controlled code present');
    assert.ok(all.includes('send ok'), 'successful action present');
    assert.ok(all.includes('hub-hello'), 'connection lifecycle present');
    // reason 原样进入 hub 回执（hub 侧存储允许，桥日志不允许）。
    assert.equal(env.hub.hub.getTask(taskB.taskId).result.status, 'accepted');
  } finally {
    await env.teardown();
  }
});

test('0.3.2 summarizeRows：后台/前台、最后一段文字、之后的工具调用', async () => {
  const { summarizeRows } = await import('../plugins/msgbox-bridge/extension.mjs');
  const s = summarizeRows([
    { rowId: 3, kind: 'toolCall', toolName: 'Read', status: 'success', createdAt: 't3' },
    { rowId: 1, kind: 'assistantText', text: '  开始拆票  ', createdAt: 't1' },
    { rowId: 2, kind: 'assistantText', text: '', createdAt: 't2' },
    { rowId: 4, kind: 'subagent', subagentType: 'hy', status: 'running', backgrounded: true, startedAt: 't4', createdAt: 't4' },
    { rowId: 5, kind: 'toolCall', toolName: 'Bash', status: 'running', createdAt: 't5' },
  ]);
  assert.equal(s.background, 1);
  assert.deepEqual(s.backgroundTasks, [{ name: 'subagent:hy', startedAt: 't4' }]);
  assert.deepEqual(s.running, [{ name: 'Bash', startedAt: 't5' }]);
  assert.deepEqual(s.lastText, { text: '开始拆票', at: 't1' });
  assert.equal(s.toolCallsSinceText, 3);
  assert.deepEqual(s.recentTools, ['Read', 'subagent:hy', 'Bash']);
  assert.equal(s.lastActivityAt, 't5');
  assert.deepEqual(summarizeRows(undefined).background, 0);
});

test('0.3.1(旧形状) 后台命令一启动就结束：按 workId 等结果回流；回流后不再算后台', async () => {
  const { summarizeRows, rowShapes } = await import('../plugins/msgbox-bridge/extension.mjs');
  const launched = [
    { rowId: 1, kind: 'toolCall', toolName: 'Bash', status: 'success', backgrounded: true, workId: 'w1', createdAt: Date.now() - 2000 },
    { rowId: 2, kind: 'assistantText', text: '已派后台，等回流', createdAt: Date.now() - 1000 },
  ];
  assert.equal(summarizeRows(launched).background, 1);
  const back = [...launched, { rowId: 3, kind: 'userInput', origin: 'backgroundResult', originMeta: { backgroundSource: 'bash', workId: 'w1' }, text: 'x', createdAt: 3 }];
  assert.equal(summarizeRows(back).background, 0);
  // 失败/取消的后台任务不算在跑。
  assert.equal(summarizeRows([{ rowId: 1, kind: 'toolCall', toolName: 'Bash', status: 'error', backgrounded: true, workId: 'w2' }]).background, 0);
  // 调试形状不含正文。
  const shapes = rowShapes(back);
  assert.equal(shapes.length, 3);
  assert.ok(!JSON.stringify(shapes).includes('已派后台'));
  assert.deepEqual(shapes[2].originMeta, { backgroundSource: 'bash', workId: 'w1' });
});

test('0.3.2 真实形状：Bash 靠入参 run_in_background；结果回来是新一轮 turnHeader(backgroundResult)', async () => {
  const { summarizeRows } = await import('../plugins/msgbox-bridge/extension.mjs');
  const bash = (rowId, turnId) => ({ rowId, turnId, kind: 'toolCall', toolName: 'Bash', status: 'success',
    inputText: '{"command":"sleep 90","run_in_background": true}' });
  const t1 = [
    { rowId: 1, turnId: 'T1', kind: 'turnHeader', origin: 'userInput' },
    { rowId: 2, turnId: 'T1', kind: 'userInput', origin: 'realUser' },
    bash(3, 'T1'),
    bash(4, 'T1'),
    { rowId: 5, turnId: 'T1', kind: 'toolCall', toolName: 'Read', status: 'success', input: { file: 'x' } },
    { rowId: 6, turnId: 'T1', kind: 'assistantText', text: '已派后台', state: 'complete' },
  ];
  assert.equal(summarizeRows(t1).background, 2);
  const ret = (rowId, turnId, workId) => ({ rowId, turnId, kind: 'turnHeader', origin: 'backgroundResult',
    originMeta: { backgroundSource: 'bash', workId } });
  const oneBack = [...t1, ret(7, 'T2', 'exec_a'), { rowId: 8, turnId: 'T2', kind: 'assistantText', text: '还剩一个', state: 'complete' }];
  // 0.4.4：认不出 id 的旧形状按条数抵消；剩下那个是上一轮启动的，可能已在忙时结束，只记 unsure。
  assert.equal(summarizeRows(oneBack).background, 0, 'two launched, one returned');
  assert.equal(summarizeRows(oneBack).backgroundUnsure, 1);
  const bothBack = [...oneBack, ret(9, 'T3', 'exec_b'), { rowId: 10, turnId: 'T3', kind: 'assistantText', text: 'SELFTEST 完成' }];
  assert.equal(summarizeRows(bothBack).background, 0);
  // 入参对象形式也认。
  assert.equal(summarizeRows([{ rowId: 1, kind: 'toolCall', toolName: 'Bash', status: 'success', input: { run_in_background: true } }]).background, 1);
});

test('0.3.3 D4b 实况：后台 Agent 工具行不重复计、不吃掉 bash 回流；超时的 bash 不算在跑', async () => {
  const { summarizeRows, BG_BASH_MAX_AGE_MS } = await import('../plugins/msgbox-bridge/extension.mjs');
  const now = 10_000_000;
  const rows = [
    { rowId: 1, turnId: 'T1', kind: 'toolCall', toolName: 'Agent', status: 'success', input: { run_in_background: true }, createdAt: now - 1000 },
    { rowId: 2, turnId: 'T1', kind: 'toolCall', toolName: 'Bash', status: 'success', input: { run_in_background: true }, createdAt: now - 1000 },
    { rowId: 3, turnId: 'T1', kind: 'subagent', status: 'success', backgrounded: true, workId: 'agent_1', createdAt: now - 1000 },
    { rowId: 4, turnId: 'T2', kind: 'turnHeader', origin: 'backgroundResult', originMeta: { backgroundSource: 'bash', workId: 'exec_x' } },
    { rowId: 5, turnId: 'T3', kind: 'turnHeader', origin: 'backgroundResult', originMeta: { backgroundSource: 'subagent', workId: 'agent_1' } },
    { rowId: 6, turnId: 'T3', kind: 'assistantText', text: '整单收官', createdAt: now - 10 },
  ];
  assert.equal(summarizeRows(rows, { now }).background, 0);
  // 子 agent 还在跑时只算一个（subagent 行），发起它的 Agent 行不算。
  const live = [rows[0], { ...rows[2], status: 'running' }];
  assert.deepEqual(summarizeRows(live, { now }).backgroundTasks.map((t) => t.name), ['subagent:?']);
  // 没有回流记录的后台命令：一小时内算在跑，超过就不算。
  const lone = [{ rowId: 1, kind: 'toolCall', toolName: 'Bash', status: 'success', input: { run_in_background: true }, createdAt: now - 5000 }];
  assert.equal(summarizeRows(lone, { now }).background, 1);
  assert.equal(summarizeRows(lone, { now: now + BG_BASH_MAX_AGE_MS }).background, 0);
});

test('0.3.4 拖动对齐实况：早先启动的子 agent 被挤出最近一页，往回翻页仍能数到', async () => {
  const { summarizeRows, readRowsDeep } = await import('../plugins/msgbox-bridge/extension.mjs');
  // 共 650 行：rowId 10 是仍在跑的后台子 agent，之后全是主 agent 的巡检行。
  const all = [{ rowId: 10, kind: 'subagent', status: 'running', backgrounded: true, workId: 'agent_old', subagentType: 'deepseek-agent' }];
  for (let i = 11; i < 660; i++) all.push({ rowId: i, kind: 'toolCall', toolName: 'Bash', status: 'success' });
  const calls = [];
  const readRows = async ({ limit, beforeRowId }) => {
    calls.push(beforeRowId);
    const older = all.filter((r) => beforeRowId === undefined || r.rowId < beforeRowId);
    const page = older.slice(-limit);
    return { rows: page, hasMore: older.length > page.length };
  };
  // 只看最近一页（0.3.3 的做法）会漏算。
  assert.equal(summarizeRows((await readRows({ limit: 200 })).rows).background, 0);
  calls.length = 0;
  const deep = await readRowsDeep(readRows, 's1');
  assert.equal(deep.rows.length, all.length);
  assert.equal(deep.hasMore, false);
  assert.equal(summarizeRows(deep.rows).background, 1);
  assert.deepEqual(calls, [undefined, 460, 260, 60]);

  // 翻页上限：只翻 2 页就停，hasMore 保留 true。
  const capped = await readRowsDeep(readRows, 's1', { maxPages: 2 });
  assert.equal(capped.pages, 2);
  assert.equal(capped.hasMore, true);
  // 宿主不支持 beforeRowId（每次都回同一页）：不死循环，行不重复。
  const same = await readRowsDeep(async () => ({ rows: all.slice(-200), hasMore: true }), 's1');
  assert.equal(same.rows.length, 200);
});

test('0.3.5 冷会话：send 被拒 proto.sessionNotFound → 桥 readRows 唤醒，hub 重试送达', async () => {
  // 照实测：ZCode 重启后没打开过的会话，send 一直拒；readSession 唤不醒，readRows 能。
  const env = await setup();
  try {
    await env.waitOnline();
    let warm = false;
    env.fake.setBehavior('readRows', (input) => {
      warm = true;
      return { logEpoch: 'e1', revision: 1, rows: [], hasMore: false, limit: input.limit };
    });
    env.fake.setBehavior('sendToSession', (input) => ({
      requestId: input.requestId,
      session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\w' },
      admission: warm ? 'accepted' : 'rejected',
      delivery: warm ? 'start_now' : 'none',
      ...(warm ? {} : { reason: 'proto.sessionNotFound' }),
    }));
    const task = env.hub.hub.submitTask({
      host: 'zcode',
      action: 'send',
      input: { session: 'zcode:sess_cold', prompt: 'p' },
      sessionRef: 'zcode:sess_cold',
    });
    await waitFor(() => env.hub.hub.getTask(task.taskId).status === 'done', 'warmed send done');
    const methods = env.fake.calls.map((c) => c.method);
    assert.deepEqual(methods, ['sendToSession', 'readRows', 'sendToSession']);
    assert.deepEqual(env.fake.calls[1].input, { sessionId: 'sess_cold', limit: 1 });
    const done = env.hub.hub.getTask(task.taskId);
    assert.equal(done.ok, true);
    assert.equal(done.retries, 1);
    assert.equal(countLog(env.fake, 'cold-session-warmed'), 1);
    assert.equal(done.result.warmed, undefined, 'final accepted receipt is the retry, not the warmed rejection');
  } finally {
    await env.teardown();
  }
});

test('0.3.5 其他拒绝原因不读 readRows；唤醒失败不影响回执', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    env.fake.setBehavior('readRows', () => {
      throw Object.assign(new Error('gone'), { code: 'not-found' });
    });
    env.fake.setBehavior('sendToSession', (input) => ({
      requestId: input.requestId,
      session: { kind: 'app', sessionId: input.sessionId, workspacePath: 'C:\w' },
      admission: 'rejected',
      delivery: 'none',
      reason: input.sessionId === 'sess_gone' ? 'proto.sessionNotFound' : 'busy',
    }));
    const a = env.hub.hub.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:sess_busy', prompt: 'p' }, sessionRef: 'zcode:sess_busy',
    });
    await waitFor(() => env.hub.hub.getTask(a.taskId).status === 'failed', 'busy exhausted');
    assert.equal(env.fake.calls.filter((c) => c.method === 'readRows').length, 0);
    const b = env.hub.hub.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:sess_gone', prompt: 'p' }, sessionRef: 'zcode:sess_gone',
    });
    await waitFor(() => env.hub.hub.getTask(b.taskId).status === 'failed', 'gone exhausted');
    const failed = env.hub.hub.getTask(b.taskId);
    assert.equal(failed.result.reason, 'proto.sessionNotFound');
    assert.equal(failed.result.warmed, undefined);
    assert.ok(countLog(env.fake, 'cold-session-warm-failed') >= 1);
  } finally {
    await env.teardown();
  }
});

test('0.3.7 summarizeRows since：ZCode 本次启动前开始的后台任务不算在跑', async () => {
  const { summarizeRows } = await import('../plugins/msgbox-bridge/extension.mjs');
  const now = 10_000_000;
  const since = now - 5 * 60 * 1000;
  const rows = [
    { rowId: 1, kind: 'toolCall', toolName: 'Bash', status: 'success', input: { run_in_background: true }, startedAt: since - 60_000 },
    { rowId: 2, kind: 'subagent', subagentType: 'w', status: 'running', backgrounded: true, workId: 'w1', startedAt: since - 60_000 },
    { rowId: 3, kind: 'toolCall', toolName: 'Bash', status: 'success', input: { run_in_background: true }, startedAt: since + 60_000 },
  ];
  assert.equal(summarizeRows(rows, { now }).background, 3, '不知道重启时刻时照旧计');
  assert.equal(summarizeRows(rows, { now, since }).background, 1, '只剩重启后启动的那个');
  assert.equal(summarizeRows(rows, { now, since: null }).background, 3);
});

test('0.3.7 握手带 hostPid；ZCode 重启后 hub 回 hostStartedAt，桥数后台时丢掉重启前的', async () => {
  const hub = await startHub({ clockStart: Date.now() }) // 桥用真实时间算后台年龄，hub 时钟也从真实时间起;
  const ticker = setInterval(() => hub.clock.advance(25), 25);
  if (typeof ticker.unref === 'function') ticker.unref();
  const configPath = path.join(hub.dir, 'hub.json');
  const startedLong = hub.clock.now() - 10 * 60 * 1000; // 重启前开始的后台命令
  const behaviors = {
    readRows: () => ({ rows: [
      { rowId: 1, kind: 'toolCall', toolName: 'Bash', status: 'success', input: { run_in_background: true }, startedAt: startedLong },
    ], hasMore: false }),
  };
  let bridge = null;
  try {
    // 上一次 ZCode：主进程 pid 111。
    const fake1 = createFakeCtx({ defaultBehaviors: behaviors });
    bridge = createBridge(fake1, { configPath, timings: TEST_TIMINGS, hostPid: 111 });
    bridge.start();
    await waitFor(() => hub.hub.getBridge('zcode-bridge')?.hostPid === 111, 'first hostPid');
    const readActivity = async () => {
      const t = hub.hub.submitTask({ host: 'zcode', action: 'read', input: { session: 'zcode:sess_1', view: 'activity' }, sessionRef: 'zcode:sess_1' });
      await waitFor(() => hub.hub.getTask(t.taskId).status === 'done', 'activity read');
      return hub.hub.getTask(t.taskId).result;
    };
    assert.equal((await readActivity()).background, 1, '第一次见 pid，不知道启动时刻，照旧计');
    await bridge.stop();

    // ZCode 重启：新主进程 pid 222。
    const fake2 = createFakeCtx({ defaultBehaviors: behaviors });
    bridge = createBridge(fake2, { configPath, timings: TEST_TIMINGS, hostPid: 222 });
    bridge.start();
    await waitFor(() => hub.hub.getBridge('zcode-bridge')?.hostPid === 222, 'second hostPid');
    assert.ok(hub.hub.getBridge('zcode-bridge').hostStartedAt > startedLong);
    assert.equal((await readActivity()).background, 0, '重启前的后台命令已被杀掉，不再算');
  } finally {
    if (bridge) await bridge.stop();
    clearInterval(ticker);
    await hub.stop();
  }
});

test('0.3.8 rename→renameSession：sessionId 去前缀、title/requestId 透传；宿主拒收如实带回；没有该方法报 unsupported', async () => {
  const env = await setup();
  try {
    await env.waitOnline();
    const submit = (session, title) => env.hub.hub.submitTask({ host: 'zcode', action: 'rename', input: { session, title }, sessionRef: session });
    const t1 = submit('zcode:sess_r1', '票 04 右栏外壳');
    await waitFor(() => env.hub.hub.getTask(t1.taskId).status === 'done', 'rename done');
    const call = env.fake.calls.find((c) => c.method === 'renameSession');
    assert.deepEqual(call.input, { sessionId: 'sess_r1', title: '票 04 右栏外壳', requestId: t1.requestId });
    const d1 = env.hub.hub.getTask(t1.taskId);
    assert.equal(d1.ok, true);
    assert.deepEqual(d1.result, { status: 'applied', requestId: t1.requestId, session: 'zcode:sess_r1' });

    env.fake.setBehavior('renameSession', (input) => ({ status: 'rejected', requestId: input.requestId, reason: 'proto.sessionNotFound' }));
    const t2 = submit('zcode:sess_r2', 'x');
    await waitFor(() => env.hub.hub.getTask(t2.taskId).status === 'done', 'rename rejected');
    assert.equal(env.hub.hub.getTask(t2.taskId).result.status, 'rejected');
    assert.equal(env.hub.hub.getTask(t2.taskId).result.reason, 'proto.sessionNotFound');
    assert.equal(env.fake.calls.filter((c) => c.method === 'renameSession').length, 2, '改名不重试');

    delete env.fake.sessions.renameSession;
    const t3 = submit('zcode:sess_r3', 'y');
    await waitFor(() => ['done', 'failed'].includes(env.hub.hub.getTask(t3.taskId).status), 'rename unsupported');
    const d3 = env.hub.hub.getTask(t3.taskId);
    assert.equal(d3.ok, false);
    assert.equal(d3.errorCode, 'unsupported');
  } finally {
    await env.teardown();
  }
});

test('0.4.4 后台命令按任务 id 对上结束记录；更早一轮启动又对不上的记 unsure，不算在跑', async () => {
  const { summarizeRows, rowShapes } = await import('../plugins/msgbox-bridge/extension.mjs');
  const now = 10_000_000;
  const bash = (rowId, turnId, id, ageMs = 60_000) => ({ rowId, turnId, kind: 'toolCall', toolName: 'Bash', status: 'success',
    input: { run_in_background: true }, createdAt: now - ageMs,
    output: { text: `Command running in background with ID: ${id}. Output is being written to …`, display: { kind: 'bash_output' } } });
  const head = (rowId, turnId, extra = {}) => ({ rowId, turnId, kind: 'turnHeader', ...extra });
  const rows = [
    head(1, 'T1', { origin: 'userInput' }),
    bash(2, 'T1', 'exec_old', 2 * 60 * 60 * 1000), // 超过 1 小时：先剔掉
    bash(3, 'T1', 'exec_a'), // 后面有回流：已结束
    bash(4, 'T1', 'exec_b'), // TaskStop 停掉：已结束
    bash(5, 'T1', 'exec_c'), // TaskOutput 读到终态：已结束
    bash(6, 'T1', 'exec_d'), // 对不上，且是更早一轮启动：unsure
    { rowId: 7, turnId: 'T1', kind: 'toolCall', toolName: 'TaskStop', status: 'success', input: { task_id: 'exec_b' }, output: { display: { kind: 'task_stop', taskId: 'exec_b' } } },
    { rowId: 8, turnId: 'T1', kind: 'toolCall', toolName: 'TaskOutput', status: 'success', input: { task_id: 'exec_c' }, output: { display: { kind: 'task_output', taskStatus: 'completed' } } },
    head(9, 'T2', { origin: 'backgroundResult', originMeta: { backgroundSource: 'bash', workId: 'exec_a' } }),
    bash(10, 'T2', 'exec_e'), // 最近一轮启动、没结束记录：在跑
    // 自动转后台（没有 run_in_background，但输出里有任务 id）也算。
    { rowId: 11, turnId: 'T2', kind: 'toolCall', toolName: 'Bash', status: 'success', createdAt: now - 1000,
      output: { text: 'Command running in background with ID: exec_f.', display: { kind: 'bash_output' } } },
    { rowId: 12, turnId: 'T2', kind: 'subagent', status: 'success', backgrounded: true, workId: 'agent_1' },
  ];
  const s = summarizeRows(rows, { now });
  assert.equal(s.background, 2);
  // 自动转后台、用户手动转后台的说法也认得出 id。
  const { bgTaskIdOf } = await import('../plugins/msgbox-bridge/extension.mjs');
  for (const [text, id] of [
    ['Command exceeded the timeout and was moved to the background with ID: exec_g.', 'exec_g'],
    ['Command was moved to the background (ID: exec_h).', 'exec_h'],
    ['Command was manually backgrounded by user with ID: exec_i', 'exec_i'],
  ]) assert.equal(bgTaskIdOf({ output: { text } }), id);
  assert.equal(s.backgroundUnsure, 1);
  // TaskOutput 还在跑时不算结束。
  const stillRunning = rows.map((r) => (r.rowId === 8 ? { ...r, output: { display: { kind: 'task_output', taskStatus: 'running' } } } : r));
  assert.equal(summarizeRows(stillRunning, { now }).backgroundUnsure, 2);
  // rowShapes：按 rowId 排序后取最后几行，读 output.display，带任务 id，不含正文。
  const shapes = rowShapes([...rows].reverse(), 3);
  assert.deepEqual(shapes.map((x) => x.rowId), [10, 11, 12]);
  assert.equal(shapes[0].outputKind, 'bash_output');
  assert.equal(shapes[0].taskId, 'exec_e');
  assert.ok(!JSON.stringify(shapes).includes('Output is being written'));
});
