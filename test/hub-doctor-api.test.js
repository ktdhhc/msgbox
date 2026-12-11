// hub-doctor-api.test.js — 票04：Hub 提供受保护的体检与安装接口。
// 覆盖：两个端点的鉴权与方法校验、注入替身、doctor 结果透传、安装白名单分发、
// busy/manual-only/dsh-running/failed 透传、异常哨兵零命中，以及既有接入接口不回退。
// 全部用随机端口 + 临时目录的测试 Hub，不启动/停止真实 Hub，不碰真实用户配置。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { startHub } from './helpers/hub.js';
import { REPO_ROOT } from '../src/connect.js';

const get = (ctx, route, opts = {}) => ctx.post(route, undefined, { method: 'GET', raw: '', ...opts });

const check = (id, level, label, detail = '', fixable = false, fixHint = null) => ({
  id, level, label, detail, fixable, fixHint,
});

// 02 定义的完整体检结构：公共环境 + 五宿主（含未安装、版本落后、dsh 缺 guarded）+ Webhook。
const DOCTOR_RESULT = {
  ok: true,
  level: 'warn',
  generatedAt: '2026-12-11T08:00:00.000Z',
  common: [
    check('node', 'ok', 'Node.js', 'v24.22.3'),
    check('common.cli-txt', 'warn', 'CLI 定位文件', '未找到 cli.txt', true, 'msgbox doctor --fix'),
  ],
  hosts: [
    {
      host: 'antigravity',
      detected: false,
      installed: false,
      online: false,
      latestVersion: '0.4.3',
      installedVersion: null,
      canAutoInstall: true,
      checks: [check('antigravity.plugin-missing', 'warn', '未安装', '未检测到插件', true)],
      manualSteps: [],
    },
    {
      host: 'claude',
      detected: true,
      installed: true,
      online: false,
      latestVersion: '0.4.3',
      installedVersion: '0.4.2',
      canAutoInstall: true,
      checks: [check('claude.plugin-outdated', 'warn', '插件版本落后', '0.4.2 < 0.4.3', true)],
      manualSteps: ['/reload-plugins'],
    },
    {
      host: 'dsh',
      detected: true,
      installed: true,
      online: true,
      latestVersion: '0.4.3',
      installedVersion: '0.4.3',
      canAutoInstall: true,
      checks: [check('dsh.guarded-missing', 'info', 'guarded 不可用', '未安装 Auto 插件')],
      manualSteps: [],
    },
  ],
  webhook: {
    configured: false,
    checks: [check('webhook.optional', 'info', 'Webhook 未配置（可选）')],
  },
};

function fakeDoctor(calls) {
  return async (options) => {
    calls.push(options);
    return DOCTOR_RESULT;
  };
}

function installResult(host, action, extra = {}) {
  return {
    ok: true,
    host,
    action,
    status: 'done',
    steps: [{ step: 'demo', ok: true, detail: '完成' }],
    manualSteps: ['人工收尾'],
    errorCode: null,
    message: '完成',
    ...extra,
  };
}

function fakeInstaller(handler) {
  const calls = [];
  return {
    calls,
    async run(host, action, ...rest) {
      calls.push([host, action, rest.length]);
      return handler(host, action);
    },
  };
}

test('票04 新端点：缺令牌/错令牌 401，体检与安装替身零调用', async () => {
  const doctorCalls = [];
  const installer = fakeInstaller((host, action) => installResult(host, action));
  const ctx = await startHub({ config: { doctor: fakeDoctor(doctorCalls), installer } });
  try {
    for (const opts of [{ token: null }, { token: 'wrong-token' }]) {
      const doctor = await get(ctx, '/api/doctor', opts);
      assert.equal(doctor.status, 401);
      assert.equal(doctor.body.ok, false);
      assert.equal(doctor.body.error.code, 'unauthorized');

      const install = await ctx.post('/api/connect/install', { host: 'dsh' }, opts);
      assert.equal(install.status, 401);
      assert.equal(install.body.ok, false);
      assert.equal(install.body.error.code, 'unauthorized');
    }
    assert.equal(doctorCalls.length, 0);
    assert.equal(installer.calls.length, 0);
  } finally { await ctx.stop(); }
});

test('GET /api/doctor：注入 runner，完整结果透传，调用参数含 repoRoot/dataDir/env/platform', async () => {
  const doctorCalls = [];
  const ctx = await startHub({ config: { doctor: fakeDoctor(doctorCalls) } });
  try {
    const r = await get(ctx, '/api/doctor');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, DOCTOR_RESULT);

    assert.equal(doctorCalls.length, 1);
    assert.equal(doctorCalls[0].repoRoot, REPO_ROOT);
    assert.equal(doctorCalls[0].dataDir, ctx.dir);
    assert.equal(typeof doctorCalls[0].env, 'object');
    assert.equal(typeof doctorCalls[0].platform, 'string');
  } finally { await ctx.stop(); }
});

test('POST /api/connect/install：省略 action 按 install；install/update/fix 按白名单分发', async () => {
  const installer = fakeInstaller((host, action) => installResult(host, action));
  const ctx = await startHub({ config: { installer } });
  try {
    const cases = [
      [{ host: 'dsh' }, 'dsh', 'install'],
      [{ host: 'claude', action: 'install' }, 'claude', 'install'],
      [{ host: 'codex', action: 'update' }, 'codex', 'update'],
      [{ host: 'antigravity', action: 'fix' }, 'antigravity', 'fix'],
      [{ host: 'zcode', action: 'update' }, 'zcode', 'update'],
      [{ host: 'common', action: 'fix' }, 'common', 'fix'],
    ];
    for (const [request, host, action] of cases) {
      const r = await ctx.post('/api/connect/install', request);
      assert.equal(r.status, 200, JSON.stringify(request));
      assert.deepEqual(r.body, installResult(host, action));
    }
    assert.deepEqual(installer.calls, cases.map(([, host, action]) => [host, action, 0]));
  } finally { await ctx.stop(); }
});

test('POST /api/connect/install：未知宿主/非法动作/非法组合 400，安装替身零调用', async () => {
  const installer = fakeInstaller((host, action) => installResult(host, action));
  const ctx = await startHub({ config: { installer } });
  try {
    for (const request of [
      {},
      { action: 'install' },
      { host: 123, action: 'install' },
      { host: 'vscode', action: 'install' },
      { host: 'dsh', action: 'bogus' },
      { host: 'dsh', action: 'rm -rf /' },
      { host: 'dsh', action: 123 },
      { host: 'dsh', action: null },
      { host: 'common', action: 'install' },
      { host: 'common', action: 'update' },
    ]) {
      const r = await ctx.post('/api/connect/install', request);
      assert.equal(r.status, 400, JSON.stringify(request));
      assert.equal(r.body.ok, false);
      assert.equal(r.body.error.code, 'invalid-input', JSON.stringify(request));
    }
    assert.equal(installer.calls.length, 0);

    // 合法请求夹带命令字符串也只按 host + action 调用，命令不进入执行器。
    const ok = await ctx.post('/api/connect/install', {
      host: 'dsh', action: 'install', command: 'echo PWNED', args: ['--force'],
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(installer.calls, [['dsh', 'install', 0]]);
  } finally { await ctx.stop(); }
});

test('POST /api/connect/install：busy/manual-only/dsh-running/failed 保留 200 与稳定 errorCode', async () => {
  const byKey = {
    'antigravity:install': {
      ok: false, status: 'busy', errorCode: 'busy',
      message: '该宿主正在执行另一项操作，请稍后再试', steps: [], manualSteps: [],
    },
    'claude:update': {
      ok: true, status: 'manual-only', errorCode: null,
      message: '只能人工完成', steps: [], manualSteps: ['在界面内安装'],
    },
    'dsh:fix': {
      ok: false, status: 'dsh-running', errorCode: 'dsh-running',
      message: '请先从托盘彻底退出桌面端', steps: [], manualSteps: ['退出后重试'],
    },
    'codex:install': {
      ok: false, status: 'failed', errorCode: 'install-failed',
      message: '安装步骤异常中止',
      steps: [{ step: 'codex-install', ok: false, detail: '执行失败' }],
      manualSteps: [],
    },
  };
  const installer = fakeInstaller((host, action) => ({ host, action, ...byKey[`${host}:${action}`] }));
  const ctx = await startHub({ config: { installer } });
  try {
    for (const [key, expected] of Object.entries(byKey)) {
      const [host, action] = key.split(':');
      const r = await ctx.post('/api/connect/install', { host, action });
      assert.equal(r.status, 200, key);
      assert.deepEqual(r.body, {
        ok: expected.ok,
        host,
        action,
        status: expected.status,
        steps: expected.steps,
        manualSteps: expected.manualSteps,
        errorCode: expected.errorCode,
        message: expected.message,
      }, key);
    }
  } finally { await ctx.stop(); }
});

test('票04 两个新端点方法不符返回 400，且不调用替身', async () => {
  const doctorCalls = [];
  const installer = fakeInstaller((host, action) => installResult(host, action));
  const ctx = await startHub({ config: { doctor: fakeDoctor(doctorCalls), installer } });
  try {
    const getInstall = await get(ctx, '/api/connect/install');
    assert.equal(getInstall.status, 400);
    assert.equal(getInstall.body.error.code, 'invalid-input');

    const postDoctor = await ctx.post('/api/doctor', {});
    assert.equal(postDoctor.status, 400);
    assert.equal(postDoctor.body.error.code, 'invalid-input');

    assert.equal(doctorCalls.length, 0);
    assert.equal(installer.calls.length, 0);
  } finally { await ctx.stop(); }
});

test('安装器抛含哨兵异常：500 受控错误体，响应体、steps 与日志零命中', async () => {
  const SENTINEL = 'INSTALL-EXCEPTION-SENTINEL-9f3a';
  const logs = [];
  const installer = fakeInstaller(() => {
    throw new Error(`安装器异常 ${SENTINEL}`);
  });
  const ctx = await startHub({
    fileLog: true,
    config: { installer, logger: (e) => logs.push(e) },
  });
  try {
    const r = await ctx.post('/api/connect/install', { host: 'dsh', action: 'install' });
    assert.equal(r.status, 500);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error.code, 'internal');
    const bodyText = JSON.stringify(r.body);
    assert.equal(bodyText.includes(SENTINEL), false);
    assert.equal(bodyText.includes('安装器异常'), false);

    // 日志只记受控动作/宿主/动作/状态，异常原文与哨兵不落盘。
    assert.equal(JSON.stringify(logs).includes(SENTINEL), false);
    assert.ok(logs.some((l) => l.code === 'api.connect.install'
      && l.host === 'dsh' && l.action === 'install' && l.status === 'failed'));

    await new Promise((resolve) => setTimeout(resolve, 100));
    const logsDir = path.join(ctx.dir, 'logs');
    const logText = fs.readdirSync(logsDir).map((f) => fs.readFileSync(path.join(logsDir, f), 'utf8')).join('');
    assert.ok(logText.length > 0);
    assert.equal(logText.includes(SENTINEL), false);
    assert.ok(logText.includes('api.connect.install'));
    assert.ok(logText.includes('"status":"failed"'));
    assert.ok(logText.includes('"host":"dsh"'));
    assert.ok(logText.includes('"action":"install"'));
  } finally { await ctx.stop(); }
});

test('注入体检/安装替身后既有 /api/connect、/api/connect/test、/api/overview 场景不变', async () => {
  const doctorCalls = [];
  const installer = fakeInstaller((host, action) => installResult(host, action));
  const ctx = await startHub({ config: { doctor: fakeDoctor(doctorCalls), installer } });
  try {
    await ctx.post('/bridge/hello', {
      host: 'dsh', bridgeId: 'dsh-bridge', version: '0.0.1', actions: ['list'], events: ['events.idle'],
    });
    await ctx.post('/bridge/hello', {
      host: 'claude', bridgeId: 'claude-events', version: '0.4.3', capabilities: ['events'], events: ['events.idle'],
    });

    const connect = await get(ctx, '/api/connect');
    assert.equal(connect.status, 200);
    const byHost = Object.fromEntries(connect.body.hosts.map((h) => [h.host, h]));
    assert.equal(byHost.dsh.bridges[0].kind, 'main');
    assert.equal(byHost.claude.bridges[0].kind, 'events');
    assert.equal(byHost.zcode.bridges.length, 0);

    const offline = await ctx.post('/api/connect/test', { host: 'zcode' });
    assert.equal(offline.status, 200);
    assert.equal(offline.body.status, 'offline');

    const overview = await get(ctx, '/api/overview?limit=5');
    assert.equal(overview.status, 200);
    const table = Object.fromEntries(overview.body.table.map((h) => [h.host, h]));
    assert.equal(table.claude.bridges[0].eventsOnly, true);
    assert.ok(Array.isArray(overview.body.events));

    // 既有接口不应触碰体检/安装替身。
    assert.equal(doctorCalls.length, 0);
    assert.equal(installer.calls.length, 0);
  } finally { await ctx.stop(); }
});
