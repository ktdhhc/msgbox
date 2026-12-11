// ui-07.test.js — 接入页 Webhook 详情（票 07）：只写不读的表单、真实保存/断开/测试、
// 五步向导的复制/下载、刷新保留与错误反馈的静态口径 + 页面依赖的 /api/webhook/* 契约。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub } from './helpers/hub.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const js = fs.readFileSync(path.join(root, 'src', 'ui', 'app.js'), 'utf8');
const viewStart = js.indexOf('视图 4/6 · 接入');
const viewEnd = js.indexOf('视图 5/6 · 身份');
assert.ok(viewStart >= 0 && viewEnd > viewStart, '找不到接入视图区');
const section = js.slice(js.lastIndexOf('/*', viewStart), js.lastIndexOf('/*', viewEnd));

const escapeHtml = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// ---- 静态口径 -----------------------------------------------------------------

test('Webhook 详情：只写不读的表单、真实状态、五步向导与私有动作', () => {
  for (const action of [
    'webhook.reload', 'webhook.save', 'webhook.test', 'webhook.clear',
    'webhook.toggle-key', 'webhook.copy', 'webhook.download-skill',
  ]) {
    assert.ok(section.includes(`onAction('${action}'`), `缺少动作：${action}`);
  }
  for (const endpoint of ['/api/webhook/setup', '/api/webhook/config', '/api/webhook/test']) {
    assert.ok(section.includes(`'${endpoint}'`), `缺少接口：${endpoint}`);
  }
  assert.match(section, /clear: true/);
  assert.match(section, /JSON\.stringify\(body\)/);

  // 地址和密钥不回填：输入框没有 value 属性，只靠占位文字说明已设置。
  assert.match(section, /id="whUrl"/);
  assert.match(section, /id="whKey"/);
  assert.doesNotMatch(section, /<input id="whUrl"[^>]*\bvalue=/);
  assert.doesNotMatch(section, /<input id="whKey"[^>]*\bvalue=/);
  assert.match(section, /已设置，留空表示不改/);

  // 刷新保留：表单声明编辑区，向导折叠区有稳定 data-fold；不新建刷新机制。
  assert.match(section, /data-edit-region="webhook-form"/);
  assert.match(section, /data-fold="webhook-wizard"/);
  assert.match(section, /data-fold="webhook-bundle"/);
  assert.match(section, /Date\.now\(\) - webhookState\.loadedAt >= WEBHOOK_REFRESH_MS/);
  assert.doesNotMatch(section, /setInterval\(/);

  // 保存/测试/断开进行中禁用按钮，失败与测试结果都有展示位。
  assert.match(section, /phase === 'running'/);
  assert.match(section, /disabled/);
  assert.match(section, /role="alert"/);
  assert.match(section, /role="status"/);
  const failureAt = section.indexOf('const WEBHOOK_TEST_FAILURE');
  assert.ok(failureAt >= 0, '找不到测试失败分类表');
  const failureMap = section.slice(failureAt, section.indexOf('};', failureAt));
  for (const failure of ['unconfigured', 'unauthorized', 'not-found', 'http', 'timeout', 'dns', 'refused', 'tls', 'network']) {
    assert.ok(new RegExp(`(?:'${failure}'|\\b${failure})\\s*:`).test(failureMap), `缺少测试失败分类：${failure}`);
  }
  assert.match(failureMap, /unconfigured: '还没填地址和密钥'/);
  assert.match(section, /rate-limited/);
  assert.match(section, /一分钟最多测 5 次/);

  // 五步向导的文字来自原型，复制能力来自 setup 的真实文本。
  for (const step of [
    '完整的五步接入', '确认接入方能接 HTTPS POST', '把三份说明',
    '在上面填地址和密钥', '发一条测试推送', '看看 msgbox 状态',
  ]) assert.ok(section.includes(step), `缺少向导内容：${step}`);
  for (const kind of ['bundle', 'instructions', 'wake', 'skill']) {
    assert.ok(section.includes(`copyBtn('${kind}'`), `缺少复制项：${kind}`);
  }
  assert.match(section, /data-kind="cli"/);
  assert.match(section, /webhook\.download-skill/);
  assert.match(section, /msgbox-skill\.md/);

  // 不使用原型里写死的仓库路径。
  assert.doesNotMatch(section, /D:\\1project\\msgbox/);
  assert.match(section, /\(s && s\.cli\)/);

  // 后端文本一律转义。
  for (const expr of [
    'esc(webhookState.error)', 'esc(m.text)', 'esc(bundle ||', 'esc(cli)',
    'esc(run.error)', 'esc(webhookTestText', 'esc(label)',
  ]) assert.ok(section.includes(expr), `缺少转义：${expr}`);
});

// ---- 行为：把接入区抽出来，在最小依赖桩上跑 ------------------------------------

function setupFixture(overrides = {}) {
  return {
    ok: true,
    available: true,
    configured: false,
    urlSet: false,
    keySet: false,
    urlOrigin: null,
    urlHttps: false,
    canSave: true,
    cli: 'msgbox := node "C:\\real-repo\\bin\\msgbox.mjs"',
    lastTest: null,
    texts: {
      instructions: '## 常驻指令\n规则一',
      wake: '## 被叫醒时\n步骤一',
      skill: '---\nname: msgbox\n---\n技能正文',
    },
    ...overrides,
  };
}

function loadWebhookView() {
  const toasts = [];
  const calls = [];
  const actions = new Map();
  const dom = {
    whUrl: { value: '', defaultValue: '', type: 'text', focus() {} },
    whKey: { value: '', defaultValue: '', type: 'password', focus() {} },
  };
  let handler = async () => ({ httpStatus: 200, ok: true, body: { ok: true, configured: true } });
  const deps = {
    console: { warn() {}, error() {} },
    esc: escapeHtml,
    hostMeta: (key) => ({ name: key }),
    avatar: (ref) => `<span class="avatar">${escapeHtml(ref)}</span>`,
    chip: (text, tone, title) => `<span class="chip ${tone || ''}"` +
      `${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(text)}</span>`,
    ago: () => '刚刚',
    hhmm: () => '12:00',
    state: { hostSel: 'webhook', overview: { webhookConfigured: false }, port: 47907, view: 'connect', gate: null },
    setNavCount() {},
    toast: (text) => toasts.push(String(text)),
    copy: (text) => { calls.push({ copy: String(text) }); return true; },
    apiFull: (requestPath, init) => { calls.push({ path: requestPath, init }); return handler(requestPath, init); },
    renderView() {},
    renderAll() {},
    stopPolling() {},
    setHubStatus() {},
    onAction: (name, fn) => actions.set(name, fn),
    $: (sel) => dom[String(sel).replace(/^#/, '')] || null,
    $$: () => [dom.whUrl, dom.whKey],
  };
  const names = Object.keys(deps);
  const factory = new Function(...names,
    `${section}\nreturn { connectWebhookDetail, webhookState, loadWebhookSetup, runWebhookSave, runWebhookTest,` +
    ' runWebhookClear, webhookConfigBody, webhookTestText, webhookBundleText, webhookWizardHtml };');
  const api = factory(...names.map((name) => deps[name]));
  return { api, deps, dom, toasts, calls, actions, setHandler: (fn) => { handler = fn; } };
}

test('渲染：未配置时给出五步与复制入口，不回填地址/密钥', () => {
  const { api } = loadWebhookView();
  api.webhookState.setup = setupFixture();
  const html = api.connectWebhookDetail();
  assert.match(html, /未配置/);
  assert.match(html, /data-edit-region="webhook-form"/);
  assert.match(html, /data-fold="webhook-wizard"/);
  assert.match(html, /data-act="webhook\.save"/);
  assert.match(html, /data-act="webhook\.test"/);
  assert.doesNotMatch(html, /data-act="webhook\.clear"/, '未配置时不显示断开');
  assert.match(html, /复制三段（一起）/);
  assert.match(html, /只复制长期指令/);
  assert.match(html, /只复制被叫醒时/);
  assert.match(html, /只复制技能/);
  assert.match(html, /下载技能文件/);
  assert.match(html, /C:\\real-repo\\bin\\msgbox\.mjs/);
  assert.doesNotMatch(html, /<input id="whUrl"[^>]*\bvalue=/);
  assert.doesNotMatch(html, /<input id="whKey"[^>]*\bvalue=/);
});

test('渲染：已配置只展示地址来源，不泄露完整地址与密钥', () => {
  const { api } = loadWebhookView();
  api.webhookState.setup = setupFixture({
    configured: true,
    urlSet: true,
    keySet: true,
    urlOrigin: 'https://hooks.example.com',
    urlHttps: true,
    url: 'https://hooks.example.com/SECRET-PATH',
    key: 'KEY-SENTINEL',
    lastTest: { ok: true, httpStatus: 200, ms: 42, at: Date.now() },
  });
  const html = api.connectWebhookDetail();
  assert.match(html, /已配置/);
  assert.match(html, /https:\/\/hooks\.example\.com\/…/);
  assert.match(html, /data-act="webhook\.clear"/);
  assert.match(html, /已设置，留空表示不改/);
  assert.match(html, /42 毫秒/);
  assert.equal(html.includes('SECRET-PATH'), false, '不能回填完整地址');
  assert.equal(html.includes('KEY-SENTINEL'), false, '不能回填密钥');
});

test('保存：只提交填写的字段；成功清空，失败保留输入并给出原因', async () => {
  const h = loadWebhookView();
  h.api.webhookState.setup = setupFixture({ urlSet: true, keySet: true, configured: true });
  h.dom.whUrl.value = 'https://hook.example/new-path';
  h.dom.whKey.value = '';
  h.setHandler(async () => ({
    httpStatus: 200,
    ok: true,
    body: { ok: true, configured: true, urlSet: true, keySet: true, urlOrigin: 'https://hook.example', urlHttps: true },
  }));
  await h.api.runWebhookSave();
  const sent = h.calls.filter((c) => c.path === '/api/webhook/config');
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].init.body), { url: 'https://hook.example/new-path' }, '只填了地址就只提交地址');
  assert.equal(h.dom.whUrl.value, '', '成功后清空输入');
  assert.equal(h.dom.whKey.value, '', '成功后清空输入');
  assert.equal(h.api.webhookState.msg.tone, 'ok');

  // 失败：输入保留、原因可见。
  h.dom.whKey.value = 'KEY-KEPT';
  h.setHandler(async () => ({ httpStatus: 500, ok: false, body: { ok: false, error: { code: 'write-failed' } } }));
  await h.api.runWebhookSave();
  const sent2 = h.calls.filter((c) => c.path === '/api/webhook/config');
  assert.deepEqual(JSON.parse(sent2[1].init.body), { key: 'KEY-KEPT' }, '只填了密钥就只提交密钥');
  assert.equal(h.dom.whKey.value, 'KEY-KEPT', '失败保留未保存内容');
  assert.equal(h.api.webhookState.msg.tone, 'error');
  assert.match(h.api.webhookState.msg.text, /写环境变量失败/);
});

test('保存等待期间锁住地址/密钥，响应后恢复；等待中输入不会触发新的清空', async () => {
  const h = loadWebhookView();
  h.api.webhookState.setup = setupFixture({ configured: true, urlSet: true, keySet: true, urlOrigin: 'https://hook.example', urlHttps: true });
  h.dom.whUrl.value = 'https://hook.example/next';
  h.dom.whKey.value = '';
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.setHandler(async () => {
    await gate;
    return {
      httpStatus: 200,
      ok: true,
      body: { ok: true, configured: true, urlSet: true, keySet: true, urlOrigin: 'https://hook.example', urlHttps: true },
    };
  });
  const pending = h.api.runWebhookSave();
  const locked = h.api.connectWebhookDetail();
  assert.match(locked, /保存中…/);
  assert.match(locked, /<input id="whUrl"[^>]* disabled>/, '保存中地址框应禁用');
  assert.match(locked, /<input id="whKey"[^>]* disabled>/, '保存中密钥框应禁用');
  assert.match(locked, /data-act="webhook\.toggle-key"[^>]* disabled/, '保存中显示/隐藏也禁用');
  release();
  await pending;
  const unlocked = h.api.connectWebhookDetail();
  assert.doesNotMatch(unlocked, /<input id="whUrl"[^>]* disabled>/);
  assert.doesNotMatch(unlocked, /<input id="whKey"[^>]* disabled>/);
});

test('保存：本地拦下空表单、非 https 地址与含空白的密钥，不发请求', async () => {
  const h = loadWebhookView();
  h.api.webhookState.setup = setupFixture();
  await h.api.runWebhookSave();
  assert.equal(h.calls.filter((c) => c.path === '/api/webhook/config').length, 0);
  assert.equal(h.api.webhookState.msg.text, '先填地址和密钥');

  h.dom.whUrl.value = 'http://hook.example/x';
  await h.api.runWebhookSave();
  assert.equal(h.calls.filter((c) => c.path === '/api/webhook/config').length, 0);
  assert.match(h.api.webhookState.msg.text, /https/);

  h.dom.whUrl.value = 'https://hook.example/x';
  h.dom.whKey.value = 'a b';
  await h.api.runWebhookSave();
  assert.equal(h.calls.filter((c) => c.path === '/api/webhook/config').length, 0);
  assert.match(h.api.webhookState.msg.text, /空格/);
});

test('断开：两步确认后提交 {clear:true}，成功后变未配置', async () => {
  const h = loadWebhookView();
  h.api.webhookState.setup = setupFixture({ configured: true, urlSet: true, keySet: true });
  h.setHandler(async () => ({
    httpStatus: 200,
    ok: true,
    body: { ok: true, configured: false, urlSet: false, keySet: false, urlOrigin: null, urlHttps: false },
  }));
  await h.api.runWebhookClear();
  assert.equal(h.api.webhookState.clearPending, true);
  assert.equal(h.calls.filter((c) => c.path === '/api/webhook/config').length, 0, '第一次点击只确认');
  assert.match(h.api.connectWebhookDetail(), /确认断开？/);

  await h.api.runWebhookClear();
  const sent = h.calls.filter((c) => c.path === '/api/webhook/config');
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].init.body), { clear: true });
  assert.equal(h.api.webhookState.setup.configured, false);
  assert.equal(h.api.webhookState.msg.tone, 'ok');
  assert.match(h.api.connectWebhookDetail(), /未配置/);
  assert.doesNotMatch(h.api.connectWebhookDetail(), /data-act="webhook\.clear"/);
});

test('测试推送：展示 HTTP/耗时与失败原因，限流有提示，进行中不重复发', async () => {
  const h = loadWebhookView();
  h.api.webhookState.setup = setupFixture({ configured: true, urlSet: true, keySet: true, urlOrigin: 'https://hook.example', urlHttps: true });

  h.setHandler(async () => ({
    httpStatus: 200,
    ok: true,
    body: { ok: true, result: { ok: true, httpStatus: 200, ms: 123, at: Date.now() } },
  }));
  await h.api.runWebhookTest();
  assert.equal(h.api.webhookState.test, null, '完成结果不再留在 webhookState.test');
  assert.equal(h.api.webhookState.setup.lastTest.ok, true, '完成结果写进 setup.lastTest');
  assert.match(h.api.connectWebhookDetail(), /HTTP 200 · 123 毫秒/);
  assert.match(h.api.connectWebhookDetail(), /testbox ok/);

  // 刷新读到另一个标签页留下的失败结果：必须替换旧的绿色成功，不能继续显示 HTTP 200。
  h.setHandler(async () => ({
    httpStatus: 200,
    ok: true,
    body: setupFixture({
      configured: true, urlSet: true, keySet: true,
      lastTest: { ok: false, failure: 'unauthorized', at: Date.now() },
    }),
  }));
  await h.api.loadWebhookSetup();
  const refreshed = h.api.connectWebhookDetail();
  assert.match(refreshed, /testbox fail/);
  assert.match(refreshed, /密钥不对/);
  assert.doesNotMatch(refreshed, /HTTP 200/, '旧的成功结果必须被刷新替换');

  h.setHandler(async () => ({
    httpStatus: 200,
    ok: true,
    body: { ok: true, result: { ok: false, failure: 'unauthorized', at: Date.now() } },
  }));
  await h.api.runWebhookTest();
  assert.match(h.api.connectWebhookDetail(), /密钥不对/);

  h.setHandler(async () => ({ httpStatus: 429, ok: false, body: { ok: false, error: { code: 'rate-limited' } } }));
  await h.api.runWebhookTest();
  assert.match(h.api.connectWebhookDetail(), /一分钟最多测 5 次，稍等再试/);

  // 进行中第二次点击不再发请求。
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.setHandler(async () => {
    await gate;
    return { httpStatus: 200, ok: true, body: { ok: true, result: { ok: true, httpStatus: 200, ms: 5, at: Date.now() } } };
  });
  const before = h.calls.filter((c) => c.path === '/api/webhook/test').length;
  const first = h.api.runWebhookTest();
  await Promise.resolve();
  await h.api.runWebhookTest();
  assert.equal(h.calls.filter((c) => c.path === '/api/webhook/test').length, before + 1);
  release();
  await first;
});

test('三段复制：组合与分别复制都用 setup 原文；缺原文时禁用并提示', () => {
  const h = loadWebhookView();
  h.api.webhookState.setup = setupFixture();
  const bundle = h.api.webhookBundleText(h.api.webhookState.setup.texts);
  assert.ok(bundle.includes('## 常驻指令'));
  assert.ok(bundle.includes('## 被叫醒时'));
  assert.ok(bundle.includes('技能正文'));

  h.actions.get('webhook.copy')({ dataset: { kind: 'instructions' } });
  assert.deepEqual(h.calls.at(-1), { copy: '## 常驻指令\n规则一' });
  h.actions.get('webhook.copy')({ dataset: { kind: 'cli' } });
  assert.match(h.calls.at(-1).copy, /msgbox := node "C:\\real-repo\\bin\\msgbox\.mjs"/);
  const wizard = h.api.webhookWizardHtml(h.api.webhookState.setup);
  assert.equal(wizard.includes('D:\\1project\\msgbox'), false, '不能用原型写死的仓库路径');

  h.api.webhookState.setup = setupFixture({ texts: {} });
  assert.equal(h.api.webhookBundleText({}), null);
  const missing = h.api.connectWebhookDetail();
  assert.match(missing, /找不到 docs\/webhook 里的原文/);
  assert.match(missing, /<button class="btn primary sm" type="button" data-act="webhook\.copy" data-kind="bundle" disabled>/);
  h.actions.get('webhook.copy')({ dataset: { kind: 'bundle' } });
  assert.match(h.toasts.at(-1), /找不到 docs\/webhook 里的原文/);
});

// ---- 后端契约：页面依赖的字段与行为 --------------------------------------------

test('/api/webhook/*：状态字段、部分保存、断开与真实测试结果', async () => {
  const env = {};
  const writes = [];
  const userEnvWriter = async (values) => {
    writes.push(values);
    for (const [key, value] of Object.entries(values)) {
      if (value === null) delete env[key];
      else env[key] = value;
    }
    return { ok: true };
  };
  let mode = 200;
  const fetchImpl = async () => new Response('ok', { status: mode });
  const ctx = await startHub({
    webhook: { env, reader: () => null, platform: 'linux', fetchImpl, configTtlMs: 60_000 },
    config: { userEnvWriter },
  });
  const get = (route) => ctx.post(route, undefined, { method: 'GET', raw: '' });
  const secretUrl = 'https://hook.example.com/SECRET-PATH?token=URLSENTINEL';
  const secretKey = 'KEY-SENTINEL';
  try {
    const s = await get('/api/webhook/setup');
    assert.equal(s.status, 200);
    assert.equal(s.body.available, true);
    assert.equal(s.body.configured, false);
    assert.equal(s.body.urlSet, false);
    assert.equal(s.body.keySet, false);
    assert.equal(s.body.canSave, true);
    assert.equal(typeof s.body.texts.instructions, 'string');
    assert.match(s.body.texts.instructions, /^## 常驻指令/);
    assert.match(s.body.texts.wake, /^## 被叫醒时/);
    assert.match(s.body.texts.skill, /name: msgbox/);
    assert.equal(typeof s.body.cli, 'string');
    assert.equal(s.body.lastTest, null);

    const bad = await ctx.post('/api/webhook/config', { url: 'http://hook.example/x' });
    assert.equal(bad.status, 400);
    assert.equal(writes.length, 0);

    // 只填地址：不会清掉已有密钥。
    const urlSave = await ctx.post('/api/webhook/config', { url: secretUrl });
    assert.equal(urlSave.status, 200);
    assert.deepEqual(writes[0], { MSGBOX_WEBHOOK_URL: secretUrl });
    assert.equal(urlSave.body.urlSet, true);
    assert.equal(urlSave.body.keySet, false);
    assert.equal(urlSave.body.urlOrigin, 'https://hook.example.com');
    const afterUrl = await get('/api/webhook/setup');
    assert.equal(afterUrl.body.urlSet, true);
    assert.equal(afterUrl.body.keySet, false);

    // 只填密钥：地址保留，配置变完整。
    const keySave = await ctx.post('/api/webhook/config', { key: secretKey });
    assert.deepEqual(writes[1], { MSGBOX_WEBHOOK_KEY: secretKey });
    assert.equal(keySave.body.configured, true);
    assert.equal((await get('/api/webhook/setup')).body.configured, true);
    assert.equal((await get('/api/overview')).body.webhookConfigured, true);

    // 测试推送：成功带 HTTP 状态与耗时，上次结果可从 setup 读到。
    const tested = await ctx.post('/api/webhook/test', {});
    assert.equal(tested.status, 200);
    assert.equal(tested.body.result.ok, true);
    assert.equal(tested.body.result.httpStatus, 200);
    assert.equal(typeof tested.body.result.ms, 'number');
    assert.equal((await get('/api/webhook/setup')).body.lastTest.ok, true);

    // 失败分类由后端给出，页面按 failure 映射。
    mode = 401;
    const unauthorized = await ctx.post('/api/webhook/test', {});
    assert.equal(unauthorized.body.result.failure, 'unauthorized');

    // 一分钟最多 5 次：上面已 2 次，再做 3 次后第 6 次被限流。
    mode = 200;
    await ctx.post('/api/webhook/test', {});
    await ctx.post('/api/webhook/test', {});
    await ctx.post('/api/webhook/test', {});
    const limited = await ctx.post('/api/webhook/test', {});
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'rate-limited');

    // 断开：两项一起清，刷新后仍是未配置。
    const cleared = await ctx.post('/api/webhook/config', { clear: true });
    assert.equal(cleared.status, 200);
    assert.deepEqual(writes[2], { MSGBOX_WEBHOOK_URL: null, MSGBOX_WEBHOOK_KEY: null });
    assert.equal(cleared.body.configured, false);
    const afterClear = await get('/api/webhook/setup');
    assert.equal(afterClear.body.configured, false);
    assert.equal(afterClear.body.urlSet || afterClear.body.keySet, false);
    assert.equal((await get('/api/overview')).body.webhookConfigured, false);

    const dump = JSON.stringify([s.body, urlSave.body, keySave.body, tested.body, unauthorized.body, cleared.body]);
    assert.equal(dump.includes('SECRET-PATH'), false, '回执不能带完整地址');
    assert.equal(dump.includes('URLSENTINEL'), false, '回执不能带完整地址');
    assert.equal(dump.includes('KEY-SENTINEL'), false, '回执不能带密钥');
  } finally {
    await ctx.stop();
  }
});
