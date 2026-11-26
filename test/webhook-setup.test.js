// webhook-setup.test.js — 0.4.2 管理页「接入」：状态、保存地址和密钥、测试推送。
// 全部注入假环境、假写入器、假 fetch，不读真实环境变量或注册表，不发真实网络请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startHub } from './helpers/hub.js';
import { createUserEnvWriter, buildScript } from '../src/userenv.js';

const SECRET_URL = 'https://hook.example.com/very-secret-path?token=URLSENTINEL';
const SECRET_KEY = 'KEYSENTINEL-123';

function setup({ env = {}, fetchImpl, writer } = {}) {
  const logs = [];
  const writes = [];
  const userEnvWriter = writer ?? (async (values) => {
    writes.push(values);
    for (const [k, v] of Object.entries(values)) {
      if (v === null) delete env[k];
      else env[k] = v;
    }
    return { ok: true };
  });
  return startHub({
    webhook: { env, reader: () => null, platform: 'linux', fetchImpl, configTtlMs: 60_000 },
    config: { userEnvWriter, logger: (e) => logs.push(e) },
  }).then((ctx) => Object.assign(ctx, { env, logs, writes }));
}

const get = (ctx, route) => ctx.post(route, undefined, { method: 'GET', raw: '' });

function assertNoSecret(ctx, ...bodies) {
  const text = JSON.stringify(bodies) + JSON.stringify(ctx.logs);
  assert.equal(text.includes('KEYSENTINEL'), false, '密钥不能出现在回执或日志里');
  assert.equal(text.includes('URLSENTINEL'), false, '完整地址不能出现在回执或日志里');
  assert.equal(text.includes('very-secret-path'), false, '地址路径不能出现在回执或日志里');
}

test('0.4.2 接入：没开 webhook 时状态为不可用，保存和测试都拒绝', async () => {
  const ctx = await startHub();
  try {
    const r = await get(ctx, '/api/webhook/setup');
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.equal(r.body.configured, false);
    const c = await ctx.post('/api/webhook/config', { url: 'https://a.example.com', key: 'k' });
    assert.equal(c.status, 400);
    assert.equal(c.body.error.code, 'unsupported');
  } finally {
    await ctx.stop();
  }
});

test('0.4.2 接入：状态带上复制给接入方的原文和放行命令', async () => {
  const ctx = await setup();
  try {
    const r = await get(ctx, '/api/webhook/setup');
    assert.equal(r.body.available, true);
    assert.equal(r.body.urlSet, false);
    assert.equal(r.body.keySet, false);
    assert.equal(r.body.canSave, true);
    assert.match(r.body.texts.instructions, /^## 常驻指令/);
    assert.match(r.body.texts.instructions, /### 规则（必须遵守）/);
    assert.equal(r.body.texts.instructions.includes('## 被叫醒时'), false);
    assert.match(r.body.texts.wake, /^## 被叫醒时/);
    assert.match(r.body.texts.wake, /webhook\.test/);
    assert.match(r.body.texts.skill, /^---\nname: msgbox\n/);
    assert.match(r.body.texts.skill, /msgbox-discipline:end/);
    assert.match(r.body.texts.skill, /webhook\.test/);
    assert.equal(r.body.texts.skill.includes('````'), false);
    assert.equal(typeof r.body.cli, 'string');
  } finally {
    await ctx.stop();
  }
});

test('0.4.2 接入：只收 https 地址，非法输入不写', async () => {
  const ctx = await setup();
  try {
    for (const body of [
      { url: 'http://hook.example.com/x' },
      { url: 'not a url' },
      { url: 'https://a.example.com/x y' },
      { key: '' },
      { key: 'a\nb' },
      {},
    ]) {
      const r = await ctx.post('/api/webhook/config', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, 'invalid-input');
    }
    assert.equal(ctx.writes.length, 0);
  } finally {
    await ctx.stop();
  }
});

test('0.4.2 接入：保存后立即生效，回执和日志里没有密钥和完整地址', async () => {
  const ctx = await setup();
  try {
    const r = await ctx.post('/api/webhook/config', { url: SECRET_URL, key: SECRET_KEY });
    assert.equal(r.status, 200);
    assert.deepEqual(ctx.writes, [{ MSGBOX_WEBHOOK_URL: SECRET_URL, MSGBOX_WEBHOOK_KEY: SECRET_KEY }]);
    assert.equal(r.body.configured, true);
    assert.equal(r.body.urlOrigin, 'https://hook.example.com');
    const s = await get(ctx, '/api/webhook/setup');
    assert.equal(s.body.configured, true);
    assert.equal(s.body.urlSet && s.body.keySet && s.body.urlHttps, true);
    const o = await get(ctx, '/api/overview');
    assert.equal(o.body.webhookConfigured, true);
    assertNoSecret(ctx, r.body, s.body, o.body);
    assert.ok(ctx.logs.some((l) => l.code === 'api.webhook-config' && l.status === 'saved'));

    // 只换密钥
    const k = await ctx.post('/api/webhook/config', { key: 'KEYSENTINEL-new' });
    assert.equal(k.status, 200);
    assert.deepEqual(ctx.writes[1], { MSGBOX_WEBHOOK_KEY: 'KEYSENTINEL-new' });

    // 断开
    const c = await ctx.post('/api/webhook/config', { clear: true });
    assert.equal(c.status, 200);
    assert.equal(c.body.configured, false);
    assert.deepEqual(ctx.writes[2], { MSGBOX_WEBHOOK_URL: null, MSGBOX_WEBHOOK_KEY: null });
    assertNoSecret(ctx, k.body, c.body);
  } finally {
    await ctx.stop();
  }
});

test('0.4.2 接入：旧变量名在用时标出来，可以单独清掉', async () => {
  const ctx = await setup({ env: { GROK_WEBHOOK_URL: SECRET_URL, GROK_WEBHOOK_KEY: SECRET_KEY } });
  try {
    const s = await get(ctx, '/api/webhook/setup');
    assert.equal(s.body.configured, true);
    assert.equal(s.body.legacyInUse, true);
    assert.equal(s.body.legacyPresent, true);
    await ctx.post('/api/webhook/config', { url: 'https://new.example.com/h', key: 'KEYSENTINEL-2' });
    const s2 = await get(ctx, '/api/webhook/setup');
    assert.equal(s2.body.legacyInUse, false);
    assert.equal(s2.body.legacyPresent, true);
    const c = await ctx.post('/api/webhook/config', { clearLegacy: true });
    assert.equal(c.status, 200);
    assert.deepEqual(ctx.writes.at(-1), { GROK_WEBHOOK_URL: null, GROK_WEBHOOK_KEY: null });
    assert.equal(c.body.legacyPresent, false);
    assert.equal(c.body.configured, true);
    assertNoSecret(ctx, s.body, s2.body, c.body);

    // 断开时旧变量还在的话一起清，不会回落到旧值
    ctx.env.GROK_WEBHOOK_URL = SECRET_URL;
    ctx.env.GROK_WEBHOOK_KEY = SECRET_KEY;
    const d = await ctx.post('/api/webhook/config', { clear: true });
    assert.deepEqual(ctx.writes.at(-1), { MSGBOX_WEBHOOK_URL: null, MSGBOX_WEBHOOK_KEY: null, GROK_WEBHOOK_URL: null, GROK_WEBHOOK_KEY: null });
    assert.equal(d.body.configured, false);
  } finally {
    await ctx.stop();
  }
});

test('0.4.2 接入：写入失败返回受控错误码', async () => {
  const ctx = await setup({ writer: async () => ({ ok: false, code: 'write-failed' }) });
  try {
    const r = await ctx.post('/api/webhook/config', { url: SECRET_URL, key: SECRET_KEY });
    assert.equal(r.status, 500);
    assert.equal(r.body.error.code, 'write-failed');
    assertNoSecret(ctx, r.body);
  } finally {
    await ctx.stop();
  }
});

test('0.4.2 接入：测试推送的结果、分类和限频', async () => {
  const calls = [];
  let mode = 200;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (mode === 'timeout') throw Object.assign(new Error(`timeout ${SECRET_URL}`), { name: 'TimeoutError' });
    if (mode === 'refused') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: SECRET_URL } });
    if (mode === 'tls') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } });
    return new Response('ok', { status: mode });
  };
  const ctx = await setup({ fetchImpl });
  try {
    const none = await ctx.post('/api/webhook/test', {});
    assert.equal(none.body.result.ok, false);
    assert.equal(none.body.result.failure, 'unconfigured');
    assert.equal(calls.length, 0);

    await ctx.post('/api/webhook/config', { url: SECRET_URL, key: SECRET_KEY });
    const ok = await ctx.post('/api/webhook/test', {});
    assert.equal(ok.body.result.ok, true);
    assert.equal(ok.body.result.httpStatus, 200);
    assert.equal(typeof ok.body.result.ms, 'number');
    const sent = JSON.parse(calls[0].init.body);
    assert.equal(sent.type, 'webhook.test');
    assert.equal(sent.session, null);
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET_KEY}`);

    mode = 401;
    assert.equal((await ctx.post('/api/webhook/test', {})).body.result.failure, 'unauthorized');
    mode = 'timeout';
    assert.equal((await ctx.post('/api/webhook/test', {})).body.result.failure, 'timeout');
    mode = 'refused';
    const refused = await ctx.post('/api/webhook/test', {});
    assert.equal(refused.body.result.failure, 'refused');

    // 一分钟最多 5 次（含未配置那次）
    const limited = await ctx.post('/api/webhook/test', {});
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'rate-limited');

    const s = await get(ctx, '/api/webhook/setup');
    assert.equal(s.body.lastTest.failure, 'refused');
    // 测试推送不记事件、不入重试队列
    const o = await get(ctx, '/api/overview');
    assert.equal(o.body.events.length, 0);
    assertNoSecret(ctx, ok.body, refused.body, s.body, o.body);
    assert.ok(ctx.logs.some((l) => l.code === 'webhook.test' && l.status === 'ok'));
  } finally {
    await ctx.stop();
  }
});

// ---- 写入器本身 ----------------------------------------------------------------

function fakeSpawn(exitCode = 0) {
  const seen = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    let input = '';
    child.stdin = new EventEmitter();
    child.stdin.end = (data) => {
      input += data;
      seen.push({ cmd, args, opts, input });
      setImmediate(() => child.emit('exit', exitCode));
    };
    child.kill = () => {};
    return child;
  };
  return { spawn, seen };
}

test('0.4.2 写入器：值只走标准输入，不进命令行和子进程环境', async () => {
  const f = fakeSpawn(0);
  const set = createUserEnvWriter({ platform: 'win32', spawn: f.spawn });
  const r = await set({ MSGBOX_WEBHOOK_URL: SECRET_URL, MSGBOX_WEBHOOK_KEY: null });
  assert.deepEqual(r, { ok: true });
  assert.equal(f.seen.length, 1);
  const { cmd, args, opts, input } = f.seen[0];
  assert.equal(cmd, 'powershell.exe');
  assert.equal(JSON.stringify(args).includes('URLSENTINEL'), false);
  assert.equal(opts.env, undefined);
  assert.deepEqual(opts.stdio, ['pipe', 'ignore', 'ignore']);
  assert.equal(input, buildScript({ MSGBOX_WEBHOOK_URL: SECRET_URL, MSGBOX_WEBHOOK_KEY: null }));
  assert.equal(input.split('\n').filter(Boolean).length, 1, '脚本写成一行');
});

test('0.4.2 写入器：非 Windows、非白名单变量、失败退出码都返回受控码', async () => {
  assert.deepEqual(await createUserEnvWriter({ platform: 'linux' })({ MSGBOX_WEBHOOK_KEY: 'x' }), { ok: false, code: 'unsupported' });
  const f = fakeSpawn(0);
  const set = createUserEnvWriter({ platform: 'win32', spawn: f.spawn });
  assert.deepEqual(await set({ PATH: 'x' }), { ok: false, code: 'invalid-input' });
  assert.deepEqual(await set({ MSGBOX_WEBHOOK_KEY: 'a\u0007b' }), { ok: false, code: 'invalid-input' });
  assert.equal(f.seen.length, 0);
  const bad = createUserEnvWriter({ platform: 'win32', spawn: fakeSpawn(1).spawn });
  assert.deepEqual(await bad({ MSGBOX_WEBHOOK_KEY: 'x' }), { ok: false, code: 'write-failed' });
  const throws = createUserEnvWriter({ platform: 'win32', spawn: () => { throw new Error('ENOENT'); } });
  assert.deepEqual(await throws({ MSGBOX_WEBHOOK_KEY: 'x' }), { ok: false, code: 'write-failed' });
});
