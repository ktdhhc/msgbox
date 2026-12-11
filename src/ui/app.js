// msgbox 控制台（新版外壳）：令牌从链接 #token=… 读入 sessionStorage 后立即从地址栏抹掉。
//
// 本文件固定分区，后续票据只在各自视图区填充，不重排全文件：
//   共享层 → 数据层 → 六个视图区 → 交互区
//
// 共享函数清单（各视图直接复用，不要复制）：
//   选择器/转义：$、$$、esc
//   鉴权与请求：readToken、token、api、apiFull、ApiError
//   提示与剪贴板：toast、copy
//   时间：ago、hhmm、fmtNow
//   展示片段：hostOf、hostMeta、avatarOf、avatar、tagOf、chip、placeholderPanel
//   动作：onAction、dispatchAction
//   编辑保护：markEditing、unmarkEditing（容器写 data-edit-region 声明编辑区）
//   导航计数：setNavCount(key, n)，key 只认 sessions / inbox / connect；0 或不设则不显示
//   外壳：loadTheme、applyTheme、renderNav、renderView、renderAll、setHubStatus
//   数据层：refresh、startPolling、stopPolling、getSessions、openSession、closeSession
'use strict';

/* ============================================================================
 * 共享层：令牌、请求、转义、提示、复制、时间、展示片段、动作注册、编辑保护
 * ========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const TOKEN_KEY = 'msgbox.token';
const THEME_KEY = 'msgbox.theme';

/** HTML 转义：所有来自后端的文本拼进 innerHTML 前都要过这一道。 */
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---- 令牌与请求 -------------------------------------------------------------

/** 从 #token=… 读入并立即抹掉地址栏；没有链接令牌时沿用本标签页的 sessionStorage。 */
function readToken() {
  const m = /(?:^|[#&])token=([^&]+)/.exec(location.hash);
  if (m) {
    let t = m[1];
    try { t = decodeURIComponent(t); } catch { /* 保留原文 */ }
    try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* 忽略 */ }
    history.replaceState(null, '', location.pathname);
    return t;
  }
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}
const token = readToken();

/** 请求失败：保留 HTTP 状态和完整响应体，供视图按需读取结构化字段。 */
class ApiError extends Error {
  constructor(message, { httpStatus = 0, body = null, code = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.httpStatus = httpStatus;
    this.body = body;
    this.code = code;
  }
}

function requestHeaders(init = {}) {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'Content-Type': 'application/json',
    ...(init.headers || {}),
  };
}

/**
 * 不把 HTTP 200 + ok:false 当成功：原样返回 { httpStatus, ok, body }。
 * 安装接口要读的 body.status / body.steps / body.manualSteps / body.errorCode /
 * body.message 都在这里保留，06 用它展示真实安装结果，不只抛一句通用错误。
 */
async function apiFull(path, init = {}) {
  const res = await fetch(path, { ...init, headers: requestHeaders(init) });
  let body = {};
  try { body = await res.json(); } catch { body = {}; }
  return { httpStatus: res.status, ok: res.ok && body.ok !== false, body };
}

/** 常规请求：成功返回响应体；HTTP 非 2xx 或 ok:false 抛 ApiError（body 完整保留）。 */
async function api(path, init = {}) {
  const r = await apiFull(path, init);
  if (!r.ok) {
    const body = r.body || {};
    const err = body.error && typeof body.error === 'object' ? body.error : null;
    const code = (err && err.code) || (typeof body.error === 'string' ? body.error : '')
      || body.errorCode || `http-${r.httpStatus}`;
    const message = body.message || (err && err.message) || code;
    throw new ApiError(String(message), { httpStatus: r.httpStatus, body, code: String(code) });
  }
  return r.body;
}

// ---- 提示与剪贴板 -----------------------------------------------------------

/** 后端文本一律走 textContent，含 HTML 也只显示成文字。 */
function toast(text) {
  const box = $('#toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = String(text == null ? '' : text);
  box.append(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 320);
  }, 2400);
}

async function copy(text) {
  const value = String(text == null ? '' : text);
  try {
    await navigator.clipboard.writeText(value);
    toast('已复制');
    return true;
  } catch { /* 浏览器没给剪贴板权限，走下面的兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('copy-failed');
    toast('已复制');
    return true;
  } catch {
    toast('浏览器不让写剪贴板，请手动选中复制');
    return false;
  }
}

// ---- 时间 -------------------------------------------------------------------

function ago(ts, now = Date.now()) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

function hhmm(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtNow() {
  return new Date().toTimeString().slice(0, 8);
}

// ---- 展示片段 ---------------------------------------------------------------

const HOST_META = {
  zcode: { name: 'ZCode', avatar: 'Z', color: 'zcode' },
  claude: { name: 'Claude Code', avatar: 'C', color: 'claude' },
  dsh: { name: 'DeepSeek Harness', avatar: 'D', color: 'dsh' },
  antigravity: { name: 'Antigravity', avatar: 'A', color: 'antigravity' },
  codex: { name: 'Codex', avatar: 'X', color: 'codex' },
  webhook: { name: 'Webhook 接入', avatar: 'W', color: 'webhook' },
  user: { name: '你', avatar: '你', color: 'user' },
};

const hostOf = (ref) => (ref && ref.indexOf(':') > 0 ? ref.split(':')[0] : null);

function hostMeta(key) {
  return HOST_META[key] || { name: key || '未知', avatar: '?', color: 'codex' };
}

function avatarOf(ref) {
  if (ref === 'user') return { cls: 'a-user', ch: '你', tag: 'h-user', label: '你' };
  if (ref === 'webhook') return { cls: 'a-webhook', ch: 'W', tag: 'h-webhook', label: 'Webhook 接入' };
  const m = hostMeta(hostOf(ref) || ref);
  return { cls: `a-${m.color}`, ch: m.avatar, tag: `h-${m.color}`, label: m.name };
}

function avatar(ref, lg) {
  const a = avatarOf(ref);
  return `<span class="avatar ${a.cls}${lg ? ' lg' : ''}">${esc(a.ch)}</span>`;
}

function tagOf(ref) {
  const a = avatarOf(ref);
  return `<span class="tag ${a.tag}">${esc(a.label)}</span>`;
}

function chip(text, tone, title) {
  return `<span class="chip ${tone || ''}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;
}

/** 01 各视图的结构占位：一个空面板 + 标题，不写原型业务假数据。 */
function placeholderPanel(title, note) {
  return `<div class="panel"><div class="panel-head"><h2>${esc(title)}</h2></div>` +
    `<div class="panel-body pad"><div class="empty"><b>${esc(title)}尚未接线</b>` +
    (note ? `<span class="faint">${esc(note)}</span>` : '') +
    '</div></div></div>';
}

// ---- 图标（内联 SVG，CSP 下不引外部资源）-----------------------------------

const I = {
  grid: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.5" y="2.5" width="4.4" height="4.4" rx="1"/><rect x="9.1" y="2.5" width="4.4" height="4.4" rx="1"/><rect x="2.5" y="9.1" width="4.4" height="4.4" rx="1"/><rect x="9.1" y="9.1" width="4.4" height="4.4" rx="1"/></svg>',
  chat: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 4.2a1.7 1.7 0 011.7-1.7h7.6a1.7 1.7 0 011.7 1.7v4.6a1.7 1.7 0 01-1.7 1.7H7.4L4 13.2v-2.7h-.8a.7.7 0 01-.7-.7z" stroke-linejoin="round"/></svg>',
  inbox: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M2.5 9.2V4.4c0-.6.5-1.1 1.1-1.1h8.8c.6 0 1.1.5 1.1 1.1v4.8"/><path d="M2.5 9.2h2.9l1 1.9h3.2l1-1.9h2.9v2.4c0 .6-.5 1.1-1.1 1.1H3.6c-.6 0-1.1-.5-1.1-1.1z"/></svg>',
  plug: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M5.6 2.5v3.2M10.4 2.5v3.2"/><path d="M3.6 5.7h8.8v2.6a4.4 4.4 0 01-8.8 0z"/><path d="M8 12.7v1.2"/></svg>',
  tag: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M2.5 8.2V3.6c0-.6.5-1.1 1.1-1.1h4.6l5.3 5.3a1.1 1.1 0 010 1.6l-4.1 4.1a1.1 1.1 0 01-1.6 0z"/><circle cx="5.7" cy="5.7" r=".9"/></svg>',
  term: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.4"/><path d="M4.8 7l1.8 1.7-1.8 1.7M8.6 10.6h3"/></svg>',
  copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.4"/><path d="M10.5 5.5v-1a1.5 1.5 0 00-1.5-1.5H4a1.5 1.5 0 00-1.5 1.5v5A1.5 1.5 0 004 11h1"/></svg>',
};

// ---- 动作注册 ---------------------------------------------------------------

const ACTIONS = new Map();

/**
 * 各视图在自己的分区注册具名动作；index.html 只写 data-act，事件委托从这里取。
 * 后注册的同名动作覆盖先注册的（便于后续票据在自家分区替换占位实现）。
 */
function onAction(name, fn) {
  if (!name || typeof fn !== 'function') throw new TypeError('onAction(name, fn) 参数不对');
  if (ACTIONS.has(name)) console.warn(`[msgbox] 动作重复注册：${name}（后注册的生效）`);
  ACTIONS.set(name, fn);
}

function dispatchAction(name, el, ev) {
  const fn = ACTIONS.get(name);
  if (!fn) {
    console.warn(`[msgbox] 未注册的动作：${name}`);
    return;
  }
  try {
    fn(el, ev);
  } catch (err) {
    console.error(`[msgbox] 动作失败：${name}`, err);
    toast(err && err.message ? err.message : '操作失败');
  }
}

// ---- 编辑保护 ---------------------------------------------------------------

const EDIT_REGION_ATTR = 'data-edit-region';
const forcedEditing = new Set();
let lastEditFocus = null; // { name, index }：手动刷新时把焦点还回最后输入的字段

/** 视图声明某个编辑区处于编辑态（例如还没动过字段的编辑表单），刷新时也保护。 */
function markEditing(name) {
  if (name) forcedEditing.add(String(name));
}

function unmarkEditing(name) {
  if (name) forcedEditing.delete(String(name));
}

function rememberEditFocus(target) {
  const field = target && target.closest && target.closest('input, select, textarea');
  const region = field && field.closest(`[${EDIT_REGION_ATTR}]`);
  if (!field || !region) return;
  const fields = [...region.querySelectorAll('input, select, textarea')];
  lastEditFocus = { name: region.getAttribute(EDIT_REGION_ATTR) || '', index: fields.indexOf(field) };
}

function isRegionDirty(region) {
  for (const f of region.querySelectorAll('input, select, textarea')) {
    if (f.type === 'checkbox' || f.type === 'radio') {
      if (f.checked !== f.defaultChecked) return true;
    } else if (f.tagName === 'SELECT') {
      for (const o of f.options) if (o.selected !== o.defaultSelected) return true;
    } else if (f.value !== f.defaultValue) {
      return true;
    }
  }
  return false;
}

/**
 * 刷新重渲染前给“正在编辑”的区域拍快照：有焦点、有未保存改动，或被 markEditing
 * 标记的区域都算。渲染后把字段值、焦点和光标位置还回去，5 秒自动刷新和手动刷新
 * 都不会打断输入。05/07 直接复用，不另写一套。
 */
function captureEditing(root) {
  const snap = [];
  const active = document.activeElement;
  for (const region of root.querySelectorAll(`[${EDIT_REGION_ATTR}]`)) {
    const name = region.getAttribute(EDIT_REGION_ATTR) || '';
    const focused = region.contains(active);
    if (!focused && !isRegionDirty(region) && !forcedEditing.has(name)) continue;
    const fields = [...region.querySelectorAll('input, select, textarea')];
    const restoreFocus = focused
      || (state.focusEdit && lastEditFocus && lastEditFocus.name === name);
    snap.push({
      name,
      active: focused ? fields.indexOf(active) : (restoreFocus && lastEditFocus ? lastEditFocus.index : -1),
      selStart: focused && active && 'selectionStart' in active ? active.selectionStart : null,
      selEnd: focused && active && 'selectionEnd' in active ? active.selectionEnd : null,
      values: fields.map((f) => (f.type === 'checkbox' || f.type === 'radio' ? f.checked : f.value)),
    });
  }
  return snap;
}

function restoreEditing(root, snap) {
  for (const s of snap) {
    const region = [...root.querySelectorAll(`[${EDIT_REGION_ATTR}]`)]
      .find((el) => (el.getAttribute(EDIT_REGION_ATTR) || '') === s.name);
    if (!region) continue;
    const fields = [...region.querySelectorAll('input, select, textarea')];
    fields.forEach((f, i) => {
      if (i >= s.values.length) return;
      if (f.type === 'checkbox' || f.type === 'radio') f.checked = Boolean(s.values[i]);
      else f.value = s.values[i];
    });
    if (s.active >= 0 && fields[s.active]) {
      const field = fields[s.active];
      try { field.focus({ preventScroll: true }); } catch { field.focus(); }
      if (s.selStart != null && 'setSelectionRange' in field) {
        try { field.setSelectionRange(s.selStart, s.selEnd); } catch { /* select/number 不支持 */ }
      } else if (state.focusEdit && 'setSelectionRange' in field) {
        try { field.setSelectionRange(field.value.length, field.value.length); } catch { /* 忽略 */ }
      }
    }
  }
}

/** 展开的折叠区按 data-fold（没有就按顺序）记住，刷新后还原。 */
function captureFolds(root) {
  return [...root.querySelectorAll('details')].map((d, i) => ({
    i, key: d.getAttribute('data-fold') || '', open: d.open,
  }));
}

function restoreFolds(root, snap) {
  const list = [...root.querySelectorAll('details')];
  for (const s of snap) {
    const el = (s.key && list.find((d) => (d.getAttribute('data-fold') || '') === s.key)) || list[s.i];
    if (el) el.open = s.open;
  }
}

// ---- 外壳：主题、导航、状态 --------------------------------------------------

const THEMES = ['auto', 'light', 'dark'];
const THEME_LABEL = { auto: '跟随系统', light: '浅色', dark: '深色' };

function loadTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    if (THEMES.includes(t)) return t;
  } catch { /* 忽略 */ }
  return 'auto';
}

function resolvedTheme() {
  if (state.theme !== 'auto') return state.theme;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme() {
  document.documentElement.dataset.theme = resolvedTheme();
  const btn = $('#themeBtn');
  if (btn) btn.textContent = THEME_LABEL[state.theme] || '跟随系统';
}

const NAV = [
  { id: 'overview', label: '概览', icon: 'grid' },
  { id: 'sessions', label: '会话', icon: 'chat', count: 'sessions' },
  { id: 'inbox', label: '给你的', icon: 'inbox', count: 'inbox', tone: 'alert' },
  { id: 'connect', label: '接入', icon: 'plug', count: 'connect', tone: 'bad' },
  { id: 'identities', label: '身份', icon: 'tag' },
];

// 导航右侧计数：由 02/04/06 在自己的视图区调用 setNavCount 写入，renderNav 只读。
const NAV_COUNT_KEYS = new Set(['sessions', 'inbox', 'connect']);
const navCounts = new Map();
let uiReady = false;

/**
 * 设置导航计数徽标；key 只认 sessions / inbox / connect。
 * n 为 0、负数或非数字时清除该项（不显示徽标）；页面启动后立即刷新导航。
 */
function setNavCount(key, n) {
  if (!NAV_COUNT_KEYS.has(key)) {
    console.warn(`[msgbox] setNavCount: 未知的计数键 ${key}`);
    return;
  }
  const v = Number(n);
  if (Number.isFinite(v) && v > 0) navCounts.set(key, Math.max(1, Math.trunc(v)));
  else navCounts.delete(key);
  if (uiReady) renderNav();
}

function renderNav() {
  const nav = $('#nav');
  if (!nav) return;
  if (state.gate) {
    nav.hidden = true;
    nav.innerHTML = '';
    return;
  }
  nav.hidden = false;
  const countBadge = (n) => {
    if (!n.count) return '';
    const v = navCounts.get(n.count);
    if (!v) return '';
    return `<span class="count ${n.tone || ''}">${v}</span>`;
  };
  const item = (n) => `<button class="nav-item" type="button" data-act="nav" data-view="${n.id}"` +
    ` aria-current="${state.view === n.id ? 'page' : 'false'}">${I[n.icon]}<span>${esc(n.label)}</span>` +
    `${countBadge(n)}</button>`;
  nav.innerHTML = NAV.map(item).join('') +
    '<div class="nav-sep"></div><div class="nav-label">排错</div>' +
    `<button class="nav-item" type="button" data-act="nav" data-view="advanced"` +
    ` aria-current="${state.view === 'advanced' ? 'page' : 'false'}">${I.term}<span>高级与调试</span></button>`;
}

function setHubStatus(connected, port) {
  state.connected = Boolean(connected);
  state.port = connected ? (port || null) : null;
  const line = $('#hubLine');
  const dot = $('#hubDot');
  const code = $('#hubPort');
  if (!line || !dot || !code) return;
  dot.className = `dot ${connected ? 'on live' : 'off'}`;
  line.title = connected ? 'hub 运行中' : '未连接';
  code.textContent = connected && port ? `127.0.0.1:${port}` : (connected ? '已连接' : '未连接');
}

function setHubConnecting() {
  state.connected = false;
  state.port = null;
  const line = $('#hubLine');
  const dot = $('#hubDot');
  const code = $('#hubPort');
  if (line) line.title = '正在连接 hub';
  if (dot) dot.className = 'dot idle';
  if (code) code.textContent = '连接中…';
}

function gateHtml() {
  const unauthorized = state.gate === 'unauthorized';
  return '<div class="block"><div class="panel"><div class="panel-body pad">' +
    `<div class="empty"><b>${unauthorized ? '令牌无效，需要重新打开' : '需要访问令牌'}</b>` +
    `<p class="sec-note" style="margin:10px 0 0">${unauthorized
      ? 'hub 可能换了令牌。请用最新的启动链接重新打开本页，或重新运行 msgbox ui。'
      : '请用 hub 启动时终端里打印的链接打开本页，或运行 msgbox ui。'}</p></div>` +
    '<div class="cmd" style="margin-top:14px"><code>msgbox ui</code>' +
    '<button class="linkbtn" type="button" data-act="copy" data-copy="msgbox ui">复制</button></div>' +
    '</div></div></div>';
}

/* ============================================================================
 * 数据层：一次取齐 /api/overview、5 秒静默刷新、会话与抽屉骨架
 * 请求原语 api / apiFull 在共享层（票 01 验收第 5 条），这里只组织取数与刷新。
 * ========================================================================== */

const POLL_MS = 5000;
const state = {
  view: 'overview',
  theme: loadTheme(),
  overview: null, // 最近一次 /api/overview 的完整结果，后续视图复用
  gate: null, // null | 'no-token' | 'unauthorized'
  sessionRef: null, // 打开的会话抽屉
  connected: false,
  port: null,
  focusEdit: false, // 手动刷新时把焦点还回编辑区
  hostSel: '', // 接入视图预选宿主（06 用）
  advFilter: 'all', // 高级视图筛选（08 用）
};
let pollTimer = null;

function renderAll() {
  renderNav();
  renderView();
  renderDrawer();
}

function renderView() {
  const view = $('#view');
  if (!view) return;
  const title = $('#pageTitle');
  const sub = $('#pageSub');
  if (state.gate) {
    title.textContent = state.gate === 'unauthorized' ? '令牌无效' : '需要访问令牌';
    sub.textContent = '';
    view.innerHTML = gateHtml();
    return;
  }
  const meta = VIEW_META[state.view] || VIEW_META.overview;
  title.textContent = meta.title;
  sub.textContent = '';
  const editSnap = captureEditing(view);
  const foldSnap = captureFolds(view);
  view.innerHTML = meta.render();
  restoreFolds(view, foldSnap);
  restoreEditing(view, editSnap);
}

function renderDrawer() {
  const drawer = $('#drawer');
  const scrim = $('#scrim');
  if (!drawer || !scrim) return;
  if (!state.sessionRef) {
    drawer.hidden = true;
    scrim.hidden = true;
    drawer.innerHTML = '';
    return;
  }
  const ref = state.sessionRef;
  drawer.innerHTML = '<div class="drawer-head">' + avatar(ref, true) +
    '<div style="min-width:0"><h2>会话详情</h2>' +
    `<div class="dh-sub">${esc(ref)}</div></div>` +
    '<button class="btn ghost icon" type="button" data-act="drawer.close" aria-label="关闭" style="margin-left:auto">✕</button>' +
    '</div><div class="drawer-body">' +
    '<div class="empty"><b>会话详情尚未接线</b><span class="faint">会话列表接通后在这里显示</span></div>' +
    '<div class="drawer-foot"><button class="btn sm ghost icon" type="button" data-act="copy"' +
    ` data-copy="${esc(ref)}" aria-label="复制地址" title="复制地址">${I.copy}</button></div>` +
    '</div>';
  drawer.hidden = false;
  scrim.hidden = false;
}

async function refresh(opts = {}) {
  const manual = Boolean(opts.manual);
  if (!token) {
    state.gate = 'no-token';
    state.sessionRef = null;
    setHubStatus(false);
    renderAll();
    return;
  }
  if (state.gate === 'unauthorized') return;
  try {
    const data = await api('/api/overview?limit=300');
    state.overview = data;
    state.gate = null;
    setHubStatus(true, data.port);
    const updated = $('#updated');
    if (updated) updated.textContent = fmtNow();
    renderAll();
    if (manual) toast('已刷新');
  } catch (err) {
    if (err instanceof ApiError && (err.httpStatus === 401 || err.code === 'unauthorized')) {
      state.gate = 'unauthorized';
      state.sessionRef = null;
      stopPolling();
      setHubStatus(false);
      renderAll();
      return;
    }
    setHubStatus(false);
    const updated = $('#updated');
    if (updated) updated.textContent = '未连接';
    if (manual) toast(`刷新失败：${err && err.message ? err.message : '未知错误'}`);
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.hidden || state.gate === 'unauthorized') return;
    refresh();
  }, POLL_MS);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/**
 * 01 骨架：02 在本区合并 /api/overview 已知会话与各在线桥的实时 list 结果，
 * 返回统一的会话数组供概览/会话/抽屉复用。
 */
function getSessions() {
  return [];
}

/** 打开右侧会话抽屉；02 补齐详情内容，03/05/08 可直接调用。 */
function openSession(ref) {
  if (!ref) return;
  state.sessionRef = String(ref);
  renderDrawer();
}

function closeSession() {
  if (!state.sessionRef) return;
  state.sessionRef = null;
  renderDrawer();
}

/* ============================================================================
 * 视图 1/6 · 概览
 * ========================================================================== */

function viewOverview() {
  return placeholderPanel('概览', '待办、宿主和会话会在接通后显示');
}

// 01 预留：03 在本区替换占位并补齐概览动作。
onAction('overview.open-session', (el) => openSession(el.dataset.ref));

/* ============================================================================
 * 视图 2/6 · 会话
 * ========================================================================== */

function viewSessions() {
  return placeholderPanel('会话', '会话列表和详情抽屉会在接通后显示');
}

// 01 预留：02 在本区替换占位并补齐筛选、搜索和会话行。
onAction('sessions.open', (el) => openSession(el.dataset.ref));

/* ============================================================================
 * 视图 3/6 · 给你的
 * ========================================================================== */

function viewInbox() {
  return placeholderPanel('给你的', '回报、提问和被扣下的消息会在接通后显示');
}

// 01 预留：04 在本区替换占位并补齐已看/放行/丢弃。
onAction('inbox.mark-seen', () => toast('消息处理尚未接线'));

/* ============================================================================
 * 视图 4/6 · 接入
 *
 * 数据：/api/connect（桥心跳、仓库桥版本、README 装法/局限、伴随进程）与
 * /api/doctor（逐项检查）。合并后按 detected 分「本机检测到的宿主 / 未检测到的
 * 宿主（淡显、折叠）」+「其他方式（Webhook）」，右侧四步：
 * 前置条件检查 → 安装/更新插件 → 确认在线 → 测试连通。
 *
 * Codex 口径：HostResult 顶层的 latestVersion / installedVersion 是 CLI 前置门槛
 * 与实装 CLI 版本，不是桥插件版本。插件状态只看 codex.cli、codex.skill(-missing)、
 * codex.mcp(-missing) 等逐项检查；桥新版只和仓库桥版本（/api/connect 的
 * repoVersion）比较，不因顶层版本差显示插件「有新版」。
 *
 * 主按钮优先级：未安装 → 一键安装；已安装且插件落后 → 一键更新；其余可自动修复
 * 项 → 一键修复。ZCode 只给「复制市场路径」。
 *
 * /api/connect/install 可能 HTTP 200 + ok:false（busy / blocked / dsh-running /
 * failed）：结果原样保留 status / steps / manualSteps / errorCode / message，
 * 只有 status=done 才算成功；结束后刷新体检与接入状态。
 * ========================================================================== */

const CONNECT_REFRESH_MS = 4500; // 本页每次外壳刷新（约 5 秒）重读接入状态
const CONNECT_DOCTOR_TTL_MS = 30000; // 体检会跑外部命令，停留本页时最多 30 秒重读一次

const connectState = {
  data: null, // /api/connect 原样
  doctor: null, // /api/doctor 原样
  error: null, // 接入状态读取失败的原因
  doctorError: null, // 体检读取失败的原因
  loadedAt: 0, // 上次读取尝试时间（失败也记，避免渲染时连环重试）
  doctorAt: 0, // 上次体检成功时间
  install: null, // { host, action, phase: 'running'|'done', result }
  test: null, // { host, phase: 'running'|'done', result }
};
let connectLoading = null; // 进行中的加载 Promise

const CONNECT_CHECK_DOT = { ok: 'on', warn: 'warn', error: 'off', info: 'idle' };
const CONNECT_CHECK_LABEL = { ok: '通过', warn: '注意', error: '不通过', info: '说明' };
const CONNECT_INSTALL_LABEL = { install: '安装', update: '更新', fix: '修复' };
const CONNECT_ACTION_CHECKS = /(?:plugin-missing|plugin-outdated|skill-missing|mcp-missing)$/;

// ---- 取数 -------------------------------------------------------------------

function connectSetUnauthorized() {
  state.gate = 'unauthorized';
  state.sessionRef = null;
  stopPolling();
  setHubStatus(false);
  renderAll();
}

async function fetchConnect(wantDoctor) {
  const [connectRes, doctorRes] = await Promise.allSettled([
    apiFull('/api/connect'),
    wantDoctor ? apiFull('/api/doctor') : Promise.resolve(null),
  ]);
  if (connectRes.status === 'fulfilled') {
    const r = connectRes.value;
    const body = r.body || {};
    const err = body.error && typeof body.error === 'object' ? body.error : null;
    if (r.ok) {
      connectState.data = body;
      connectState.error = null;
    } else if (r.httpStatus === 401 || (err && err.code === 'unauthorized')) {
      connectSetUnauthorized();
      return;
    } else {
      connectState.error = String(body.message || (err && err.message) || `HTTP ${r.httpStatus}`);
    }
  } else {
    connectState.error = String((connectRes.reason && connectRes.reason.message) || '网络错误');
  }
  if (wantDoctor) {
    if (doctorRes.status === 'fulfilled' && doctorRes.value && doctorRes.value.ok && doctorRes.value.body) {
      connectState.doctor = doctorRes.value.body;
      connectState.doctorAt = Date.now();
      connectState.doctorError = null;
    } else {
      const r = doctorRes.status === 'fulfilled' ? doctorRes.value : null;
      const body = (r && r.body) || {};
      const err = body.error && typeof body.error === 'object' ? body.error : null;
      if (r && (r.httpStatus === 401 || (err && err.code === 'unauthorized'))) {
        connectSetUnauthorized();
        return;
      }
      connectState.doctorError = String(
        body.message || (err && err.message)
        || (doctorRes.status === 'rejected' && doctorRes.reason && doctorRes.reason.message)
        || '体检接口没有返回结果',
      );
    }
  }
}

/**
 * 读接入状态（以及到期的体检）。重复调用会等同一轮结束；带 doctor:true 时
 * 保证补读一次体检。失败信息留在 connectState，由页面展示，不抛给调用方。
 */
async function loadConnect(opts = {}) {
  try {
    if (connectLoading) {
      await connectLoading.catch(() => {});
      if (opts.doctor && Date.now() - connectState.doctorAt > 1000) return loadConnect({ doctor: true });
      return;
    }
    const wantDoctor = opts.doctor === true || !connectState.doctor
      || Date.now() - connectState.doctorAt > CONNECT_DOCTOR_TTL_MS;
    connectLoading = fetchConnect(wantDoctor);
    try {
      await connectLoading;
    } finally {
      connectLoading = null;
      connectState.loadedAt = Date.now();
    }
    updateConnectNavCount();
    renderConnectIfActive();
  } catch (err) {
    console.error('[msgbox] 接入信息加载失败', err);
  }
}

/** 导航计数口径：本机检测到且存在 error 级检查的宿主数；离线不算问题。 */
function updateConnectNavCount() {
  const doctor = connectState.doctor;
  if (!doctor || !Array.isArray(doctor.hosts)) return;
  const n = doctor.hosts.filter((h) => h && h.detected === true
    && Array.isArray(h.checks) && h.checks.some((c) => c && c.level === 'error')).length;
  setNavCount('connect', n);
}

function renderConnectIfActive() {
  if (state.view !== 'connect' || state.gate) return;
  renderView();
}

// ---- 合并 / 判定 ------------------------------------------------------------

function connectHostItems() {
  const items = new Map();
  const add = (host, name) => {
    if (!host || host === 'webhook' || host === 'user') return null;
    if (!items.has(host)) items.set(host, { host, name: name || hostMeta(host).name, connect: null, doctor: null });
    const item = items.get(host);
    if (name) item.name = name;
    return item;
  };
  const data = connectState.data;
  if (data && Array.isArray(data.hosts)) {
    for (const h of data.hosts) {
      if (!h || h.via === 'webhook') continue;
      const item = add(h.host, h.name);
      if (item) item.connect = h;
    }
  }
  const doctor = connectState.doctor;
  if (doctor && Array.isArray(doctor.hosts)) {
    for (const d of doctor.hosts) {
      if (!d || !d.host) continue;
      const item = add(d.host);
      if (item) item.doctor = d;
    }
  }
  return [...items.values()];
}

function connectWebhookHost() {
  const hosts = connectState.data && Array.isArray(connectState.data.hosts) ? connectState.data.hosts : [];
  return hosts.find((h) => h && (h.host === 'webhook' || h.via === 'webhook')) || null;
}

/** 有体检结果时按 detected 分组；体检没取到、或配置里有体检覆盖不到的宿主时按已检测到显示。 */
function connectIsDetected(item) {
  if (!connectState.doctor || !item.doctor) return true;
  return item.doctor.detected === true;
}

function connectMainBridge(item) {
  const bridges = item.connect && Array.isArray(item.connect.bridges) ? item.connect.bridges : [];
  return bridges.find((b) => b && b.kind !== 'events' && b.online)
    || bridges.find((b) => b && b.kind !== 'events')
    || bridges[0]
    || null;
}

function connectOnline(item) {
  const bridges = item.connect && Array.isArray(item.connect.bridges) ? item.connect.bridges : [];
  if (bridges.length) return bridges.some((b) => b && b.kind !== 'events' && b.online);
  return Boolean(item.doctor && item.doctor.online);
}

function connectCheck(item, id) {
  const checks = item.doctor && Array.isArray(item.doctor.checks) ? item.doctor.checks : [];
  return checks.find((c) => c && c.id === id) || null;
}

/** 插件是否已装：Codex 看技能与 MCP 两项，其余宿主看体检的 installed。 */
function connectInstalled(item) {
  const d = item.doctor;
  if (!d) return null;
  if (item.host === 'codex') {
    if (connectCheck(item, 'codex.skill-missing') || connectCheck(item, 'codex.mcp-missing')) return false;
    if (connectCheck(item, 'codex.skill') || connectCheck(item, 'codex.mcp')) return true;
    return d.installed === true;
  }
  return d.installed === true;
}

/** 只比 semver 数字段；解析不了按「不落后」处理，不凭空报新版。 */
function connectVersionLess(a, b) {
  const pa = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(a || ''));
  const pb = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(b || ''));
  if (!pa || !pb) return false;
  for (let i = 1; i <= 3; i += 1) {
    const x = Number(pa[i]);
    const y = Number(pb[i]);
    if (x !== y) return x < y;
  }
  return false;
}

/** 插件是否落后：Codex 只和仓库桥版本比；其余宿主用 doctor 的 plugin-outdated。 */
function connectOutdated(item) {
  const d = item.doctor;
  const h = item.connect;
  if (!d) return false;
  if (item.host === 'codex') {
    if (!h || !h.repoVersion) return false;
    const bridges = Array.isArray(h.bridges) ? h.bridges : [];
    return bridges.some((b) => b && b.version && connectVersionLess(b.version, h.repoVersion));
  }
  return Boolean(connectCheck(item, `${item.host}.plugin-outdated`));
}

/** 可自动修复的检查项（插件缺失/落后已归到安装/更新，不算修复）。 */
function connectFixable(item) {
  const checks = item.doctor && Array.isArray(item.doctor.checks) ? item.doctor.checks : [];
  return checks.some((c) => c && c.fixable === true && !CONNECT_ACTION_CHECKS.test(String(c.id || '')));
}

/** 主按钮：未安装 → 安装；已安装且插件落后 → 更新；其余可修复项 → 修复。 */
function connectMainAction(item) {
  const h = item.connect;
  if (!h) return { kind: 'none', note: '接入信息未取到，无法判断插件状态' };
  if (item.host === 'zcode') return { kind: 'copy-market', label: '复制市场路径' };
  const d = item.doctor;
  if (!d) return { kind: 'none', note: '体检结果未取到，无法判断插件状态' };
  const installed = connectInstalled(item);
  if (installed === false) return { kind: 'run', label: '一键安装', action: 'install' };
  if (connectOutdated(item)) return { kind: 'run', label: '一键更新', action: 'update' };
  if (connectFixable(item)) return { kind: 'run', label: '一键修复', action: 'fix' };
  return { kind: 'none', note: installed === true ? '插件已安装且版本一致，无需操作' : '没有可自动执行的操作' };
}

/** 状态条：红黄绿全部来自真实检查与桥心跳。 */
function connectStateInfo(item) {
  const d = item.doctor;
  const h = item.connect;
  const checks = d && Array.isArray(d.checks) ? d.checks : [];
  const errorCheck = checks.find((c) => c && c.level === 'error');
  const main = connectMainBridge(item);
  if (d && d.detected !== true) {
    return { tone: 'idle', dot: 'idle', label: '未检测到宿主', line: '本机没有找到它；仍可查看装法和诊断' };
  }
  if (errorCheck) {
    return { tone: 'red', dot: 'off', label: '前置条件不通过', line: errorCheck.detail || errorCheck.label };
  }
  if (connectInstalled(item) === false) {
    return { tone: 'red', dot: 'off', label: '未安装插件', line: '按第 2 步安装' };
  }
  if (!connectOnline(item)) {
    const seen = main && main.lastSeen;
    return { tone: 'amber', dot: 'warn', label: '桥未在线', line: seen ? `${ago(seen)}断开` : '还没连上过' };
  }
  if (connectOutdated(item)) {
    return {
      tone: 'amber',
      dot: 'warn',
      label: '有新版',
      line: `装的 v${(main && main.version) || '—'}，仓库 v${(h && h.repoVersion) || '—'}`,
    };
  }
  if (connectFixable(item)) return { tone: 'amber', dot: 'warn', label: '有可修复项', line: '按第 2 步修复' };
  return {
    tone: 'green',
    dot: 'on',
    label: '在线',
    line: main && main.version ? `v${main.version}` : '心跳正常',
  };
}

// ---- 复制用的文本 ------------------------------------------------------------

function connectRepoPath() {
  return (connectState.data && connectState.data.repo) || '';
}

function connectPort() {
  if (connectState.data && connectState.data.port) return connectState.data.port;
  return state.port || '';
}

function connectMarketplacePath() {
  const repo = connectRepoPath();
  if (!repo) return '';
  return repo.replace(/[\\/]+$/, '') + '\\zcode-bridge';
}

function connectItemByHost(host) {
  const key = String(host || '');
  const item = connectHostItems().find((x) => x.host === key);
  if (item) return item;
  return { host: key, name: hostMeta(key).name, connect: null, doctor: null };
}

function connectInstallText(item) {
  const docs = (item.connect && item.connect.docs) || {};
  const repo = connectRepoPath();
  const port = connectPort();
  const lines = [`把 msgbox 的 ${item.name} 插件接到本机的 hub（127.0.0.1:${port || '<端口>'}）。`, ''];
  if (repo) lines.push(`仓库：${repo}`, '');
  if (docs.prereq) lines.push('前提：', docs.prereq, '');
  if (docs.install) lines.push('安装步骤：', docs.install, '');
  if (docs.update) lines.push('更新：', docs.update, '');
  if (docs.notes) lines.push(docs.notes);
  lines.push(`装完运行 msgbox hosts，确认 ${item.host} 的桥在线。`);
  return lines.join('\n');
}

function connectPromptText(item) {
  const docs = (item.connect && item.connect.docs) || {};
  const repo = connectRepoPath();
  const port = connectPort();
  return [
    `请在这台电脑上帮我接入 msgbox 的 ${item.name} 插件。msgbox 是本机的消息 hub，让各个 AI 宿主的会话互相传消息。`,
    '',
    `- msgbox 仓库：${repo || '<仓库目录>'}`,
    `- hub：http://127.0.0.1:${port || '<端口>'}，已经在运行，不要启动或停止它。`,
    '',
    '规则：',
    '1. 按步骤顺序做，一步做完再做下一步。',
    '2. 标了【要你做】的步骤要在图形界面里操作，你做不了：做到这一步就停下，用一两句话告诉我要做什么，等我说“好了”再继续。',
    '3. 只做下面写的事：不要改 msgbox 仓库里的文件，不要动别的插件和设置。命令失败就停下，把报错原文告诉我。',
    `4. 最后运行 msgbox hosts，确认 ${item.host} 的桥在线，把结果告诉我。`,
    '',
    '安装步骤：',
    '',
    docs.install || '（README 没有提供安装步骤）',
  ].join('\n');
}

// ---- 渲染片段 ----------------------------------------------------------------

function connectItemHtml(item) {
  const st = connectStateInfo(item);
  const main = connectMainBridge(item);
  const sub = st.label + (main && main.version && connectOnline(item) ? ` · v${main.version}` : '');
  const dim = connectIsDetected(item) ? '' : ' style="opacity:.62"';
  return `<button class="conn-item" type="button" data-act="connect.select" data-host="${esc(item.host)}"` +
    ` aria-pressed="${state.hostSel === item.host ? 'true' : 'false'}"${dim}>` +
    avatar(item.host) +
    `<span class="ci-main"><span class="ci-name" style="display:block">${esc(item.name)}</span>` +
    `<span class="ci-sub" style="display:block">${esc(sub)}</span></span>` +
    `<span class="dot ${st.dot}"></span></button>`;
}

function connectListHtml(detected, undetected, webhook) {
  const configured = Boolean(state.overview && state.overview.webhookConfigured);
  const webName = webhook && webhook.name ? webhook.name : 'Webhook 接入';
  const webItem = '<button class="conn-item" type="button" data-act="connect.select" data-host="webhook"' +
    ` aria-pressed="${state.hostSel === 'webhook' ? 'true' : 'false'}">` +
    '<span class="avatar a-webhook">W</span>' +
    `<span class="ci-main"><span class="ci-name" style="display:block">${esc(webName)}</span>` +
    `<span class="ci-sub" style="display:block">${configured ? '已配置' : '可选 · 未配置'}</span></span>` +
    `<span class="dot ${configured ? 'on' : 'idle'}"></span></button>`;
  const rows = (list) => list.map(connectItemHtml).join('');
  return '<div class="conn-list"><div class="panel">' +
    '<div class="list-cap">本机检测到的宿主</div>' +
    '<div class="panel-body">' +
    (detected.length ? rows(detected) : '<div class="empty" style="padding:10px"><span class="faint">没有检测到宿主</span></div>') +
    '</div>' +
    (undetected.length
      ? '<details class="fold" data-fold="connect-undetected" style="margin-top:2px">' +
        `<summary>未检测到的宿主（${undetected.length}）</summary>` +
        `<div class="panel-body">${rows(undetected)}</div></details>`
      : '') +
    '<div class="list-cap">其他方式</div><div class="panel-body">' + webItem + '</div>' +
    '</div></div>';
}

function connectChecksHtml(item) {
  const d = item.doctor;
  if (!d) {
    return '<div class="sec-note" style="margin-top:6px">' +
      (connectState.doctorError ? '体检结果读取失败：' + esc(connectState.doctorError) : '还没有体检结果') +
      '</div>';
  }
  const checks = Array.isArray(d.checks) ? d.checks.filter(Boolean) : [];
  if (!checks.length) return '<div class="sec-note" style="margin-top:6px">这个宿主没有检查项。</div>';
  return '<div style="margin-top:8px">' + checks.map((c) => {
    const level = c.level || 'info';    const tone = level === 'ok' ? 'green' : level === 'warn' ? 'amber' : level === 'error' ? 'red' : '';
    return '<div class="bridge-row" style="align-items:flex-start">' +
      `<span class="dot ${CONNECT_CHECK_DOT[level] || 'idle'}" style="margin-top:5px"></span>` +
      '<span class="br-name" style="min-width:0;overflow-wrap:anywhere">' +
      `<span style="font-weight:600">${esc(c.label)}</span>` +
      `<span class="faint" style="display:block;font-size:11.5px">${esc(c.detail)}</span>` +
      (c.fixHint ? `<span class="faint" style="display:block;font-size:11.5px">人工提示：${esc(c.fixHint)}</span>` : '') +
      '</span>' + chip(CONNECT_CHECK_LABEL[level] || level, tone) + '</div>';
  }).join('') + '</div>';
}

function connectManualStepsHtml(list, title) {
  if (!Array.isArray(list) || !list.length) return '';
  return `<div class="sec-note" style="margin-top:8px"><b>${esc(title || '还需人工完成')}</b></div>` +
    '<ul class="install-list">' + list.map((s) =>
      `<li><span class="num">·</span><span>${esc(s)}</span></li>`).join('') + '</ul>';
}

function connectInstallStatusLabel(status) {
  const map = {
    done: '已完成',
    'manual-only': '只能人工完成',
    busy: '另一个操作正在进行',
    blocked: '前置条件不满足，未执行',
    'dsh-running': '桌面端未退出，未执行',
    failed: '执行失败',
    running: '处理中',
  };
  return map[status] || ('状态：' + status);
}

/** 安装/测试接口的错误码与说明可能平铺，也可能在 error 对象里；两处都认。 */
function connectBodyErrorCode(body) {
  if (!body) return '';
  if (body.errorCode) return String(body.errorCode);
  if (body.error && typeof body.error === 'object' && body.error.code) return String(body.error.code);
  return '';
}

function connectBodyMessage(body) {
  if (!body) return '';
  if (body.message) return String(body.message);
  if (body.error && typeof body.error === 'object' && body.error.message) return String(body.error.message);
  return '';
}

function connectInstallResultHtml(item) {
  const run = connectState.install;
  if (!run || run.host !== item.host) return '';
  if (run.phase === 'running') {
    return '<div class="testbox running"><span class="spinner"></span><span>正在' +
      esc(CONNECT_INSTALL_LABEL[run.action] || run.action) + '，请稍候…</span></div>';
  }
  const result = run.result || { httpStatus: 0, ok: false, body: {} };
  const body = result.body || {};
  const status = body.status || 'failed';
  const errorCode = connectBodyErrorCode(body);
  const message = connectBodyMessage(body);
  const ok = result.ok === true && status === 'done';
  const head = (ok ? '✓ ' : '✕ ') + connectInstallStatusLabel(status) + (message ? '：' + message : '');
  let html = `<div class="testbox ${ok ? 'ok' : 'fail'}"><span>${esc(head)}</span></div>`;
  const meta = ['状态：' + status];
  if (errorCode) meta.push('错误码：' + errorCode);
  if (result.httpStatus && result.httpStatus !== 200) meta.push('HTTP ' + result.httpStatus);
  html += '<div class="sec-note mono" style="margin-top:6px;overflow-wrap:anywhere">' + esc(meta.join(' · ')) + '</div>';
  const steps = Array.isArray(body.steps) ? body.steps : [];
  if (steps.length) {
    html += '<ul class="install-list" style="margin-top:8px">' + steps.map((s) =>
      `<li><span class="num">${s.ok ? '✓' : '✕'}</span><span>${esc(s.step)}` +
      `${s.detail ? '：' + esc(s.detail) : ''}</span></li>`).join('') + '</ul>';
  }
  return html + connectManualStepsHtml(body.manualSteps, '还需人工完成');
}

function connectInstallStepHtml(item) {
  const d = item.doctor;
  const action = connectMainAction(item);
  const running = Boolean(connectState.install && connectState.install.phase === 'running');
  let html = '<div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">';
  if (action.kind === 'copy-market') {
    html += `<button class="btn primary sm" type="button" data-act="connect.copy-market">${esc(action.label)}</button>` +
      '<span class="faint" style="font-size:11.5px">ZCode 只能在界面里人工安装或更新</span>';
  } else if (action.kind === 'run') {
    html += '<button class="btn primary sm" type="button" data-act="connect.install"' +
      ` data-host="${esc(item.host)}" data-action="${esc(action.action)}"${running ? ' disabled' : ''}>` +
      (running ? '处理中…' : esc(action.label)) + '</button>';
  } else {
    html += `<span class="faint" style="font-size:12px">${esc(action.note || '无需操作')}</span>`;
  }
  html += '</div>';
  if (d && d.detected !== true) {
    html += '<div class="sec-note" style="margin-top:8px">本机没检测到这个宿主；安装前先确认它已装好并至少启动过一次。</div>';
  }
  const cliBad = d && Array.isArray(d.checks)
    ? d.checks.find((c) => c && c.id === 'codex.cli' && c.level === 'error') : null;
  if (cliBad) {
    html += '<div class="warnbar" style="margin-top:8px"><span>Codex CLI 前置不满足：' + esc(cliBad.detail) +
      (cliBad.fixHint ? '。先运行 ' + esc(cliBad.fixHint) : '') +
      '。升级 CLI 不是更新桥插件，安装/更新会被后端拒绝。</span></div>';
  }
  html += connectInstallResultHtml(item);
  if (d) html += connectManualStepsHtml(d.manualSteps, '体检建议的人工步骤');
  return html;
}

function connectOnlineStepHtml(item) {
  const main = connectMainBridge(item);
  if (connectOnline(item)) {
    const extra = main
      ? (main.version ? ' · v' + main.version : '') + (main.lastSeen ? ' · 最近心跳 ' + ago(main.lastSeen) : '')
      : '';
    return `<div class="testbox ok"><span>✓ 桥在线${esc(extra)}</span></div>`;
  }
  const seen = main && main.lastSeen;
  return '<div class="testbox fail"><span>✕ ' +
    (seen ? '桥 ' + esc(ago(seen)) + '断开' : '还没收到桥的心跳') + '</span></div>';
}

function connectTestFailText(status, body, httpStatus) {
  const s = status || 'failed';
  const code = body && connectBodyErrorCode(body) ? '（' + connectBodyErrorCode(body) + '）' : '';
  if (s === 'offline') return '它现在没连上 hub。先确认宿主已打开、桥已在线，再回来测。';
  if (s === 'unsupported') return '这个宿主的桥不支持 list 动作，没法测试连通。';
  if (s === 'busy') return '该宿主正在执行另一项连通测试，稍后再试。';
  if (s === 'timeout') {
    return body && body.claimed === false
      ? '桥没在时限内领走任务（超时）；确认宿主和桥是否在线。'
      : '桥领走了任务，但没在时限内回话（超时）。';
  }
  if (s === 'expired') return '任务在时限内过期，桥没有回话。';
  if (s === 'failed') return '测试失败' + code + '。';
  return '测试没有成功（' + s + '）' + code + (httpStatus && httpStatus !== 200 ? ' · HTTP ' + httpStatus : '') + '。';
}

/** 全局串行：同一时间只测一个宿主（后端 /api/connect/test 也按宿主互斥）。 */
function connectTestRunning() {
  return connectState.test && connectState.test.phase === 'running' ? connectState.test : null;
}

/** 测试别的宿主时，详情头部和第 4 步两个入口都禁用，并给出同一句提示。 */
function connectTestHint() {
  const run = connectTestRunning();
  if (!run) return '';
  return '<span class="faint" style="font-size:11.5px">正在测试 ' +
    esc(connectItemByHost(run.host).name) + '，请稍候</span>';
}

function connectTestStepHtml(item) {
  const run = connectTestRunning();
  const sameHost = Boolean(run && run.host === item.host);
  let html = '<div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
    '<button class="btn sm" type="button" data-act="connect.test"' +
    ` data-host="${esc(item.host)}"${run ? ' disabled' : ''}>` +
    (sameHost ? '测试中…' : '测试连通') + '</button>' +
    (run && !sameHost ? connectTestHint() : '') +
    '</div>';
  if (sameHost) {
    return html + '<div class="testbox running"><span class="spinner"></span><span>正在让宿主回一句话…</span></div>';
  }
  const test = connectState.test && connectState.test.host === item.host ? connectState.test : null;
  if (!test || !test.result) return html;
  const result = test.result;
  const body = result.body || {};
  const status = body.status || 'failed';
  if (result.ok === true && status === 'done') {
    const ms = typeof body.ms === 'number' ? `（${body.ms} ms）` : '';
    const count = typeof body.count === 'number' ? `，返回 ${body.count} 个会话` : '';
    return html + `<div class="testbox ok"><span>✓ 通上了：hub 收到了它的一条回应${esc(ms)}${esc(count)}。</span></div>`;
  }
  return html + '<div class="testbox fail"><span>✕ ' +
    esc(connectTestFailText(status, body, result.httpStatus)) + '</span></div>';
}

function connectStepsHtml(item) {
  const d = item.doctor;
  const checks = d && Array.isArray(d.checks) ? d.checks : [];
  const installed = connectInstalled(item);
  const ready = installed === true && !connectOutdated(item) && !connectFixable(item);
  const test = connectState.test && connectState.test.host === item.host ? connectState.test : null;
  const testDone = Boolean(test && test.phase === 'done' && test.result
    && test.result.ok === true && test.result.body && test.result.body.status === 'done');
  const steps = [
    {
      t: '前置条件检查',
      d: '逐项看本机环境，红色项要先处理。',
      done: Boolean(d) && !checks.some((c) => c && c.level === 'error'),
      body: connectChecksHtml(item),
    },
    {
      t: '安装/更新插件',
      d: '把桥插件装进宿主，或更新到仓库版本。',
      done: ready,
      body: connectInstallStepHtml(item),
    },
    {
      t: '确认在线',
      d: '桥会自己连上 hub，hub 收到心跳才算在线。',
      done: connectOnline(item),
      body: connectOnlineStepHtml(item),
    },
    {
      t: '测试连通',
      d: '让 hub 和它来回一句，确认真的能用。',
      done: testDone,
      body: connectTestStepHtml(item),
    },
  ];
  const firstUndone = steps.findIndex((s) => !s.done);
  return '<ol class="steps-list">' + steps.map((s, i) => {
    const cls = s.done ? 'done' : (i === firstUndone ? 'now' : '');
    return `<li class="step ${cls}"><span class="mark">${s.done ? '✓' : i + 1}</span>` +
      '<div class="s-main" style="flex:1">' +
      `<div class="s-title">${esc(s.t)}</div><div class="s-desc">${esc(s.d)}</div>` +
      (s.body || '') + '</div></li>';
  }).join('') + '</ol>';
}

function connectDocsBlock(label, text) {
  if (!text) return '';
  return '<div style="margin-top:8px"><div class="list-cap" style="padding:0 0 4px">' + esc(label) + '</div>' +
    '<div class="mono" style="white-space:pre-wrap;overflow-wrap:anywhere;color:var(--ink-2)">' + esc(text) + '</div></div>';
}

function connectDocsHtml(docs) {
  if (!docs || (!docs.install && !docs.prereq && !docs.update && !docs.notes)) {
    return '<div class="empty"><b>README 没有提供装法</b></div>';
  }
  return connectDocsBlock('前提', docs.prereq) +
    connectDocsBlock('安装', docs.install) +
    connectDocsBlock('更新', docs.update) +
    connectDocsBlock('说明', docs.notes);
}

function connectCapsHtml(item) {
  const h = item.connect;
  if (!h) return '<div class="empty"><b>接入信息未取到</b></div>';
  const actions = Array.isArray(h.actions) ? h.actions : [];
  const events = Array.isArray(h.events) ? h.events : [];
  const group = (title, list) => '<div class="cap-group"><h4>' + esc(title) + '</h4><div class="caps">' +
    (list.length
      ? list.map((x) => `<span class="cap yes"><span class="m">✓</span><span>${esc(x)}</span></span>`).join('')
      : '<span class="faint" style="font-size:12px">未声明</span>') + '</div></div>';
  const note = h.declared
    ? '这些是插件握手时自己报的；不支持的动作，hub 会当场拒绝。'
    : '插件未上报声明，下面是按宿主默认值显示的动作；以 hub 实际受理为准。';
  return '<p class="sec-note" style="margin-bottom:10px">' + esc(note) + '</p>' +
    group('动作', actions) + group('事件', events);
}

function connectLimitsHtml(item) {
  const limits = item.connect && item.connect.docs && item.connect.docs.limits;
  if (!limits) return '<div class="empty"><b>README 没有写局限</b></div>';
  return '<div class="sec-note" style="white-space:pre-wrap;overflow-wrap:anywhere">' + esc(limits) + '</div>';
}

function connectBridgeRow(b) {
  const online = b && b.online === true;
  const stateText = online ? '在线' : (b && b.lastSeen ? `${ago(b.lastSeen)}断开` : '没连过');
  return '<div class="bridge-row"><span class="dot ' + (online ? 'on' : 'off') + '"></span>' +
    '<span class="br-name">' + esc((b && (b.name || b.bridgeId)) || '—') +
    (b && b.kind === 'events' ? ' <span class="faint">（只上报事件）</span>' : '') + '</span>' +
    '<span class="br-ver">' + esc((b && b.version) || '—') + '</span>' +
    '<span class="faint" style="font-size:11.5px">' + esc(stateText) + '</span></div>';
}

function connectCompanionText(c) {
  if (!c) return '未启用（hub 没有开启伴随进程）';
  if (c.running === true) {
    return '运行中' + (c.pid ? ' · pid ' + c.pid : '') + (c.external ? '（外部启动）' : '')
      + (c.restarts ? ' · 已重启 ' + c.restarts + ' 次' : '');
  }
  const reason = {
    off: '开关为 off',
    'not-installed': '技能未安装，auto 模式不拉起',
    'missing-script': '仓库缺少 codex-bridge/bridge/main.mjs',
    external: '已有一份在跑（外部启动）',
    'spawn-failed': '启动失败',
    restarting: '崩溃后等待重启',
    'gave-up': '多次崩溃后放弃重启',
  }[c.reason] || c.reason || '未运行';
  return '未运行（' + reason + '）';
}

function connectTimeText(iso) {
  const ts = Date.parse(String(iso || ''));
  if (!Number.isFinite(ts)) return String(iso || '');
  return hhmm(ts) + '（' + ago(ts) + '）';
}

function connectDiagnoseHtml(item) {
  const h = item.connect || {};
  const d = item.doctor;
  const rows = [];
  const bridges = Array.isArray(h.bridges) ? h.bridges : [];
  const expected = Array.isArray(h.expectedBridges) ? h.expectedBridges : [];
  for (const b of bridges) rows.push(connectBridgeRow(b));
  for (const e of expected) {
    if (bridges.some((b) => b && b.bridgeId === e.bridgeId)) continue;
    rows.push(connectBridgeRow({ bridgeId: e.bridgeId, name: e.name, kind: e.kind, version: null, online: false, lastSeen: null }));
  }
  if (!bridges.length && !expected.length) {
    rows.push('<div class="bridge-row"><span class="br-name">桥</span>' +
      '<span class="faint" style="font-size:11.5px">没有桥记录</span></div>');
  }
  const kv = (k, v) => '<div class="bridge-row"><span class="br-name">' + esc(k) + '</span>' +
    '<span class="faint" style="font-size:11.5px;text-align:right;overflow-wrap:anywhere">' + esc(v) + '</span></div>';
  rows.push(kv('仓库桥版本', h.repoVersion || '未知'));
  if (item.host === 'codex' && d) {
    rows.push(kv('Codex CLI（前置，非桥版本）',
      '已装 ' + (d.installedVersion || '未知') + '，门槛 ' + (d.latestVersion || '未知')));
  }
  if (item.host === 'codex') rows.push(kv('伴随进程', connectCompanionText(h.companion)));
  rows.push(kv('日志', h.logPath || '无独立日志文件'));
  if (h.docs && h.docs.readme) rows.push(kv('README', h.docs.readme));
  if (d && d.generatedAt) rows.push(kv('体检时间', connectTimeText(d.generatedAt)));
  return rows.join('');
}

function connectFoldsHtml(item) {
  const installed = connectInstalled(item);
  const ready = installed === true && !connectOutdated(item) && !connectFixable(item);
  return '<div class="detail-card" style="padding-bottom:6px">' +
    `<details class="fold" data-fold="connect-install"${ready ? '' : ' open'}><summary>怎么装</summary>` +
    '<div class="fold-body">' +
    '<p class="sec-note" style="margin-bottom:8px">装法来自插件 README；也可以复制提示词，交给这台电脑上能执行命令的 agent。</p>' +
    connectDocsHtml(item.connect && item.connect.docs) +
    '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
    `<button class="btn sm" type="button" data-act="connect.copy-prompt" data-host="${esc(item.host)}">复制提示词，让 agent 来装</button>` +
    `<button class="btn sm ghost" type="button" data-act="connect.copy-install" data-host="${esc(item.host)}">复制安装说明</button>` +
    '</div></div></details>' +
    '<details class="fold" data-fold="connect-caps"><summary>它能做什么</summary>' +
    '<div class="fold-body">' + connectCapsHtml(item) + '</div></details>' +
    '<details class="fold" data-fold="connect-limits"><summary>它做不到的</summary>' +
    '<div class="fold-body">' + connectLimitsHtml(item) + '</div></details>' +
    '<details class="fold" data-fold="connect-diagnose"><summary>诊断</summary>' +
    '<div class="fold-body">' + connectDiagnoseHtml(item) + '</div></details>' +
    '</div>';
}

function connectDetailHtml(item) {
  const h = item.connect || {};
  const st = connectStateInfo(item);
  const main = connectMainBridge(item);
  const run = connectTestRunning();
  const thisHostRunning = Boolean(run && run.host === item.host);
  const sub = [h.via === 'bridge' ? '桥插件' : '', h.pluginName || '',
    main && main.version ? `${main.name || main.bridgeId} v${main.version}` : '']
    .filter(Boolean).join(' · ');
  const tone = st.tone === 'red' ? 'red' : st.tone === 'amber' ? 'amber' : st.tone === 'green' ? 'green' : '';
  return '<div class="detail-card">' +
    '<div class="detail-head">' + avatar(item.host, true) +
    `<div><h2>${esc(item.name)}</h2><div class="dh-sub">${esc(sub || h.summary || '接入详情')}</div></div>` +
    '<div class="dh-actions">' +
    `<button class="btn primary sm" type="button" data-act="connect.test" data-host="${esc(item.host)}"` +
    `${run ? ' disabled' : ''}>${thisHostRunning ? '测试中…' : '测试连通'}</button>` +
    `<button class="btn ghost sm" type="button" data-act="connect.copy-install" data-host="${esc(item.host)}">复制安装说明</button>` +
    (run && !thisHostRunning ? connectTestHint() : '') +
    '</div></div>' +
    `<div class="state-strip ${tone}"><span class="dot ${st.dot}"></span>` +
    `<span style="min-width:0;overflow-wrap:anywhere">${esc(st.label)}${st.line ? ' · ' + esc(st.line) : ''}</span></div>` +
    connectStepsHtml(item) +
    '</div>' + connectFoldsHtml(item);
}

function connectWebhookDetail() {
  const configured = Boolean(state.overview && state.overview.webhookConfigured);
  return '<div class="detail-card optional"><div class="detail-head">' +
    '<span class="avatar a-webhook lg">W</span>' +
    '<div><h2>Webhook 接入</h2><div class="dh-sub">可选 · 给不能装插件的宿主用</div></div>' +
    `<div class="dh-actions">${chip(configured ? '已配置' : '未配置', configured ? 'green' : '')}</div></div>` +
    '<div class="state-strip">' + (configured
      ? 'hub 会把短通知推给你的接入方，由它在本机执行 msgbox 命令。配置、保存与测试推送由 Webhook 票据接通。'
      : '还没有配置。配置、保存与测试推送由 Webhook 票据接通。') + '</div></div>';
}

function connectWarnBars() {
  let html = '';
  if (connectState.error && connectState.data) {
    html += '<div class="warnbar"><span>接入信息刷新失败：' + esc(connectState.error) + '（显示的是上次结果）</span></div>';
  }
  if (connectState.doctorError) {
    html += '<div class="warnbar"><span>体检结果读取失败：' + esc(connectState.doctorError) +
      (connectState.doctor ? '（显示的是上次结果）' : '') + '</span></div>';
  }
  return html;
}

function connectSkeleton(text) {
  return '<div class="connect"><div class="conn-list"><div class="panel"><div class="panel-body pad">' +
    '<div class="empty"><b>接入</b><span class="faint">' + esc(text) + '</span></div></div></div></div>' +
    '<div class="conn-detail"><div class="detail-card"><div class="empty"><b>' + esc(text) + '</b>' +
    '<span class="faint">本机宿主、插件状态和体检结果会显示在这里</span></div></div></div></div>';
}

function connectErrorPanel(message) {
  return '<div class="connect"><div class="conn-list"><div class="panel"><div class="panel-body pad">' +
    '<div class="empty"><b>读取失败</b><span class="faint">' + esc(message) + '</span></div></div></div></div>' +
    '<div class="conn-detail"><div class="detail-card"><div class="empty"><b>接入信息读取失败</b>' +
    '<span class="faint">' + esc(message) + '</span>' +
    '<div style="margin-top:10px"><button class="btn sm" type="button" data-act="connect.reload">重试</button></div>' +
    '</div></div></div></div>';
}

function connectEmptyDetail() {
  return '<div class="detail-card"><div class="empty"><b>没有可显示的宿主</b>' +
    '<span class="faint">体检和接入信息取到后这里会显示详情</span></div></div>';
}

function connectSelection(items) {
  if (state.hostSel === 'webhook') return 'webhook';
  if (state.hostSel && items.some((i) => i.host === state.hostSel)) return state.hostSel;
  const first = items.find((i) => connectIsDetected(i)) || items[0];
  return first ? first.host : '';
}

function viewConnect() {
  const c = connectState;
  if (!connectLoading && Date.now() - c.loadedAt >= CONNECT_REFRESH_MS) loadConnect();
  const items = connectHostItems();
  if (!items.length && !c.data && !c.doctor) {
    return c.error ? connectErrorPanel(c.error) : connectSkeleton('正在读取体检与接入信息…');
  }
  const selected = connectSelection(items);
  state.hostSel = selected;
  const detected = items.filter((i) => connectIsDetected(i));
  const undetected = items.filter((i) => !connectIsDetected(i));
  let detail = connectEmptyDetail();
  if (selected === 'webhook') detail = connectWebhookDetail();
  else {
    const item = items.find((i) => i.host === selected);
    if (item) detail = connectDetailHtml(item);
  }
  return '<div class="connect">' + connectListHtml(detected, undetected, connectWebhookHost()) +
    '<div class="conn-detail">' + connectWarnBars() + detail + '</div></div>';
}

// ---- 写操作：安装/修复、测试连通（结果原样展示，不把 ok:false 当成功）--------

async function runConnectInstall(host, action) {
  if (!host || (connectState.install && connectState.install.phase === 'running')) return;
  const item = connectItemByHost(host);
  connectState.install = { host, action, phase: 'running', result: null };
  renderConnectIfActive();
  let result;
  try {
    const r = await apiFull('/api/connect/install', {
      method: 'POST',
      body: JSON.stringify({ host, action }),
    });
    result = { httpStatus: r.httpStatus, ok: r.ok, body: r.body || {} };
  } catch (err) {
    result = {
      httpStatus: 0,
      ok: false,
      body: { status: 'failed', errorCode: 'network', message: err && err.message ? err.message : '网络错误' },
    };
  }
  connectState.install = { host, action, phase: 'done', result };
  const body = result.body;
  if (result.ok && body.status === 'done') {
    toast(`${item.name}：${CONNECT_INSTALL_LABEL[action] || action}完成`);
  } else if (body.status === 'manual-only') {
    toast(body.message || '需要人工完成');
  } else {
    toast(`${item.name}：${connectInstallStatusLabel(body.status || 'failed')}` +
      `${connectBodyMessage(body) ? ' · ' + connectBodyMessage(body) : ''}`);
  }
  await loadConnect({ doctor: true });
}

async function runConnectTest(host) {
  const busy = connectTestRunning();
  if (busy) {
    toast(`正在测试 ${connectItemByHost(busy.host).name}，请稍候`);
    return;
  }
  if (!host) return;
  connectState.test = { host, phase: 'running', result: null };
  renderConnectIfActive();
  let result;
  try {
    const r = await apiFull('/api/connect/test', {
      method: 'POST',
      body: JSON.stringify({ host }),
    });
    result = { httpStatus: r.httpStatus, ok: r.ok, body: r.body || {} };
  } catch (err) {
    result = {
      httpStatus: 0,
      ok: false,
      body: { status: 'failed', errorCode: 'network', message: err && err.message ? err.message : '网络错误' },
    };
  }
  connectState.test = { host, phase: 'done', result };
  renderConnectIfActive();
  const body = result.body;
  if (result.ok && body.status === 'done') {
    toast(`通上了${typeof body.ms === 'number' ? `（${body.ms} ms）` : ''}`);
  } else {
    toast(`测试未通过：${connectTestFailText(body.status, body, result.httpStatus)}`);
  }
}

onAction('connect.select', (el) => {
  state.hostSel = el.dataset.host || '';
  renderView();
});

onAction('connect.reload', () => {
  loadConnect({ doctor: true });
});

onAction('connect.copy-market', () => {
  const path = connectMarketplacePath();
  if (!path) {
    toast('仓库路径还没读到，稍后再试');
    return;
  }
  copy(path);
});

onAction('connect.copy-install', (el) => {
  copy(connectInstallText(connectItemByHost(el.dataset.host)));
});

onAction('connect.copy-prompt', (el) => {
  copy(connectPromptText(connectItemByHost(el.dataset.host)));
});

onAction('connect.install', (el) => {
  runConnectInstall(el.dataset.host || '', el.dataset.action || 'install');
});

onAction('connect.test', (el) => {
  runConnectTest(el.dataset.host || '');
});

/* ============================================================================
 * 视图 5/6 · 身份
 * ========================================================================== */

function viewIdentities() {
  return '<div class="idgrid">' +
    '<div class="panel"><div class="panel-head"><h2>名字</h2></div>' +
    '<div class="panel-body pad"><div class="empty"><b>身份列表尚未接线</b>' +
    '<span class="faint">名字、指向和备注会在接通后显示</span></div></div></div>' +
    '<div class="panel"><div class="panel-head"><h2>新建</h2></div><div class="panel-body pad">' +
    '<div class="form" data-edit-region="identity-form">' +
    '<div class="field"><label for="idName">名字</label>' +
    '<input id="idName" maxlength="40" placeholder="如 前端、审稿" autocomplete="off"></div>' +
    '<div class="field"><label for="idTarget">指向</label>' +
    '<select class="select" id="idTarget" style="width:100%"><option value="">不指向</option></select></div>' +
    '<div class="field"><label for="idAlias">别名</label>' +
    '<input id="idAlias" placeholder="fe, 前端会话" autocomplete="off"></div>' +
    '<div class="field"><label for="idDesc">备注</label>' +
    '<input id="idDesc" placeholder="备注" autocomplete="off"></div>' +
    '<div class="form-foot"><button class="btn primary" type="button" data-act="identities.save">保存</button></div>' +
    '</div></div></div></div>';
}

// 01 只验证编辑保护，不接接口；05 在本区替换为真实保存/编辑/删除。
onAction('identities.save', () => toast('身份保存尚未接线'));

/* ============================================================================
 * 视图 6/6 · 高级与调试
 * ========================================================================== */

function viewAdvanced() {
  return placeholderPanel('高级与调试', '原始事件、叫醒结论和阶段列表会在接通后显示');
}

// 01 预留：08 在本区替换占位并补齐筛选、事件表和术语表。
onAction('advanced.filter', (el) => {
  state.advFilter = el.dataset.filter || 'all';
  renderView();
});

/* ============================================================================
 * 交互区：事件委托、主题、导航、刷新、抽屉、启动
 * ========================================================================== */

const VIEW_META = {
  overview: { title: '概览', render: viewOverview },
  sessions: { title: '会话', render: viewSessions },
  inbox: { title: '给你的', render: viewInbox },
  connect: { title: '接入', render: viewConnect },
  identities: { title: '身份', render: viewIdentities },
  advanced: { title: '高级与调试', render: viewAdvanced },
};

onAction('nav', (el) => go(el.dataset.view));
onAction('theme', () => cycleTheme());
onAction('refresh', () => {
  state.focusEdit = true;
  refresh({ manual: true }).finally(() => { state.focusEdit = false; });
});
onAction('drawer.close', () => closeSession());
onAction('copy', (el) => copy(el.dataset.copy || ''));
onAction('session.open', (el) => openSession(el.dataset.ref));

function cycleTheme() {
  const i = THEMES.indexOf(state.theme);
  state.theme = THEMES[(i + 1) % THEMES.length];
  try { localStorage.setItem(THEME_KEY, state.theme); } catch { /* 忽略 */ }
  applyTheme();
}

function go(view) {
  if (!VIEW_META[view]) return;
  state.view = view;
  state.sessionRef = null;
  lastEditFocus = null;
  renderAll();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.addEventListener('click', (e) => {
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return;
  const el = target.closest('[data-act]');
  if (!el) return;
  const name = el.getAttribute('data-act');
  if (!name) return;
  e.preventDefault();
  dispatchAction(name, el, e);
});

document.addEventListener('focusin', (e) => rememberEditFocus(e.target));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.sessionRef) closeSession();
});

const scrim = $('#scrim');
if (scrim) scrim.addEventListener('click', () => closeSession());

if (window.matchMedia) {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = () => { if (state.theme === 'auto') applyTheme(); };
  if (mq.addEventListener) mq.addEventListener('change', onChange);
  else if (mq.addListener) mq.addListener(onChange);
}

window.addEventListener('scroll', () => {
  const bar = $('#topbar');
  if (bar) bar.classList.toggle('stuck', window.scrollY > 6);
}, { passive: true });

function boot() {
  applyTheme();
  uiReady = true;
  if (!token) {
    state.gate = 'no-token';
    state.sessionRef = null;
    setHubStatus(false);
    renderAll();
    return;
  }
  state.gate = null;
  setHubConnecting();
  renderAll();
  refresh();
  startPolling();
}

boot();
