// ui-08.test.js — 高级与调试：真实事件的 wake 字段映射（不是原型的 verdict）、四段筛选、
// 18 种叫醒结论术语、当前阶段复用 getSessions/phaseOf，以及后端 /api/overview 的字段口径。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeWebhook } from './helpers/fake-webhook.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const js = fs.readFileSync(path.join(root, 'src', 'ui', 'app.js'), 'utf8');

function advancedRegion() {
  const start = js.indexOf('视图 6/6 · 高级与调试');
  const end = js.indexOf('交互区：事件委托');
  assert.ok(start >= 0 && end > start, '找不到高级与调试的视图区');
  return js.slice(start, end);
}

test('高级视图：事件表、四段筛选、真实 wake 与筛选空态', () => {
  const region = advancedRegion();

  // 事件取自 /api/overview 的真实 events，按时间新→旧；结论读 wake，不读原型的 verdict。
  assert.match(region, /state\.overview && state\.overview\.events/);
  assert.match(region, /\.sort\(\(a, b\) => \(Number\(b\.at\) \|\| 0\) - \(Number\(a\.at\) \|\| 0\)\)/);
  assert.match(region, /const code = e\.wake;/);
  assert.doesNotMatch(region, /\.verdict\b/, '真实事件没有 verdict 字段');

  // 原型四段筛选：全部 / 提醒类 / 被扣下 / 桥上下线。
  assert.match(region, /data-act="advanced\.filter"/);
  for (const [k, label] of [
    ['all', '全部'], ['wake', '提醒类'], ['held', '被扣下'], ['bridge', '桥上下线'],
  ]) assert.ok(region.includes(`seg('${k}', '${label}')`), `缺少筛选段：${label}`);
  assert.match(region, /WAKE_REMIND\.has\(e\.wake\)/);
  assert.match(region, /e\.wake === 'held'/);
  assert.match(region, /String\(e\.type \|\| ''\)\.startsWith\('bridge\.'\)/);
  assert.match(region, /state\.advFilter = el\.dataset\.filter \|\| 'all'/);

  // 表头与空态。
  assert.match(region, /<table class="etable">/);
  for (const head of ['时间', '#', '会话', '事件（原始类型）', 'hub 的结论']) {
    assert.ok(region.includes(`<th>${head}</th>`), `缺少表头：${head}`);
  }
  assert.match(region, /没有符合筛选的事件/);
  assert.match(region, /class="sec-note">\$\{shown\.length\} \/ \$\{all\.length\} 条/);

  // 事件说明与结论都从真实事件拼出来。
  assert.match(region, /advEventNote\(e\)/);
  assert.match(region, /const \[label, tone, why\] = advWake\(e\)/);
  assert.match(region, /hhmm\(e\.at\)/);
  assert.match(region, /ago\(e\.at\)/);
});

test('高级视图：18 种叫醒结论术语，键与后端结论一致，折叠状态可保持', () => {
  const region = advancedRegion();
  const start = region.indexOf('const WAKE = {');
  const end = region.indexOf('};', start);
  assert.ok(start >= 0 && end > start, '找不到 WAKE 术语表');
  const block = region.slice(start, end);
  const keys = [...block.matchAll(/^ {2}'?([a-z-]+)'?: \[/gm)].map((m) => m[1]);

  // 后端真实会写入 wake 的结论（含兜底前的历史结论）共 18 种，与旧版前端一致。
  assert.deepEqual(keys, [
    'woke', 'woke-retry', 'stale-woke', 'stale-resolved', 'paused', 'no-interest',
    'absorbed', 'debounced', 'queued', 'gave-up', 'unconfigured', 'no-session',
    'type-not-wake', 'internal', 'peer', 'user', 'held', 'stale-peer',
  ]);
  assert.equal(keys.length, 18);
  for (const copy of ['叫醒了', '兜底叫醒', '暂停，没叫醒', '已去重', '送进对方会话', '被扣下']) {
    assert.ok(block.includes(copy), `术语缺少文案：${copy}`);
  }

  // 18 种之外的 stale-* 兜底结论有兜底展示；旧事件没有结论时也有说明。
  assert.match(region, /code\.startsWith\('stale-'\)/);
  assert.match(region, /兜底未叫醒/);
  assert.match(region, /hub 开始记录结论之前/);

  // 术语折叠区展示全部术语，展开状态由共享折叠机制按 data-fold 还原。
  assert.match(region, /Object\.values\(WAKE\)/);
  assert.match(region, /<details class="fold" data-fold="advanced-terms"/);
  assert.match(js, /function captureFolds\(/);
  assert.match(js, /function restoreFolds\(/);
});

test('高级视图：阶段列表复用 getSessions/phaseOf，标题、地址、说明都转义', () => {
  const region = advancedRegion();
  assert.match(region, /const sessions = getSessions\(\)/);
  assert.match(region, /const p = phaseOf\(s\)/);
  assert.match(region, /chip\(p\.label, p\.tone, p\.why\)/);
  assert.match(region, /会话现在的阶段/);
  assert.match(region, /还没有会话记录/);

  // XSS：会话标题/地址、事件类型、编号、说明、术语说明一律走 esc。
  for (const expr of [
    'esc(name)', 'esc(e.type)', 'esc(e.id)', 'esc(advEventNote(e))',
    'esc(s.title)', 'esc(s.ref)', 'esc(why)',
  ]) assert.ok(region.includes(`\${${expr}}`), `缺少转义：${expr}`);
});

test('/api/overview 事件带 wake（不是 verdict）与 phases，前端结论按真实字段映射', async () => {
  // 有 webhook 管线才会跑叫醒决策、把结论写进事件 wake（与 ui.test.js 同一套脚手架）。
  const fake = await startFakeWebhook();
  const ctx = await startHub({ clock: createClock(5_000_000), webhook: { url: fake.url, key: 'k' } });
  try {
    await ctx.post('/bridge/hello', { host: 'zcode', bridgeId: 'zcode-bridge', version: '9.9.9', capabilities: [] });
    await ctx.post('/api/watch', { session: 'zcode:sess_a', on: ['done'] });
    await ctx.post('/bridge/event', {
      bridgeId: 'zcode-bridge',
      events: [{ type: 'session.idle', session: 'zcode:sess_a', data: { kind: 'stop', background: 2 } }],
    });
    await ctx.post('/bridge/event', {
      bridgeId: 'zcode-bridge',
      events: [{ type: 'bridge.offline', session: 'zcode:sess_a', data: {} }],
    });
    // 叫醒决策是 fire-and-forget，给它一拍。
    await new Promise((r) => setTimeout(r, 50));

    const r = await ctx.post('/api/overview?limit=50', undefined, { method: 'GET', raw: '' });
    assert.equal(r.status, 200);
    const idle = r.body.events.find((e) => e.type === 'session.idle' && e.sessionRef === 'zcode:sess_a');
    assert.equal(idle.wake, 'paused');
    assert.ok(!('verdict' in idle), '后端事件只有 wake，没有 verdict');
    const offline = r.body.events.find((e) => e.type === 'bridge.offline');
    assert.equal(offline.wake, 'type-not-wake');
    // 阶段列表要的 phases 也在同一响应里。
    assert.equal(r.body.phases['zcode:sess_a'].phase, 'paused');
  } finally {
    await ctx.stop();
    await fake.stop();
  }
});
