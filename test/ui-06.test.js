// ui-06.test.js — 接入页接线的静态口径：四步、宿主分组、主按钮优先级、Codex 版本语义、
// 安装/测试结果原样展示与转义；并用测试 Hub 验证页面依赖的 /api/connect 字段。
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

/** 取某两个函数/标记之间的源码，避免整区断言互相串味。 */
const between = (from, to) => {
  const a = section.indexOf(from);
  const b = section.indexOf(to);
  assert.ok(a >= 0 && b > a, `找不到片段：${from} … ${to}`);
  return section.slice(a, b);
};

test('接入区：四步、宿主分组、Webhook 入口与具名动作', () => {
  for (const step of ['前置条件检查', '安装/更新插件', '确认在线', '测试连通']) {
    assert.ok(section.includes(step), `缺少步骤：${step}`);
  }
  for (const action of [
    'connect.select', 'connect.reload', 'connect.install', 'connect.test',
    'connect.copy-market', 'connect.copy-install', 'connect.copy-prompt',
  ]) {
    assert.ok(section.includes(`onAction('${action}'`), `缺少动作：${action}`);
  }
  assert.match(section, /本机检测到的宿主/);
  assert.match(section, /未检测到的宿主/);
  assert.match(section, /其他方式/);
  assert.match(section, /data-host="webhook"/);
  assert.match(section, /setNavCount\('connect'/);
  // 自动刷新时选中宿主与折叠状态由 state.hostSel 和 data-fold 保持
  assert.match(section, /state\.hostSel/);
  assert.match(section, /data-fold="connect-diagnose"/);
  assert.match(section, /data-fold="connect-undetected"/);
});

test('主按钮优先级：未安装→安装，插件落后→更新，其余可修复项→修复；ZCode 复制市场路径', () => {
  const fn = between('function connectMainAction', 'function connectStateInfo');
  const install = fn.indexOf("label: '一键安装'");
  const update = fn.indexOf("label: '一键更新'");
  const fix = fn.indexOf("label: '一键修复'");
  assert.ok(install >= 0, '缺少一键安装');
  assert.ok(update > install, '一键更新应在一键安装之后判断');
  assert.ok(fix > update, '一键修复应在最后');
  assert.match(fn, /action: 'install'/);
  assert.match(fn, /action: 'update'/);
  assert.match(fn, /action: 'fix'/);
  assert.match(fn, /zcode/);
  assert.match(fn, /复制市场路径/);
});

test('Codex 版本语义：插件状态只看逐项检查，桥新版只和仓库桥版本比较', () => {
  const outdated = between('function connectOutdated', 'function connectFixable');
  assert.doesNotMatch(outdated, /latestVersion|installedVersion/, '不能用 HostResult 顶层版本判断插件新版');
  assert.match(outdated, /repoVersion/);
  assert.match(outdated, /connectVersionLess/);

  const installed = between('function connectInstalled', 'function connectVersionLess');
  for (const id of ['codex.skill-missing', 'codex.mcp-missing', 'codex.skill', 'codex.mcp']) {
    assert.ok(installed.includes(id), `缺少逐项检查：${id}`);
  }
  assert.match(section, /codex\.cli/);
  // 顶层 installedVersion / latestVersion 只出现在诊断里，并标明是 CLI 前置
  assert.match(section, /Codex CLI（前置，非桥版本）/);
});

test('安装/测试：apiFull 保留 200+ok:false，状态字段原样展示，执行中禁用', () => {
  assert.match(section, /apiFull\('\/api\/connect\/install'/);
  assert.match(section, /apiFull\('\/api\/connect\/test'/);
  assert.doesNotMatch(section, /[^l]api\('\/api\/connect\/(?:install|test)'/);
  for (const key of ['status', 'steps', 'manualSteps', 'errorCode', 'message']) {
    assert.ok(section.includes(key), `安装结果缺少字段：${key}`);
  }
  assert.match(section, /phase: 'running'/);
  assert.match(section, /disabled/);
  assert.match(section, /result\.ok === true && status === 'done'/, '只有 done 才算成功');
  for (const status of ['offline', 'unsupported', 'busy', 'timeout', 'expired', 'failed']) {
    assert.ok(section.includes(`'${status}'`), `缺少测试状态：${status}`);
  }
  assert.doesNotMatch(section, /Math\.random/, '不能用随机耗时');
  assert.match(section, /loadConnect\(\{ doctor: true \}\)/, '安装后要重读体检');
  assert.match(section, /JSON\.stringify\(\{ host, action \}\)/, '提交 {host, action}');
});

test('后端文本一律转义后拼进 HTML', () => {
  for (const expr of [
    'esc(c.label)', 'esc(c.detail)', 'esc(c.fixHint)',
    'esc(s.step)', 'esc(s.detail)', 'esc(item.name)', 'esc(st.line)',
  ]) {
    assert.ok(section.includes(expr), `缺少转义：${expr}`);
  }
});

test('GET /api/connect：页面需要的宿主、版本、文档与日志字段', async () => {
  const ctx = await startHub();
  try {
    const r = await ctx.post('/api/connect', undefined, { method: 'GET', raw: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(typeof r.body.repo, 'string');
    assert.equal(typeof r.body.port, 'number');
    for (const host of ['zcode', 'claude', 'dsh', 'antigravity', 'codex']) {
      const h = r.body.hosts.find((x) => x.host === host);
      assert.ok(h, `缺少宿主：${host}`);
      assert.equal(typeof h.name, 'string');
      assert.ok(Array.isArray(h.bridges));
      assert.ok(Array.isArray(h.expectedBridges));
      assert.ok('actions' in h);
      assert.ok(Array.isArray(h.events));
      assert.ok('repoVersion' in h);
      assert.ok('logPath' in h);
      assert.ok(h.docs && typeof h.docs.install === 'string', `${host} 缺少 README 装法`);
      assert.ok(h.docs && typeof h.docs.limits === 'string', `${host} 缺少 README 局限`);
    }
    const webhook = r.body.hosts.find((x) => x.host === 'webhook');
    assert.ok(webhook, '缺少 Webhook 入口');
    assert.equal(webhook.via, 'webhook');
  } finally { await ctx.stop(); }
});

// ---- 行为断言：把接入区抽出来在最小依赖桩上跑，验证跨宿主测试中的禁用与反馈 ----

function loadConnectView() {
  const a = js.indexOf('视图 4/6 · 接入');
  const b = js.indexOf('视图 5/6 · 身份');
  const section = js.slice(js.lastIndexOf('/*', a), js.lastIndexOf('/*', b));
  const toasts = [];
  const calls = [];
  const actions = new Map();
  const deps = {
    console: { warn() {}, error() {} },
    esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    hostMeta: (key) => ({ name: key, avatar: '?', color: 'codex' }),
    avatar: (ref) => `<span class="avatar">${ref}</span>`,
    chip: (text, tone) => `<span class="chip ${tone || ''}">${text}</span>`,
    ago: () => '刚刚',
    hhmm: () => '12:00',
    state: {
      hostSel: 'zcode', overview: { webhookConfigured: false }, port: 47906, view: 'connect', gate: null,
    },
    setNavCount() {},
    toast: (text) => toasts.push(String(text)),
    copy() {},
    apiFull: async (path, init) => {
      calls.push({ path, init });
      return { httpStatus: 200, ok: true, body: {} };
    },
    renderView() {},
    renderAll() {},
    stopPolling() {},
    setHubStatus() {},
    onAction: (name, fn) => actions.set(name, fn),
  };
  const names = Object.keys(deps);
  const factory = new Function(...names,
    `${section}\nreturn { connectState, viewConnect, runConnectTest };`);
  const api = factory(...names.map((name) => deps[name]));
  return { api, deps, toasts, calls };
}

const connectCheck = (id, level, label, detail, fixable = false, fixHint = null) => ({
  id, level, label, detail, fixable, fixHint,
});

/** 两个宿主的最小真实形状：zcode 离线、codex 在线且插件齐全。 */
function connectFixture() {
  const host = (key, name, extra = {}) => ({
    host: key, name, via: 'bridge', repoVersion: '0.4.5', pluginName: `${key}-bridge`,
    bridges: [], expectedBridges: [], declared: true, actions: ['list'], events: [],
    docs: { install: '1. 安装' }, logPath: null, companion: null, ...extra,
  });
  return {
    connect: {
      ok: true,
      now: 1,
      port: 47906,
      repo: 'D:\\repo',
      hosts: [
        host('zcode', 'ZCode'),
        host('codex', 'Codex'),
        { host: 'webhook', name: 'Webhook 接入', via: 'webhook', bridges: [], expectedBridges: [], actions: [], events: [] },
      ],
    },
    doctor: {
      ok: true,
      level: 'warn',
      generatedAt: '2026-12-11T08:00:00.000Z',
      common: [],
      webhook: { checks: [] },
      hosts: [
        {
          host: 'zcode', detected: true, installed: true, online: false,
          latestVersion: '0.4.5', installedVersion: '0.4.5', canAutoInstall: false,
          checks: [connectCheck('zcode.bridge', 'warn', '桥在线', '桥未在线')], manualSteps: [],
        },
        {
          host: 'codex', detected: true, installed: true, online: true,
          latestVersion: '0.172.0', installedVersion: '0.172.0', canAutoInstall: true,
          checks: [
            connectCheck('codex.cli', 'ok', 'Codex CLI', 'codex-cli 0.172.0'),
            connectCheck('codex.skill', 'ok', '技能文件', '已安装'),
            connectCheck('codex.mcp', 'ok', 'MCP 登记', '已登记'),
            connectCheck('codex.bridge', 'ok', '桥在线', '桥在线'),
          ],
          manualSteps: [],
        },
      ],
    },
  };
}

const testButtons = (html) => [...html.matchAll(/<button[^>]*data-act="connect\.test"[^>]*>/g)].map((m) => m[0]);

test('跨宿主测试中：两个测试入口都禁用并提示，陈旧点击不再静默', async () => {
  const { api, deps, toasts, calls } = loadConnectView();
  const { connect, doctor } = connectFixture();
  api.connectState.data = connect;
  api.connectState.doctor = doctor;
  api.connectState.loadedAt = Date.now();
  api.connectState.doctorAt = Date.now();
  deps.state.hostSel = 'zcode';

  // 正在测 Codex，却切到 ZCode 详情：两个入口都应禁用并提示 Codex。
  api.connectState.test = { host: 'codex', phase: 'running', result: null };
  const pending = api.viewConnect();
  const buttons = testButtons(pending);
  assert.equal(buttons.length, 2, '详情头部和第 4 步各有一个测试按钮');
  for (const tag of buttons) assert.match(tag, /disabled/, '任何宿主测试中，两个入口都要禁用');
  assert.ok(pending.includes('正在测试 Codex，请稍候'), '要显示正在测哪个宿主');
  assert.equal(pending.split('正在测试 Codex，请稍候').length - 1, 2, '两个入口各自提示');

  // 陈旧点击（例如按钮刚被替换前的点击）也不能静默：不发 POST，但要有 Toast。
  await api.runConnectTest('zcode');
  assert.equal(calls.some((c) => c.path === '/api/connect/test'), false, '不应再发 POST');
  assert.ok(toasts.some((t) => t.includes('正在测试 Codex，请稍候')), `要 Toast 反馈：${toasts.join(' | ')}`);

  // 正在测的就是当前宿主：两个入口显示测试中，第 4 步有 spinner。
  api.connectState.test = { host: 'zcode', phase: 'running', result: null };
  const same = api.viewConnect();
  assert.equal((same.match(/测试中…/g) || []).length, 2, '两个入口都显示测试中');
  assert.ok(same.includes('正在让宿主回一句话'));

  // 没有测试在跑：两个入口恢复可用。
  api.connectState.test = null;
  const idle = api.viewConnect();
  for (const tag of testButtons(idle)) assert.doesNotMatch(tag, /disabled/);
});

test('宿主一键重启、兜底提示词与两步确认：首次点击不直接发 POST，未在线显示兜底栏', async () => {
  assert.match(section, /onAction\('connect\.host-action'/);
  assert.match(section, /apiFull\('\/api\/connect\/host-action'/);
  assert.match(section, /复制给 Agent 的提示词/);
  assert.match(section, /install-and-restart/);

  const { api, deps, calls } = loadConnectView();
  const { connect, doctor } = connectFixture();
  api.connectState.data = connect;
  api.connectState.doctor = doctor;
  api.connectState.loadedAt = Date.now();
  api.connectState.doctorAt = Date.now();
  deps.state.hostSel = 'zcode';

  const html = api.viewConnect();
  assert.ok(html.includes('打开市场目录'), 'ZCode 应提供打开市场目录按钮');
  assert.ok(html.includes('重启 ZCode'), '已检测到的宿主应提供重启按钮');
  assert.ok(html.includes('复制给 Agent 的提示词'), '未在线时应前置兜底提示词条');
  assert.equal(calls.some((c) => c.path === '/api/connect/host-action'), false);
});
