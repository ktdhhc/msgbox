// ui-03.test.js — 概览票：待办三类、宿主卡状态与版本判断、前五个会话的排序与跳转，
// 以及页面依赖的 /api/overview 宿主表（桥版本、仓库版本、事件桥标记）与 phases。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, createClock } from './helpers/hub.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const js = fs.readFileSync(path.join(root, 'src', 'ui', 'app.js'), 'utf8');

test('app.js 概览视图：待办三类、宿主卡、前五个会话与跳转', () => {
  const start = js.indexOf('视图 1/6 · 概览');
  const end = js.indexOf('视图 2/6 · 会话');
  assert.ok(start >= 0 && end > start, '找不到概览视图区');
  const ov = js.slice(start, end);

  // 不再用占位面板；待办、宿主、会话三段都出现。
  assert.doesNotMatch(ov, /placeholderPanel\(/);
  assert.match(ov, /function viewOverview\(/);
  assert.match(ov, /没有待办/);
  assert.match(ov, /被扣下/);
  assert.match(ov, /给你的/);
  assert.match(ov, /class="host-grid"/);
  assert.match(ov, /class="host-card/);
  assert.match(ov, /class="sessline"/);

  // 未读口径复用 04 的 inboxPendingCount（pending / notified 才算，已完成不算）。
  assert.match(ov, /inboxPendingCount\(data\)/);
  assert.match(ov, /n\.status !== 'done'/);

  // 等待数量来自 getSessions() 的当前阶段。
  assert.match(ov, /const sessions = getSessions\(\)/);
  assert.match(ov, /sessions\.filter\(\(s\) => s\.phase === 'waiting'\)/);

  // 紧急度排序：waiting → running → paused → offline → stopped，取前 5。
  assert.match(ov, /const OVERVIEW_RANK = \{ waiting: 0, running: 1, paused: 2, offline: 3, stopped: 4 \}/);
  assert.match(ov, /\(OVERVIEW_RANK\[a\.phase\] \?\? 9\) - \(OVERVIEW_RANK\[b\.phase\] \?\? 9\)/);
  assert.match(ov, /\.slice\(0, 5\)/);
  // 不能照抄原型里 `rank[...] || 9`：waiting 的 0 会被当成 9，等处理的会话反而排到最后。
  assert.doesNotMatch(ov, /OVERVIEW_RANK\[a\.phase\] \|\| 9/);

  // 宿主卡状态只看 overview 宿主表：事件桥不算派活桥在线，桥比仓库旧才算有新版。
  assert.match(ov, /const hosts = \(Array\.isArray\(data\.table\) \? data\.table : \[\]\)\.filter\(\(h\) => h && h\.via !== 'webhook'\)/);
  assert.match(ov, /bridges\.filter\(\(b\) => !b\.eventsOnly\)/);
  assert.match(ov, /label: '未接入'/);
  assert.match(ov, /label: '离线'/);
  assert.match(ov, /label: '有新版'/);
  assert.match(ov, /label: '在线'/);
  assert.match(ov, /overviewVerCmp\(on\.version, latest\) < 0/);
  assert.match(ov, /const n = sessions\.filter\(\(s\) => s\.host === h\.host\)\.length/);
  assert.doesNotMatch(ov, /doctor|latestVersion|installedVersion|webhookConfigured/i,
    '概览不能用 doctor 的 CLI 门槛字段，也不因 Webhook 未配置加提醒');

  // 点击：给你的 / 被扣下进「给你的」；等待会话与会话行开抽屉；宿主卡选中宿主进「接入」。
  assert.match(ov, /onAction\('overview\.go', \(el\) => go\(el\.dataset\.view\)\)/);
  assert.equal((ov.match(/data-act="overview\.go" data-view="inbox"/g) || []).length, 2,
    '「给你的」和「被扣下」两张卡都要进给你的');
  assert.match(ov, /data-view="sessions">全部 \$\{sessions\.length\} 个 →/);
  assert.match(ov, /data-view="connect">接入 →/);
  assert.match(ov, /onAction\('overview\.host', \(el\) => \{/);
  assert.match(ov, /state\.hostSel = el\.dataset\.host \|\| '';/);
  assert.match(ov, /go\('connect'\);/);
  assert.match(ov, /data-act="overview\.open-session"/);
  assert.match(ov, /onAction\('overview\.open-session', \(el\) => openSession\(el\.dataset\.ref\)\)/);

  // 空态：没有会话时给接入入口；后端标题和地址都转义。
  assert.match(ov, /还没有会话/);
  assert.match(ov, /接入宿主/);
  assert.match(ov, /esc\(waiting\[0\]\.title\)/);
  assert.match(ov, /esc\(s\.title\)/);
  assert.match(ov, /esc\(s\.ref\)/);
  assert.match(ov, /esc\(h\.name \|\| hostMeta\(h\.host\)\.name\)/);
});

// 把概览区里的两个纯函数取出来直接跑：宿主卡状态与版本判断不依赖 DOM。
function overviewHelpers() {
  const start = js.indexOf('function overviewVerCmp');
  const end = js.indexOf('/** 顶部待办');
  assert.ok(start >= 0 && end > start, '找不到概览版本的辅助函数');
  return new Function(
    `'use strict';${js.slice(start, end)}` +
    'return { overviewVerCmp, overviewHostState };',
  )();
}

test('宿主卡：事件桥在线不算在线，版本与仓库一致不算有新版', () => {
  const { overviewVerCmp, overviewHostState } = overviewHelpers();
  assert.equal(overviewVerCmp('0.4.9', '0.4.12'), -1);
  assert.equal(overviewVerCmp('0.4.12', '0.4.12'), 0);
  assert.equal(overviewVerCmp('0.4.13', '0.4.12'), 1);

  const state = (row) => overviewHostState(row).label;
  const main = (version, online = true) => ({ version, online, eventsOnly: false });

  // 没有桥：未接入。
  assert.equal(state({ bridges: [] }), '未接入');
  // 只有事件桥在线：派活桥不算在线。
  assert.equal(state({
    bridges: [{ version: '0.5.3', online: true, eventsOnly: true }], latest: '0.5.3',
  }), '离线');
  // 主桥在线且版本与仓库一致：在线（Codex 的 CLI 前置版本不参与）。
  assert.equal(state({ bridges: [main('0.4.6')], latest: '0.4.6' }), '在线');
  assert.equal(state({ bridges: [main('0.4.6')], latest: null }), '在线');
  // 主桥在线但比仓库旧：有新版。
  assert.equal(state({ bridges: [main('0.4.9')], latest: '0.4.12' }), '有新版');
  // 主桥离线、事件桥在线：离线。
  assert.equal(state({
    bridges: [main('0.4.9', false), { version: '0.4.9', online: true, eventsOnly: true }], latest: '0.4.9',
  }), '离线');
});

test('/api/overview 宿主表：桥版本、仓库版本与事件桥标记；waiting 来自 phases', async () => {
  const clock = createClock(1_000_000);
  const ctx = await startHub({ clock });
  try {
    // zcode 主桥在线，版本故意落后仓库。
    await ctx.post('/bridge/hello', {
      host: 'zcode', bridgeId: 'zcode-bridge', version: '0.0.1', capabilities: [],
    });
    // claude 只有事件桥在线：不能据此显示派活桥在线。
    await ctx.post('/bridge/hello', {
      host: 'claude', bridgeId: 'claude-events', version: '9.9.9', capabilities: ['events'],
    });
    // 一个在等审批的会话。
    await ctx.post('/bridge/event', {
      bridgeId: 'zcode-bridge',
      events: [{ type: 'session.needs_attention', session: 'zcode:sess_w', data: { kind: 'approval' } }],
    });

    const r = await ctx.post('/api/overview?limit=50', undefined, { method: 'GET', raw: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);

    const byHost = new Map(r.body.table.map((h) => [h.host, h]));
    const zcode = byHost.get('zcode');
    assert.equal(zcode.online, true);
    assert.equal(typeof zcode.latest, 'string');
    assert.match(zcode.latest, /^\d+\.\d+\.\d+$/, '仓库桥版本要能读到');
    assert.equal(zcode.bridges.find((b) => b.bridgeId === 'zcode-bridge').version, '0.0.1');
    assert.equal(zcode.bridges.find((b) => b.bridgeId === 'zcode-bridge').eventsOnly, false);

    const claude = byHost.get('claude');
    assert.equal(claude.online, false, '只有事件桥在线不算派活桥在线');
    assert.equal(claude.bridges.length, 1);
    assert.equal(claude.bridges[0].eventsOnly, true);

    // 五类宿主之外，Webhook 也在宿主表里；概览按 via 过滤掉它。
    assert.equal(byHost.get('webhook').via, 'webhook');

    assert.equal(r.body.phases['zcode:sess_w'].phase, 'waiting-you');
  } finally { await ctx.stop(); }
});
