// ui-01.test.js — 新版外壳的静态口径：CSP 下不引内联脚本/外部资源、标题与原型删改、
// app.js 固定分区、共享入口和六个视图各自的动作注册。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'src', 'ui', 'app.js'), 'utf8');

test('index.html：标题、外链脚本、无内联脚本/事件/外部资源', () => {
  assert.match(html, /<title>msgbox 控制台<\/title>/);
  assert.match(html, /<script src="\/ui\/app\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, '不能有内联 <script>');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '不能有 onclick 之类内联事件');
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["'](?:https?:)?\/\//i, '不能引用外部资源');
  assert.doesNotMatch(html, /url\(\s*["']?(?:https?:)?\/\//i, 'CSS 不能引用外部资源');
});

test('index.html：原型外壳、全量主题/窄屏样式，去掉演示下拉和假数据标签', () => {
  assert.match(html, /<nav class="nav" id="nav" aria-label="主导航"><\/nav>/);
  assert.match(html, /<main class="view" id="view"><\/main>/);
  assert.match(html, /id="drawer"/);
  assert.match(html, /id="toasts" role="status" aria-live="polite"/);
  assert.match(html, /id="hubPort"/);
  assert.match(html, /id="themeBtn"/);
  assert.match(html, /\[data-theme="dark"\]/);
  assert.match(html, /@media \(max-width: 860px\)/);
  assert.match(html, /--host-zcode/);
  assert.doesNotMatch(html, /演示场景|原型 · 假数据/);
});

test('app.js：固定分区、共享函数清单、六个视图各自注册动作', () => {
  for (const marker of [
    '共享层', '数据层',
    '视图 1/6 · 概览', '视图 2/6 · 会话', '视图 3/6 · 给你的',
    '视图 4/6 · 接入', '视图 5/6 · 身份', '视图 6/6 · 高级与调试',
    '交互区',
  ]) assert.ok(js.includes(marker), `缺少分区：${marker}`);

  for (const fn of [
    'function esc(', 'async function api(', 'async function apiFull(',
    'function toast(', 'async function copy(', 'function ago(', 'function hhmm(',
    'function avatar(', 'function chip(', 'function onAction(', 'function dispatchAction(',
    'function getSessions(', 'function openSession(', 'function markEditing(',
    'function setNavCount(',
  ]) assert.ok(js.includes(fn), `缺少共享函数：${fn}`);

  const viewStart = js.indexOf('视图 1/6 · 概览');
  const interactStart = js.indexOf('交互区：事件委托');
  assert.ok(viewStart >= 0 && interactStart > viewStart, '找不到视图区/交互区分界');
  const parts = js.slice(viewStart, interactStart).split(/视图 [1-6]\/6 · /);
  assert.equal(parts.length, 7, '六个视图区应各有一个显著注释');
  for (const part of parts.slice(1)) assert.match(part, /onAction\(/, '每个视图区都要注册具名动作');

  assert.match(js, /target\.closest\('\[data-act\]'\)/);
  assert.match(js, /history\.replaceState/);
  assert.match(js, /sessionStorage/);
  assert.match(js, /localStorage/);
  assert.match(js, /setInterval\(/);
  assert.match(js, /data-edit-region/);
  assert.match(js, /NAV_COUNT_KEYS = new Set\(\['sessions', 'inbox', 'connect'\]\)/);
  assert.match(js, /navCounts\.get\(n\.count\)/);
  assert.match(js, /count: 'sessions'/);
  assert.match(js, /count: 'inbox'/);
  assert.match(js, /count: 'connect'/);
  assert.doesNotMatch(js, /sess_9f2a41|local_7773ced0|演示场景/);
});
