// host-control.test.js — 白名单宿主生命周期控制（重启宿主、dsh 退出安装重启、重启伴随桥、升级 CLI、打开目录）
// 以及 Hub 端点 POST /api/connect/host-action 的鉴权、白名单与脱敏测试。
// 全部使用假进程与假系统原语，绝不触碰本机真实宿主进程。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HOST_CONTROL_ACTIONS,
  HOST_CONTROL_HOSTS,
  isSupportedHostAction,
  createHostController,
} from '../src/host-control.js';
import { startHub } from './helpers/hub.js';

function makeSys(overrides = {}) {
  const calls = [];
  let procs = overrides.initialProcs ? [...overrides.initialProcs] : [];
  const sys = {
    async listDetailedProcesses() {
      calls.push(['list']);
      return procs;
    },
    async findAppxLaunch(pkg, appId) {
      calls.push(['appx', pkg, appId]);
      return overrides.appx?.[pkg] ?? null;
    },
    async stopPids(pids, opts) {
      calls.push(['stop', pids, opts]);
      if (overrides.keepOnGraceful && !opts?.force) return true;
      if (overrides.neverStop) return false;
      procs = procs.filter((p) => !pids.includes(p.pid));
      return true;
    },
    launchExe(exePath) {
      calls.push(['launchExe', exePath]);
      return overrides.launchFail ? false : true;
    },
    launchAppx(aumid) {
      calls.push(['launchAppx', aumid]);
      return overrides.launchFail ? false : true;
    },
    openDirectory(dir) {
      calls.push(['openDir', dir]);
      return overrides.openFail ? false : true;
    },
    async execCommand(file, args) {
      calls.push(['exec', file, args]);
      return overrides.execFail ? { ok: false, stdout: '' } : { ok: true, stdout: '' };
    },
  };
  return { sys, calls };
}

const FAST = { graceWaitMs: 20, forceWaitMs: 20, pollMs: 5 };
const noSleep = async () => {};

test('白名单契约：未知宿主、非法动作、额外命令字符串全部拒绝且零执行', async () => {
  assert.deepEqual(HOST_CONTROL_HOSTS, ['antigravity', 'codex', 'claude', 'dsh', 'zcode']);
  assert.equal(isSupportedHostAction('dsh', 'install-and-restart'), true);
  assert.equal(isSupportedHostAction('zcode', 'open-dir'), true);
  assert.equal(isSupportedHostAction('codex', 'restart-companion'), true);
  assert.equal(isSupportedHostAction('codex', 'upgrade-cli'), true);
  assert.equal(isSupportedHostAction('zcode', 'install-and-restart'), false);
  assert.equal(isSupportedHostAction('dsh', 'restart && calc'), false);

  const { sys, calls } = makeSys();
  const ctrl = createHostController({ platform: 'win32', sys, timings: FAST, sleep: noSleep });
  const r1 = await ctrl.run('nope', 'restart');
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 'blocked');
  const r2 = await ctrl.run('dsh', 'restart', 'extra');
  assert.equal(r2.ok, false);
  assert.equal(calls.length, 0);
});

test('restart（常规桌面 exe）：定位进程路径 → 托盘滞留时强退 → 重新拉起', async () => {
  const { sys, calls } = makeSys({
    initialProcs: [
      { name: 'DeepSeek Harness.exe', pid: 101, path: 'D:\\apps\\dsh\\DeepSeek Harness.exe' },
      { name: 'ZCode.exe', pid: 202, path: 'D:\\apps\\zcode\\ZCode.exe' },
    ],
    keepOnGraceful: true,
  });
  const ctrl = createHostController({ platform: 'win32', sys, timings: FAST, sleep: noSleep });
  const r = await ctrl.run('dsh', 'restart');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.ok(calls.some((c) => c[0] === 'stop' && c[2]?.force === false));
  assert.ok(calls.some((c) => c[0] === 'stop' && c[2]?.force === true));
  assert.deepEqual(calls.find((c) => c[0] === 'launchExe'), ['launchExe', 'D:\\apps\\dsh\\DeepSeek Harness.exe']);
  // 不误杀其他宿主进程
  assert.ok(calls.filter((c) => c[0] === 'stop').every((c) => !c[1].includes(202)));
});

test('restart：找不到启动路径时绝不杀进程，返回 not-found', async () => {
  const { sys, calls } = makeSys({
    initialProcs: [{ name: 'ZCode.exe', pid: 303, path: null }],
  });
  const ctrl = createHostController({
    platform: 'win32',
    sys,
    probes: { exists: () => false, findCommand: () => null },
    timings: FAST,
    sleep: noSleep,
  });
  const r = await ctrl.run('zcode', 'restart');
  assert.equal(r.ok, false);
  assert.equal(r.status, 'not-found');
  assert.equal(calls.filter((c) => c[0] === 'stop').length, 0);
});

test('restart（MSIX 宿主）：Claude 不误杀 CLI；Codex 精准匹配 OpenAI.Codex 并同步重启伴随桥', async () => {
  let compRestarted = 0;
  const { sys, calls } = makeSys({
    initialProcs: [
      { name: 'claude.exe', pid: 401, path: 'C:\\Users\\u\\.local\\bin\\claude.exe' },
      { name: 'claude.exe', pid: 402, path: 'C:\\Program Files\\WindowsApps\\Claude_1.0\\app\\claude.exe' },
      { name: 'ChatGPT.exe', pid: 501, path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\ChatGPT.exe' },
    ],
    appx: { Claude: 'Claude_abc!Claude', 'OpenAI.Codex': 'OpenAI.Codex_xyz!App' },
  });
  const ctrl = createHostController({
    platform: 'win32',
    sys,
    timings: FAST,
    sleep: noSleep,
    restartCompanion: () => { compRestarted += 1; return { ok: true }; },
  });

  const rc = await ctrl.run('claude', 'restart');
  assert.equal(rc.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === 'stop')[1], [402], '只关闭桌面端，绝不杀 .local/bin 的 CLI');
  assert.deepEqual(calls.find((c) => c[0] === 'launchAppx'), ['launchAppx', 'Claude_abc!Claude']);

  const rx = await ctrl.run('codex', 'restart');
  assert.equal(rx.ok, true);
  assert.equal(compRestarted, 1);
  assert.ok(calls.some((c) => c[0] === 'launchAppx' && c[1] === 'OpenAI.Codex_xyz!App'));
});

test('dsh install-and-restart：自动退出 → 调安装器 → 无论成败都重新拉起桌面端', async () => {
  const { sys, calls } = makeSys({
    initialProcs: [{ name: 'DeepSeek Harness.exe', pid: 601, path: 'D:\\dsh\\DeepSeek Harness.exe' }],
  });
  const instCalls = [];
  const installer = {
    async run(host, action) {
      instCalls.push([host, action]);
      return { ok: true, status: 'done', steps: [{ step: 'dsh-plugin-add', ok: true, detail: 'ok' }], manualSteps: [] };
    },
  };
  const ctrl = createHostController({ platform: 'win32', sys, installer, timings: FAST, sleep: noSleep });
  const r = await ctrl.run('dsh', 'install-and-restart');
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.deepEqual(instCalls, [['dsh', 'install']]);
  assert.ok(calls.some((c) => c[0] === 'stop'));
  assert.ok(calls.some((c) => c[0] === 'launchExe' && c[1] === 'D:\\dsh\\DeepSeek Harness.exe'));

  // 安装失败也把桌面端拉回来，不把用户软件关了不管
  const { sys: sys2, calls: calls2 } = makeSys({
    initialProcs: [{ name: 'DeepSeek Harness.exe', pid: 602, path: 'D:\\dsh\\DeepSeek Harness.exe' }],
  });
  const ctrl2 = createHostController({
    platform: 'win32',
    sys: sys2,
    installer: { async run() { return { ok: false, status: 'failed', errorCode: 'install-failed', steps: [], manualSteps: [] }; } },
    timings: FAST,
    sleep: noSleep,
  });
  const r2 = await ctrl2.run('dsh', 'install-and-restart');
  assert.equal(r2.ok, false);
  assert.ok(calls2.some((c) => c[0] === 'launchExe'), '安装失败也要重新拉起桌面端');
});

test('Codex restart-companion / upgrade-cli 与 ZCode open-dir，以及非 Windows 平台受控返回 unsupported', async () => {
  let called = 0;
  const { sys, calls } = makeSys();
  const ctrl = createHostController({
    platform: 'win32',
    repoRoot: 'D:\\repo',
    sys,
    probes: { findCommand: (n) => (n === 'npm' ? 'C:\\npm.cmd' : null), exists: () => true },
    restartCompanion: () => { called += 1; return { ok: true }; },
    timings: FAST,
    sleep: noSleep,
  });
  const rc = await ctrl.run('codex', 'restart-companion');
  assert.equal(rc.ok, true);
  assert.equal(called, 1);

  const ru = await ctrl.run('codex', 'upgrade-cli');
  assert.equal(ru.ok, true);
  assert.deepEqual(calls.find((c) => c[0] === 'exec'), ['exec', 'C:\\npm.cmd', ['install', '-g', '@openai/codex@latest']]);

  const ro = await ctrl.run('zcode', 'open-dir');
  assert.equal(ro.ok, true);
  assert.equal(calls.find((c) => c[0] === 'openDir')[1], 'D:\\repo\\zcode-bridge');

  const linuxCtrl = createHostController({ platform: 'linux', sys, timings: FAST, sleep: noSleep });
  const rl = await linuxCtrl.run('dsh', 'restart');
  assert.equal(rl.status, 'unsupported');
});

test('Hub 端点 POST /api/connect/host-action：鉴权、白名单分发与异常脱敏', async () => {
  const seen = [];
  const SENTINEL = 'HOST-ACTION-SECRET-7711';
  const hostControl = {
    async run(host, action) {
      seen.push([host, action]);
      if (host === 'zcode') throw new Error(`boom ${SENTINEL}`);
      return { ok: true, host, action, status: 'done', steps: [], manualSteps: [], errorCode: null, message: 'ok' };
    },
  };
  const logs = [];
  const ctx = await startHub({ config: { hostControl, logger: (e) => logs.push(e) } });
  try {
    const unauth = await ctx.post('/api/connect/host-action', { host: 'dsh', action: 'restart' }, { token: null });
    assert.equal(unauth.status, 401);
    const bad = await ctx.post('/api/connect/host-action', { host: 'dsh', action: 'rm -rf' });
    assert.equal(bad.status, 400);
    const ok = await ctx.post('/api/connect/host-action', { host: 'dsh', action: 'install-and-restart' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, 'done');
    const err = await ctx.post('/api/connect/host-action', { host: 'zcode', action: 'restart' });
    assert.equal(err.status, 500);
    assert.equal(JSON.stringify(err.body).includes(SENTINEL), false);
    assert.equal(JSON.stringify(logs).includes(SENTINEL), false);
    assert.deepEqual(seen, [['dsh', 'install-and-restart'], ['zcode', 'restart']]);
  } finally {
    await ctx.stop();
  }
});
