// connect.test.js — 管理页「接入」：插件 README 拆成装法和局限、/api/connect 汇总、「测一下」。
import assert from 'node:assert/strict';
import test from 'node:test';
import { startHub, createClock } from './helpers/hub.js';
import { HUMAN_MARK, PLUGINS, REPO_ROOT, pluginDocs, repoVersion, splitSetup } from '../src/connect.js';

const get = (ctx, route) => ctx.post(route, undefined, { method: 'GET', raw: '' });

test('splitSetup：按段首字分到前提、安装、更新、卸载、备注；图例段落去掉', () => {
  const md = [
    '前提：hub 已启动。',
    '',
    `标了${HUMAN_MARK}的步骤要你做。`,
    '',
    '1. 第一步',
    '2. 第二步：',
    '',
    '   ```powershell',
    '   do thing',
    '   ```',
    '',
    '3. 第三步',
    '',
    '更新：重启即可。',
    '',
    '卸载：',
    '',
    '```powershell',
    'remove thing',
    '```',
    '',
    '日志在 x.log。',
  ].join('\n');
  const s = splitSetup(md);
  assert.equal(s.prereq, '前提：hub 已启动。');
  assert.match(s.install, /^1\. 第一步/);
  assert.match(s.install, /do thing/);
  assert.match(s.install, /3\. 第三步$/);
  assert.equal(s.update, '重启即可。');
  assert.match(s.uninstall, /remove thing/);
  assert.equal(s.notes, '日志在 x.log。');
  assert.doesNotMatch(JSON.stringify(s), /标了/);
});

test('仓库里每个插件都读得到版本、装法和局限，<仓库目录> 和 $PWD 换成本机路径，要人做的步骤有标记', () => {
  for (const p of PLUGINS) {
    assert.match(repoVersion(p) || '', /^\d+\.\d+\.\d+/, p.host);
    const d = pluginDocs(p);
    assert.ok(d, p.host);
    for (const k of ['install', 'update', 'uninstall', 'limits']) assert.ok(d[k], `${p.host} ${k}`);
    assert.doesNotMatch(JSON.stringify(d), /<仓库目录>|\$PWD/);
    assert.ok(d.install.includes(HUMAN_MARK) || d.update.includes(HUMAN_MARK), `${p.host} 没有标要人做的步骤`);
  }
  const z = pluginDocs(PLUGINS.find((p) => p.host === 'zcode'));
  assert.ok(z.install.includes(REPO_ROOT));
  const c = pluginDocs(PLUGINS.find((p) => p.host === 'claude'));
  assert.ok(c.install.includes(`"${REPO_ROOT}\\claude-bridge"`), c.install);
});

test('/api/connect：桥、版本、可切档位、事件桥、排队、文档和 Codex', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    await ctx.post('/bridge/hello', {
      host: 'dsh', bridgeId: 'dsh-bridge', version: '0.0.1', actions: ['list', 'send', 'mode'],
      events: ['events.idle'], modes: ['build', 'yolo', 'Bad Mode!'], hostPid: 4242,
    });
    // 心跳不丢掉握手时报的档位。
    await ctx.post('/bridge/pull', { bridgeId: 'dsh-bridge', waitMs: 0 });
    await ctx.post('/bridge/hello', { host: 'claude', bridgeId: 'claude-events', version: '0.4.3', capabilities: ['events'], events: ['events.idle'] });
    ctx.hub.submitTask({ host: 'zcode', action: 'list', input: {} });

    const r = await get(ctx, '/api/connect');
    assert.equal(r.status, 200);
    assert.equal(r.body.repo, REPO_ROOT);
    const by = Object.fromEntries(r.body.hosts.map((h) => [h.host, h]));

    const dsh = by.dsh;
    assert.equal(dsh.bridges[0].name, 'dsh 桥');
    assert.equal(dsh.bridges[0].kind, 'main');
    assert.deepEqual(dsh.bridges[0].modes, ['build', 'yolo']);
    assert.equal(dsh.declared, true);
    assert.match(dsh.repoVersion, /^\d+\./);
    assert.ok(dsh.docs.install.includes('dsh plugin'));
    assert.match(dsh.logPath, /dsh-bridge\.log$/);

    const claude = by.claude;
    assert.equal(claude.bridges[0].kind, 'events');
    assert.deepEqual(claude.expectedBridges.map((b) => b.bridgeId), ['claude-bridge', 'claude-events']);

    assert.equal(by.zcode.queued, 1);
    assert.equal(by.zcode.bridges.length, 0);
    assert.equal(by.webhook.via, 'webhook');
    assert.equal(by.webhook.docs, null);
    assert.equal(by.codex.via, 'bridge');
    assert.ok(by.codex.docs.install.includes('install.mjs'));
    assert.match(by.codex.logPath, /codex-bridge.log$/);

    // 侧栏用的宿主表带仓库版本和事件桥标记。
    const o = await get(ctx, '/api/overview?limit=5');
    const t = Object.fromEntries(o.body.table.map((h) => [h.host, h]));
    assert.equal(t.dsh.latest, dsh.repoVersion);
    assert.equal(t.claude.bridges[0].eventsOnly, true);
    assert.equal(t.claude.online, false);
  } finally { await ctx.stop(); }
});

test('/api/connect/test：桥不在线不派活；在线时派只读 list 并等回执', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  try {
    const off = await ctx.post('/api/connect/test', { host: 'zcode' });
    assert.equal(off.body.status, 'offline');
    assert.equal((await get(ctx, '/api/connect')).body.hosts.find((h) => h.host === 'zcode').queued, 0);

    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'zcode-bridge', version: '0.4.5', actions: ['list'], events: [] });
    const pending = ctx.post('/api/connect/test', { host: 'zcode' });
    let task = null;
    for (let i = 0; i < 50 && !task; i++) {
      const p = await ctx.post('/bridge/pull', { bridgeId: 'zcode-bridge', waitMs: 0 });
      task = p.body.tasks?.[0] ?? null;
      if (!task) await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(task.action, 'list');
    assert.deepEqual(task.input, { limit: 1 });
    await ctx.post('/bridge/result', { bridgeId: 'zcode-bridge', taskId: task.taskId, ok: true, result: { sessions: [{ session: 'zcode:s1' }] } });
    const r = await pending;
    assert.equal(r.body.status, 'done');
    assert.equal(r.body.count, 1);
    assert.equal(typeof r.body.ms, 'number');

    const unsupported = await ctx.post('/api/connect/test', { host: 'nope!' });
    assert.equal(unsupported.status, 400);
  } finally { await ctx.stop(); }
});

test('/api/connect/test：等不到桥来领就作废，不留到以后再执行', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000), config: { connectTestWaitMs: 80 } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'zcode-bridge', actions: ['list'], events: [] });
    const r = await ctx.post('/api/connect/test', { host: 'zcode' });
    assert.equal(r.body.status, 'timeout');
    assert.equal(r.body.claimed, false);
    const p = await ctx.post('/bridge/pull', { bridgeId: 'zcode-bridge', waitMs: 0 });
    assert.deepEqual(p.body.tasks, []);
  } finally { await ctx.stop(); }
});
