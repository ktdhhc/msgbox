// installer.test.js — 管理页「接入」页的一键安装：固定命令、幂等、失败时不往下做。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addClaudeAllow, installHost, INSTALLABLE } from '../src/installer.js';
import { REPO_ROOT } from '../src/connect.js';
import { startHub } from './helpers/hub.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-inst-'));

/** 假命令：按“命令 参数”前缀给结果，记下每次调用。 */
function fakeRun(table = {}) {
  const calls = [];
  const run = async (file, args) => {
    const line = [path.basename(file), ...args].join(' ');
    calls.push(line);
    for (const [prefix, r] of Object.entries(table)) if (line.startsWith(prefix)) return { code: 0, stdout: '', stderr: '', ...r };
    if (/^(where\.exe|which) /.test(line)) return { code: 0, stdout: `/fake/${args[0]}\n`, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

test('能一键装的只有 antigravity、codex、claude、dsh；别的宿主不执行任何东西', async () => {
  assert.deepEqual([...INSTALLABLE].sort(), ['antigravity', 'claude', 'codex', 'dsh']);
  const f = fakeRun();
  const r = await installHost('zcode', { repoRoot: REPO_ROOT, run: f.run });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not-installable');
  assert.equal(f.calls.length, 0);
});

test('antigravity：把插件目录复制到 ~/.gemini/config/plugins/msgbox-bridge，再点就覆盖', async () => {
  const home = tmp();
  for (let i = 0; i < 2; i++) {
    const r = await installHost('antigravity', { repoRoot: REPO_ROOT, env: { USERPROFILE: home } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', 'msgbox-bridge', 'plugin.json')));
    assert.ok(r.next.length >= 1);
  }
});

test('codex：跑 install.mjs，成功后让 hub 拉起桥；失败就停下不拉', async () => {
  let rechecks = 0;
  const ok = fakeRun();
  const r = await installHost('codex', { repoRoot: REPO_ROOT, run: ok.run, node: '/usr/bin/node', onInstalled: () => { rechecks++; return true; } });
  assert.equal(r.ok, true);
  assert.match(ok.calls[0], /^node .*codex-bridge[\\/]install\.mjs$/);
  assert.equal(rechecks, 1);
  const bad = fakeRun({ node: { code: 1, stderr: 'codex not found' } });
  const r2 = await installHost('codex', { repoRoot: REPO_ROOT, run: bad.run, node: '/usr/bin/node', onInstalled: () => { rechecks++; } });
  assert.equal(r2.ok, false);
  assert.match(r2.steps[0].detail, /codex not found/);
  assert.equal(rechecks, 1);
});

test('claude：登记市场、刷新、安装、放行只读工具；没装 claude 命令就报出来', async () => {
  const home = tmp();
  const f = fakeRun({ 'claude plugin marketplace list': { stdout: '[]' } });
  const r = await installHost('claude', { repoRoot: REPO_ROOT, run: f.run, env: { USERPROFILE: home } });
  assert.equal(r.ok, true, JSON.stringify(r));
  const dir = path.join(REPO_ROOT, 'claude-bridge');
  assert.ok(f.calls.includes(`claude plugin marketplace add ${dir}`));
  assert.ok(f.calls.includes('claude plugin install msgbox-claude-bridge@msgbox-claude --scope user'));
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(settings.permissions.allow, ['mcp__ccd_session_mgmt__get_session']);
  assert.equal(r.next.length, 2);

  // 已从别的目录登记过同名市场：不动它
  const g = fakeRun({ 'claude plugin marketplace list': { stdout: JSON.stringify([{ name: 'msgbox-claude', path: '/elsewhere/claude-bridge' }]) } });
  await installHost('claude', { repoRoot: REPO_ROOT, run: g.run, env: { USERPROFILE: home } });
  assert.ok(!g.calls.some((c) => c.startsWith('claude plugin marketplace add')));

  const none = fakeRun({ 'where.exe claude': { code: 1 }, 'which claude': { code: 1 } });
  const r3 = await installHost('claude', { repoRoot: REPO_ROOT, run: none.run, env: { USERPROFILE: home } });
  assert.equal(r3.ok, false);
  assert.match(r3.steps[0].detail, /claude/);
});

test('addClaudeAllow：保留原有设置、不重复加、坏 JSON 不碰', () => {
  const home = tmp();
  const file = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ model: 'x', permissions: { allow: ['Bash(ls)'], deny: ['y'] } }));
  addClaudeAllow(home);
  addClaudeAllow(home);
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.model, 'x');
  assert.deepEqual(s.permissions.deny, ['y']);
  assert.deepEqual(s.permissions.allow, ['Bash(ls)', 'mcp__ccd_session_mgmt__get_session']);
  fs.writeFileSync(file, '{ broken');
  assert.equal(addClaudeAllow(home).status, 'failed');
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('dsh：链接安装仓库里的 dsh-bridge；“已存在”当作装好', async () => {
  const f = fakeRun();
  const r = await installHost('dsh', { repoRoot: REPO_ROOT, run: f.run });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(f.calls.includes(`dsh plugin --profile desktop add ${path.join(REPO_ROOT, 'dsh-bridge')}`));
  const g = fakeRun({ 'dsh plugin': { code: 1, stderr: 'plugin already exists' } });
  assert.equal((await installHost('dsh', { repoRoot: REPO_ROOT, run: g.run })).ok, true);
});

test('/api/connect/install：只认能装的宿主；把结果和要用户做的步骤交回页面', async () => {
  const seen = [];
  const ctx = await startHub({ config: { installHost: async (host) => { seen.push(host); return { ok: true, steps: [{ text: 'x', status: 'done' }], next: ['重开 App'] }; } } });
  try {
    const r = await ctx.post('/api/connect/install', { host: 'antigravity' });
    assert.equal(r.body.status, 'done');
    assert.deepEqual(r.body.next, ['重开 App']);
    assert.deepEqual(seen, ['antigravity']);
    assert.equal((await ctx.post('/api/connect/install', { host: 'zcode' })).status, 400);
    assert.equal((await ctx.post('/api/connect/install', { host: 'calc.exe' })).status, 400);
    const c = await ctx.post('/api/connect', undefined, { method: 'GET', raw: '' });
    const t = Object.fromEntries(c.body.hosts.map((h) => [h.host, h.installable]));
    assert.equal(t.antigravity, true);
    assert.equal(t.zcode, false);
  } finally { await ctx.stop(); }
});
