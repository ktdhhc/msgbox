// doctor.test.js — 公共环境、五宿主、Webhook 与结构契约。
// 全部用临时目录 + 注入的假探测（命令、进程、Hub、Node/sqlite），
// 不调用真实宿主命令，不碰真实 %USERPROFILE%\.msgbox、宿主配置或令牌。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  HOST_ORDER,
  FIX_TARGETS,
  compareVersions,
  versionAtLeast,
  versionInRange,
  parseVersion,
  createDefaultProbes,
  runDoctor,
} from '../src/doctor.js';

const FIXED_NOW = Date.UTC(2026, 11, 11, 9, 0, 0);
const CHECK_KEYS = ['detail', 'fixHint', 'fixable', 'id', 'label', 'level'];
const HOST_KEYS = [
  'canAutoInstall', 'checks', 'detected', 'host', 'installed',
  'installedVersion', 'latestVersion', 'manualSteps', 'online',
];
const VALID_LEVELS = new Set(['ok', 'warn', 'error', 'info']);

function writeFile(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
}

function allChecks(result) {
  return [
    ...result.common,
    ...result.hosts.flatMap((host) => host.checks),
    ...result.webhook.checks,
  ];
}

function getCheck(result, id) {
  const hit = allChecks(result).find((c) => c.id === id);
  assert.ok(hit, `缺少检查项 ${id}`);
  return hit;
}

function hostOf(result, host) {
  const hit = result.hosts.find((h) => h.host === host);
  assert.ok(hit, `缺少宿主 ${host}`);
  return hit;
}

/**
 * 造一个隔离环境：临时 home / dataDir / 假仓库（含五份清单与 bin/msgbox.mjs），
 * 再把命令、进程、Hub、Node/sqlite 探测全部换成假实现。
 */
async function makeDoctor(t, options = {}) {
  const {
    nodeVersion = '24.22.3',
    sqlite = true,
    findCommand = () => null,
    runCommand = () => ({ ok: false, code: null, stdout: '', stderr: '' }),
    listProcesses = () => [],
    bridges = [],
    hub = { reachable: true, hosts: bridges, port: 47831 },
    env = {},
    repoVersions = {},
    files = {},
    dataFiles = {},
    dirs = [],
    cliTxt = 'current',
    token = 'missing',
    readRegistry = () => null,
    setup = null,
    probeOverrides = {},
  } = options;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-doctor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'bin'), { recursive: true });

  const manifests = {
    'antigravity-bridge/plugin.json': {
      name: 'msgbox-bridge',
      version: repoVersions.antigravity ?? '0.1.0',
    },
    'claude-bridge/plugins/msgbox-claude-bridge/.claude-plugin/plugin.json': {
      name: 'msgbox-claude-bridge',
      version: repoVersions.claude ?? '0.4.3',
    },
    'dsh-bridge/package.json': {
      name: 'dsh-msgbox',
      version: repoVersions.dsh ?? '0.2.1',
    },
    'zcode-bridge/plugins/msgbox-bridge/.zcode-plugin/plugin.json': {
      name: 'msgbox-bridge',
      version: repoVersions.zcode ?? '0.4.5',
      extension: {
        grants: ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'],
      },
    },
    'codex-bridge/package.json': { name: 'msgbox-codex-bridge', version: '0.1.0' },
  };
  for (const [rel, manifest] of Object.entries(manifests)) writeFile(repoRoot, rel, manifest);
  writeFile(repoRoot, 'bin/msgbox.mjs', '');
  writeFile(repoRoot, 'tools/add-to-path.ps1', '');

  for (const dir of dirs) fs.mkdirSync(path.join(home, dir), { recursive: true });
  for (const [rel, content] of Object.entries(files)) writeFile(home, rel, content);
  for (const [rel, content] of Object.entries(dataFiles)) writeFile(dataDir, rel, content);

  if (cliTxt === 'current') {
    writeFile(dataDir, 'cli.txt', `node "${path.join(repoRoot, 'bin', 'msgbox.mjs')}"\n`);
  } else if (cliTxt === 'stale') {
    writeFile(dataDir, 'cli.txt', `node "${path.join(root, 'other', 'bin', 'msgbox.mjs')}"\n`);
  } else if (cliTxt && typeof cliTxt === 'object' && typeof cliTxt.text === 'string') {
    writeFile(dataDir, 'cli.txt', cliTxt.text);
  }
  if (token === 'readable' || token === 'unreadable') {
    writeFile(dataDir, 'hub.json', JSON.stringify({ port: 47831, token: 'test-token' }));
  }

  if (typeof setup === 'function') setup({ root, home, dataDir, repoRoot });

  const fullEnv = {
    USERPROFILE: home,
    HOME: home,
    PATH: '',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ...env,
  };
  const probes = {
    nodeVersion: () => nodeVersion,
    hasNodeSqlite: () => sqlite,
    findCommand,
    runCommand,
    listProcesses,
    fetchHub: async () => hub,
    ...probeOverrides,
  };
  if (token === 'unreadable') {
    probes.isReadable = (file) => !String(file).endsWith('hub.json');
  }

  const runOptions = {
    repoRoot,
    dataDir,
    env: fullEnv,
    platform: 'win32',
    now: () => FIXED_NOW,
    bridges,
    hub,
    probes,
    readRegistry,
  };
  const result = await runDoctor(runOptions);
  return { root, home, dataDir, repoRoot, env: fullEnv, runOptions, result };
}

// ---- 版本规则 ---------------------------------------------------------------

test('版本比较：预发布低于同号正式版，dsh 范围与 Codex 门槛', () => {
  assert.equal(compareVersions('0.2.2-alpha', '0.2.2'), -1);
  assert.equal(compareVersions('0.2.2', '0.2.2-alpha'), 1);
  assert.equal(compareVersions('0.2.3-alpha', '0.2.2'), 1);
  assert.equal(compareVersions('0.2.2', '0.2.2'), 0);
  assert.equal(compareVersions('0.3.0', '0.2.99'), 1);
  assert.equal(compareVersions('0.171.9', '0.172.0'), -1);
  assert.equal(compareVersions('0.172.0', '0.172.0'), 0);
  assert.equal(compareVersions('0.2.2-alpha', '0.2.2-beta'), -1);
  assert.equal(compareVersions('0.2.2-alpha.1', '0.2.2-alpha'), 1);
  assert.equal(compareVersions('not-a-version', '0.2.2'), null);

  assert.equal(versionAtLeast('24.0.0', '24.0.0'), true);
  assert.equal(versionAtLeast('23.11.1', '24.0.0'), false);
  assert.equal(versionAtLeast('0.172.0', '0.172.0'), true);
  assert.equal(versionAtLeast('0.171.9', '0.172.0'), false);

  assert.equal(versionInRange('0.2.1', '0.2.2', '0.3.0'), false);
  assert.equal(versionInRange('0.2.2', '0.2.2', '0.3.0'), true);
  assert.equal(versionInRange('0.2.2-alpha', '0.2.2', '0.3.0'), false);
  assert.equal(versionInRange('0.2.3-alpha', '0.2.2', '0.3.0'), true);
  assert.equal(versionInRange('0.3.0', '0.2.2', '0.3.0'), false);

  assert.deepEqual(parseVersion('v0.2.3-alpha.2'), {
    major: 0, minor: 2, patch: 3, prerelease: ['alpha', '2'],
  });
  assert.equal(parseVersion('0.2'), null);
});

// ---- 公共环境 ---------------------------------------------------------------

test('公共环境：Node 24、node:sqlite、cli.txt、PATH、Hub、令牌齐全时六项都 ok', async (t) => {
  const { result } = await makeDoctor(t, {
    findCommand: (name) => (name === 'msgbox' ? 'C:\\tools\\msgbox.cmd' : null),
    token: 'readable',
  });

  assert.equal(result.ok, true);
  assert.equal(result.generatedAt, new Date(FIXED_NOW).toISOString());
  assert.equal(result.common.length, 6);
  for (const id of ['common.node', 'common.sqlite', 'common.cli-txt', 'common.path', 'common.hub', 'common.token']) {
    assert.equal(getCheck(result, id).level, 'ok', id);
  }
});

test('公共环境：Node 低于 24 与 node:sqlite 不可用分别报错', async (t) => {
  const { result } = await makeDoctor(t, { nodeVersion: '22.20.0', sqlite: false });

  const node = getCheck(result, 'common.node');
  assert.equal(node.level, 'error');
  assert.ok(node.detail.includes('22.20.0'));
  assert.ok(node.fixHint.includes('24'));
  assert.equal(node.fixable, false);

  const sqlite = getCheck(result, 'common.sqlite');
  assert.equal(sqlite.level, 'error');
  assert.equal(sqlite.fixable, false);
  assert.equal(result.level, 'error');
});

test('公共环境：cli.txt 缺失、指向失效仓库、指向当前仓库', async (t) => {
  {
    const { result } = await makeDoctor(t, { cliTxt: 'missing' });
    const cli = getCheck(result, 'common.cli-txt');
    assert.equal(cli.level, 'warn');
    assert.equal(cli.fixable, true);
    assert.ok(cli.detail.includes('未找到'));
    assert.deepEqual(FIX_TARGETS[cli.id], { host: 'common', action: 'fix' });
  }
  {
    const { result } = await makeDoctor(t, {
      cliTxt: 'stale',
      setup: ({ root }) => writeFile(root, 'other/bin/msgbox.mjs', ''),
    });
    const cli = getCheck(result, 'common.cli-txt');
    assert.equal(cli.level, 'warn');
    assert.equal(cli.fixable, true);
    assert.ok(cli.detail.includes('另一个仓库'));
  }
  {
    const { result } = await makeDoctor(t, { cliTxt: 'current' });
    const cli = getCheck(result, 'common.cli-txt');
    assert.equal(cli.level, 'ok');
    assert.equal(cli.fixable, false);
  }
});

test('公共环境：PATH 缺 msgbox 时给手动命令且 fixable:false', async (t) => {
  const { result } = await makeDoctor(t, { findCommand: () => null });
  const pathCheck = getCheck(result, 'common.path');
  assert.equal(pathCheck.level, 'warn');
  assert.equal(pathCheck.fixable, false);
  assert.ok(pathCheck.fixHint.includes('powershell -ExecutionPolicy Bypass -File'));
  assert.ok(pathCheck.fixHint.includes('add-to-path.ps1'));
  assert.equal(FIX_TARGETS['common.path'], undefined);
});

test('公共环境：Hub 不可达不崩溃，仍返回宿主与 Webhook', async (t) => {
  const { result } = await makeDoctor(t, { hub: { reachable: false, reason: 'network' } });
  assert.equal(getCheck(result, 'common.hub').level, 'warn');
  assert.equal(result.common.length, 6);
  assert.equal(result.hosts.length, 5);
  assert.equal(result.webhook.configured, false);

  const unauthorized = await makeDoctor(t, { hub: { reachable: false, reason: 'unauthorized' } });
  assert.ok(getCheck(unauthorized.result, 'common.hub').detail.includes('认证'));
});

test('公共环境：令牌文件缺失/不可读；检查不读取内容', async (t) => {
  {
    const { result } = await makeDoctor(t, { token: 'missing' });
    const token = getCheck(result, 'common.token');
    assert.equal(token.level, 'warn');
    assert.equal(token.fixable, false);
  }
  {
    const readPaths = [];
    const { result } = await makeDoctor(t, {
      token: 'unreadable',
      probeOverrides: {
        readText: (file) => {
          readPaths.push(file);
          try {
            return fs.readFileSync(file, 'utf8');
          } catch {
            return null;
          }
        },
      },
    });
    const token = getCheck(result, 'common.token');
    assert.equal(token.level, 'error');
    assert.equal(token.fixable, false);
    assert.ok(!readPaths.some((file) => String(file).endsWith('hub.json')), '不应读取令牌文件内容');
    assert.ok(!JSON.stringify(result).includes('test-token'), '结果不应包含令牌内容');
  }
});

// ---- Antigravity ------------------------------------------------------------

test('Antigravity：未检测到、缺插件/node、版本落后与一致', async (t) => {
  {
    const { result } = await makeDoctor(t, {});
    const host = hostOf(result, 'antigravity');
    assert.equal(host.detected, false);
    assert.equal(host.installed, false);
    assert.equal(host.online, false);
    assert.equal(host.canAutoInstall, true);
    assert.equal(host.latestVersion, '0.1.0');
    assert.equal(getCheck(result, 'antigravity.host').level, 'info');
    assert.equal(getCheck(result, 'antigravity.plugin').level, 'info');
    assert.deepEqual(host.manualSteps, []);
  }
  {
    const { result } = await makeDoctor(t, { dirs: ['.gemini'] });
    const host = hostOf(result, 'antigravity');
    assert.equal(host.detected, true);
    assert.equal(getCheck(result, 'antigravity.sidecar-node').level, 'error');
    const missing = getCheck(result, 'antigravity.plugin-missing');
    assert.equal(missing.level, 'warn');
    assert.equal(missing.fixable, true);
    assert.deepEqual(FIX_TARGETS[missing.id], { host: 'antigravity', action: 'install' });
    assert.ok(host.manualSteps.some((step) => step.includes('sidecar')));
  }
  {
    const { result } = await makeDoctor(t, {
      files: {
        '.gemini/config/plugins/msgbox-bridge/plugin.json': { name: 'msgbox-bridge', version: '0.0.9' },
      },
      findCommand: (name) => (name === 'node' ? 'C:\\node\\node.exe' : null),
      bridges: [{ host: 'antigravity', bridgeId: 'antigravity-bridge', online: true, version: '0.0.9' }],
    });
    const host = hostOf(result, 'antigravity');
    assert.equal(host.installed, true);
    assert.equal(host.installedVersion, '0.0.9');
    const outdated = getCheck(result, 'antigravity.plugin-outdated');
    assert.equal(outdated.level, 'warn');
    assert.equal(outdated.fixable, true);
    assert.deepEqual(FIX_TARGETS[outdated.id], { host: 'antigravity', action: 'update' });
    assert.equal(getCheck(result, 'antigravity.bridge-version').level, 'warn');
    assert.equal(getCheck(result, 'antigravity.bridge').level, 'ok');
  }
  {
    const { result } = await makeDoctor(t, {
      files: { '.gemini/config/plugins/msgbox-bridge/plugin.json': { version: '0.1.0' } },
      findCommand: (name) => (name === 'node' ? 'C:\\node\\node.exe' : null),
      bridges: [{ host: 'antigravity', bridgeId: 'antigravity-bridge', online: true, version: '0.1.0' }],
    });
    assert.equal(getCheck(result, 'antigravity.plugin').level, 'ok');
    assert.equal(getCheck(result, 'antigravity.bridge-version').level, 'ok');
  }
});

// ---- Codex ------------------------------------------------------------------

test('Codex：CLI 缺失、0.171.x、0.172.0 与 MSGBOX_CODEX_BIN', async (t) => {
  {
    const { result } = await makeDoctor(t, {});
    const cli = getCheck(result, 'codex.cli');
    assert.equal(cli.level, 'error');
    assert.equal(cli.fixable, false);
    assert.equal(cli.fixHint, 'npm install -g @openai/codex@latest');
    const host = hostOf(result, 'codex');
    assert.equal(host.latestVersion, '0.172.0');
    assert.equal(host.installedVersion, null);
  }
  for (const [version, level] of [['0.171.9', 'error'], ['0.172.0', 'ok']]) {
    const { result } = await makeDoctor(t, {
      findCommand: (name) => (name === 'codex' ? 'C:\\bin\\codex.cmd' : null),
      runCommand: (command, args) => (args[0] === '--version'
        ? { ok: true, code: 0, stdout: `codex-cli ${version}\n` }
        : { ok: false, code: null, stdout: '', stderr: '' }),
    });
    const cli = getCheck(result, 'codex.cli');
    assert.equal(cli.level, level, version);
    assert.equal(hostOf(result, 'codex').installedVersion, version);
    if (level === 'error') {
      assert.ok(cli.fixHint.includes('npm install -g @openai/codex@latest'));
    }
  }
  {
    const calls = [];
    const { result } = await makeDoctor(t, {
      env: { MSGBOX_CODEX_BIN: 'C:\\tools\\codex.ps1' },
      findCommand: () => null,
      runCommand: (command, args) => {
        calls.push([command, ...args]);
        return { ok: true, code: 0, stdout: 'codex-cli 0.172.0\n' };
      },
    });
    assert.deepEqual(calls[0], ['C:\\tools\\codex.ps1', '--version']);
    const cli = getCheck(result, 'codex.cli');
    assert.equal(cli.level, 'ok');
    assert.ok(cli.detail.includes('MSGBOX_CODEX_BIN'));
    assert.equal(hostOf(result, 'codex').detected, true);
  }
});

test('Codex：技能、MCP 登记、伴随桥开关与桥在线', async (t) => {
  {
    const { result } = await makeDoctor(t, {
      files: {
        '.codex/skills/msgbox/SKILL.md': '# skill',
        '.codex/config.toml': '[mcp_servers.msgbox]\ncommand = "node"\n',
      },
      dataFiles: { 'config.json': { companions: { codex: false } } },
      findCommand: (name) => (name === 'codex' ? 'C:\\bin\\codex.cmd' : null),
      runCommand: () => ({ ok: true, code: 0, stdout: 'codex-cli 0.172.0\n' }),
      bridges: [{ host: 'codex', bridgeId: 'codex-bridge', online: true }],
    });
    const host = hostOf(result, 'codex');
    assert.equal(host.installed, true);
    assert.equal(getCheck(result, 'codex.skill').level, 'ok');
    assert.equal(getCheck(result, 'codex.mcp').level, 'ok');
    const companion = getCheck(result, 'codex.companion');
    assert.equal(companion.level, 'warn');
    assert.equal(companion.fixable, false);
    assert.equal(getCheck(result, 'codex.bridge').level, 'ok');
  }
  {
    const { result } = await makeDoctor(t, {
      findCommand: (name) => (name === 'codex' ? 'C:\\bin\\codex.cmd' : null),
      runCommand: () => ({ ok: true, code: 0, stdout: 'codex-cli 0.172.0\n' }),
    });
    const host = hostOf(result, 'codex');
    assert.equal(host.installed, false);
    const skill = getCheck(result, 'codex.skill-missing');
    assert.equal(skill.level, 'warn');
    assert.equal(skill.fixable, true);
    assert.deepEqual(FIX_TARGETS[skill.id], { host: 'codex', action: 'install' });
    const mcp = getCheck(result, 'codex.mcp-missing');
    assert.equal(mcp.fixable, true);
    assert.deepEqual(FIX_TARGETS[mcp.id], { host: 'codex', action: 'install' });
    assert.equal(getCheck(result, 'codex.companion').level, 'info');
  }
});

// ---- Claude Code ------------------------------------------------------------

test('Claude：CLI JSON 优先，只读权限与两座桥均在线', async (t) => {
  const { result } = await makeDoctor(t, {
    findCommand: (name) => (name === 'claude' ? 'C:\\bin\\claude.exe' : null),
    runCommand: (command, args) => (args.join(' ') === 'plugin list --json'
      ? {
        ok: true,
        code: 0,
        stdout: JSON.stringify([
          { id: 'msgbox-claude-bridge@msgbox-claude', version: '0.4.3', enabled: true },
        ]),
      }
      : { ok: false, code: null, stdout: '', stderr: '' }),
    files: {
      '.claude/settings.json': { permissions: { allow: ['mcp__ccd_session_mgmt__get_session'] } },
    },
    bridges: [
      { host: 'claude', bridgeId: 'claude-bridge', online: true },
      { host: 'claude', bridgeId: 'claude-events', online: true },
    ],
  });
  const host = hostOf(result, 'claude');
  assert.equal(host.detected, true);
  assert.equal(host.installed, true);
  assert.equal(host.installedVersion, '0.4.3');
  assert.equal(host.online, true);
  assert.equal(getCheck(result, 'claude.plugin').level, 'ok');
  assert.equal(getCheck(result, 'claude.permission').level, 'ok');
  const bridge = getCheck(result, 'claude.bridge');
  assert.equal(bridge.level, 'ok');
  assert.ok(bridge.detail.includes('均在线'));
  assert.deepEqual(host.manualSteps, []);
});

test('Claude：CLI 失败回退登记文件，版本落后', async (t) => {
  const { result } = await makeDoctor(t, {
    findCommand: (name) => (name === 'claude' ? 'C:\\bin\\claude.exe' : null),
    runCommand: () => ({ ok: false, code: 1, stdout: '', stderr: '' }),
    files: {
      '.claude/plugins/installed_plugins.json': {
        version: 2,
        plugins: {
          'msgbox-claude-bridge@msgbox-claude': [{
            scope: 'user',
            installPath: 'C:\\fake\\claude\\msgbox-claude-bridge\\0.3.7',
            version: '0.3.7',
          }],
        },
      },
      '.claude/settings.json': { permissions: { allow: ['mcp__ccd_session_mgmt__get_session'] } },
    },
  });
  const host = hostOf(result, 'claude');
  assert.equal(host.installed, true);
  assert.equal(host.installedVersion, '0.3.7');
  const outdated = getCheck(result, 'claude.plugin-outdated');
  assert.equal(outdated.level, 'warn');
  assert.equal(outdated.fixable, true);
  assert.deepEqual(FIX_TARGETS[outdated.id], { host: 'claude', action: 'update' });
  assert.equal(getCheck(result, 'claude.bridge').level, 'warn');
  assert.ok(host.manualSteps.some((step) => step.includes('/reload-plugins')));
  assert.ok(host.manualSteps.some((step) => step.includes('/msgbox-duty')));
});

test('Claude：缺插件、缺只读权限、仅事件桥在线', async (t) => {
  const { result } = await makeDoctor(t, {
    files: { '.claude/plugins/installed_plugins.json': { version: 2, plugins: {} } },
    bridges: [{ host: 'claude', bridgeId: 'claude-events', online: true }],
  });
  const host = hostOf(result, 'claude');
  assert.equal(host.detected, true);
  assert.equal(host.installed, false);
  assert.equal(host.online, false);

  const missing = getCheck(result, 'claude.plugin-missing');
  assert.equal(missing.level, 'warn');
  assert.equal(missing.fixable, true);
  assert.deepEqual(FIX_TARGETS[missing.id], { host: 'claude', action: 'install' });

  const permission = getCheck(result, 'claude.permission-missing');
  assert.equal(permission.level, 'warn');
  assert.equal(permission.fixable, true);
  assert.deepEqual(FIX_TARGETS[permission.id], { host: 'claude', action: 'fix' });

  const bridge = getCheck(result, 'claude.bridge');
  assert.equal(bridge.level, 'warn');
  assert.ok(bridge.detail.includes('缺少值班会话'));
  assert.equal(bridge.fixable, false);
});

test('Claude：settings.json 无效 JSON 不自动修复', async (t) => {
  const { result } = await makeDoctor(t, {
    files: {
      '.claude/plugins/installed_plugins.json': {
        version: 2,
        plugins: {
          'msgbox-claude-bridge@msgbox-claude': [{ version: '0.4.3' }],
        },
      },
      '.claude/settings.json': '{ not valid json',
    },
    bridges: [{ host: 'claude', bridgeId: 'claude-bridge', online: true }],
  });
  const permission = getCheck(result, 'claude.permission');
  assert.equal(permission.level, 'warn');
  assert.equal(permission.fixable, false);
  assert.ok(permission.detail.includes('无法读取或解析'));
});

test('Claude：登记版本无法识别时不误报与仓库一致', async (t) => {
  const { result } = await makeDoctor(t, {
    files: {
      '.claude/plugins/installed_plugins.json': {
        version: 2,
        plugins: {
          'msgbox-claude-bridge@msgbox-claude': [{ version: 'unknown' }],
        },
      },
      '.claude/settings.json': { permissions: { allow: ['mcp__ccd_session_mgmt__get_session'] } },
    },
    bridges: [{ host: 'claude', bridgeId: 'claude-bridge', online: true }],
  });
  const plugin = getCheck(result, 'claude.plugin');
  assert.equal(plugin.level, 'warn');
  assert.equal(plugin.fixable, false);
  assert.ok(plugin.detail.includes('无法识别'));
});

test('Claude：CLI 成功返回空列表且无登记 → 已知未安装，可自动安装', async (t) => {
  const { result } = await makeDoctor(t, {
    findCommand: (name) => (name === 'claude' ? 'C:\\bin\\claude.exe' : null),
    runCommand: () => ({ ok: true, code: 0, stdout: '[]' }),
  });
  const host = hostOf(result, 'claude');
  assert.equal(host.detected, true);
  assert.equal(host.installed, false);
  const missing = getCheck(result, 'claude.plugin-missing');
  assert.equal(missing.level, 'warn');
  assert.equal(missing.fixable, true);
  assert.deepEqual(FIX_TARGETS[missing.id], { host: 'claude', action: 'install' });
});

test('Claude：CLI 失败且无登记 → 未知，不选自动安装', async (t) => {
  const { result } = await makeDoctor(t, {
    findCommand: (name) => (name === 'claude' ? 'C:\\bin\\claude.exe' : null),
    runCommand: () => ({ ok: false, code: 1, stdout: '', stderr: '' }),
  });
  const plugin = getCheck(result, 'claude.plugin');
  assert.equal(plugin.level, 'warn');
  assert.equal(plugin.fixable, false);
  assert.ok(plugin.detail.includes('无法确认'));
  assert.equal(FIX_TARGETS[plugin.id], undefined);
});

// ---- DeepSeek Harness -------------------------------------------------------

test('dsh：版本规则 >=0.2.2 <0.3.0（含预发布）', async (t) => {
  const cases = [
    ['0.2.1', 'error'],
    ['0.2.2', 'ok'],
    ['0.2.2-alpha', 'error'],
    ['0.2.3-alpha', 'ok'],
    ['0.3.0', 'error'],
  ];
  for (const [version, level] of cases) {
    const { result } = await makeDoctor(t, {
      findCommand: (name) => (name === 'dsh' ? 'C:\\bin\\dsh.cmd' : null),
      runCommand: () => ({ ok: true, code: 0, stdout: `${version}\n` }),
    });
    const check = getCheck(result, 'dsh.version');
    assert.equal(check.level, level, version);
    assert.equal(check.fixable, false);
  }
});

test('dsh：桌面端运行、插件版本与 guarded 提示', async (t) => {
  const { result } = await makeDoctor(t, {
    listProcesses: () => [{ name: 'DeepSeek Harness.exe' }],
    findCommand: (name) => (name === 'dsh' ? 'C:\\bin\\dsh.cmd' : null),
    runCommand: () => ({ ok: true, code: 0, stdout: '0.2.3-alpha.2\n' }),
    files: {
      '.dsh/profiles/desktop/package.json': { dsh: { profile: { bundles: ['dsh-msgbox'] } } },
      '.dsh/profiles/desktop/node_modules/dsh-msgbox/package.json': {
        name: 'dsh-msgbox', version: '0.2.1',
      },
    },
    bridges: [{
      host: 'dsh', bridgeId: 'dsh-bridge', online: true, version: '0.2.1', modes: ['build', 'yolo'],
    }],
  });
  const host = hostOf(result, 'dsh');
  assert.equal(host.detected, true);
  assert.equal(host.installed, true);
  assert.equal(host.online, true);
  assert.equal(getCheck(result, 'dsh.version').level, 'ok');
  assert.equal(getCheck(result, 'dsh.desktop').level, 'warn');
  assert.equal(getCheck(result, 'dsh.plugin').level, 'ok');
  const guarded = getCheck(result, 'dsh.guarded');
  assert.equal(guarded.level, 'info');
  assert.equal(guarded.fixable, false);
  assert.ok(guarded.detail.includes('build'));
  assert.ok(guarded.detail.includes('yolo'));
  assert.ok(host.manualSteps.some((step) => step.includes('托盘')));

  const withGuarded = await makeDoctor(t, {
    findCommand: (name) => (name === 'dsh' ? 'C:\\bin\\dsh.cmd' : null),
    runCommand: () => ({ ok: true, code: 0, stdout: '0.2.3-alpha.2\n' }),
    files: {
      '.dsh/profiles/desktop/package.json': { dsh: { profile: { bundles: ['dsh-msgbox'] } } },
      '.dsh/profiles/desktop/node_modules/dsh-msgbox/package.json': { version: '0.2.1' },
    },
    bridges: [{
      host: 'dsh', bridgeId: 'dsh-bridge', online: true, version: '0.2.1', modes: ['guarded', 'build'],
    }],
  });
  assert.equal(getCheck(withGuarded.result, 'dsh.guarded').level, 'ok');
});

test('dsh：插件缺失、未加入 bundles、版本落后', async (t) => {
  {
    const { result } = await makeDoctor(t, { dirs: ['.dsh'] });
    const missing = getCheck(result, 'dsh.plugin-missing');
    assert.equal(missing.level, 'warn');
    assert.equal(missing.fixable, true);
    assert.deepEqual(FIX_TARGETS[missing.id], { host: 'dsh', action: 'install' });
    assert.equal(hostOf(result, 'dsh').installed, false);
  }
  {
    const { result } = await makeDoctor(t, {
      files: {
        '.dsh/profiles/desktop/package.json': { dsh: { profile: { bundles: [] } } },
        '.dsh/profiles/desktop/node_modules/dsh-msgbox/package.json': { version: '0.2.1' },
      },
    });
    const missing = getCheck(result, 'dsh.plugin-missing');
    assert.equal(missing.level, 'warn');
    assert.ok(missing.detail.includes('bundles'));
    assert.equal(hostOf(result, 'dsh').installed, false);
  }
  {
    const { result } = await makeDoctor(t, {
      files: {
        '.dsh/profiles/desktop/package.json': { dsh: { profile: { bundles: ['dsh-msgbox'] } } },
        '.dsh/profiles/desktop/node_modules/dsh-msgbox/package.json': { version: '0.2.0' },
      },
    });
    const outdated = getCheck(result, 'dsh.plugin-outdated');
    assert.equal(outdated.level, 'warn');
    assert.equal(outdated.fixable, true);
    assert.deepEqual(FIX_TARGETS[outdated.id], { host: 'dsh', action: 'update' });
  }
  {
    // link 安装磁盘已是新版，但运行中的 dsh 桌面端内存仍停留在旧版 → dsh.bridge-version 应标 warn
    const { result } = await makeDoctor(t, {
      repoVersions: { dsh: '0.2.3' },
      files: {
        '.dsh/profiles/desktop/package.json': { dsh: { profile: { bundles: ['dsh-msgbox'] } } },
        '.dsh/profiles/desktop/node_modules/dsh-msgbox/package.json': { version: '0.2.3' },
      },
      bridges: [{
        host: 'dsh', bridgeId: 'dsh-bridge', online: true, version: '0.2.2', modes: ['build', 'yolo'],
      }],
    });
    assert.equal(getCheck(result, 'dsh.plugin').level, 'ok');
    const brVer = getCheck(result, 'dsh.bridge-version');
    assert.equal(brVer.level, 'warn');
    assert.ok(brVer.detail.includes('0.2.2'));
    assert.ok(brVer.detail.includes('0.2.3'));
    assert.ok(hostOf(result, 'dsh').manualSteps.some((s) => s.includes('重开 DeepSeek Harness')));
  }
});

// ---- ZCode ------------------------------------------------------------------

test('ZCode：未检测到与仅检测到宿主', async (t) => {
  {
    const { result } = await makeDoctor(t, {});
    const host = hostOf(result, 'zcode');
    assert.equal(host.detected, false);
    assert.equal(host.installed, false);
    assert.equal(host.canAutoInstall, false);
    assert.equal(getCheck(result, 'zcode.host').level, 'info');
    assert.equal(getCheck(result, 'zcode.plugin').level, 'info');
  }
  {
    const { result } = await makeDoctor(t, { dirs: ['.zcode'] });
    const host = hostOf(result, 'zcode');
    assert.equal(host.detected, true);
    assert.equal(host.installed, false);
    const missing = getCheck(result, 'zcode.plugin-missing');
    assert.equal(missing.level, 'warn');
    assert.equal(missing.fixable, false);
    assert.ok(missing.fixHint.includes('zcode-bridge'));
    assert.ok(host.manualSteps.some((step) => step.includes('zcode-bridge')));
  }
});

function setupZcode({ home }, { version, grants, installPathMissing = false }) {
  const pluginDir = path.join(home, 'zcode-plugin');
  if (!installPathMissing) {
    fs.mkdirSync(path.join(pluginDir, '.zcode-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, '.zcode-plugin', 'plugin.json'), JSON.stringify({
      name: 'msgbox-bridge',
      version,
      extension: { grants },
    }), 'utf8');
  }
  const regDir = path.join(home, '.zcode', 'cli', 'plugins');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, 'installed_plugins.json'), JSON.stringify({
    version: 1,
    plugins: [{
      id: 'msgbox-bridge@msgbox-local',
      name: 'msgbox-bridge',
      version,
      installPath: installPathMissing ? path.join(home, 'gone') : pluginDir,
    }],
  }), 'utf8');
}

test('ZCode：已装插件、声明齐全、canAutoInstall:false', async (t) => {
  const { result } = await makeDoctor(t, {
    setup: (paths) => setupZcode(paths, {
      version: '0.4.5',
      grants: ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'],
    }),
    bridges: [{
      host: 'zcode', bridgeId: 'zcode-bridge', online: true, version: '0.4.5',
      capabilities: ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'],
    }],
  });
  const host = hostOf(result, 'zcode');
  assert.equal(host.detected, true);
  assert.equal(host.installed, true);
  assert.equal(host.installedVersion, '0.4.5');
  assert.equal(host.online, true);
  assert.equal(host.canAutoInstall, false);
  assert.equal(getCheck(result, 'zcode.plugin').level, 'ok');
  const grants = getCheck(result, 'zcode.grants');
  assert.equal(grants.level, 'ok');
  assert.ok(grants.detail.includes('在线握手已含'));
  assert.ok(grants.detail.includes('声明已含，实际授权需在 ZCode 界面人工核对'));
  assert.equal(grants.fixable, false);
  assert.equal(getCheck(result, 'zcode.bridge-version').level, 'ok');
});

test('ZCode：在线握手缺项以桥 capabilities 为准，本地清单齐全也不报 ok', async (t) => {
  const { result } = await makeDoctor(t, {
    setup: (paths) => setupZcode(paths, {
      version: '0.4.5',
      grants: ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'],
    }),
    bridges: [{
      host: 'zcode', bridgeId: 'zcode-bridge', online: true, version: '0.4.5',
      capabilities: ['sessions.read'],
    }],
  });
  const grants = getCheck(result, 'zcode.grants');
  assert.equal(grants.level, 'warn');
  assert.equal(grants.fixable, false);
  assert.ok(grants.detail.includes('在线握手缺少'));
  assert.ok(grants.detail.includes('sessions.fullAccess'));
  assert.ok(grants.detail.includes('notifications'));
  assert.ok(grants.fixHint.includes('授权框'));
  assert.ok(grants.fixHint.includes('完全访问'));
  assert.ok(grants.fixHint.includes('系统通知'));
  assert.ok(grants.fixHint.includes('重启 ZCode'));
  assert.ok(hostOf(result, 'zcode').manualSteps.some((step) => step.includes('授权框')));
});

test('ZCode：在线 capabilities 齐全时以在线声明为准', async (t) => {
  const { result } = await makeDoctor(t, {
    setup: (paths) => setupZcode(paths, {
      version: '0.4.5',
      grants: ['sessions.read'], // 本地清单缺项，但在线握手齐全
    }),
    bridges: [{
      host: 'zcode', bridgeId: 'zcode-bridge', online: true, version: '0.4.5',
      capabilities: ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'],
    }],
  });
  const grants = getCheck(result, 'zcode.grants');
  assert.equal(grants.level, 'ok');
  assert.ok(grants.detail.includes('在线握手已含'));
});

test('ZCode：声明缺项、在线版本落后、installPath 不存在', async (t) => {
  {
    const { result } = await makeDoctor(t, {
      setup: (paths) => setupZcode(paths, {
        version: '0.4.5',
        grants: ['sessions.read', 'sessions.write'],
      }),
    });
    const grants = getCheck(result, 'zcode.grants');
    assert.equal(grants.level, 'warn');
    assert.equal(grants.fixable, false);
    assert.ok(grants.detail.includes('sessions.fullAccess'));
    assert.ok(grants.detail.includes('notifications'));
    assert.ok(grants.fixHint.includes('授权框'));
    assert.ok(grants.fixHint.includes('完全访问'));
    assert.ok(grants.fixHint.includes('系统通知'));
    assert.ok(hostOf(result, 'zcode').manualSteps.some((step) => step.includes('授权框')));
  }
  {
    const { result } = await makeDoctor(t, {
      setup: (paths) => setupZcode(paths, {
        version: '0.4.4',
        grants: ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'],
      }),
      bridges: [{
        host: 'zcode', bridgeId: 'zcode-bridge', online: true, version: '0.4.4',
        capabilities: ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'],
      }],
    });
    const outdated = getCheck(result, 'zcode.plugin-outdated');
    assert.equal(outdated.level, 'warn');
    assert.equal(outdated.fixable, false);
    assert.equal(FIX_TARGETS[outdated.id], undefined);
    assert.equal(getCheck(result, 'zcode.bridge-version').level, 'warn');
  }
  {
    const { result } = await makeDoctor(t, {
      setup: (paths) => setupZcode(paths, {
        version: '0.4.5',
        grants: ['sessions.fullAccess', 'notifications'],
        installPathMissing: true,
      }),
    });
    const plugin = getCheck(result, 'zcode.plugin');
    assert.equal(plugin.level, 'warn');
    assert.ok(plugin.detail.includes('安装目录不存在'));
    assert.equal(hostOf(result, 'zcode').installed, false);
  }
});

// ---- 默认 Hub 探针 ----------------------------------------------------------

test('默认 Hub 探针：/api/hosts 的 capabilities 与 /api/connect 的 modes 按桥合并', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-doctor-hub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'hub.json'), JSON.stringify({ port: 47831, token: 'fake-token' }), 'utf8');
  const env = { USERPROFILE: root, HOME: root, PATH: '' };
  const allGrants = ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'];

  {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.endsWith('/api/hosts')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            hosts: [
              {
                host: 'dsh', bridgeId: 'dsh-bridge', version: '0.2.1', online: true, capabilities: allGrants,
              },
              {
                host: 'zcode', bridgeId: 'zcode-bridge', version: '0.4.5', online: true, capabilities: ['sessions.read'],
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          port: 47831,
          hosts: [
            { host: 'dsh', bridges: [{ bridgeId: 'dsh-bridge', version: '0.2.1', online: true, modes: ['build', 'yolo'] }] },
            { host: 'zcode', bridges: [{ bridgeId: 'zcode-bridge', version: '0.4.5', online: true, modes: ['build'] }] },
          ],
        }),
      };
    };
    const hub = await createDefaultProbes({ dataDir, env, platform: 'win32', fetchImpl }).fetchHub();
    assert.equal(hub.reachable, true);
    const dsh = hub.hosts.find((bridge) => bridge.host === 'dsh');
    const zcode = hub.hosts.find((bridge) => bridge.host === 'zcode');
    assert.deepEqual(dsh.modes, ['build', 'yolo']);
    assert.deepEqual(dsh.capabilities, allGrants);
    assert.deepEqual(zcode.modes, ['build']);
    assert.deepEqual(zcode.capabilities, ['sessions.read']);
    assert.ok(calls.some((url) => url.endsWith('/api/hosts')));
    assert.ok(calls.some((url) => url.endsWith('/api/connect')));
    assert.ok(!JSON.stringify(hub).includes('fake-token'), '探测结果不应包含令牌');
  }
  {
    // /api/connect 不可用：/api/hosts 仍返回桥与 capabilities，modes 为 null。
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/connect')) return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          hosts: [{ host: 'zcode', bridgeId: 'zcode-bridge', online: true, capabilities: ['sessions.read'] }],
        }),
      };
    };
    const hub = await createDefaultProbes({ dataDir, env, platform: 'win32', fetchImpl }).fetchHub();
    assert.equal(hub.reachable, true);
    assert.equal(hub.hosts[0].host, 'zcode');
    assert.deepEqual(hub.hosts[0].capabilities, ['sessions.read']);
    assert.equal(hub.hosts[0].modes, null);
  }
  {
    // /api/hosts 不可用：退回展平 /api/connect，modes 保留、capabilities 为 null。
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/hosts')) return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          port: 47831,
          hosts: [{ host: 'dsh', bridges: [{ bridgeId: 'dsh-bridge', online: true, modes: ['build'] }] }],
        }),
      };
    };
    const hub = await createDefaultProbes({ dataDir, env, platform: 'win32', fetchImpl }).fetchHub();
    assert.equal(hub.reachable, true);
    assert.deepEqual(hub.hosts[0].modes, ['build']);
    assert.equal(hub.hosts[0].capabilities, null);
  }
  {
    const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const hub = await createDefaultProbes({ dataDir, env, platform: 'win32', fetchImpl }).fetchHub();
    assert.equal(hub.reachable, false);
    assert.equal(hub.reason, 'unauthorized');
  }
});

// ---- Webhook ----------------------------------------------------------------

test('Webhook：未配置、不完整、无效、合法', async (t) => {
  {
    const { result } = await makeDoctor(t, {});
    assert.equal(result.webhook.configured, false);
    assert.equal(result.webhook.level, 'info');
    assert.ok(getCheck(result, 'webhook.config').detail.includes('未配置（可选）'));
  }
  {
    const { result } = await makeDoctor(t, {
      env: { MSGBOX_WEBHOOK_URL: 'https://hooks.example.test/x' },
    });
    assert.equal(result.webhook.configured, true);
    assert.equal(result.webhook.level, 'warn');
    assert.equal(getCheck(result, 'webhook.url').level, 'ok');
    assert.equal(getCheck(result, 'webhook.key').level, 'warn');
  }
  {
    const { result } = await makeDoctor(t, {
      env: { MSGBOX_WEBHOOK_URL: 'not a url', MSGBOX_WEBHOOK_KEY: 'KEY-SENTINEL' },
    });
    assert.equal(result.webhook.level, 'warn');
    assert.equal(getCheck(result, 'webhook.url').level, 'warn');
    assert.ok(!JSON.stringify(result.webhook).includes('not a url'));
    assert.ok(!JSON.stringify(result.webhook).includes('KEY-SENTINEL'));
  }
  {
    const url = 'https://hooks.example.test/secret-path?token=URL-SENTINEL';
    const key = 'KEY-SENTINEL';
    const { result } = await makeDoctor(t, {
      env: { MSGBOX_WEBHOOK_URL: url, MSGBOX_WEBHOOK_KEY: key },
    });
    assert.equal(result.webhook.configured, true);
    assert.equal(result.webhook.level, 'ok');
    assert.equal(getCheck(result, 'webhook.url').level, 'ok');
    assert.equal(getCheck(result, 'webhook.key').level, 'ok');
    const text = JSON.stringify(result);
    assert.ok(!text.includes(url));
    assert.ok(!text.includes('URL-SENTINEL'));
    assert.ok(!text.includes(key));
  }
});

// ---- 结构契约 ---------------------------------------------------------------

test('结构契约：HostResult/Check 字段严格、顺序固定、fixable 都有 FIX_TARGETS', async (t) => {
  const { result } = await makeDoctor(t, {
    nodeVersion: '22.0.0',
    sqlite: false,
    dirs: ['.gemini', '.claude', '.zcode'],
    files: { '.claude/plugins/installed_plugins.json': { version: 2, plugins: {} } },
    findCommand: (name) => (name === 'dsh' ? 'C:\\bin\\dsh.cmd' : null),
    runCommand: () => ({ ok: true, code: 0, stdout: '0.2.1\n' }),
  });

  assert.deepEqual(
    Object.keys(result).sort(),
    ['common', 'generatedAt', 'hosts', 'level', 'ok', 'webhook'],
  );
  assert.equal(result.ok, true);
  assert.equal(result.level, 'error');
  assert.deepEqual(result.hosts.map((host) => host.host), HOST_ORDER);

  for (const host of result.hosts) {
    assert.deepEqual(Object.keys(host).sort(), [...HOST_KEYS].sort(), host.host);
    assert.equal(typeof host.detected, 'boolean');
    assert.equal(typeof host.installed, 'boolean');
    assert.equal(typeof host.online, 'boolean');
    assert.ok(Array.isArray(host.checks));
    assert.ok(Array.isArray(host.manualSteps));
    assert.equal(host.canAutoInstall, host.host !== 'zcode');
  }

  const seen = new Set();
  for (const item of allChecks(result)) {
    assert.deepEqual(Object.keys(item).sort(), [...CHECK_KEYS].sort(), item.id);
    assert.equal(typeof item.id, 'string');
    assert.ok(VALID_LEVELS.has(item.level), item.id);
    assert.equal(typeof item.label, 'string');
    assert.equal(typeof item.detail, 'string');
    assert.equal(typeof item.fixable, 'boolean');
    assert.ok(item.fixHint === null || typeof item.fixHint === 'string');
    assert.ok(!seen.has(item.id), `检查项 id 重复：${item.id}`);
    seen.add(item.id);
    if (item.fixable) {
      assert.ok(FIX_TARGETS[item.id], `fixable 检查项缺少 FIX_TARGETS：${item.id}`);
    }
  }

  assert.equal(typeof result.webhook.configured, 'boolean');
  assert.ok(VALID_LEVELS.has(result.webhook.level));
  assert.ok(Array.isArray(result.webhook.checks));
});

test('五宿主都未检测到时仍返回完整结构', async (t) => {
  const { result } = await makeDoctor(t, {});
  for (const host of result.hosts) {
    assert.equal(host.detected, false, host.host);
    assert.equal(host.installed, false, host.host);
    assert.equal(host.online, false, host.host);
  }
  assert.equal(hostOf(result, 'antigravity').latestVersion, '0.1.0');
  assert.equal(hostOf(result, 'codex').latestVersion, '0.172.0');
  assert.equal(hostOf(result, 'claude').latestVersion, '0.4.3');
  assert.equal(hostOf(result, 'dsh').latestVersion, '0.2.1');
  assert.equal(hostOf(result, 'zcode').latestVersion, '0.4.5');
  assert.equal(hostOf(result, 'zcode').canAutoInstall, false);
});

test('FIX_TARGETS 覆盖自动修复项，非自动项不在表里', () => {
  assert.deepEqual(FIX_TARGETS['common.cli-txt'], { host: 'common', action: 'fix' });
  const expected = {
    'antigravity.plugin-missing': ['antigravity', 'install'],
    'antigravity.plugin-outdated': ['antigravity', 'update'],
    'claude.plugin-missing': ['claude', 'install'],
    'claude.plugin-outdated': ['claude', 'update'],
    'claude.permission-missing': ['claude', 'fix'],
    'dsh.plugin-missing': ['dsh', 'install'],
    'dsh.plugin-outdated': ['dsh', 'update'],
    'codex.skill-missing': ['codex', 'install'],
    'codex.mcp-missing': ['codex', 'install'],
  };
  for (const [id, [host, action]] of Object.entries(expected)) {
    assert.deepEqual(FIX_TARGETS[id], { host, action }, id);
  }
  for (const value of Object.values(FIX_TARGETS)) {
    assert.ok(['install', 'update', 'fix'].includes(value.action));
  }
  for (const id of [
    'common.node', 'common.sqlite', 'common.path', 'common.hub', 'common.token',
    'zcode.plugin-missing', 'zcode.plugin-outdated', 'zcode.grants', 'zcode.bridge-version',
    'dsh.version', 'dsh.desktop', 'dsh.guarded', 'codex.cli', 'codex.companion',
    'antigravity.sidecar-node', 'claude.permission',
  ]) {
    assert.equal(FIX_TARGETS[id], undefined, id);
  }
});
