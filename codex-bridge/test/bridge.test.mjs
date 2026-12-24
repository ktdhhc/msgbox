// Codex 桥与 MCP 工具的单元测试：用假的 app-server 客户端，不起真的 Codex。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createCodex, createBridge, idOf, ACTIONS } from '../bridge/bridge.mjs';
import { AppServerError, cleanEnv } from '../bridge/appserver.mjs';
import { toCli, sessionFromMeta, createServer, TOOLS } from '../mcp/server.mjs';

/** 假 app-server：记下每次调用，按 handlers 回话；notify() 模拟 app-server 推通知。 */
function fakeOpen(handlers = {}) {
  const clients = [];
  const open = async () => {
    const ev = new EventEmitter();
    const client = {
      calls: [], closed: false,
      async call(method, params) {
        client.calls.push({ method, params });
        const h = handlers[method];
        if (typeof h === 'function') return h(params, client);
        if (h !== undefined) return h;
        return {};
      },
      on: (n, f) => ev.on(n, f),
      onRequest: (f) => { client.requestHandler = f; },
      close() { if (!client.closed) { client.closed = true; ev.emit('exit'); } },
      notify: (method, params) => ev.emit('notification', method, params),
    };
    clients.push(client);
    return client;
  };
  return { open, clients };
}
const tick = () => new Promise((r) => setImmediate(r));

test('会话地址：去掉 codex: 前缀，拒绝不像 id 的', () => {
  assert.equal(idOf('codex:01a2-b'), '01a2-b');
  assert.equal(idOf({ sessionId: 'codex:x1' }), 'x1');
  assert.throws(() => idOf('../evil'), { code: 'invalid-input' });
});

test('起 app-server 前清掉别的宿主的会话变量', () => {
  const env = cleanEnv({ PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_HOST_SESSION_ID: 'local_x', ZCODE_SESSION_ID: 's', MSGBOX_SESSION: 'a:b', CODEX_HOME: 'h' });
  assert.deepEqual(env, { PATH: 'p', CODEX_HOME: 'h' });
});

test('create：thread/start + turn/start，一轮做完报 session.idle 并关进程放锁', async () => {
  const events = [];
  const { open, clients } = fakeOpen({
    'thread/start': { thread: { id: 't1' } },
    'turn/start': { turn: { id: 'u1' } },
  });
  const codex = createCodex({ open, onEvent: (e) => events.push(e), codexHome: null });
  const r = await codex.action('create', { prompt: 'hi', project: 'D:/p', model: 'm1' });
  assert.equal(r.creation, 'created');
  assert.equal(r.session, 'codex:t1');
  assert.deepEqual(r.operation, { sessionId: 'codex:t1', commandId: 'u1' });
  const c = clients[0];
  assert.equal(c.calls[0].params.cwd, 'D:/p');
  assert.equal(c.calls[0].params.approvalPolicy, 'never');
  assert.equal(c.calls[1].params.input[0].text, 'hi');
  assert.equal(c.calls[1].params.model, 'm1');
  // 在跑：list 里显示 running，wait 超时
  const w = await codex.action('wait', { session: 'codex:t1', timeoutMs: 0 });
  assert.equal(w.reason, 'timeout');
  c.notify('turn/completed', { threadId: 't1', turn: { id: 'u1' } });
  await tick(); await tick();
  assert.deepEqual(events.map((e) => [e.type, e.session, e.data.background]), [['session.idle', 'codex:t1', 0]]);
  assert.ok(c.closed, '一轮做完要关掉 app-server，写锁才会放');
  assert.ok(c.calls.some((x) => x.method === 'thread/unsubscribe'));
  assert.equal((await codex.action('wait', { session: 'codex:t1', timeoutMs: 0 })).reason, 'idle');
});

test('send：对方正被桥跑着时排队，做完自动接着跑；steer 插进当前这一轮', async () => {
  let turn = 0;
  const events = [];
  const { open, clients } = fakeOpen({ 'thread/resume': {}, 'turn/start': () => ({ turn: { id: 'u' + ++turn } }) });
  const codex = createCodex({ open, onEvent: (e) => events.push(e), codexHome: null });
  const a = await codex.action('send', { session: 'codex:t9', prompt: 'one' });
  assert.equal(a.status, 'accepted');
  const b = await codex.action('send', { session: 'codex:t9', prompt: 'two' });
  assert.equal(b.status, 'queued');
  const s = await codex.action('send', { session: 'codex:t9', prompt: 'fix', delivery: 'steer' });
  assert.equal(s.how, 'steer');
  const c = clients[0];
  assert.equal(clients.length, 1, '同一个会话只开一个进程');
  assert.deepEqual(c.calls.find((x) => x.method === 'turn/steer').params.expectedTurnId, 'u1');
  c.notify('turn/completed', { threadId: 't9' });
  await tick();
  assert.equal(c.calls.filter((x) => x.method === 'turn/start').at(-1).params.input[0].text, 'two');
  assert.equal(c.closed, false);
  c.notify('turn/completed', { threadId: 't9' });
  await tick(); await tick();
  assert.equal(events.length, 2);
  assert.ok(c.closed);
});

test('turn/completed 报错、中断、附末句摘要，以及 app-server 异常退出补报 error', async () => {
  const events = [];
  const { open, clients } = fakeOpen({ 'thread/start': { thread: { id: 'te' } }, 'turn/start': { turn: { id: 'u1' } } });
  const codex = createCodex({ open, onEvent: (e) => events.push(e), codexHome: null });
  await codex.action('create', { prompt: '做任务' });
  const c = clients[0];
  c.notify('item/completed', { threadId: 'te', item: { type: 'agentMessage', text: '正在编译模块' } });
  c.notify('turn/completed', { threadId: 'te', turn: { status: 'failed', error: { message: 'rate limit' } } });
  await tick();
  assert.deepEqual(events[0].data, { kind: 'error', background: 0, error: 'rate limit', summary: '正在编译模块' });

  // 异常退出补报 app-server-exited
  const events2 = [];
  const f2 = fakeOpen({ 'thread/start': { thread: { id: 'tx' } }, 'turn/start': { turn: { id: 'u2' } } });
  const codex2 = createCodex({ open: f2.open, onEvent: (e) => events2.push(e), codexHome: null });
  await codex2.action('create', { prompt: '做任务2' });
  f2.clients[0].close();
  await tick();
  assert.deepEqual(events2[0].data, { kind: 'error', error: 'app-server-exited', background: 0 });
});

test('send：会话被 Codex 桌面端占着（写锁）回 rejected / open-in-codex-app', async () => {
  const { open, clients } = fakeOpen({
    'thread/resume': () => { throw new AppServerError('codex-error', 'thread x already has an active writer'); },
  });
  const codex = createCodex({ open, codexHome: null });
  const r = await codex.action('send', { session: 'codex:x', prompt: 'hi' });
  assert.deepEqual([r.status, r.reason], ['rejected', 'open-in-codex-app']);
  assert.ok(clients[0].closed);
  assert.equal(codex.runners.size, 0);
});

test('read：摘要带最后一段回复；messages 视图按时间列出', async () => {
  const thread = {
    id: 't2', name: '名字', preview: 'p', cwd: 'D:/p', createdAt: 1700000000, updatedAt: 1700000100,
    turns: [{ items: [
      { type: 'userMessage', content: [{ type: 'text', text: '问' }], startedAtMs: 1 },
      { type: 'agentMessage', text: '答', completedAtMs: 2 },
    ] }],
  };
  const { open } = fakeOpen({ 'thread/read': { thread } });
  const codex = createCodex({ open, codexHome: null });
  const s = await codex.action('read', { session: 'codex:t2', view: 'summary' });
  assert.equal(s.title, '名字');
  assert.equal(s.lastMessage, '答');
  assert.equal(s.status, 'idle');
  const m = await codex.action('read', { session: 'codex:t2', view: 'messages' });
  assert.deepEqual(m.messages.map((x) => [x.role, x.text]), [['user', '问'], ['assistant', '答']]);
  await assert.rejects(codex.action('read', { session: 'codex:t2', view: 'interactions' }), { code: 'unsupported-by-host' });
});

test('list / projects / models / rename / 不支持的动作', async () => {
  const threads = [
    { id: 'a', name: null, preview: '第一句', cwd: 'D:/x', updatedAt: 2 },
    { id: 'b', name: 'B', preview: '', cwd: 'D:/x', updatedAt: 1 },
  ];
  const { open, clients } = fakeOpen({
    'thread/list': { data: threads },
    'model/list': { data: [{ id: 'gpt-x', model: 'gpt-x', displayName: 'X', isDefault: true }, { id: 'h', hidden: true }] },
  });
  const codex = createCodex({ open, codexHome: null });
  const l = await codex.action('list', { query: 'B', limit: 5 });
  assert.deepEqual(l.sessions.map((s) => [s.session, s.title]), [['codex:a', '第一句'], ['codex:b', 'B']]);
  assert.equal(clients[0].calls[0].params.searchTerm, 'B');
  assert.deepEqual((await codex.action('projects', {})).projects.map((p) => p.id), ['D:/x']);
  assert.deepEqual((await codex.action('models', {})).models, [{ id: 'gpt-x', modelId: 'gpt-x', name: 'X', default: true }]);
  assert.equal((await codex.action('rename', { session: 'codex:a', title: ' 新 ' })).status, 'applied');
  assert.deepEqual(clients.at(-1).calls[0], { method: 'thread/name/set', params: { threadId: 'a', name: '新' } });
  await assert.rejects(codex.action('mode', {}), { code: 'unsupported-by-host' });
  await assert.rejects(codex.action('create', { prompt: 'x', mode: 'yolo' }), { code: 'unsupported-by-host' });
  for (const c of clients) assert.ok(c.closed, '查询用完就关进程');
});

test('桥：hello 声明动作，领任务、回结果、报事件', async () => {
  const posts = [];
  let pulled = false;
  const fakeCodex = { action: async (name, input) => ({ status: 'accepted', echo: [name, input.prompt] }), closeAll() {} };
  // 绕过读 hub.json：直接给配置。
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxb-'));
  fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ port: 1, token: 't' }));
  const b2 = createBridge({ configPath: path.join(dir, 'hub.json'), codex: fakeCodex, log: () => {}, pollMs: 1,
    hubCall: async (url, body) => {
      posts.push([new URL(url).pathname, body]);
      if (url.endsWith('/bridge/pull')) {
        if (pulled) { b2.stop(); return { tasks: [] }; }
        pulled = true;
        return { tasks: [{ taskId: 't-1', requestId: 'r-1', action: 'send', input: { session: 'codex:a', prompt: 'hi' } }] };
      }
      return { ok: true };
    } });
  await b2.run();
  await new Promise((r) => setTimeout(r, 20));
  const hello = posts.find(([p]) => p === '/bridge/hello')[1];
  assert.equal(hello.host, 'codex');
  assert.deepEqual(hello.actions, ACTIONS);
  assert.ok(hello.actions.includes('steer'));
  const result = posts.find(([p]) => p === '/bridge/result')[1];
  assert.deepEqual([result.taskId, result.ok, result.result.echo], ['t-1', true, ['send', 'hi']]);
});

test('MCP：工具调用翻成 msgbox 命令行参数', () => {
  assert.deepEqual(toCli('msgbox_send', { session: 'zcode:s', message: '正文', notify_on: 'done' }),
    { args: ['send', 'zcode:s', '--prompt', '-', '--notify-on', 'done'], stdin: '正文' });
  assert.deepEqual(toCli('msgbox_notify', { message: '好了', to: '用户' }).args, ['notify', '好了', '--to', '用户']);
  assert.deepEqual(toCli('msgbox_ask', { question: '行吗' }).args, ['ask', '行吗']);
  assert.deepEqual(toCli('msgbox_list', { host: 'zcode', query: 'q' }).args, ['list', '--host', 'zcode', '--query', 'q']);
  assert.deepEqual(toCli('msgbox_watch', { session: 'zcode:s', on: 'done', once: true }).args, ['watch', 'zcode:s', '--on', 'done', '--once']);
  assert.deepEqual(toCli('msgbox_watch', { session: 'zcode:s', for: 'me' }).args, ['watch', 'zcode:s', '--for', '我']);
  assert.deepEqual(toCli('msgbox_watch', { session: 'zcode:s', action: 'unwatch', for: 'all' }).args, ['unwatch', 'zcode:s', '--all']);
  assert.deepEqual(toCli('msgbox_ack', { id: 7 }).args, ['ack', '7']);
  assert.deepEqual(toCli('msgbox_cli', { args: ['whoami'] }).args, ['whoami']);
  assert.throws(() => toCli('msgbox_cli', { args: ['serve'] }));
  assert.throws(() => toCli('msgbox_send', { session: 'x' }));
  assert.equal(TOOLS.length, 7);
});

test('MCP：发送方取 Codex 给的会话 id，模型填不了', async () => {
  assert.equal(sessionFromMeta({ threadId: '01a2-x' }), 'codex:01a2-x');
  assert.equal(sessionFromMeta({ 'x-codex-turn-metadata': { thread_id: 'y' } }), 'codex:y');
  assert.equal(sessionFromMeta({ threadId: '../x' }), null);
  const out = [];
  const seen = [];
  const handle = createServer({ write: (s) => out.push(JSON.parse(s)), run: async (cmd, session) => { seen.push([cmd, session]); return { code: 0, out: '{"ok":true}' }; } });
  await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.match(out[0].result.instructions, /msgbox/);
  await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'msgbox_notify', arguments: { message: 'hi', session: 'evil' }, _meta: { threadId: 'T1' } } });
  assert.deepEqual(seen[0], [{ args: ['notify', 'hi'] }, 'codex:T1']);
  assert.equal(out[1].result.isError, false);
  await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'msgbox_send', arguments: {} } });
  assert.equal(out[2].result.isError, true);
});
