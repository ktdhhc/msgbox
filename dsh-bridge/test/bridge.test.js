import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge, hostErrorCode, toSessionId, eventShape } from '../index.js';

const quiet = { info() {}, warn() {} };

function fakeHub(tasks) {
  const seen = { hello: [], results: [], events: [] };
  let queue = [...tasks];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const reply = (obj) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
      if (req.url === '/bridge/hello') { seen.hello.push(body); return reply({ ok: true }); }
      if (req.url === '/bridge/pull') {
        const out = queue; queue = [];
        if (out.length) return reply({ ok: true, tasks: out });
        return setTimeout(() => reply({ ok: true, tasks: [] }), 50);
      }
      if (req.url === '/bridge/result') { seen.results.push(body); return reply({ ok: true }); }
      if (req.url === '/bridge/event') { seen.events.push(...body.events); return reply({ ok: true }); }
      res.statusCode = 404; reply({ ok: false, error: 'not-found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

function fakeCtx() {
  const calls = [];
  const agent = { id: 's1' };
  const sessionController = {
    async list() { return { items: [{ sessionId: 's1', running: false, blank: false, agentAvailable: true, cwd: 'D:\\w', updatedAt: 2 }, { sessionId: 'c1', origin: 'subagent', updatedAt: 3 }] }; },
    async state({ sessionId }) { calls.push(['state', sessionId]); return { cursor: 9, active: true, running: false, queue: [], pendingInput: [] }; },
    async prompt(req) { calls.push(['prompt', req]); return { accepted: true }; },
    async create(req) { calls.push(['create', req]); return { sessionId: 'new1' }; },
    async cancel(req) { calls.push(['cancel', req]); return { accepted: true }; },
    async rename(req) { return { title: req.title, seq: 3 }; },
    async resolveAgent() { return { agent }; },
  };
  const services = {
    subagents: { rootOf: (a) => a, capacityOf: () => ({ running: 1, limit: 3 }) },
    jobs: { list: (id) => [{ owner: id, status: 'running' }, { owner: id, status: 'completed' }] },
    workspaceRegistry: { list: () => [{ id: 'w1', title: 'proj', path: 'D:\\w' }] },
    permissionPresets: { setPreset: (r) => { calls.push(['preset', r]); return { preset: r.preset }; } },
  };
  return { ctx: { sessionController, get: (k) => services[k] }, calls, agent };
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

test('pulls tasks, runs them and reports events', async () => {
  const hub = await fakeHub([
    { taskId: 't1', requestId: 'r1', action: 'list', input: {} },
    { taskId: 't2', requestId: 'r2', action: 'send', input: { session: 'dsh:s1', prompt: 'hi' } },
    { taskId: 't3', requestId: 'r3', action: 'create', input: { prompt: 'go', mode: 'yolo' } },
    { taskId: 't4', requestId: 'r4', action: 'nope', input: {} },
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshb-'));
  const cfgPath = path.join(dir, 'hub.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ port: hub.port, token: 'tok' }));
  const { ctx, calls, agent } = fakeCtx();
  const bridge = createBridge(ctx, { configPath: cfgPath, logger: quiet, timings: { pullWaitMs: 100 } });
  bridge.start();
  try {
    await waitFor(() => hub.seen.results.length === 4);
    assert.equal(hub.seen.hello[0].host, 'dsh');
    const byId = Object.fromEntries(hub.seen.results.map((r) => [r.taskId, r]));
    assert.deepEqual(byId.t1.result.sessions.map((s) => s.session), ['dsh:s1']);
    assert.equal(byId.t2.result.status, 'start_now');
    const prompt = calls.find((c) => c[0] === 'prompt' && c[1].sessionId === 's1');
    assert.equal(prompt[1].requestId, 'msgbox-r2');
    assert.equal(byId.t3.result.creation, 'created');
    assert.equal(byId.t3.result.session, 'dsh:new1');
    assert.deepEqual(calls.find((c) => c[0] === 'preset')[1], { sessionId: 'new1', preset: 'danger-full-access' });
    assert.equal(byId.t4.ok, false);
    assert.equal(byId.t4.error.code, 'unknown-action');

    bridge.onStatus({ agent, status: 'running' });
    bridge.onStatus({ agent, status: 'idle' });
    bridge.onSessionEvent({ id: 's1' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'msgbox-r2' } } });
    bridge.onSessionEvent({ id: 's1' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'ui-1' } } });
    bridge.onSessionEvent({ id: 's1' }, { type: 'user/message', data: { source: { kind: 'agent-message', senderSessionId: 's9' } } });
    bridge.onSessionEvent({ id: 's1' }, { type: 'approval/asked', data: {} });
    await waitFor(() => hub.seen.events.length === 4);
    assert.deepEqual(hub.seen.events.map((e) => e.type), ['session.idle', 'user.input', 'peer.message', 'session.needs_attention']);
    assert.deepEqual(hub.seen.events[0].data, { kind: 'stop', background: 2 });
    assert.equal(hub.seen.events[2].data.from, 'dsh:s9');
  } finally {
    await bridge.stop();
    hub.server.close();
  }
});
