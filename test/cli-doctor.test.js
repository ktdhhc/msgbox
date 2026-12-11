// cli-doctor.test.js — doctor / setup 的 CLI 接线（票05/交接单工作项 4）。
// 全部经 run(args, deps) 注入假 doctor / installer / connectTest / write：
// MSGBOX_DATA_DIR 指向临时目录（hub.json 为假连接信息），不调用真实宿主命令，
// 不碰真实 %USERPROFILE%\.msgbox、宿主配置或令牌，不启停真实 Hub。
// 仅参数校验 / --help 类用例用子进程跑真实 CLI（不触发任何探测）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from '../src/cli.js';

const BIN = fileURLToPath(new URL('../bin/msgbox.mjs', import.meta.url));

// ---- 假依赖与临时目录 --------------------------------------------------------

function tempDataDir(t, { hub = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-cli-doctor-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    } catch { /* 忽略 */ }
  });
  if (hub) fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify(hub), 'utf8');
  const prev = process.env.MSGBOX_DATA_DIR;
  process.env.MSGBOX_DATA_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.MSGBOX_DATA_DIR;
    else process.env.MSGBOX_DATA_DIR = prev;
  });
  return dir;
}

function mkCheck(id, level, { label = id, detail = '', fixable = false, fixHint = null } = {}) {
  return { id, level, label, detail, fixable, fixHint };
}

function fakeHost(host, fields = {}) {
  return {
    host,
    detected: fields.detected === true,
    installed: fields.installed === true,
    online: fields.online === true,
    latestVersion: fields.latestVersion ?? null,
    installedVersion: fields.installedVersion ?? null,
    canAutoInstall: fields.canAutoInstall ?? host !== 'zcode',
    checks: fields.checks ?? [],
    manualSteps: fields.manualSteps ?? [],
  };
}

function fakeDoctorResult({ level = 'ok', common = [], hosts = [], webhook } = {}) {
  return {
    ok: true,
    level,
    generatedAt: '2026-12-11T10:00:00.000Z',
    common,
    hosts,
    webhook: webhook ?? {
      configured: false,
      level: 'info',
      checks: [mkCheck('webhook.config', 'info', { label: 'Webhook', detail: '未配置（可选）' })],
    },
  };
}

/** 假安装器：记录 (host, action) 调用；map 键为 "host/action"，缺省返回 done。 */
function fakeInstaller(map = {}) {
  const calls = [];
  return {
    calls,
    run: async (host, action) => {
      calls.push({ host, action });
      const spec = map[`${host}/${action}`];
      if (!spec) {
        return { ok: true, host, action, status: 'done', steps: [], manualSteps: [], errorCode: null, message: '' };
      }
      return {
        ok: spec.status === 'done' || spec.status === 'manual-only',
        host,
        action,
        status: spec.status,
        steps: spec.steps ?? [],
        manualSteps: spec.manualSteps ?? [],
        errorCode: spec.errorCode ?? null,
        message: spec.message ?? '',
      };
    },
  };
}

/** 假连通验证：记录 (conn, host)，返回受控 verification。 */
function spyConnectTest(result = { ok: true, status: 'done', ms: 5, count: 1, errorCode: null }) {
  const calls = [];
  return {
    calls,
    fn: async (conn, host) => {
      calls.push({ conn, host });
      return result;
    },
  };
}

function makeDeps({ doctor, installer, connectTest } = {}) {
  const outputs = [];
  const deps = { write: (o) => outputs.push(o) };
  if (doctor) deps.doctor = doctor;
  if (installer) deps.installer = installer;
  if (connectTest) deps.connectTest = connectTest;
  return { outputs, deps };
}

/** 注入 write 时一次命令只产出一个对象；序列化后是单行 JSON。 */
function singleObject(outputs, label) {
  assert.equal(outputs.length, 1, `${label} 应只输出一次（得到 ${outputs.length} 次）`);
  const line = JSON.stringify(outputs[0]);
  assert.ok(!line.includes('\n'), `${label} 序列化后应为单行 JSON`);
  return outputs[0];
}

/** 子进程跑真实 CLI（仅用于参数校验 / 帮助；不触发任何探测或连接）。 */
function runCli(args, dataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: path.dirname(BIN),
      env: { MSGBOX_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => resolve({
      code,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }));
    child.stdin.end();
  });
}

// ---- doctor：离线 / 在线 / 默认摘要 / --json -----------------------------------

test('doctor 离线：默认输出单行摘要 JSON（总体 level、计数、各宿主一行结论、可读摘要）', async (t) => {
  tempDataDir(t); // 无 hub.json：doctor 不依赖连接
  const doctor = async () => fakeDoctorResult({
    level: 'warn',
    common: [
      mkCheck('common.hub', 'warn', { label: 'Hub 连接', detail: 'Hub 不可达；其余检查仍有效' }),
      mkCheck('common.path', 'ok', { label: 'PATH 命令', detail: '用户 PATH 中可用' }),
    ],
    hosts: [
      fakeHost('antigravity', {
        detected: true,
        checks: [mkCheck('antigravity.plugin-missing', 'warn', { label: '插件安装', detail: '未安装 msgbox-bridge 插件', fixable: true })],
      }),
    ],
  });
  const { outputs, deps } = makeDeps({ doctor });
  const code = await run(['doctor'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'doctor');
  assert.equal(json.ok, true);
  assert.equal(json.command, 'doctor');
  assert.equal(json.level, 'warn');
  assert.deepEqual(json.counts, { ok: 1, warn: 2, error: 0, info: 1 });
  assert.deepEqual(json.hosts, [
    { host: 'antigravity', level: 'warn', summary: '插件安装：未安装 msgbox-bridge 插件' },
  ]);
  assert.ok(json.summary.includes('总体 warn'), json.summary);
  assert.ok(json.summary.includes('ok 1 / warn 2 / error 0 / info 1'), json.summary);
  assert.ok(json.summary.includes('可自动修复 1 项'), json.summary);
});

test('doctor 在线（hub.json 存在）：连接是可选依赖，摘要与计数正常', async (t) => {
  tempDataDir(t, { hub: { port: 47999, token: 'token-cli-doctor' } });
  const doctor = async () => fakeDoctorResult({
    level: 'ok',
    common: [
      mkCheck('common.hub', 'ok', { label: 'Hub 连接', detail: 'Hub 可达' }),
      mkCheck('common.path', 'ok', { label: 'PATH 命令', detail: '用户 PATH 中可用' }),
    ],
    hosts: [
      fakeHost('antigravity', {
        detected: true,
        installed: true,
        installedVersion: '0.1.0',
        latestVersion: '0.1.0',
        online: true,
        checks: [mkCheck('antigravity.plugin', 'ok', { label: '插件安装', detail: '已安装 0.1.0' })],
      }),
    ],
  });
  const { outputs, deps } = makeDeps({ doctor });
  const code = await run(['doctor'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'doctor online');
  assert.equal(json.level, 'ok');
  assert.equal(json.counts.warn, 0);
  assert.equal(json.counts.error, 0);
  assert.deepEqual(json.hosts, [{ host: 'antigravity', level: 'ok', summary: '检查全部通过' }]);
  assert.ok(json.summary.includes('总体 ok'), json.summary);
  assert.ok(!json.summary.includes('可自动修复'), json.summary);
});

test('doctor --json：原样输出 runDoctor 全量结构（common/hosts/webhook），单行 JSON', async (t) => {
  tempDataDir(t);
  const result = fakeDoctorResult({
    level: 'warn',
    common: [mkCheck('common.cli-txt', 'warn', { label: 'CLI 定位文件', detail: '未找到 cli.txt', fixable: true })],
    hosts: [
      fakeHost('zcode', {
        detected: true,
        canAutoInstall: false,
        checks: [mkCheck('zcode.plugin-missing', 'warn', { label: '插件安装', detail: 'ZCode 仅支持人工安装' })],
      }),
    ],
  });
  const { outputs, deps } = makeDeps({ doctor: async () => result });
  const code = await run(['doctor', '--json'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'doctor --json');
  assert.deepEqual(json.common, result.common);
  assert.deepEqual(json.hosts, result.hosts);
  assert.deepEqual(json.webhook, result.webhook);
  assert.equal(json.level, 'warn');
  assert.equal(json.ok, true);
});

// ---- doctor --fix -------------------------------------------------------------

test('doctor --fix：按 FIX_TARGETS 去重逐项执行；PATH/Node/ZCode/dsh-guarded 不自动修', async (t) => {
  tempDataDir(t);
  const doctor = async () => fakeDoctorResult({
    level: 'warn',
    common: [
      mkCheck('common.path', 'warn', { label: 'PATH 命令', detail: '用户 PATH 中找不到 msgbox' }),
      mkCheck('common.node', 'error', { label: 'Node.js 版本', detail: 'Node.js 20 低于 24' }),
      mkCheck('common.cli-txt', 'warn', { label: 'CLI 定位文件', detail: '未找到 cli.txt', fixable: true }),
    ],
    hosts: [
      fakeHost('antigravity', {
        detected: true,
        checks: [mkCheck('antigravity.plugin-missing', 'warn', { label: '插件安装', detail: '未安装', fixable: true })],
      }),
      fakeHost('codex', {
        detected: true,
        checks: [
          mkCheck('codex.skill-missing', 'warn', { label: '技能文件', detail: '缺少 SKILL.md', fixable: true }),
          mkCheck('codex.mcp-missing', 'warn', { label: 'MCP 登记', detail: 'config.toml 没有登记', fixable: true }),
        ],
      }),
      fakeHost('claude', {
        detected: true,
        installed: true,
        installedVersion: '0.4.1',
        latestVersion: '0.4.3',
        checks: [
          mkCheck('claude.plugin-outdated', 'warn', { label: '插件安装', detail: '已安装 0.4.1', fixable: true }),
          mkCheck('claude.permission-missing', 'warn', { label: '只读权限', detail: '缺只读权限', fixable: true }),
        ],
      }),
      fakeHost('dsh', {
        detected: true,
        online: true,
        checks: [mkCheck('dsh.guarded', 'info', { label: 'guarded 模式', detail: '在线桥未声明 guarded' })],
      }),
      fakeHost('zcode', {
        detected: true,
        canAutoInstall: false,
        checks: [
          mkCheck('zcode.plugin-missing', 'warn', { label: '插件安装', detail: 'ZCode 仅支持人工安装' }),
          mkCheck('zcode.grants', 'warn', { label: '握手声明', detail: '缺少授权' }),
        ],
      }),
    ],
  });
  const installer = fakeInstaller({
    'common/fix': { status: 'done', manualSteps: ['手册：common'] },
    'antigravity/install': { status: 'done', manualSteps: ['手册：antigravity'] },
    'codex/install': { status: 'done', manualSteps: ['手册：codex'] },
    'claude/update': { status: 'done', manualSteps: ['手册：claude-update'] },
    'claude/fix': { status: 'done', manualSteps: [] },
  });
  const { outputs, deps } = makeDeps({ doctor, installer });
  const code = await run(['doctor', '--fix'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'doctor --fix');
  // 按 host+action 去重：codex 两个检查 id 只执行一次；执行顺序按检查出现顺序。
  assert.deepEqual(installer.calls, [
    { host: 'common', action: 'fix' },
    { host: 'antigravity', action: 'install' },
    { host: 'codex', action: 'install' },
    { host: 'claude', action: 'update' },
    { host: 'claude', action: 'fix' },
  ]);
  assert.equal(json.fixes.length, 5);
  for (const fix of json.fixes) {
    assert.deepEqual(
      Object.keys(fix).sort(),
      ['action', 'errorCode', 'host', 'manualSteps', 'message', 'ok', 'status', 'steps'],
    );
  }
  assert.ok(json.fixes.every((f) => f.ok === true && f.status === 'done'));
  // PATH（common.path）、Node 过低（common.node）、ZCode 授权/插件、dsh guarded 均未触发安装器。
  assert.ok(!installer.calls.some((c) => ['zcode', 'dsh'].includes(c.host)), JSON.stringify(installer.calls));
  // 汇总 manualSteps 去重保序。
  assert.deepEqual(json.manualSteps, ['手册：common', '手册：antigravity', '手册：codex', '手册：claude-update']);
  assert.ok(json.summary.includes('--fix 执行 5 项'), json.summary);
  assert.equal(json.command, 'doctor');
  assert.equal(json.level, 'warn');
});

test('doctor --fix --json：全量结构（common/hosts/webhook）+ fixes + 汇总 manualSteps', async (t) => {
  tempDataDir(t);
  const result = fakeDoctorResult({
    level: 'warn',
    common: [mkCheck('common.cli-txt', 'warn', { label: 'CLI 定位文件', detail: '未找到 cli.txt', fixable: true })],
    hosts: [
      fakeHost('codex', {
        detected: true,
        checks: [mkCheck('codex.skill-missing', 'warn', { label: '技能文件', detail: '缺少 SKILL.md', fixable: true })],
      }),
    ],
  });
  const installer = fakeInstaller({ 'codex/install': { status: 'done', manualSteps: ['手册：codex'] } });
  const { outputs, deps } = makeDeps({ doctor: async () => result, installer });
  const code = await run(['doctor', '--fix', '--json'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'doctor --fix --json');
  assert.deepEqual(json.common, result.common);
  assert.deepEqual(json.hosts, result.hosts);
  assert.deepEqual(json.webhook, result.webhook);
  assert.deepEqual(json.fixes, [
    // common.cli-txt（fixable）→ common/fix；codex 技能缺失 → codex/install。
    { ok: true, host: 'common', action: 'fix', status: 'done', steps: [], manualSteps: [], errorCode: null, message: '' },
    { ok: true, host: 'codex', action: 'install', status: 'done', steps: [], manualSteps: ['手册：codex'], errorCode: null, message: '' },
  ]);
  assert.deepEqual(json.manualSteps, ['手册：codex']);
  assert.deepEqual(installer.calls, [
    { host: 'common', action: 'fix' },
    { host: 'codex', action: 'install' },
  ]);
});

// ---- setup：指定宿主 ------------------------------------------------------------

test('setup --host antigravity：安装完成后（hub 在线）复用 connect/test 输出 verification', async (t) => {
  const dir = tempDataDir(t, { hub: { port: 47999, token: 'token-cli-doctor' } });
  const installer = fakeInstaller({ 'antigravity/install': { status: 'done', manualSteps: ['手册：antigravity'] } });
  const connect = spyConnectTest();
  const { outputs, deps } = makeDeps({ installer, connectTest: connect.fn });
  const code = await run(['setup', '--host', 'antigravity'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'setup --host');
  assert.equal(json.ok, true);
  assert.equal(json.command, 'setup');
  assert.deepEqual(installer.calls, [{ host: 'antigravity', action: 'install' }]);
  // 连接信息来自临时 hub.json（端口/令牌是测试值，未发起真实连接）。
  assert.deepEqual(connect.calls, [{ conn: { port: 47999, token: 'token-cli-doctor' }, host: 'antigravity' }]);
  assert.deepEqual(json.hosts[0], {
    ok: true, host: 'antigravity', action: 'install', status: 'done',
    steps: [], manualSteps: ['手册：antigravity'], errorCode: null, message: '',
    verification: { ok: true, status: 'done', ms: 5, count: 1, errorCode: null },
  });
  assert.deepEqual(json.manualSteps, ['手册：antigravity']);
  assert.ok(fs.existsSync(path.join(dir, 'hub.json')));
});

test('setup --host zcode：安装器返回 manual-only，不做连通验证，保留人工指引', async (t) => {
  tempDataDir(t, { hub: { port: 47999, token: 'token-cli-doctor' } });
  const installer = fakeInstaller({
    'zcode/install': {
      status: 'manual-only',
      manualSteps: ['在 ZCode 界面添加本地市场并安装 msgbox-bridge'],
      message: 'ZCode 仅支持在界面内人工安装',
    },
  });
  const connect = spyConnectTest();
  const { outputs, deps } = makeDeps({ installer, connectTest: connect.fn });
  const code = await run(['setup', '--host', 'zcode'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'setup zcode');
  assert.deepEqual(installer.calls, [{ host: 'zcode', action: 'install' }]);
  assert.equal(connect.calls.length, 0, 'manual-only 不应触发连通验证');
  assert.equal(json.hosts[0].status, 'manual-only');
  assert.equal(json.hosts[0].ok, true);
  assert.equal(json.hosts[0].verification, undefined);
  assert.deepEqual(json.manualSteps, ['在 ZCode 界面添加本地市场并安装 msgbox-bridge']);
  assert.ok(json.summary.includes('zcode=manual-only'), json.summary);
});

test('setup --host dsh 被拦截：blocked 保留错误码与人工步骤，不验证连通', async (t) => {
  tempDataDir(t, { hub: { port: 47999, token: 'token-cli-doctor' } });
  const installer = fakeInstaller({
    'dsh/install': {
      status: 'blocked',
      ok: false,
      errorCode: 'dsh-running',
      manualSteps: ['从托盘彻底退出 DeepSeek Harness 后重试'],
      message: 'DeepSeek Harness 桌面端仍在运行',
    },
  });
  const connect = spyConnectTest();
  const { outputs, deps } = makeDeps({ installer, connectTest: connect.fn });
  const code = await run(['setup', '--host', 'dsh'], deps);
  assert.equal(code, 0, '命令本身完成；业务失败看 JSON');
  const json = singleObject(outputs, 'setup dsh blocked');
  assert.equal(json.hosts[0].status, 'blocked');
  assert.equal(json.hosts[0].ok, false);
  assert.equal(json.hosts[0].errorCode, 'dsh-running');
  assert.equal(json.hosts[0].verification, undefined);
  assert.equal(connect.calls.length, 0);
  assert.deepEqual(json.manualSteps, ['从托盘彻底退出 DeepSeek Harness 后重试']);
});

test('setup --host 非法宿主：任何动作前返回受控参数错误，零安装、零验证', async (t) => {
  tempDataDir(t, { hub: { port: 47999, token: 'token-cli-doctor' } });
  const installer = fakeInstaller();
  const connect = spyConnectTest();
  const { outputs, deps } = makeDeps({ installer, connectTest: connect.fn });
  const code = await run(['setup', '--host', 'nope'], deps);
  assert.equal(code, 1);
  const json = singleObject(outputs, 'setup bad host');
  assert.equal(json.ok, false);
  assert.equal(json.error.code, 'invalid-input');
  assert.equal(typeof json.error.message, 'string');
  assert.deepEqual(installer.calls, []);
  assert.deepEqual(connect.calls, []);
});

test('setup（默认 connectTest，hub 不可达）：verification 记录不可达，安装结果与人工步骤照常返回', async (t) => {
  // 端口 47999 为测试死端口；不指向真实 Hub（47831），不启停任何 Hub。
  tempDataDir(t, { hub: { port: 47999, token: 'token-cli-doctor' } });
  const installer = fakeInstaller({ 'antigravity/install': { status: 'done', manualSteps: ['手册：antigravity'] } });
  const { outputs, deps } = makeDeps({ installer }); // 不注入 connectTest：走真实默认实现
  const code = await run(['setup', '--host', 'antigravity'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'setup default connectTest');
  assert.equal(json.hosts[0].status, 'done');
  assert.deepEqual(json.hosts[0].verification, { ok: false, error: 'hub-unreachable' });
  assert.deepEqual(json.manualSteps, ['手册：antigravity']);
});

// ---- setup：不带 --host（按体检结果决策）----------------------------------------

function decisionDoctor() {
  return fakeDoctorResult({
    level: 'warn',
    hosts: [
      fakeHost('antigravity', {
        detected: true,
        checks: [mkCheck('antigravity.plugin-missing', 'warn', { label: '插件安装', detail: '未安装', fixable: true })],
      }),
      fakeHost('codex', {
        detected: true,
        installed: true,
        installedVersion: '0.1.0',
        latestVersion: '0.2.0',
        checks: [mkCheck('codex.plugin-outdated', 'warn', { label: '插件安装', detail: '已安装 0.1.0' })],
      }),
      fakeHost('claude', {
        detected: true,
        installed: true,
        installedVersion: '0.4.3',
        latestVersion: '0.4.3',
        online: true,
        checks: [mkCheck('claude.plugin', 'ok', { label: '插件安装', detail: '已安装 0.4.3' })],
      }),
      fakeHost('dsh', {
        checks: [mkCheck('dsh.host', 'info', { label: 'DeepSeek Harness 宿主', detail: '未检测到 DeepSeek Harness' })],
      }),
      fakeHost('zcode', {
        detected: true,
        canAutoInstall: false,
        checks: [mkCheck('zcode.plugin-missing', 'warn', { label: '插件安装', detail: 'ZCode 仅支持人工安装' })],
      }),
    ],
  });
}

test('setup 不带 --host（hub 在线）：install/update/skip/未检测到/ZCode manual-only 决策正确', async (t) => {
  tempDataDir(t, { hub: { port: 47999, token: 'token-cli-doctor' } });
  const installer = fakeInstaller({
    'antigravity/install': { status: 'done', manualSteps: ['手册：antigravity'] },
    'codex/update': { status: 'done', manualSteps: ['手册：codex'] },
    'zcode/install': {
      status: 'manual-only',
      manualSteps: ['在 ZCode 界面添加本地市场并安装 msgbox-bridge'],
      message: 'ZCode 仅支持在界面内人工安装',
    },
  });
  const connect = spyConnectTest();
  const { outputs, deps } = makeDeps({ doctor: decisionDoctor, installer, connectTest: connect.fn });
  const code = await run(['setup'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'setup auto');
  // 决策：未安装→install；落后→update；一致→skip；未检测到→skip；ZCode→manual-only。
  assert.deepEqual(installer.calls, [
    { host: 'antigravity', action: 'install' },
    { host: 'codex', action: 'update' },
    { host: 'zcode', action: 'install' },
  ]);
  assert.deepEqual(json.hosts.map((h) => [h.host, h.action, h.status]), [
    ['antigravity', 'install', 'done'],
    ['codex', 'update', 'done'],
    ['claude', 'skip', 'skipped'],
    ['dsh', 'skip', 'skipped'],
    ['zcode', 'install', 'manual-only'],
  ]);
  assert.ok(json.hosts[2].message.includes('一致'), json.hosts[2].message);
  assert.ok(json.hosts[3].message.includes('未检测到'), json.hosts[3].message);
  // 已安装的宿主（done 与 skip）验证连通；未检测到与 manual-only 不验证。
  assert.deepEqual(connect.calls.map((c) => c.host), ['antigravity', 'codex', 'claude']);
  assert.ok(json.hosts[0].verification.ok === true);
  assert.ok(json.hosts[2].verification.ok === true);
  assert.equal(json.hosts[3].verification, undefined);
  assert.equal(json.hosts[4].verification, undefined);
  assert.deepEqual(json.manualSteps, ['手册：antigravity', '手册：codex', '在 ZCode 界面添加本地市场并安装 msgbox-bridge']);
  assert.ok(json.summary.includes('人工步骤 3 条'), json.summary);
  assert.ok(json.summary.includes('antigravity=done') && json.summary.includes('zcode=manual-only'), json.summary);
});

test('setup 不带 --host（hub 离线）：不验证连通，仍返回每宿主结果与汇总人工步骤', async (t) => {
  tempDataDir(t); // 无 hub.json → conn 为 null
  const installer = fakeInstaller({
    'antigravity/install': { status: 'done', manualSteps: ['手册：antigravity'] },
  });
  const connect = spyConnectTest();
  const { outputs, deps } = makeDeps({ doctor: decisionDoctor, installer, connectTest: connect.fn });
  const code = await run(['setup'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'setup auto offline');
  assert.deepEqual(installer.calls, [
    { host: 'antigravity', action: 'install' },
    { host: 'codex', action: 'update' },
    { host: 'zcode', action: 'install' },
  ]);
  assert.deepEqual(connect.calls, [], 'hub 离线不应发起连通验证');
  assert.ok(json.hosts.every((h) => h.verification === undefined), JSON.stringify(json.hosts));
  assert.equal(json.hosts[0].status, 'done');
  // 本用例安装器假实现只给 antigravity 配了人工步骤，其余项缺省无人工步骤。
  assert.deepEqual(json.manualSteps, ['手册：antigravity']);
});

test('setup 不带 --host：版本无法比较/高于仓库时跳过但不称「一致」', async (t) => {
  tempDataDir(t);
  const doctor = async () => fakeDoctorResult({
    level: 'warn',
    hosts: [
      fakeHost('claude', {
        detected: true,
        installed: true,
        installedVersion: 'unknown', // 非法版本：与仓库 0.4.3 无法比较
        latestVersion: '0.4.3',
        checks: [mkCheck('claude.plugin', 'warn', { label: '插件安装', detail: '已安装（版本 unknown 无法识别）' })],
      }),
      fakeHost('dsh', {
        detected: true,
        installed: true,
        installedVersion: '0.5.0', // 高于仓库清单
        latestVersion: '0.2.2',
        checks: [mkCheck('dsh.plugin', 'ok', { label: '插件安装', detail: '已安装 0.5.0' })],
      }),
    ],
  });
  const installer = fakeInstaller();
  const { outputs, deps } = makeDeps({ doctor, installer });
  const code = await run(['setup'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'setup version wording');
  assert.deepEqual(installer.calls, [], '两个宿主都不应触发安装');
  assert.equal(json.hosts[0].action, 'skip');
  assert.equal(json.hosts[0].status, 'skipped');
  assert.ok(json.hosts[0].message.includes('无法比较版本'), json.hosts[0].message);
  assert.ok(!json.hosts[0].message.includes('一致'), json.hosts[0].message);
  assert.equal(json.hosts[1].action, 'skip');
  assert.ok(json.hosts[1].message.includes('无需更新'), json.hosts[1].message);
  assert.ok(!json.hosts[1].message.includes('一致'), json.hosts[1].message);
});

test('setup 不带 --host：同版已安装宿主跳过时保留体检人工步骤（值班会话/ZCode 授权指引）', async (t) => {
  tempDataDir(t);
  const doctor = async () => fakeDoctorResult({
    level: 'warn',
    hosts: [
      fakeHost('claude', {
        detected: true,
        installed: true,
        installedVersion: '0.4.3', // 与仓库一致，但只有事件桥在线
        latestVersion: '0.4.3',
        checks: [mkCheck('claude.plugin', 'ok', { label: '插件安装', detail: '已安装 0.4.3' })],
        manualSteps: ['单独开一个 Claude 会话，输入 /msgbox-duty 作为值班会话，保持开着'],
      }),
      fakeHost('zcode', {
        detected: true,
        installed: true,
        installedVersion: '0.4.5',
        latestVersion: '0.4.5',
        canAutoInstall: false,
        checks: [mkCheck('zcode.plugin', 'ok', { label: '插件安装', detail: '已安装 0.4.5' })],
        manualSteps: ['在 ZCode 授权框勾选“完全访问”和“系统通知”后重启 ZCode'],
      }),
    ],
  });
  const installer = fakeInstaller();
  const { outputs, deps } = makeDeps({ doctor, installer });
  const code = await run(['setup'], deps);
  assert.equal(code, 0);
  const json = singleObject(outputs, 'setup skip manualSteps');
  assert.deepEqual(installer.calls, [], '同版宿主不应触发安装');
  assert.deepEqual(json.hosts.map((h) => [h.host, h.action, h.status]), [
    ['claude', 'skip', 'skipped'],
    ['zcode', 'skip', 'skipped'],
  ]);
  assert.deepEqual(json.hosts[0].manualSteps, ['单独开一个 Claude 会话，输入 /msgbox-duty 作为值班会话，保持开着']);
  assert.deepEqual(json.hosts[1].manualSteps, ['在 ZCode 授权框勾选“完全访问”和“系统通知”后重启 ZCode']);
  // 顶层汇总按去重保序汇入。
  assert.deepEqual(json.manualSteps, [
    '单独开一个 Claude 会话，输入 /msgbox-duty 作为值班会话，保持开着',
    '在 ZCode 授权框勾选“完全访问”和“系统通知”后重启 ZCode',
  ]);
  assert.ok(json.summary.includes('人工步骤 2 条'), json.summary);
});

// ---- USAGE / COMMANDS / 错误契约（子进程，不触发探测）----------------------------

test('USAGE 含 doctor/setup 两个新命令与 --fix/--json/--host 用法', async (t) => {
  const dir = tempDataDir(t);
  const r = await runCli(['--help'], dir);
  assert.equal(r.code, 0);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1, `stdout 应为单行 JSON：${JSON.stringify(lines)}`);
  const json = JSON.parse(lines[0]);
  assert.equal(json.ok, true);
  assert.ok(json.usage.includes('doctor [--fix] [--json]'), json.usage);
  assert.ok(json.usage.includes('setup [--host'), json.usage);
  assert.ok(json.usage.includes('antigravity|codex|claude|dsh|zcode'), json.usage);
});

test('doctor/setup 参数错误：单行 JSON 错误体且非零退出（不触发探测）', async (t) => {
  const dir = tempDataDir(t);
  for (const args of [
    ['setup', '--host', 'nope'],
    ['doctor', '--bogus'],
    ['doctor', 'extra'],
    ['setup', 'extra'],
    ['setup', '--host'],
  ]) {
    const r = await runCli(args, dir);
    assert.equal(r.code, 1, `args=${JSON.stringify(args)} stdout=${r.stdout} stderr=${r.stderr}`);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1, `stdout 应为单行 JSON：${JSON.stringify(lines)}`);
    const json = JSON.parse(lines[0]);
    assert.equal(json.ok, false, JSON.stringify(args));
    assert.equal(json.error.code, 'invalid-input', JSON.stringify(args));
    assert.equal(typeof json.error.message, 'string');
    assert.equal(r.stderr.trim(), '', 'stderr 不应混入说明文字');
  }
});
