import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACTIONS, EVENTS, BridgeError, createClient, createBridge, logger } from '../sidecars/bridge/bridge.mjs';

const raw = (id = 'one', runState = 'RUN_STATE_IDLE') => ({
  id, annotations: { title: 'Example' }, metadata: { projectId: 'project' }, state: { runState, summary: 'Summary' },
});
async function server(t, handler) {
  const app = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const result = handler(req, body ? JSON.parse(body) : {});
    res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result.body ?? result));
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => app.close(resolve)));
  return '127.0.0.1:' + app.address().port;
}

test('all actions use ConversationService or agentapi with correct references', async (t) => {
  const calls = [];
  const env = { ANTIGRAVITY_CSRF_TOKEN: 'test-csrf', ANTIGRAVITY_AGENTAPI_EXE: 'fake.exe' };
  env.ANTIGRAVITY_LS_ADDRESS = await server(t, (req, input) => {
    assert.equal(req.headers['x-antigravity-csrf-token'], 'test-csrf');
    assert.equal(req.headers['connect-protocol-version'], '1');
    calls.push({ method: req.url.split('/').at(-1), input });
    if (req.url.endsWith('ListConversations')) return { conversations: [raw()] };
    if (req.url.endsWith('CreateConversation')) return { conversation: raw('new') };
    return raw(input.conversationId);
  });
  const client = createClient({ env, run: async (exe, args, options) => {
    assert.equal(exe, 'fake.exe');
    assert.deepEqual(args, ['agentapi', 'send-message', '--as-user', 'one', 'message']);
    assert.equal(options.env, env);
  } });
  assert.equal((await client.action('list', { query: 'example' })).sessions[0].session, 'antigravity:one');
  assert.equal((await client.action('read', { session: 'antigravity:one' })).status, 'idle');
  assert.equal((await client.action('create', { prompt: 'message', project: 'project', model: 'tier' })).session, 'antigravity:new');
  assert.deepEqual(calls.find((c) => c.method === 'CreateConversation').input, { prompt: [{ text: 'message' }], projectId: 'project', model: 'tier' });
  assert.equal((await client.action('send', { session: 'antigravity:one', prompt: 'message' })).status, 'accepted');
  for (const action of ['rename', 'archive', 'pin']) {
    assert.equal((await client.action(action, { session: 'antigravity:one', title: 'New', archived: false, pinned: false })).status, 'applied');
  }
  assert.equal((await client.action('wait', { operations: [{ sessionId: 'antigravity:one' }], timeoutMs: 0 })).reason, 'idle');
  assert.equal((await client.action('models')).models.length, 3);
  await assert.rejects(client.action('interrupt', {}), { code: 'unsupported-by-host' });
  await assert.rejects(client.action('read', { session: 'one', view: 'messages' }), { code: 'unsupported-by-host' });
  await assert.rejects(client.action('send', { session: 'one', prompt: 'message', delivery: 'steer' }), { code: 'unsupported-by-host' });
});

for (const action of ACTIONS.filter((name) => name !== 'models')) {
  test(action + ' returns controlled failures without host error text', async () => {
    const client = createClient({
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1', ANTIGRAVITY_CSRF_TOKEN: 'secret', ANTIGRAVITY_AGENTAPI_EXE: 'fake.exe' },
      call: async () => { throw new BridgeError('authentication-failed'); },
      run: async () => { throw new Error('secret message'); },
    });
    await assert.rejects(client.action(action, {
      session: 'one', title: 'Title', prompt: 'body', operations: [{ session: 'one' }], timeoutMs: 0,
    }), { code: action === 'send' ? 'agentapi-failed' : 'authentication-failed' });
  });
}

test('HTTP errors and unavailable language server remain controlled', async (t) => {
  for (const status of [401, 403, 404, 500]) {
    const address = await server(t, () => ({ status, body: { message: 'private secret' } }));
    const client = createClient({ env: { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: 'test' } });
    await assert.rejects(client.get('one'), { code: status === 404 ? 'session-not-found' : status === 500 ? 'remote-error' : 'authentication-failed' });
  }
  const client = createClient({ env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1', ANTIGRAVITY_CSRF_TOKEN: 'test' } });
  await assert.rejects(client.get('one'), { code: 'connection-failed' });
});

test('idle transitions are reported for watched conversations', async () => {
  let status = 'RUN_STATE_RUNNING';
  let events = [];
  const client = {
    list: async () => ({ sessions: [] }),
    get: async (ref) => raw(ref.replace('antigravity:', ''), status),
  };
  // Set up configuration without contacting an actual hub.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
  const cfg = path.join(dir, 'hub.json');
  fs.writeFileSync(cfg, '{"port":1,"token":"fake"}');
  const runnable = createBridge({ client, configPath: cfg, log: () => {}, pollMs: 1, hubCall: async (url, body) => {
    if (url.endsWith('/bridge/hello')) {
      assert.deepEqual(body.actions, ACTIONS);
      assert.deepEqual(body.events, EVENTS);
    }
    if (url.endsWith('/api/watches')) return { watches: ['antigravity:one'] };
    if (url.endsWith('/bridge/pull')) {
      status = 'RUN_STATE_IDLE';
      return { tasks: [] };
    }
    if (url.endsWith('/bridge/event')) {
      events.push(...body.events);
      runnable.stop();
    }
    return {};
  } });
  await runnable.run();
  assert.equal(events.length, 1);
  assert.equal(events[0].session, 'antigravity:one');
  assert.equal(events[0].type, 'session.idle');
  fs.rmSync(dir, { recursive: true });
});

test('restart restores fast-send baseline and pending event after failed upload', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const configPath = path.join(dir, 'hub.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: 1, token: 'fake' }));
  const client = {
    list: async () => ({ sessions: [] }),
    get: async () => raw('one'),
    action: async () => ({ status: 'accepted', session: 'antigravity:one' }),
  };
  const options = { client, configPath, dataDir: dir, log: () => {} };
  const sent = createBridge({ ...options, hubCall: async (url) => {
    if (url.endsWith('/bridge/pull')) return { tasks: [{ action: 'send', taskId: 'task', requestId: 'request', input: {} }] };
    if (url.endsWith('/bridge/result')) sent.stop();
    return {};
  } });
  await sent.run();
  let attempts = 0;
  const failed = createBridge({ ...options, hubCall: async (url) => {
    if (url.endsWith('/bridge/event')) {
      attempts++;
      failed.stop();
      throw new BridgeError('connection-failed');
    }
    return {};
  } });
  await failed.run();
  assert.equal(attempts, 1);
  const recovered = createBridge({ ...options, hubCall: async (url, body) => {
    if (url.endsWith('/bridge/event')) {
      attempts++;
      assert.equal(body.events[0].session, 'antigravity:one');
      recovered.stop();
    }
    return {};
  } });
  await recovered.run();
  assert.equal(attempts, 2);
  const clean = createBridge({ ...options, hubCall: async (url) => {
    assert.ok(!url.endsWith('/bridge/event'));
    if (url.endsWith('/bridge/pull')) clean.stop();
    return {};
  } });
  await clean.run();
});

test('write journal prevents duplicate dispatch after lost result and restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-journal-'));
  let dispatched = 0;
  const client = { action: async () => { dispatched++; return { status: 'accepted', session: 'antigravity:one' }; } };
  const task = { action: 'send', taskId: 'task', requestId: 'request', input: { session: 'one', prompt: 'private' } };
  const options = { dataDir: dir, client, log: () => {}, hubCall: async () => { throw new BridgeError('connection-failed'); } };
  await assert.rejects(createBridge(options).task(task));
  await assert.rejects(createBridge(options).task(task));
  assert.equal(dispatched, 1);
  const file = path.join(dir, 'safe.log');
  const log = logger(file);
  log('agentapi-failed');
  log('private message secret');
  assert.match(fs.readFileSync(file, 'utf8'), /agentapi-failed/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private|secret/);
  fs.rmSync(dir, { recursive: true });
});

test('fast completed sends report idle once and deleted watches do not block pull', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fast-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const configPath = path.join(dir, 'hub.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: 1, token: 'fake' }));
  let pulls = 0;
  let idleEvents = 0;
  let sends = 0;
  const client = {
    list: async () => ({ sessions: [] }),
    get: async (ref) => {
      if (ref.endsWith(':deleted')) throw new BridgeError('session-not-found');
      return raw('one');
    },
    action: async () => { sends++; return { status: 'accepted', session: 'antigravity:one' }; },
  };
  const bridge = createBridge({ client, configPath, dataDir: dir, log: () => {}, hubCall: async (url, body) => {
    if (url.endsWith('/api/watches')) return { watches: ['antigravity:deleted', 'antigravity:one'] };
    if (url.endsWith('/bridge/event')) idleEvents += body.events.length;
    if (url.endsWith('/bridge/pull')) {
      pulls++;
      if (pulls === 3) bridge.stop();
      if (pulls <= 2) return { tasks: [{ taskId: 'fast-task', requestId: 'fast-request', action: 'send', input: { session: 'one', prompt: 'body' } }] };
    }
    return {};
  } });
  await bridge.run();
  assert.equal(pulls, 3);
  assert.equal(sends, 1);
  assert.equal(idleEvents, 1);
});
