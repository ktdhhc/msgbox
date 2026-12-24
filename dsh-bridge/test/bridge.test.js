import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridge, hostErrorCode, toSessionId, eventShape, apply } from '../index.js';
import { createTools, promptText, loadPromptText, mountTools } from '../tools.js';
import { fileLogger } from '../hub.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const quiet = { info() {}, warn() {} };

function fakeHub(tasks, api = {}) {
  const seen = { hello: [], results: [], events: [], api: [] };
  let queue = [...tasks];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const reply = (obj, code = 200) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
      if (req.url === '/bridge/hello') { seen.hello.push(body); return reply({ ok: true }); }
      if (req.url === '/bridge/pull') {
        const out = queue; queue = [];
        if (out.length) return reply({ ok: true, tasks: out });
        return setTimeout(() => reply({ ok: true, tasks: [] }), 50);
      }
      if (req.url === '/bridge/result') { seen.results.push(body); return reply({ ok: true }); }
      if (req.url === '/bridge/event') { seen.events.push(...body.events); return reply({ ok: true }); }
      const route = req.url.split('?')[0];
      if (api[route]) {
        seen.api.push({ method: req.method, url: req.url, body });
        const out = api[route](body, req);
        return reply(out, out?.ok === false ? 400 : 200);
      }
      reply({ ok: false, error: 'not-found' }, 404);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

function writeCfg(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-'));
  const cfgPath = path.join(dir, 'hub.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ port, token: 'tok' }));
  return { dir, cfgPath };
}

function fakeCtx({ presets = ['read-only', 'workspace-write', 'danger-full-access'] } = {}) {
  const calls = [];
  const agent = { id: 's1', model: { current: () => ({ provider: 'magpie', model: 'auto/deepseek-v4.1-flash' }) } };
  const child = { id: 'c1' };
  const sessionController = {
    async list() { return { items: [{ sessionId: 's1', running: false, blank: false, agentAvailable: true, cwd: 'D:\\w', updatedAt: 2, projections: { values: { title: '修 bug' } } }, { sessionId: 'c1', origin: 'subagent', updatedAt: 3 }] }; },
    async state({ sessionId }) { calls.push(['state', sessionId]); return { cursor: 9, active: true, running: false, queue: [], pendingInput: [] }; },
    async events() { return { records: [{ event: { seq: 1, type: 'user/message', data: { source: { kind: 'runtime-context' }, content: 'ctx' } } }, { event: { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } }, { event: { seq: 3, type: 'assistant/message', data: { content: [{ type: 'text', text: 'hello' }] } } }], hasMore: false }; },
    async prompt(req) { calls.push(['prompt', req]); return { accepted: true }; },
    async create(req) { calls.push(['create', req]); return { sessionId: 'new1' }; },
    async cancel(req) { calls.push(['cancel', req]); return { accepted: true }; },
    async rename(req) { return { title: req.title, seq: 3 }; },
    async wait() { return { reason: 'idle', state: { running: false, pendingInput: [] } }; },
    async modelCatalog() { return { default: { provider: 'deepseek', model: 'v4' }, groups: [] }; },
    async selectModel(req) { calls.push(['selectModel', req]); return { ...req }; },
    async resolveAgent() { return { agent }; },
  };
  const services = {
    subagents: { rootOf: (a) => (a === child ? agent : a), capacityOf: () => ({ running: 1, limit: 3 }) },
    jobs: { list: (id) => [{ owner: id, status: 'running' }, { owner: id, status: 'completed' }] },
    workspaceRegistry: { list: () => [{ id: 'w1', title: 'proj', path: 'D:\\w' }] },
    permissionPresets: {
      catalog: () => ({ options: presets.map((value) => ({ value, name: value })) }),
      setPreset: (r) => { calls.push(['preset', r]); return { currentValue: r.preset }; },
    },
  };
  return { ctx: { sessionController, get: (k) => services[k] }, calls, agent, child, services };
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout');
}

test('helpers', () => {
  assert.equal(toSessionId('dsh:abc'), 'abc');
  assert.equal(hostErrorCode({ code: 'session/not-found' }), 'session-not-found');
  assert.equal(hostErrorCode({ code: 'Weird Text!' }), 'internal');
  const shape = eventShape({ seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'msgbox-r1' }, content: [{ type: 'text', text: 'secret' }] } });
  assert.equal(JSON.stringify(shape).includes('secret'), false);
});

test('hello declares actions, events and the modes this machine has', async () => {
  const hub = await fakeHub([]);
  const { cfgPath } = writeCfg(hub.port);
  const { ctx } = fakeCtx();
  const bridge = createBridge(ctx, { configPath: cfgPath, logger: quiet, timings: { pullWaitMs: 100 } });
  bridge.start();
  try {
    await waitFor(() => hub.seen.hello.length === 1);
    const h = hub.seen.hello[0];
    assert.equal(h.host, 'dsh');
    assert.equal(h.version, '0.2.3');
    assert.deepEqual(h.actions.sort(), ['create', 'effort', 'interrupt', 'list', 'mode', 'models', 'projects', 'read', 'rename', 'send', 'steer', 'wait']);
    assert.deepEqual(h.events, ['events.idle', 'events.attention', 'events.userInput', 'events.peer']);
    assert.deepEqual(h.modes, ['build', 'yolo']); // 没装 Auto 评审：没有 guarded
    assert.ok(h.capabilities.includes('sessions.read'));
  } finally {
    await bridge.stop();
    hub.server.close();
  }
});

test('re-hellos when the preset catalog changes', async () => {
  const hub = await fakeHub([]);
  const { cfgPath } = writeCfg(hub.port);
  const presets = ['workspace-write'];
  const { ctx } = fakeCtx({ presets });
  const bridge = createBridge(ctx, { configPath: cfgPath, logger: quiet, timings: { pullWaitMs: 50 } });
  bridge.start();
  try {
    await waitFor(() => hub.seen.hello.length === 1);
    assert.deepEqual(hub.seen.hello[0].modes, ['build']);
    presets.push('auto');
    await waitFor(() => hub.seen.hello.length === 2);
    assert.deepEqual(hub.seen.hello[1].modes, ['build', 'guarded']);
  } finally {
    await bridge.stop();
    hub.server.close();
  }
});

test('pulls tasks, runs them and reports events', async () => {
  const hub = await fakeHub([
    { taskId: 't1', requestId: 'r1', action: 'list', input: {} },
    { taskId: 't2', requestId: 'r2', action: 'send', input: { session: 'dsh:s1', prompt: 'hi' } },
    { taskId: 't3', requestId: 'r3', action: 'create', input: { prompt: 'go', mode: 'yolo' } },
    { taskId: 't4', requestId: 'r4', action: 'nope', input: {} },
    { taskId: 't5', requestId: 'r5', action: 'mode', input: { session: 'dsh:s1', mode: 'guarded' } },
    { taskId: 't6', requestId: 'r6', action: 'read', input: { session: 'dsh:s1' } },
    { taskId: 't7', requestId: 'r7', action: 'read', input: { session: 'dsh:s1', view: 'messages' } },
    { taskId: 't8', requestId: 'r8', action: 'send', input: { session: 'dsh:s1', prompt: 'turn left', delivery: 'steer' } },
  ]);
  const { cfgPath } = writeCfg(hub.port);
  const { ctx, calls, agent } = fakeCtx();
  const bridge = createBridge(ctx, { configPath: cfgPath, logger: quiet, timings: { pullWaitMs: 100 } });
  bridge.start();
  try {
    await waitFor(() => hub.seen.results.length === 8);
    const byId = Object.fromEntries(hub.seen.results.map((r) => [r.taskId, r]));
    assert.deepEqual(byId.t1.result.sessions.map((s) => [s.session, s.title, s.status]), [['dsh:s1', '修 bug', 'idle']]);
    assert.equal(byId.t2.result.status, 'start_now');
    const prompt = calls.find((c) => c[0] === 'prompt' && c[1].sessionId === 's1');
    assert.equal(prompt[1].requestId, 'msgbox-r2');
    assert.equal(prompt[1].mode, 'queue', 'send defaults to queue');
    const steer = calls.find((c) => c[0] === 'prompt' && c[1].requestId === 'msgbox-r8');
    assert.equal(steer[1].mode, 'steer');
    assert.equal(byId.t8.result.delivery, 'steer');
    assert.equal(byId.t3.result.creation, 'created');
    assert.equal(byId.t3.result.session, 'dsh:new1');
    assert.deepEqual(calls.find((c) => c[0] === 'preset')[1], { sessionId: 'new1', preset: 'danger-full-access' });
    assert.equal(byId.t4.ok, false);
    assert.equal(byId.t4.error.code, 'unknown-action');
    assert.equal(byId.t5.ok, false);
    assert.equal(byId.t5.error.code, 'mode-unavailable');
    assert.equal(byId.t6.result.summary.title, '修 bug');
    assert.equal(byId.t6.result.summary.status, 'idle');
    assert.deepEqual(byId.t7.result.messages.map((m) => m.text), ['hi', 'hello']);

    bridge.onStatus({ agent, status: 'running' });
    bridge.onStatus({ agent, status: 'idle' });
    bridge.onSessionEvent({ id: 's1' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'msgbox-r2' } } });
    bridge.onSessionEvent({ id: 's1' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'ui-1' } } });
    bridge.onSessionEvent({ id: 's1' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'ui-2', principal: 'guest' } } });
    bridge.onSessionEvent({ id: 's1' }, { type: 'user/message', data: { source: { kind: 'agent-message', senderSessionId: 's9' } } });
    bridge.onSessionEvent({ id: 's1' }, { type: 'approval/asked', data: { id: 'ap1', toolName: 'bash', reason: 'write outside\nworkspace' } });
    await waitFor(() => hub.seen.events.length === 4);
    assert.deepEqual(hub.seen.events.map((e) => e.type), ['session.idle', 'user.input', 'peer.message', 'session.needs_attention']);
    assert.deepEqual(hub.seen.events[0].data, { kind: 'stop', background: 2, backgroundTasks: ['子代理×1', '后台任务'] });
    assert.deepEqual(hub.seen.events[1].data, { inputOrigin: 'desktop' });
    assert.equal(hub.seen.events[2].data.from, 'dsh:s9');
    assert.deepEqual(hub.seen.events[3].data, { kind: 'approval', interactionId: 'ap1', tool: 'bash', reason: 'write outside workspace' });

    const pending = await bridge.runAction({ action: 'read', input: { session: 'dsh:s1', view: 'interactions' } });
    assert.deepEqual(pending.interactions.map((i) => [i.interactionId, i.tool]), [['ap1', 'bash']]);
    const summary = await bridge.runAction({ action: 'read', input: { session: 'dsh:s1' } });
    assert.equal(summary.summary.status, 'needs_attention');
    bridge.onSessionEvent({ id: 's1' }, { type: 'approval/decided', data: { id: 'ap1', outcome: 'approved' } });
    const after = await bridge.runAction({ action: 'read', input: { session: 'dsh:s1', view: 'activity' } });
    assert.equal(after.pendingInteractions, 0);
    assert.equal(after.background, 2);

    // 补测：出错中断（agent/error + assistant/message 摘要）与提问详情
    bridge.onStatus({ agent, status: 'running' });
    bridge.onSessionEvent({ id: 's1' }, { type: 'assistant/message', data: { content: '正在执行迁移脚本' } });
    bridge.onAgentError({ agent, error: { code: 'model_timeout', message: 'timeout' } });
    bridge.onStatus({ agent, status: 'idle' });
    bridge.onQuestion({ agent, question: '是否覆盖旧配置？', options: [{ label: '覆盖' }, { label: '保留' }] }, () => {});
    await waitFor(() => hub.seen.events.length === 6);
    assert.deepEqual(hub.seen.events[4].data, {
      kind: 'error',
      background: 2,
      backgroundTasks: ['子代理×1', '后台任务'],
      error: 'model_timeout',
      summary: '正在执行迁移脚本',
    });
    assert.deepEqual(hub.seen.events[5].data, {
      kind: 'question',
      detail: '是否覆盖旧配置？',
      options: ['覆盖', '保留'],
    });
  } finally {
    await bridge.stop();
    hub.server.close();
  }
});

test('model tools talk to the hub as the calling session', async () => {
  const hub = await fakeHub([], {
    '/api/call': (b) => (b.action === 'send'
      ? { ok: true, status: 'done', taskId: 'k1', hop: 2, result: { status: 'start_now' } }
      : { ok: true, status: 'done', result: { sessions: [{ session: 'zcode:sess_1', title: 'A', status: 'idle' }] } }),
    '/api/notify': (b) => (b.to === 'nobody' ? { ok: false, error: { code: 'invalid-input' } } : { ok: true, to: 'user', noticeId: 7 }),
    '/api/ack': () => ({ ok: true, notice: { status: 'done' } }),
    '/api/whoami': () => ({ ok: true, you: { address: 'dsh:s1', name: 'dsh 会话', identities: [] }, hosts: [{ host: 'zcode', name: 'ZCode', online: true, actions: ['send', 'list'], identities: ['写代码的'] }], identities: [], user: { lastInput: 'dsh:s1' } }),
  });
  const { cfgPath } = writeCfg(hub.port);
  const { ctx, child } = fakeCtx();
  const bridge = createBridge(ctx, { configPath: cfgPath, logger: quiet });
  const tools = createTools({ configPath: cfgPath, sessionOf: (a) => bridge.sessionOf(a) });
  try {
    const sent = await tools.call('msgbox_send', { session: 'zcode:sess_1', message: '做一下', notify_on: 'done' }, child);
    assert.match(sent, /已送到 zcode:sess_1（第 2 跳）/);
    const call = hub.seen.api.find((x) => x.url === '/api/call');
    assert.equal(call.body.fromSession, 'dsh:s1'); // 子代理算到主会话
    assert.deepEqual(call.body.notifyOn, ['done']);
    assert.match(await tools.call('msgbox_send', { session: 'dsh:s1', message: 'x' }, child), /你自己/);
    assert.match(await tools.call('msgbox_list', { host: 'zcode' }, child), /zcode:sess_1 {2}idle {2}A/);
    assert.match(await tools.call('msgbox_notify', { message: '做完了' }, child), /用户（收件箱第 7 条/);
    assert.equal(hub.seen.api.find((x) => x.url === '/api/notify').body.session, 'dsh:s1');
    assert.match(await tools.call('msgbox_notify', { message: 'x', to: 'nobody' }, child), /to 认不出/);
    assert.match(await tools.call('msgbox_ack', { id: '7' }, child), /第 7 条已转告/);
    assert.equal(hub.seen.api.find((x) => x.url === '/api/ack').body.by, 'dsh:s1');
    const hosts = await tools.call('msgbox_hosts', {}, child);
    assert.match(hosts, /你：dsh:s1（dsh 会话）/);
    assert.match(hosts, /zcode（ZCode）在线：send list；身份 写代码的/);
    assert.equal(hub.seen.api.find((x) => x.url.startsWith('/api/whoami')).method, 'GET');
  } finally {
    hub.server.close();
  }
});

test('tools report an unreachable hub instead of throwing', async () => {
  const { cfgPath } = writeCfg(1); // 没人监听
  const tools = createTools({ configPath: cfgPath, sessionOf: () => 'dsh:s1', timeoutMs: 2000 });
  assert.match(await tools.call('msgbox_notify', { message: 'x' }), /连不上本机 msgbox hub/);
  const missing = createTools({ configPath: path.join(os.tmpdir(), 'no-such-dir', 'hub.json'), sessionOf: () => 'dsh:s1' });
  assert.match(await missing.call('msgbox_hosts', {}), /hub-config-missing/);
});

test('discipline prompt: verbatim shared block plus the dsh how-to', () => {
  const md = fs.readFileSync(path.join(here, '..', 'discipline.md'), 'utf8');
  const text = loadPromptText();
  assert.equal(text, promptText(md));
  assert.match(text, /## 纪律/);
  assert.match(text, /在 DeepSeek Harness 里怎么调用/);
  assert.equal(text.includes('msgbox-discipline:begin'), false);
  // 仓库里有 0.4.0 的共用纪律时，两份必须逐字一致。
  const source = path.join(here, '..', '..', 'docs', 'prompts', 'hub-discipline.md');
  if (fs.existsSync(source)) {
    const block = (t) => {
      const s = t.replace(/\r\n/g, '\n');
      return s.slice(s.indexOf('<!-- msgbox-discipline:begin -->'), s.indexOf('<!-- msgbox-discipline:end -->'));
    };
    assert.equal(block(md), block(fs.readFileSync(source, 'utf8')));
  }
});

test('apply mounts tools and the prompt section in a child plugin', async () => {
  // apply 用默认日志路径（~/.msgbox/logs）：测试里把家目录指到临时目录，不写真实日志。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshh-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  try { await applyCase(); } finally { restore(); }
});

async function applyCase() {
  const { ctx } = fakeCtx();
  const registered = [];
  const sections = [];
  const handlers = {};
  let child;
  let effect;
  const full = {
    ...ctx,
    on: (name, fn) => { handlers[name] = fn; },
    effect: (fn) => { effect = fn; },
    plugin: (p) => { child = p; },
  };
  apply(full);
  assert.deepEqual(child.inject, ['tools', 'systemPrompt']);
  child.apply({ tools: { register: (d) => registered.push(d) }, systemPrompt: { section: (s) => sections.push(s) } });
  assert.deepEqual(registered.map((d) => d.name), ['msgbox_notify', 'msgbox_ask', 'msgbox_send', 'msgbox_list', 'msgbox_watch', 'msgbox_ack', 'msgbox_hosts']);
  assert.deepEqual(registered[0].output.render({}, 'ok'), [{ type: 'text', text: 'ok' }]);
  assert.equal(sections[0].name, 'msgbox:discipline');
  assert.equal(sections[0].interpolate, false);
  assert.ok(handlers['agent/status'] && handlers['session/event'] && handlers['user-questions/request']);
  assert.equal(typeof effect, 'function');
}

test('mountTools turns a throwing tool into text', async () => {
  const registered = [];
  mountTools({ tools: { register: (d) => registered.push(d) } }, {
    tools: { defs: [{ name: 'msgbox_x', description: 'x', parameters: { type: 'object', properties: {} } }], call: async () => { throw new Error('boom'); } },
    text: '',
  });
  assert.match(await registered[0].execute({}, {}), /内部出错/);
});

test('file logger rotates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-'));
  const file = path.join(dir, 'logs', 'b.log');
  const log = fileLogger(file, { maxBytes: 100 });
  for (let i = 0; i < 10; i += 1) log.info(`line ${i} ${'x'.repeat(20)}`);
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(fs.statSync(file).size < 200);
});

test('effort: declares effort and passes reasoningEffort on create/send', async () => {
  const { ctx, calls } = fakeCtx();
  const bridge = createBridge(ctx, { logger: quiet });
  assert.ok(bridge.declaration().actions.includes('effort'));

  // create 同时带 project + mode + model + effort
  const created = await bridge.runAction({
    action: 'create',
    requestId: 'r-create-effort',
    input: { prompt: 'hi', project: 'D:\\w', mode: 'yolo', model: 'magpie/auto/deepseek-v4.1-flash', effort: 'max' },
  });
  assert.equal(created.status, 'accepted');
  const sel1 = calls.find(([k]) => k === 'selectModel')?.[1];
  assert.deepEqual(sel1, {
    sessionId: 'new1',
    provider: 'magpie',
    model: 'auto/deepseek-v4.1-flash',
    reasoningEffort: 'max',
  });

  // send 只带 effort 不带 model：自动复用当前会话模型
  calls.length = 0;
  const sent = await bridge.runAction({
    action: 'send',
    requestId: 'r-send-effort',
    input: { session: 'dsh:s1', prompt: 'continue', effort: 'high' },
  });
  assert.equal(sent.status, 'start_now');
  const sel2 = calls.find(([k]) => k === 'selectModel')?.[1];
  assert.deepEqual(sel2, {
    sessionId: 's1',
    provider: 'magpie',
    model: 'auto/deepseek-v4.1-flash',
    reasoningEffort: 'high',
  });
});
