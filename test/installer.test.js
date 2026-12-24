// installer.test.js — 白名单安装/修复执行器：八条验收、并发锁与脱敏。
// 全部用临时 home/dataDir + 假 repo + 注入的假命令/假进程，
// 不调用真实 claude/codex/dsh/powershell，不碰真实 %USERPROFILE%\.msgbox 或宿主配置。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  INSTALL_ACTIONS,
  INSTALL_HOSTS,
  createInstaller,
  isSupportedAction,
} from '../src/installer.js';

const FIXED_NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
const CLAUDE_PERMISSION = 'mcp__ccd_session_mgmt__get_session';
const RESULT_KEYS = ['action', 'errorCode', 'host', 'manualSteps', 'message', 'ok', 'status', 'steps'];
const STEP_KEYS = ['detail', 'ok', 'step'];

function writeFile(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeSettings(home, content) {
  writeFile(home, path.join('.claude', 'settings.json'), content);
}

function settingsFile(home) {
  return path.join(home, '.claude', 'settings.json');
}

function backupNames(home) {
  const dir = path.join(home, '.claude');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith('settings.json.bak-'));
}

/**
 * 隔离环境：临时 home/dataDir/假 repo；命令、进程、命令查找全部替换为假实现。
 * 返回 calls 记录每次调用的 kind（probe=只读版本探测，exec=安装命令）/file/args，
 * 便于断言“零执行”和“安装命令走了异步执行器”。
 * options.repoDirName 可让假仓库路径带空格（shell 引用测试用）；
 * options.useDefaultExecCommand 时不注入假执行器，走真实异步 execFile。
 */
function makeEnv(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-installer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const repoRoot = path.join(root, options.repoDirName ?? 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  writeFile(repoRoot, 'bin/msgbox.mjs', '');
  writeFile(repoRoot, 'tools/add-to-path.ps1', '');
  writeFile(repoRoot, 'antigravity-bridge/plugin.json',
    JSON.stringify({ name: 'msgbox-bridge', version: '0.1.0' }, null, 2));
  writeFile(repoRoot, 'antigravity-bridge/sidecars/bridge/sidecar.json', '{"name":"bridge"}');
  writeFile(repoRoot, 'antigravity-bridge/skills/msgbox/SKILL.md', 'skill');
  writeFile(repoRoot, 'codex-bridge/install.mjs', '// fake install script\n');
  writeFile(repoRoot, 'claude-bridge/.claude-plugin/marketplace.json', '{"name":"msgbox-claude"}');
  writeFile(repoRoot, 'dsh-bridge/package.json', '{"name":"dsh-msgbox","version":"0.2.1"}');
  writeFile(repoRoot, 'zcode-bridge/marketplace.json', '{"name":"msgbox-local"}');

  const calls = [];
  const runCommand = async (file, args, opts) => {
    calls.push({ kind: 'probe', file, args: Array.isArray(args) ? [...args] : args });
    if (typeof options.runCommand === 'function') return options.runCommand(file, args, opts);
    return { ok: true, code: 0, stdout: '', stderr: '' };
  };
  const execCommand = async (file, args, opts) => {
    calls.push({ kind: 'exec', file, args: Array.isArray(args) ? [...args] : args });
    if (typeof options.execCommand === 'function') return options.execCommand(file, args, opts);
    return { ok: true, stdout: '' };
  };
  const findCommand = (name) => (typeof options.findCommand === 'function'
    ? options.findCommand(name)
    : null);
  const listProcesses = () => (typeof options.listProcesses === 'function'
    ? options.listProcesses()
    : []);

  const env = {
    USERPROFILE: home,
    HOME: home,
    PATH: '',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ...(options.env ?? {}),
  };
  const installerOptions = {
    repoRoot,
    dataDir,
    home,
    env,
    platform: 'win32',
    now: () => FIXED_NOW,
    probes: { runCommand, findCommand, listProcesses },
  };
  if (!options.useDefaultExecCommand) installerOptions.execCommand = execCommand;
  const installer = createInstaller(installerOptions);
  return { root, home, dataDir, repoRoot, env, installer, calls };
}

function execCalls(env) {
  return env.calls.filter((call) => call.kind === 'exec');
}

function probeCalls(env) {
  return env.calls.filter((call) => call.kind === 'probe');
}

// ---- 导出契约 ---------------------------------------------------------------

test('导出契约：动作白名单固定，结果与步骤形状稳定', async (t) => {
  assert.deepEqual(INSTALL_HOSTS, ['common', 'antigravity', 'codex', 'claude', 'dsh', 'zcode']);
  assert.deepEqual([...INSTALL_ACTIONS.common], ['fix']);
  for (const host of ['antigravity', 'codex', 'claude', 'dsh', 'zcode']) {
    assert.deepEqual([...INSTALL_ACTIONS[host]], ['install', 'update', 'fix'], host);
  }
  assert.equal(Object.isFrozen(INSTALL_ACTIONS), true);
  assert.equal(isSupportedAction('common', 'fix'), true);
  assert.equal(isSupportedAction('common', 'install'), false);
  assert.equal(isSupportedAction('zcode', 'update'), true);
  assert.equal(isSupportedAction('nope', 'fix'), false);
  assert.equal(isSupportedAction('codex', 'install --evil'), false);
  assert.equal(isSupportedAction(null, 'fix'), false);

  const env = makeEnv(t);
  const result = await env.installer.run('zcode', 'install');
  assert.deepEqual(Object.keys(result).sort(), RESULT_KEYS);
  assert.equal(typeof result.message, 'string');
  assert.equal(result.errorCode, null);
  assert.ok(Array.isArray(result.steps));
  assert.ok(Array.isArray(result.manualSteps));
  for (const step of result.steps) {
    assert.deepEqual(Object.keys(step).sort(), STEP_KEYS);
    assert.equal(typeof step.step, 'string');
    assert.equal(typeof step.ok, 'boolean');
    assert.equal(typeof step.detail, 'string');
  }
  for (const manual of result.manualSteps) assert.equal(typeof manual, 'string');
});

// ---- common -----------------------------------------------------------------

test('common/fix：写入指向当前仓库的 cli.txt，PATH 缺失只进 manualSteps', async (t) => {
  const env = makeEnv(t, { findCommand: () => null });
  const result = await env.installer.run('common', 'fix');

  assert.equal(result.ok, true);
  assert.equal(result.host, 'common');
  assert.equal(result.action, 'fix');
  assert.equal(result.status, 'done');
  assert.equal(result.errorCode, null);
  assert.equal(env.calls.length, 0);

  const cliFile = path.join(env.dataDir, 'cli.txt');
  assert.equal(fs.readFileSync(cliFile, 'utf8'), `node "${path.join(env.repoRoot, 'bin', 'msgbox.mjs')}"\n`);
  assert.ok(result.steps.some((s) => s.step === 'write-cli' && s.ok === true));

  const manual = result.manualSteps.join('\n');
  assert.ok(manual.includes('powershell -ExecutionPolicy Bypass -File'));
  assert.ok(manual.includes(path.join(env.repoRoot, 'tools', 'add-to-path.ps1')));
  assert.ok(manual.includes('新开'));
  assert.ok(manual.includes('用户级 PATH'));
  assert.ok(manual.includes('不改机器级'));
  assert.equal(manual.includes('不会修改'), false);
  assert.equal(fs.existsSync(path.join(env.dataDir, 'path-backup.txt')), false);
});

test('common/fix：PATH 已有 msgbox 时不再给手动命令', async (t) => {
  const env = makeEnv(t, {
    findCommand: (name) => (name === 'msgbox' ? 'C:\\tools\\msgbox.cmd' : null),
  });
  const result = await env.installer.run('common', 'fix');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.equal(result.manualSteps.length, 0);
  assert.ok(result.steps.some((s) => s.step === 'path-check' && s.ok === true));
});

// ---- Antigravity ------------------------------------------------------------

test('antigravity/update：旧版同名文件被仓库版覆盖，保留 sidecar 人工步骤', async (t) => {
  const env = makeEnv(t);
  const target = path.join(env.home, '.gemini', 'config', 'plugins', 'msgbox-bridge');
  writeFile(target, 'plugin.json', JSON.stringify({ name: 'msgbox-bridge', version: '0.0.1' }));
  writeFile(target, 'stale.txt', 'old');

  const result = await env.installer.run('antigravity', 'update');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.equal(result.errorCode, null);
  assert.equal(env.calls.length, 0);

  assert.equal(readJson(path.join(target, 'plugin.json')).version, '0.1.0');
  assert.equal(fs.readFileSync(path.join(target, 'sidecars', 'bridge', 'sidecar.json'), 'utf8'),
    '{"name":"bridge"}');
  assert.equal(fs.readFileSync(path.join(target, 'skills', 'msgbox', 'SKILL.md'), 'utf8'), 'skill');

  const manual = result.manualSteps.join(' ');
  assert.ok(manual.includes('Running'));
  assert.ok(manual.includes('Restart'));
});

test('antigravity/install：目标不存在时创建目录并复制', async (t) => {
  const env = makeEnv(t);
  const target = path.join(env.home, '.gemini', 'config', 'plugins', 'msgbox-bridge');
  assert.equal(fs.existsSync(target), false);

  const result = await env.installer.run('antigravity', 'install');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.equal(readJson(path.join(target, 'plugin.json')).version, '0.1.0');
  assert.ok(result.steps.some((s) => s.step === 'copy-plugin' && s.ok === true));
});

// ---- Codex ------------------------------------------------------------------

test('codex：缺 CLI、版本过低或无法解析都返回 codex-version，零安装调用', async (t) => {
  {
    const env = makeEnv(t, { findCommand: () => null });
    const result = await env.installer.run('codex', 'install');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'codex-version');
    assert.equal(env.calls.length, 0);
    assert.ok(result.manualSteps.join(' ').includes('npm install -g @openai/codex@latest'));
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version'
        ? { ok: true, stdout: 'codex-cli 0.171.9\n' }
        : { ok: true }),
    });
    const result = await env.installer.run('codex', 'update');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'codex-version');
    assert.equal(env.calls.length, 1);
    assert.ok(env.calls.every((call) => call.args[0] === '--version'));
    assert.ok(result.steps.some((s) => s.step === 'codex-version' && s.ok === false));
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
      runCommand: () => ({ ok: true, stdout: 'no version here' }),
    });
    const result = await env.installer.run('codex', 'fix');
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'codex-version');
    assert.equal(env.calls.length, 1);
  }
});

test('codex：版本满足时用当前 node 执行仓库 codex-bridge/install.mjs', async (t) => {
  const env = makeEnv(t, {
    findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
    runCommand: (file, args) => (args[0] === '--version'
      ? { ok: true, stdout: 'codex-cli 0.172.0\n' }
      : { ok: true, stdout: '' }),
  });
  const result = await env.installer.run('codex', 'update');

  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.equal(result.errorCode, null);
  const installCall = execCalls(env).find((call) => call.args.some((arg) => String(arg).endsWith('install.mjs')));
  assert.ok(installCall, '缺少 install.mjs 调用');
  assert.equal(installCall.file, process.execPath);
  assert.deepEqual(installCall.args, [path.join(env.repoRoot, 'codex-bridge', 'install.mjs')]);
  assert.equal(probeCalls(env).length, 1, '版本探测应仍走只读 probe');
  assert.ok(result.steps.some((s) => s.step === 'install-mcp' && s.ok === true));

  const manual = result.manualSteps.join(' ');
  assert.ok(manual.includes('彻底退出 Codex 桌面端'));
  assert.ok(manual.includes('重启 Hub'));
});

test('codex：MSGBOX_CODEX_BIN 优先于 PATH 里的 codex', async (t) => {
  const env = makeEnv(t, {
    env: { MSGBOX_CODEX_BIN: '"C:\\custom\\codex.ps1"' },
    findCommand: (name) => (name === 'codex' ? 'C:\\path\\codex.cmd' : null),
    runCommand: (file, args) => (args[0] === '--version'
      ? { ok: true, stdout: 'codex-cli 0.172.0' }
      : { ok: true }),
  });
  const result = await env.installer.run('codex', 'install');
  assert.equal(result.ok, true);
  assert.equal(env.calls[0].file, 'C:\\custom\\codex.ps1');
});

test('codex：安装脚本失败或抛异常只回受控原因，不泄露输出与哨兵', async (t) => {
  const SENTINEL = 'SECRET_SENTINEL_9f3c';
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version'
        ? { ok: true, stdout: 'codex-cli 0.172.0' }
        : { ok: false }),
      execCommand: () => ({ ok: false, stdout: `token=${SENTINEL}` }),
    });
    const result = await env.installer.run('codex', 'install');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'install-failed');
    assert.equal(JSON.stringify(result).includes(SENTINEL), false);
    assert.ok(result.steps.some((s) => s.step === 'install-mcp' && s.ok === false));
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version'
        ? { ok: true, stdout: 'codex-cli 0.172.0' }
        : { ok: false }),
      execCommand: () => { throw new Error(`boom ${SENTINEL}`); },
    });
    const result = await env.installer.run('codex', 'install');
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'install-failed');
    assert.equal(JSON.stringify(result).includes(SENTINEL), false);
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
      runCommand: () => { throw new Error(`version ${SENTINEL}`); },
    });
    const result = await env.installer.run('codex', 'install');
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'codex-version');
    assert.equal(JSON.stringify(result).includes(SENTINEL), false);
    assert.equal(execCalls(env).length, 0);
  }
});

// ---- Claude -----------------------------------------------------------------

test('claude/install：市场添加与用户范围安装顺序正确，settings 新建', async (t) => {
  const env = makeEnv(t, {
    findCommand: (name) => (name === 'claude' ? 'C:\\fake\\claude.exe' : null),
  });
  const result = await env.installer.run('claude', 'install');

  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.ok(result.message.includes('插件'));
  assert.deepEqual(execCalls(env).map((call) => call.args), [
    ['plugin', 'marketplace', 'add', path.join(env.repoRoot, 'claude-bridge')],
    ['plugin', 'install', 'msgbox-claude-bridge@msgbox-claude', '--scope', 'user'],
  ]);
  const parsed = readJson(settingsFile(env.home));
  assert.deepEqual(parsed.permissions.allow, [CLAUDE_PERMISSION]);
  assert.deepEqual(backupNames(env.home), []);

  const manual = result.manualSteps.join(' ');
  assert.ok(manual.includes('/reload-plugins'));
  assert.ok(manual.includes('/msgbox-duty'));
  assert.equal(result.steps.filter((s) => s.ok === false).length, 0);
});

test('claude/update：先刷新市场再更新插件；fix 只合并设置且零命令', async (t) => {
  const env = makeEnv(t, {
    findCommand: (name) => (name === 'claude' ? 'C:\\fake\\claude.exe' : null),
  });
  const updated = await env.installer.run('claude', 'update');
  assert.equal(updated.ok, true);
  assert.equal(updated.status, 'done');
  assert.deepEqual(execCalls(env).map((call) => call.args), [
    ['plugin', 'marketplace', 'update', 'msgbox-claude'],
    ['plugin', 'update', 'msgbox-claude-bridge@msgbox-claude', '--scope', 'user'],
  ]);
  assert.deepEqual(readJson(settingsFile(env.home)).permissions.allow, [CLAUDE_PERMISSION]);

  const before = env.calls.length;
  const fixed = await env.installer.run('claude', 'fix');
  assert.equal(fixed.ok, true);
  assert.equal(fixed.status, 'done');
  assert.equal(env.calls.length, before, 'fix 不应调用任何外部命令');
  assert.equal(fixed.steps.length, 1);
  assert.equal(fixed.steps[0].step, 'claude-settings');
  assert.ok(fixed.steps[0].detail.includes('已包含'));

  const missingCli = makeEnv(t, { findCommand: () => null });
  const failed = await missingCli.installer.run('claude', 'install');
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'install-failed');
  assert.equal(missingCli.calls.length, 0);
});

test('claude/fix：无插件时只报告只读权限完成，不追加插件安装', async (t) => {
  const env = makeEnv(t, { findCommand: () => null });
  const result = await env.installer.run('claude', 'fix');

  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.equal(result.errorCode, null);
  assert.ok(result.message.includes('只读权限'));
  assert.equal(result.message.includes('插件'), false);
  assert.deepEqual(result.steps.map((s) => s.step), ['claude-settings']);
  assert.deepEqual(result.manualSteps, []);
  assert.equal(env.calls.length, 0, 'fix 不应触发插件安装');
  assert.deepEqual(readJson(settingsFile(env.home)).permissions.allow, [CLAUDE_PERMISSION]);
});

test('claude/fix：内联数组 + 中文 + CRLF 无损合并，先备份再写', async (t) => {
  const env = makeEnv(t);
  const original = '{\r\n'
    + '  "主题": "深色",\r\n'
    + '  "permissions": {\r\n'
    + '    "allow": ["Bash(git status)", "mcp__other__tool"],\r\n'
    + '    "deny": []\r\n'
    + '  },\r\n'
    + '  "env": { "A": "中" }\r\n'
    + '}\r\n';
  writeSettings(env.home, original);

  const result = await env.installer.run('claude', 'fix');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.equal(result.errorCode, null);
  assert.equal(env.calls.length, 0);

  const text = fs.readFileSync(settingsFile(env.home), 'utf8');
  assert.ok(text.includes('\r\n'));
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, '不应出现裸 LF');
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed.permissions.allow, [
    'Bash(git status)',
    'mcp__other__tool',
    CLAUDE_PERMISSION,
  ]);
  assert.equal(parsed['主题'], '深色');
  assert.deepEqual(parsed.permissions.deny, []);
  assert.deepEqual(parsed.env, { A: '中' });
  assert.ok(text.includes(
    '"allow": ["Bash(git status)", "mcp__other__tool", "mcp__ccd_session_mgmt__get_session"],\r\n',
  ), '内联数组与其他行应保持原样');
  assert.ok(text.startsWith('{\r\n  "主题": "深色",\r\n'));
  assert.ok(text.includes('\r\n  "env": { "A": "中" }\r\n}\r\n'));

  const backups = backupNames(env.home);
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(env.home, '.claude', backups[0]), 'utf8'), original);
  assert.ok(result.steps.some((s) => s.step === 'claude-settings' && s.ok === true
    && s.detail.includes('备份')));

  const second = await env.installer.run('claude', 'fix');
  assert.equal(second.ok, true);
  assert.equal(fs.readFileSync(settingsFile(env.home), 'utf8'), text, '重复修复不应改动文件');
  assert.equal(backupNames(env.home).length, 1, '无改动时不应再备份');
  assert.equal(
    JSON.parse(fs.readFileSync(settingsFile(env.home), 'utf8')).permissions.allow
      .filter((item) => item === CLAUDE_PERMISSION).length,
    1,
    '目标权限不应重复',
  );
});

test('claude/fix：多行 4 空格缩进保留，allow/permissions 缺失可补', async (t) => {
  {
    const env = makeEnv(t);
    const original = '{\n'
      + '    "permissions": {\n'
      + '        "allow": [\n'
      + '            "a"\n'
      + '        ]\n'
      + '    },\n'
      + '    "x": 1\n'
      + '}\n';
    writeSettings(env.home, original);
    const result = await env.installer.run('claude', 'fix');
    assert.equal(result.ok, true);
    const text = fs.readFileSync(settingsFile(env.home), 'utf8');
    assert.ok(text.includes('\n            "a",\n            "mcp__ccd_session_mgmt__get_session"\n'));
    const parsed = JSON.parse(text);
    assert.deepEqual(parsed.permissions.allow, ['a', CLAUDE_PERMISSION]);
    assert.equal(parsed.x, 1);
  }
  {
    const env = makeEnv(t);
    const original = '{\n  "permissions": {\n    "deny": []\n  }\n}\n';
    writeSettings(env.home, original);
    const result = await env.installer.run('claude', 'fix');
    assert.equal(result.ok, true);
    const text = fs.readFileSync(settingsFile(env.home), 'utf8');
    const parsed = JSON.parse(text);
    assert.deepEqual(parsed.permissions.deny, []);
    assert.deepEqual(parsed.permissions.allow, [CLAUDE_PERMISSION]);
    assert.ok(text.includes('\n    "allow": [\n      "mcp__ccd_session_mgmt__get_session"\n    ]\n'));
  }
  {
    const env = makeEnv(t);
    const original = '{\n  "model": "opus"\n}\n';
    writeSettings(env.home, original);
    const result = await env.installer.run('claude', 'fix');
    assert.equal(result.ok, true);
    const text = fs.readFileSync(settingsFile(env.home), 'utf8');
    const parsed = JSON.parse(text);
    assert.equal(parsed.model, 'opus');
    assert.deepEqual(parsed.permissions.allow, [CLAUDE_PERMISSION]);
    assert.ok(text.includes('\n  "permissions": {\n    "allow": [\n      "mcp__ccd_session_mgmt__get_session"\n    ]\n  }\n'));
  }
  {
    const env = makeEnv(t);
    const original = '{\n  "permissions": {\n    "allow": []\n  }\n}\n';
    writeSettings(env.home, original);
    const result = await env.installer.run('claude', 'fix');
    assert.equal(result.ok, true);
    const text = fs.readFileSync(settingsFile(env.home), 'utf8');
    assert.ok(text.includes('"allow": ["mcp__ccd_session_mgmt__get_session"]'));
    assert.deepEqual(readJson(settingsFile(env.home)).permissions.allow, [CLAUDE_PERMISSION]);
  }
  {
    const env = makeEnv(t);
    const original = '{\n  "permissions": null,\n  "x": 1\n}\n';
    writeSettings(env.home, original);
    const result = await env.installer.run('claude', 'fix');
    assert.equal(result.ok, true);
    const parsed = readJson(settingsFile(env.home));
    assert.deepEqual(parsed.permissions.allow, [CLAUDE_PERMISSION]);
    assert.equal(parsed.x, 1);
  }
  {
    const env = makeEnv(t);
    const original = '{\n  "permissions": {\n    "allow": null\n  }\n}\n';
    writeSettings(env.home, original);
    const result = await env.installer.run('claude', 'fix');
    assert.equal(result.ok, true);
    assert.deepEqual(readJson(settingsFile(env.home)).permissions.allow, [CLAUDE_PERMISSION]);
  }
});

test('claude/fix：原文件不是有效 JSON 时返回 settings-invalid 且不改文件', async (t) => {
  const env = makeEnv(t);
  const broken = '{ "permissions": [ }\r\n';
  writeSettings(env.home, broken);

  const result = await env.installer.run('claude', 'fix');
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'settings-invalid');
  assert.equal(fs.readFileSync(settingsFile(env.home), 'utf8'), broken);
  assert.deepEqual(backupNames(env.home), []);
  assert.equal(env.calls.length, 0);

  const badShape = makeEnv(t);
  const shapeText = '{"permissions":{"allow":"not-an-array"}}';
  writeSettings(badShape.home, shapeText);
  const shapeResult = await badShape.installer.run('claude', 'fix');
  assert.equal(shapeResult.status, 'failed');
  assert.equal(shapeResult.errorCode, 'settings-invalid');
  assert.equal(fs.readFileSync(settingsFile(badShape.home), 'utf8'), shapeText);
});

// ---- dsh --------------------------------------------------------------------

test('dsh：版本不符零注册，运行中返回 dsh-running，退出后注册', async (t) => {
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'dsh' ? 'C:\\fake\\dsh.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version'
        ? { ok: true, stdout: '0.2.1\n' }
        : { ok: true }),
    });
    const result = await env.installer.run('dsh', 'install');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'dsh-version');
    assert.equal(env.calls.length, 1);
    assert.ok(env.calls.every((call) => call.kind === 'probe' && call.args[0] === '--version'));
    assert.equal(execCalls(env).length, 0);
  }
  {
    const env = makeEnv(t, { findCommand: () => null });
    const result = await env.installer.run('dsh', 'fix');
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'dsh-version');
    assert.equal(env.calls.length, 0);
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'dsh' ? 'C:\\fake\\dsh.cmd' : null),
      runCommand: () => ({ ok: true, stdout: '0.3.0\n' }),
    });
    const result = await env.installer.run('dsh', 'install');
    assert.equal(result.status, 'blocked');
    assert.equal(result.errorCode, 'dsh-version');
    assert.equal(env.calls.length, 1);
    assert.ok(env.calls.every((call) => call.kind === 'probe' && call.args[0] === '--version'));
    assert.equal(execCalls(env).length, 0);
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'dsh' ? 'C:\\fake\\dsh.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version'
        ? { ok: true, stdout: '0.2.3-alpha.2\n' }
        : { ok: true }),
      listProcesses: () => [{ name: 'DeepSeek Harness.exe', pid: 49588 }],
    });
    const result = await env.installer.run('dsh', 'update');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'dsh-running');
    assert.equal(result.errorCode, 'dsh-running');
    assert.ok(result.manualSteps.join(' ').includes('托盘'));
    assert.ok(env.calls.every((call) => call.kind === 'probe' && call.args[0] === '--version'));
    assert.equal(execCalls(env).length, 0);
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'dsh' ? 'C:\\fake\\dsh.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version'
        ? { ok: true, stdout: '0.2.3-alpha.2\n' }
        : { ok: true }),
      listProcesses: () => [],
    });
    const result = await env.installer.run('dsh', 'install');
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(result.errorCode, null);
    const addCall = execCalls(env).find((call) => call.args[0] === 'plugin');
    assert.ok(addCall, '缺少 dsh plugin add 调用');
    assert.deepEqual(addCall.args, ['plugin', '--profile', 'desktop', 'add', path.join(env.repoRoot, 'dsh-bridge')]);
    assert.ok(result.manualSteps.join(' ').includes('重新打开 DeepSeek Harness'));
  }
  {
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'dsh' ? 'C:\\fake\\dsh.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version' ? { ok: true, stdout: '0.2.2' } : { ok: false }),
      execCommand: () => ({ ok: false }),
      listProcesses: () => [],
    });
    const result = await env.installer.run('dsh', 'install');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, 'install-failed');
  }
  {
    // 旧目录链接清理：profile package.json 指向旧目录时先 remove 再 add
    const env = makeEnv(t, {
      findCommand: (name) => (name === 'dsh' ? 'C:\\fake\\dsh.cmd' : null),
      runCommand: (file, args) => (args[0] === '--version' ? { ok: true, stdout: '0.2.3' } : { ok: true }),
      listProcesses: () => [],
    });
    writeFile(
      env.home,
      path.join('.dsh', 'profiles', 'desktop', 'package.json'),
      JSON.stringify({ dependencies: { 'dsh-msgbox': 'link:D:/legacy/old-dsh-bridge' } }),
    );
    const result = await env.installer.run('dsh', 'update');
    assert.equal(result.ok, true);
    const pluginExecs = execCalls(env).filter((c) => c.args[0] === 'plugin');
    assert.equal(pluginExecs.length, 2);
    assert.deepEqual(pluginExecs[0].args, ['plugin', '--profile', 'desktop', 'remove', 'dsh-msgbox']);
    assert.deepEqual(pluginExecs[1].args, ['plugin', '--profile', 'desktop', 'add', path.join(env.repoRoot, 'dsh-bridge')]);
  }
});

// ---- shell 引用（真实 .cmd） -------------------------------------------------

test('含空格路径：.cmd 安装命令的实际 argv 不被拆分', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅 Windows 需要验证 .cmd shell 边界');
    return;
  }
  let fakeCmd = null;
  const env = makeEnv(t, {
    useDefaultExecCommand: true,
    repoDirName: path.join('My Projects', 'msgbox'),
    findCommand: (name) => (name === 'dsh' ? fakeCmd : null),
    runCommand: (file, args) => (args[0] === '--version'
      ? { ok: true, stdout: '0.2.3' }
      : { ok: false }),
    listProcesses: () => [],
  });
  fakeCmd = path.join(env.root, 'fake-dsh.cmd');
  const argsFile = path.join(env.root, 'fake-dsh-args.txt');
  fs.writeFileSync(fakeCmd, [
    '@echo off',
    '> "%~dp0fake-dsh-args.txt" echo %~1',
    '>> "%~dp0fake-dsh-args.txt" echo %~2',
    '>> "%~dp0fake-dsh-args.txt" echo %~3',
    '>> "%~dp0fake-dsh-args.txt" echo %~4',
    '>> "%~dp0fake-dsh-args.txt" echo %~5',
    'exit /b 0',
    '',
  ].join('\r\n'), 'utf8');

  const result = await env.installer.run('dsh', 'install');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'done');
  assert.equal(fs.existsSync(argsFile), true, '假 dsh 未被调用');
  const lines = fs.readFileSync(argsFile, 'utf8').split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  assert.deepEqual(lines, [
    'plugin',
    '--profile',
    'desktop',
    'add',
    path.join(env.repoRoot, 'dsh-bridge'),
  ]);
  assert.ok(lines[4].includes('My Projects'), '含空格路径应作为单个 argv 传入');
});

// ---- ZCode ------------------------------------------------------------------

test('zcode：三种动作均 manual-only，零命令零配置写入', async (t) => {
  for (const action of ['install', 'update', 'fix']) {
    const env = makeEnv(t);
    const result = await env.installer.run('zcode', action);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'manual-only');
    assert.equal(result.errorCode, null);
    assert.equal(result.action, action);
    assert.equal(env.calls.length, 0);
    assert.deepEqual(fs.readdirSync(env.home), [], 'ZCode 不应写用户目录');
    const manual = result.manualSteps.join('\n');
    assert.ok(manual.includes(path.join(env.repoRoot, 'zcode-bridge')));
    assert.ok(manual.includes('插件市场'));
  }
});

// ---- 并发锁 -----------------------------------------------------------------

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function codexProbes(installImpl) {
  return {
    findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
    runCommand: async (file, args) => (args[0] === '--version'
      ? { ok: true, stdout: 'codex-cli 0.172.0' }
      : { ok: false }),
    execCommand: installImpl,
  };
}

test('并发锁：同宿主第一次挂起时第二次 busy，完成后释放', async (t) => {
  const gate = deferred();
  let firstInstall = true;
  const env = makeEnv(t, codexProbes(async () => {
    if (firstInstall) {
      firstInstall = false;
      await gate.promise;
    }
    return { ok: true };
  }));

  const first = env.installer.run('codex', 'install');
  await new Promise((resolve) => setImmediate(resolve));
  const second = await env.installer.run('codex', 'install');
  assert.equal(second.ok, false);
  assert.equal(second.status, 'busy');
  assert.equal(second.errorCode, 'busy');

  gate.resolve();
  const firstResult = await first;
  assert.equal(firstResult.status, 'done');

  const third = await env.installer.run('codex', 'install');
  assert.equal(third.status, 'done');
});

test('并发锁：第一次失败后也能释放', async (t) => {
  const gate = deferred();
  let firstInstall = true;
  const env = makeEnv(t, codexProbes(async () => {
    if (firstInstall) {
      firstInstall = false;
      await gate.promise;
      return { ok: false, code: 1 };
    }
    return { ok: true };
  }));

  const first = env.installer.run('codex', 'install');
  await new Promise((resolve) => setImmediate(resolve));
  const second = await env.installer.run('codex', 'install');
  assert.equal(second.status, 'busy');

  gate.resolve();
  const failed = await first;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'install-failed');

  const third = await env.installer.run('codex', 'install');
  assert.equal(third.status, 'done');
});

// ---- 默认异步执行路径（真实 execFile + 两请求） -----------------------------

/** 起一个随机端口 HTTP 壳，每个请求调用一次 installer.run('codex','install')。 */
async function startInstallerServer(t, installer) {
  const server = http.createServer(async (req, res) => {
    const result = await installer.run('codex', 'install');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  return function call() {
    return new Promise((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      });
      req.on('error', reject);
    });
  };
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function writeSlowInstallScript(env, marker, { exitCode = 0, delayMs = 350 } = {}) {
  const script = path.join(env.repoRoot, 'codex-bridge', 'install.mjs');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    `fs.writeFileSync(${JSON.stringify(marker)}, 'started');`,
    `setTimeout(() => process.exit(${exitCode}), ${delayMs});`,
    '',
  ].join('\n'), 'utf8');
}

function defaultCodexEnv(t) {
  return makeEnv(t, {
    useDefaultExecCommand: true,
    findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
    runCommand: (file, args) => (args[0] === '--version'
      ? { ok: true, stdout: 'codex-cli 0.172.0' }
      : { ok: false }),
  });
}

test('默认异步执行路径：第一次挂起时第二次 busy，完成后能再进', async (t) => {
  const env = defaultCodexEnv(t);
  const marker = path.join(env.root, 'install-started.txt');
  writeSlowInstallScript(env, marker, { exitCode: 0 });
  const call = await startInstallerServer(t, env.installer);

  const first = call();
  assert.equal(await waitForFile(marker), true, '安装命令没有启动');
  const second = await call();
  assert.equal(second.status, 'busy');
  assert.equal(second.errorCode, 'busy');
  const firstResult = await first;
  assert.equal(firstResult.status, 'done');
  const third = await call();
  assert.equal(third.status, 'done');
});

test('默认异步执行路径：第一次失败后能再进', async (t) => {
  const env = defaultCodexEnv(t);
  const marker = path.join(env.root, 'install-started.txt');
  writeSlowInstallScript(env, marker, { exitCode: 1 });
  const call = await startInstallerServer(t, env.installer);

  const first = call();
  assert.equal(await waitForFile(marker), true, '安装命令没有启动');
  const second = await call();
  assert.equal(second.status, 'busy');
  const firstResult = await first;
  assert.equal(firstResult.status, 'failed');
  assert.equal(firstResult.errorCode, 'install-failed');
  const third = await call();
  assert.notEqual(third.status, 'busy');
  assert.equal(third.status, 'failed');
});

// ---- 白名单与脱敏 -----------------------------------------------------------

test('白名单：未知宿主、非法动作、命令字符串受控拒绝且零执行', async (t) => {
  const SENTINEL = 'SECRET_SENTINEL_9f3c';
  const env = makeEnv(t, {
    findCommand: (name) => (name === 'codex' ? 'C:\\fake\\codex.cmd' : null),
  });

  const cases = [
    { args: ['bogus', 'install'], errorCode: 'unsupported-host' },
    { args: ['codex', 'remove'], errorCode: 'unsupported-action' },
    { args: ['common', 'install'], errorCode: 'unsupported-action' },
    { args: ['codex', `install; echo ${SENTINEL}`], errorCode: 'unsupported-action' },
    { args: ['codex', { command: `echo ${SENTINEL}` }], errorCode: 'invalid-input' },
    { args: [42, 'install'], errorCode: 'invalid-input' },
    { args: ['codex', 'install', SENTINEL], errorCode: 'invalid-input' },
    { args: ['codex'], errorCode: 'invalid-input' },
  ];
  for (const item of cases) {
    const result = await env.installer.run(...item.args);
    assert.equal(result.ok, false, JSON.stringify(item.args));
    assert.equal(result.status, 'blocked', JSON.stringify(item.args));
    assert.equal(result.errorCode, item.errorCode, JSON.stringify(item.args));
    assert.deepEqual(result.steps, []);
    assert.equal(JSON.stringify(result).includes(SENTINEL), false, '返回体不应回显命令字符串');
  }
  assert.equal(env.calls.length, 0, '非法输入不应执行任何外部命令');

  const commonInstall = await env.installer.run('common', 'install');
  assert.equal(commonInstall.host, 'common');
  assert.equal(commonInstall.action, 'install');
  assert.ok(commonInstall.message.includes('允许的动作：fix'));

  const unknown = await env.installer.run('bogus', 'install');
  assert.equal(unknown.host, null);
  assert.equal(unknown.action, null);

  const commandAction = await env.installer.run('codex', `install; echo ${SENTINEL}`);
  assert.equal(commandAction.action, null);
});
