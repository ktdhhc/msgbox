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
  const res = resolvedTheme();
  document.documentElement.dataset.theme = res;
  const btn = $('#themeBtn');
  if (btn) {
    btn.textContent = res === 'dark' ? '☀' : '☾';
    btn.title = res === 'dark' ? '切到浅色模式' : '切到深色模式';
  }
  const map = { light: '#thLight', dark: '#thDark', auto: '#thAuto' };
  Object.keys(map).forEach((k) => {
    const el = $(map[k]);
    if (el) el.classList.toggle('on', state.theme === k);
  });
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
const PAGE_SIZE = 20;
const INBOX_PAGE_SIZE = 15;
const state = {
  view: 'overview',
  theme: loadTheme(),
  pages: { sessions: 1, inboxPending: 1, inboxDone: 1, advEvents: 1, advPhases: 1 },
  overview: null, // 最近一次 /api/overview 的完整结果，后续视图复用
  gate: null, // null | 'no-token' | 'unauthorized'
  sessionRef: null, // 打开的会话抽屉
  connected: false,
  port: null,
  focusEdit: false, // 手动刷新时把焦点还回编辑区
  hostSel: '', // 接入视图预选宿主（06 用）
  advFilter: 'all', // 高级视图筛选（08 用）
  phaseFilter: 'all', // 会话视图的状态分段
  hostFilter: 'all', // 会话视图的宿主筛选
  query: '', // 会话视图的关键字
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
  const ov = state.overview;
  const s = sessionByRef(ref);
  const phase = phaseOf(s);
  // 往来：送进这个会话的（sessionRef）和它发出去的（from）都算。
  const msgs = (ov?.forwards || []).filter((x) => x.sessionRef === ref || x.from === ref).slice(0, 5);
  const evs = (ov?.events || []).filter((e) => e.sessionRef === ref).slice(0, 4);
  const subs = s.subs.length
    ? s.subs.map((w) => `${esc(w.who)}：${esc(w.on.join('、'))}${w.once ? '（一次性）' : ''}`).join('；')
    : '—';

  drawer.innerHTML = '<div class="drawer-head">' + avatar(ref, true) +
    '<div style="min-width:0"><h2>' + esc(s.title) + '</h2>' +
    `<div class="dh-sub">${esc(ref)}</div></div>` +
    '<button class="btn ghost icon" type="button" data-act="drawer.close" aria-label="关闭" style="margin-left:auto">✕</button>' +
    '</div><div class="drawer-body">' +
    '<div class="dsec"><h3>现在</h3><div>' + chip(phase.label, phase.tone, phase.why) + '</div>' +
    (s.queued ? `<p style="margin-top:6px" class="mono">${s.queued} 条排队</p>` : '') + '</div>' +
    '<div class="dsec"><h3>停下时提醒谁</h3>' +
    `<div class="kv"><span class="k">订阅</span><span>${subs}</span></div>` +
    `<div class="kv"><span class="k">宿主</span><span>${esc(hostMeta(s.host).name)} · ${tagOf(s.host)}</span></div>` +
    `<div class="kv"><span class="k">最近</span><span>${esc(s.last || '—')} · ${ago(s.lastAt)}</span></div></div>` +
    '<div class="dsec"><h3>最近的往来</h3>' + (msgs.length ? msgs.map((m) => {
      const mine = m.from === ref;
      const text = String(m.text == null ? '' : m.text);
      return '<div class="dmsg"><div class="dm-head">' +
        (mine ? `它发给 ${esc(addrName(m.to))}` : `来自 ${esc(addrName(m.from))}`) +
        ` · ${ago(m.finishedAt || m.at)}</div>` +
        `${esc(text.length > 90 ? `${text.slice(0, 90)}…` : text)}</div>`;
    }).join('') : '<p class="muted">—</p>') + '</div>' +
    '<div class="dsec"><h3>最近的结论</h3>' + (evs.length ? evs.map((e) =>
      `<div class="devent"><span class="dt">${hhmm(e.at)}</span><span>${esc(eventBrief(e))}</span></div>`,
    ).join('') : '<p class="muted">—</p>') + '</div>' +
    '<div class="drawer-foot"><button class="btn sm ghost icon" type="button" data-act="copy"' +
    ` data-copy="${esc(ref)}" aria-label="复制地址" title="复制地址">${I.copy}</button>` +
    `<button class="btn sm" type="button" data-act="session.name" data-ref="${esc(ref)}">设为身份</button></div>` +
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
    // 导航「给你的」计数：未完成通知数（pending / notified），与视图同一口径。
    setNavCount('inbox', inboxPendingCount(data));
    state.gate = null;
    setHubStatus(true, data.port);
    // 在线桥的实时列表按 15 秒节流另取，回来后再渲染一次；不拖慢这次 /api/overview 的显示。
    void loadBridgeSessions();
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

/* ---- 会话合并：Hub 已知会话 + 各在线桥的实时 list（15 秒节流）------------ */

const BRIDGE_LIST_MS = 15000;
const bridgeSessions = new Map(); // 完整会话地址 → { title, status, source, at }
let bridgeListAt = 0; // 上次向在线桥要列表的时刻，用于 15 秒节流
let bridgeListLoading = false;
let lastSessionCount = -1; // 导航徽标只在会话数变化时重画

// 会话现在的阶段：与原型一致的五种；另加「未知」，表示 Hub 还没收到它的停下事件。
const SESSION_PHASE = {
  running: ['在跑', 'blue', '宿主报告它正在跑'],
  waiting: ['等你处理', 'red', '在等你审批或回答'],
  paused: ['暂停', 'amber', '主 agent 停下了，还有后台任务'],
  stopped: ['已停下', 'green', '主 agent 已经停下'],
  offline: ['离线', 'red', '宿主没连上，消息在排队'],
  unknown: ['未知', '', '还没收到它的停下事件'],
};

// 转发（Hub 代送的消息）的类别显示名；会话列表「最近」和抽屉里的往来共用。
const FORWARD_KIND = {
  notify: '回报', ask: '提问', done: '做完提醒', attention: '等处理提醒', 'user-notice': '转告',
};
// Hub 判定「又动起来了」的依据（phaseOf 里的 resumed.via）。
const RESUME_WHY = {
  'user-input': '停下后你又在里面输入了',
  agent: '停下后它又发了回报/提问',
  delivered: '停下后又有消息送进去了',
  answered: '停下后审批/提问已经答了',
};

/** 桥列表里一条会话的完整地址：会话引用优先，其次嵌套 sessionId / id；缺宿主前缀就补上。 */
function bridgeRefOf(host, s) {
  const raw = typeof s.session === 'string' ? s.session
    : s.session && typeof s.session.sessionId === 'string' ? s.session.sessionId
      : typeof s.id === 'string' ? s.id : null;
  if (!raw) return null;
  return raw.includes(':') ? raw : `${host}:${raw}`;
}

/** 能列会话的在线派活桥：离线桥的 list 会排队干等，webhook 接入方没有 list。 */
function listableHosts() {
  return (state.overview?.table || []).filter((h) =>
    h.online && h.via !== 'webhook' && (!Array.isArray(h.actions) || h.actions.includes('list')));
}

/**
 * 15 秒最多问一次在线桥；离线桥不问。某桥列表失败只丢它自己的结果，
 * Hub 已知会话照常显示，不因此整页报错。
 */
async function loadBridgeSessions() {
  if (bridgeListLoading) return;
  if (Date.now() - bridgeListAt < BRIDGE_LIST_MS) return;
  bridgeListAt = Date.now();
  bridgeListLoading = true;
  let changed = false;
  try {
    await Promise.all(listableHosts().map(async (h) => {
      let rows;
      try {
        const r = await api('/api/call', {
          method: 'POST',
          body: JSON.stringify({ host: h.host, action: 'list', input: { limit: 200 }, waitMs: 8000 }),
        });
        rows = (r && r.result && Array.isArray(r.result.sessions)) ? r.result.sessions : [];
      } catch {
        return; // 桥离线或列表失败：保留 Hub 已知会话
      }
      const fresh = new Map();
      for (const s of rows) {
        const ref = bridgeRefOf(h.host, s);
        if (!ref) continue;
        fresh.set(ref, {
          title: typeof s.title === 'string' ? s.title : '',
          status: typeof s.status === 'string' ? s.status : null,
          // 'live' / 'saved' 用桥自己说的；桥没给 statusSource 时记 'unknown'，不冒充 saved。
          source: s.statusSource === 'live' ? 'live' : s.statusSource === 'saved' ? 'saved' : 'unknown',
          at: Date.now(),
        });
      }
      // 这次没再出现的会话从缓存里去掉，避免宿主里已删除的会话一直挂在页面上。
      for (const ref of [...bridgeSessions.keys()]) {
        if (hostOf(ref) === h.host && !fresh.has(ref)) bridgeSessions.delete(ref);
      }
      for (const [ref, v] of fresh) bridgeSessions.set(ref, v);
      changed = true;
    }));
  } finally {
    bridgeListLoading = false;
  }
  if (changed && uiReady) renderAll();
}

function identityName(ref) {
  const hit = (state.overview?.identities || []).find((i) => i.target === ref);
  return hit ? hit.name : null;
}

/** 会话名：桥列表的真实标题优先，其次用户起的身份名，最后退回会话 id。 */
function sessionTitle(ref, live) {
  if (live && live.title) return live.title;
  const named = identityName(ref);
  if (named) return named;
  const i = ref.indexOf(':');
  return i > 0 ? ref.slice(i + 1) : ref;
}

/** 地址显示名：身份名 → 你 / Webhook 接入 → 桥列表标题 → 原地址。 */
function addrName(ref) {
  if (!ref) return '未知';
  if (ref === 'user') return '你';
  if (ref === 'webhook' || ref === 'dispatcher') return 'Webhook 接入';
  return identityName(ref) || bridgeSessions.get(ref)?.title || ref;
}

function isHostOnline(host) {
  if (!host) return false;
  const row = (state.overview?.table || []).find((h) => h.host === host);
  return Boolean(row && row.online);
}

// Hub 里这些阶段不能因为一条更旧的桥状态丢掉：等审批要你处理、暂停要留后台说明、
// 在跑是 Hub 按「停下后又动起来」推的。
const HUB_PROTECTED_PHASE = new Set(['waiting-you', 'paused', 'running']);

/**
 * 会话现在的阶段。宿主自己的实时状态比 Hub 记录新才作数；宿主没连上时只按 Hub 记着的
 * 阶段说（桥缓存是掉线前的旧状态，不参与覆盖），但「等你处理」「暂停」照旧保留，
 * 不因桥掉线丢掉待办和暂停说明。
 */
function sessionPhase(ref, { live, hostOnline, queued }) {
  const hub = state.overview?.phases?.[ref] || null;
  const hubAt = Number(hub?.at) || 0;
  const bg = Number(hub?.background);
  const unsure = Number(hub?.unsure) > 0
    ? `；另有 ${hub.unsure} 个较早的后台任务没找到结束记录，没算进去` : '';

  // 宿主没连上：Hub 记着要你处理的状态就保留，否则就是离线；桥里缓存的状态一概不用。
  if (!hostOnline) {
    const off = queued > 0 ? `宿主没连上，${queued} 条消息在排队` : '宿主没连上';
    if (hub?.phase === 'waiting-you') return { key: 'waiting', why: `最近一次是等审批/提问；${off}` };
    if (hub?.phase === 'paused') {
      return { key: 'paused', why: `主 agent 停下了，后台还有 ${bg > 0 ? bg : '?'} 个任务没回来${unsure}；${off}` };
    }
    return { key: 'offline', why: off };
  }

  const status = (live && live.status) || '';
  const liveAt = Number(live && live.at) || 0;
  // 桥列表的状态来源：'live' 是宿主实时报的，'saved' 是宿主上一轮保存的结果，
  // 'unknown' 是桥没给 statusSource（dsh / claude / codex / antigravity 都不给）。
  const source = (live && live.source) || 'unknown';
  const hubProtected = HUB_PROTECTED_PHASE.has(hub?.phase);

  // 在跑 / 等审批：桥报的比 Hub 记的新就用它（saved 的这类状态也比 Hub 旧阶段有信息）。
  if (status && status !== 'idle' && liveAt >= hubAt) {
    if (status === 'running') return { key: 'running', why: '宿主报告主 agent 正在运行' };
    if (status === 'needs_attention') return { key: 'waiting', why: '宿主报告会话在等审批/提问' };
  }
  // 空闲：只有 Hub 没有要保留的阶段时才采用。显式 saved 的 idle 是上一轮结果，桥没给
  // 来源的 idle 是它现在的看法——两者都不该盖掉等审批/暂停/在跑，但 Hub 什么都没记时
  // 要采用它（否则不报 statusSource 的桥会让会话一直挂着「未知」）。
  if (status === 'idle' && !hubProtected) {
    return {
      key: 'stopped',
      why: source === 'saved' && hub ? '宿主上一轮报告主 agent 空闲' : '宿主报告主 agent 空闲',
    };
  }
  if (hub?.phase === 'running') return { key: 'running', why: RESUME_WHY[hub.via] || '停下后又动起来了' };
  if (hub?.phase === 'waiting-you') return { key: 'waiting', why: '最近一次是等审批/提问' };
  if (hub?.phase === 'paused') {
    return { key: 'paused', why: `主 agent 停下了，后台还有 ${bg > 0 ? bg : '?'} 个任务没回来${unsure}` };
  }
  if (hub?.phase === 'stopped') {
    return { key: 'stopped', why: `最近一次停下${bg > 0 ? `时还有 ${bg} 个后台任务` : '时没有确定在跑的后台任务'}${unsure}` };
  }
  return { key: 'unknown', why: '还没收到它的停下事件' };
}

/** 一条事件的短结论：会话列表「最近」和抽屉里的「最近的结论」共用。 */
function eventBrief(e) {
  const d = e.data || {};
  switch (e.type) {
    case 'session.idle': {
      const bg = Number(d.background);
      if (d.kind === 'error') return d.error ? `出错中断：${String(d.error).slice(0, 18)}` : '出错中断了';
      if (d.kind === 'interrupted') return '被打断了';
      if (d.kind === 'restart') return '宿主重启后停下';
      if (bg > 0) return `停下了，后台还有 ${bg} 个任务`;
      return '停下了';
    }
    case 'session.needs_attention':
      if (d.kind === 'approval') return d.tool ? `在等你审批（${d.tool}）` : '在等你审批';
      if (d.kind === 'question') return '在等你回答';
      return '在等你处理';
    case 'agent.notify': return '发了一条回报';
    case 'agent.ask': return '发了一条提问';
    case 'user.input': return '你在这里亲手输入过';
    case 'peer.message': return '收到一条用宿主工具发来的消息';
    case 'bridge.online': return '桥上线';
    case 'bridge.offline': return '桥离线';
    case 'host.stuck': return `宿主离线，${d.queued ?? '?'} 条任务排队送不出去`;
    case 'chain.held': return '一条消息被扣下';
    default: return e.type;
  }
}

/** 一条转发的短结论：送进这个会话的消息现在到哪一步。 */
function forwardBrief(x) {
  const kind = FORWARD_KIND[x.kind];
  if (x.delivery === 'held') return '一条消息被扣下';
  if (x.delivery === 'pending' || x.delivery === 'retrying') return '有一条消息在排队';
  if (x.delivery === 'failed' || x.delivery === 'rejected' || x.delivery === 'dropped') return '一条消息没送到';
  if (x.delivery === 'expired') return '一条消息过期没送到';
  if (x.action === 'create') return '新建了会话';
  return kind ? `收到一条${kind}` : '收到一条消息';
}

/**
 * 合并 /api/overview 已知会话（事件、转发、订阅、逐会话待投递）与各在线桥 list
 * 的实时结果，返回统一的会话数组供概览/会话/抽屉复用，按最近动静新→旧。
 */
function getSessions() {
  const ov = state.overview;
  if (!ov) return [];
  const refs = new Set();
  const lastAt = new Map();
  const bump = (ref, at) => {
    if (ref && Number.isFinite(at) && at > (lastAt.get(ref) || 0)) lastAt.set(ref, at);
  };
  const lastEvent = new Map(); // 事件和转发都按新→旧给，每个会话留最新一条
  const lastForward = new Map();
  for (const e of ov.events || []) {
    if (!e.sessionRef) continue;
    refs.add(e.sessionRef);
    bump(e.sessionRef, e.at);
    if (!lastEvent.has(e.sessionRef)) lastEvent.set(e.sessionRef, e);
  }
  for (const x of ov.forwards || []) {
    if (!x.sessionRef) continue;
    refs.add(x.sessionRef);
    bump(x.sessionRef, x.finishedAt || x.at);
    if (!lastForward.has(x.sessionRef)) lastForward.set(x.sessionRef, x);
  }
  for (const w of ov.watches || []) if (w.sessionRef) refs.add(w.sessionRef);
  for (const ref of Object.keys(ov.queuedBySession || {})) refs.add(ref);
  for (const ref of bridgeSessions.keys()) refs.add(ref);

  const sessions = [...refs].map((ref) => {
    const live = bridgeSessions.get(ref);
    const host = hostOf(ref) || null;
    const queued = Number((ov.queuedBySession || {})[ref]) || 0;
    const hostOnline = isHostOnline(host);
    const phase = sessionPhase(ref, { live, hostOnline, queued });
    const subs = (ov.watches || []).filter((w) => w.sessionRef === ref).map((w) => ({
      who: addrName(w.subscriber),
      on: (w.on || []).map((k) => (k === 'done' ? '做完' : k === 'attention' ? '等审批' : k)),
      once: Boolean(w.once),
    }));
    const ev = lastEvent.get(ref);
    const fw = lastForward.get(ref);
    let last = '';
    if (ev && (!fw || ev.at >= (fw.finishedAt || fw.at))) last = eventBrief(ev);
    else if (fw) last = forwardBrief(fw);
    if (last.length > 28) last = `${last.slice(0, 28)}…`;
    return {
      ref,
      host,
      title: sessionTitle(ref, live),
      phase: phase.key,
      why: phase.why,
      queued,
      subs,
      last,
      lastAt: lastAt.get(ref) || 0,
      online: hostOnline,
    };
  });
  sessions.sort((a, b) => b.lastAt - a.lastAt);
  if (uiReady && sessions.length !== lastSessionCount) {
    lastSessionCount = sessions.length;
    setNavCount('sessions', sessions.length);
  }
  return sessions;
}

/** 抽屉按地址取会话；会话暂时不在合并集合里也保留抽屉（刷新时不自动关）。 */
function sessionByRef(ref) {
  return getSessions().find((s) => s.ref === ref) || {
    ref, host: hostOf(ref), title: ref, phase: 'unknown', why: '', queued: 0,
    subs: [], last: '', lastAt: 0, online: isHostOnline(hostOf(ref)),
  };
}

/** 会话阶段的展示片段：标签、色调、说明；视图和抽屉共用。 */
function phaseOf(s) {
  const p = SESSION_PHASE[s.phase] || SESSION_PHASE.unknown;
  return { key: s.phase, label: p[0], tone: p[1], why: s.why || p[2] };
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

// 概览自用的三个图标（与共享图标一样是内联 SVG）。
const I_ATTN_HAND = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 2.5v2M3.2 4.2l1.4 1.4M12.8 4.2l-1.4 1.4"/><circle cx="8" cy="9" r="4.2"/></svg>';
const I_ATTN_CLOCK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.2" stroke-linecap="round"/></svg>';
const I_ATTN_CHECK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.4l3.2 3.2L13 4.8"/></svg>';

// 「最需关注」的前五个会话按这个顺序取：等处理的排最前，已停下的排最后。
const OVERVIEW_RANK = { waiting: 0, running: 1, paused: 2, offline: 3, stopped: 4 };

/** 版本号比较：只比数字段（0.4.9 < 0.4.12）。仓库里没有版本时调用方不显示「有新版」。 */
function overviewVerCmp(a, b) {
  const pa = String(a || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * 一张宿主卡的状态。只看 overview 宿主表里的桥与仓库版本：
 * 只有事件桥（eventsOnly）在线不算派活桥在线；桥比仓库旧才是「有新版」。
 * Codex 的 CLI 前置版本不在宿主表里，这里不读那两个 CLI 门槛字段。
 */
function overviewHostState(row) {
  const bridges = Array.isArray(row && row.bridges) ? row.bridges : [];
  if (!bridges.length) return { tone: 'off', label: '未接入', chip: '' };
  const mains = bridges.filter((b) => !b.eventsOnly);
  const on = mains.find((b) => b.online);
  if (!on) return { tone: 'bad', label: '离线', chip: 'red' };
  const latest = row && row.latest ? String(row.latest) : '';
  if (latest && on.version && overviewVerCmp(on.version, latest) < 0) {
    return { tone: 'warn', label: '有新版', chip: 'amber' };
  }
  return { tone: 'ok', label: '在线', chip: 'green' };
}

/** 顶部待办：真实存在的未读、被扣下、等待中的会话各一张；全无时一张「没有待办」。 */
function overviewAttention(data, sessions) {
  const unread = inboxPendingCount(data);
  const held = Array.isArray(data.held) ? data.held : [];
  const waiting = sessions.filter((s) => s.phase === 'waiting');
  const attn = [];
  if (unread) {
    // 有提问时用更醒目的警示色，与原型一致；其余是普通待看。
    const ask = (data.notices || []).some((n) => n && n.status !== 'done' && n.kind === 'ask');
    attn.push('<button class="attn ' + (ask ? 'warn' : 'blue') + '" type="button"' +
      ' data-act="overview.go" data-view="inbox">' +
      `<span class="ic">${I.inbox}</span><span class="txt"><span class="num">${unread}</span>` +
      '<span class="lbl">给你的</span></span><span class="go">→</span></button>');
  }
  if (held.length) {
    attn.push('<button class="attn bad" type="button" data-act="overview.go" data-view="inbox">' +
      `<span class="ic">${I_ATTN_HAND}</span><span class="txt"><span class="num">${held.length}</span>` +
      '<span class="lbl">被扣下</span></span><span class="go">→</span></button>');
  }
  if (waiting.length) {
    attn.push('<button class="attn warn" type="button" data-act="overview.open-session"' +
      ` data-ref="${esc(waiting[0].ref)}">` +
      `<span class="ic">${I_ATTN_CLOCK}</span><span class="txt"><span class="num">${waiting.length}</span>` +
      `<span class="lbl">${esc(waiting[0].title)}</span></span><span class="go">→</span></button>`);
  }
  if (!attn.length) {
    attn.push(`<div class="attn calm ok"><span class="ic">${I_ATTN_CHECK}</span><span class="txt">` +
      '<b style="font-size:13.5px">没有待办</b></span></div>');
  }
  return `<div class="attention">${attn.join('')}</div>`;
}

function viewOverview() {
  const data = state.overview || {};
  const sessions = getSessions();
  // 宿主表里的 Webhook 是接入方式，不是五类宿主之一；它的配置在「接入」页。
  const hosts = (Array.isArray(data.table) ? data.table : []).filter((h) => h && h.via !== 'webhook');
  const onlineHosts = hosts.filter((h) => {
    const tone = overviewHostState(h).tone;
    return tone !== 'off' && tone !== 'bad';
  });

  const hostCards = hosts.map((h) => {
    const st = overviewHostState(h);
    const n = sessions.filter((s) => s.host === h.host).length;
    return '<button class="host-card' + (st.tone === 'off' || st.tone === 'bad' ? ' dim' : '') + '"' +
      ' type="button" data-act="overview.host"' + ` data-host="${esc(h.host)}">` +
      avatar(h.host) +
      `<span class="hc-main"><span class="hc-name">${esc(h.name || hostMeta(h.host).name)}</span>` +
      `<span class="hc-sub">${esc(st.label + (n ? ` · ${n} 个会话` : ''))}</span></span>` +
      `<span class="hc-state">${chip(st.label, st.chip)}</span></button>`;
  }).join('');

  const focus = sessions.slice()
    .sort((a, b) => (OVERVIEW_RANK[a.phase] ?? 9) - (OVERVIEW_RANK[b.phase] ?? 9))
    .slice(0, 5);
  const focusRows = focus.map((s) => {
    const p = phaseOf(s);
    return '<button class="sessline" type="button" data-act="overview.open-session"' +
      ` data-ref="${esc(s.ref)}">` +
      avatar(s.ref) +
      `<span class="sl-main"><span class="sl-title">${esc(s.title)}</span>` +
      `<span class="sl-sub">${esc(s.last || '—')} · ${ago(s.lastAt)}</span></span>` +
      `<span class="sl-state">${chip(p.label, p.tone, p.why)}</span></button>`;
  }).join('');

  return overviewAttention(data, sessions) +

    '<div class="block"><div class="block-head"><h2>宿主</h2>' +
    `<span class="sub">${onlineHosts.length} / ${hosts.length}</span>` +
    '<span class="right"><button class="linkbtn" type="button" data-act="overview.go"' +
    ' data-view="connect">接入 →</button></span></div>' +
    `<div class="host-grid">${hostCards}</div></div>` +

    '<div class="block"><div class="panel"><div class="panel-head"><h2>会话</h2>' +
    '<span class="right"><button class="linkbtn" type="button" data-act="overview.go"' +
    ` data-view="sessions">全部 ${sessions.length} 个 →</button></span></div>` +
    '<div class="panel-body">' +
    (focusRows || '<div class="empty" style="margin:14px"><b>还没有会话</b>' +
      '<button class="btn primary sm" type="button" data-act="overview.go" data-view="connect"' +
      ' style="margin-top:10px">接入宿主</button></div>') +
    '</div></div></div>';
}

onAction('overview.go', (el) => go(el.dataset.view));
onAction('overview.host', (el) => {
  state.hostSel = el.dataset.host || '';
  go('connect');
});
onAction('overview.open-session', (el) => openSession(el.dataset.ref));

/* ============================================================================
 * 视图 2/6 · 会话
 * ========================================================================== */

// 会话视图自用的两个图标（搜索框、行尾箭头），与共享图标一样是内联 SVG。
const I_SEARCH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3 3"/></svg>';
const I_CHEV = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>';

/** 列表切片与页码钳制：列表变短时自动落回最后一页，5 秒刷新不跳回第 1 页。 */
function paginate(list, key, size = PAGE_SIZE) {
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const cur = Math.min(Math.max(1, Number(state.pages[key]) || 1), totalPages);
  state.pages[key] = cur;
  const start = (cur - 1) * size;
  return { items: list.slice(start, start + size), page: cur, totalPages, total };
}

/** 轻量翻页栏：只有 1 页时不占位。 */
function pagerHtml(key, pg, standalone = false) {
  if (!pg || pg.totalPages <= 1) return '';
  return `<div class="pager${standalone ? ' standalone' : ''}">` +
    `<span class="p-info">第 ${pg.page} / ${pg.totalPages} 页 · 共 ${pg.total} 条</span>` +
    `<button class="btn sm ghost" type="button" data-act="pager.go" data-key="${esc(key)}" data-page="${pg.page - 1}"${pg.page <= 1 ? ' disabled' : ''}>上一页</button>` +
    `<button class="btn sm ghost" type="button" data-act="pager.go" data-key="${esc(key)}" data-page="${pg.page + 1}"${pg.page >= pg.totalPages ? ' disabled' : ''}>下一页</button>` +
    '</div>';
}

function viewSessions() {
  const all = getSessions();
  const q = state.query.trim().toLowerCase();
  const inHost = (s) => state.hostFilter === 'all' || s.host === state.hostFilter;
  const shown = all.filter((s) => {
    if (!inHost(s)) return false;
    if (state.phaseFilter !== 'all' && s.phase !== state.phaseFilter) return false;
    if (!q) return true;
    return `${s.title} ${s.ref} ${hostMeta(s.host).name}`.toLowerCase().includes(q);
  });
  const pg = paginate(shown, 'sessions', PAGE_SIZE);
  const cnt = (k) => all.filter((s) => inHost(s) && s.phase === k).length;
  const hseg = (k, inner, label) => '<button type="button" data-act="sessions.host"' +
    ` data-host="${esc(k)}" aria-pressed="${state.hostFilter === k}"` +
    ` title="${esc(label)}" aria-label="${esc(label)}">${inner}</button>`;
  const hostKeys = [...new Set(all.map((s) => s.host).filter(Boolean))];
  const hostBtns = hostKeys.map((k) => {
    const m = hostMeta(k);
    return hseg(k, `<span class="avatar a-${m.color}" style="width:18px;height:18px;border-radius:5px;font-size:10px">${esc(m.avatar)}</span>`, m.name);
  }).join('');
  const seg = (k, label, n) => '<button type="button" data-act="sessions.phase"' +
    ` data-phase="${k}" aria-pressed="${state.phaseFilter === k}">${label} ` +
    `<span style="color:var(--faint);font-variant-numeric:tabular-nums">${n}</span></button>`;

  const rows = pg.items.map((s) => {
    const p = phaseOf(s);
    const subs = s.subs.length
      ? s.subs.map((w) => `${esc(w.who)}：${esc(w.on.join('、'))}${w.once ? '（一次性）' : ''}`).join('；')
      : '—';
    return '<button class="srow" type="button" data-act="sessions.open"' +
      ` data-ref="${esc(s.ref)}">` +
      avatar(s.ref) +
      '<span style="min-width:0"><span class="ttl"><span>' + esc(s.title) + '</span>' +
      tagOf(s.host) + (s.queued ? chip(`${s.queued} 条排队`, 'amber') : '') + '</span>' +
      `<span class="ref">${esc(s.ref)}</span></span>` +
      `<span>${chip(p.label, p.tone, p.why)}</span>` +
      `<span class="subs">${subs}</span>` +
      `<span class="when">${ago(s.lastAt)}<br><span style="color:var(--faint)">${esc(s.last || '—')}</span></span>` +
      `<span class="chev">${I_CHEV}</span></button>`;
  }).join('');

  return '<div class="toolbar">' +
    '<div class="segs" role="group" aria-label="按状态筛选">' +
    seg('all', '全部', all.filter(inHost).length) + seg('running', '在跑', cnt('running')) +
    seg('waiting', '等你处理', cnt('waiting')) + seg('stopped', '已停下', cnt('stopped')) +
    seg('offline', '离线', cnt('offline')) +
    '</div>' +
    (hostBtns ? `<div class="segs" role="group" aria-label="按宿主筛选">${hseg('all', '全部', '全部宿主')}${hostBtns}</div>` : '') +
    '<span class="tb-spacer"></span>' +
    '<label class="search" data-edit-region="sessions-search">' + I_SEARCH +
    `<input id="sessSearch" type="search" placeholder="搜会话名或地址" autocomplete="off" value="${esc(state.query)}">` +
    '</label>' +
    '</div>' +
    '<div class="panel sessions">' +
    '<div class="shead"><span></span><span>会话</span><span>现在</span>' +
    '<span class="subs">停下时提醒谁</span><span class="when" style="text-align:right">最近</span><span></span></div>' +
    (rows || '<div class="empty" style="margin:16px"><b>没有符合条件的会话</b></div>') +
    pagerHtml('sessions', pg) +
    '</div>';
}

// 02：状态分段、宿主图标筛选、关键字搜索和会话行。
onAction('sessions.open', (el) => openSession(el.dataset.ref));
onAction('sessions.phase', (el) => {
  state.phaseFilter = el.dataset.phase || 'all';
  state.pages.sessions = 1;
  renderView();
});
onAction('sessions.host', (el) => {
  state.hostFilter = el.dataset.host || 'all';
  state.pages.sessions = 1;
  renderView();
});

// 搜索框边打边筛：改完立刻重画，焦点和光标由共享的编辑保护还回去。
// 中文输入法拼写期间先不重画（整块重渲染会打断候选词），拼完再筛。
let searchComposing = false;
document.addEventListener('compositionstart', (e) => {
  if (e.target && e.target.id === 'sessSearch') searchComposing = true;
});
document.addEventListener('compositionend', (e) => {
  if (!e.target || e.target.id !== 'sessSearch') return;
  searchComposing = false;
  state.query = e.target.value;
  state.pages.sessions = 1;
  renderView();
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || el.id !== 'sessSearch') return;
  state.query = el.value;
  state.pages.sessions = 1;
  if (!searchComposing) renderView();
});

/* ============================================================================
 * 视图 3/6 · 给你的
 * ========================================================================== */

// 请求进行中的条目：key 为 notice:<id> / held:<taskId>。同一扣下任务的两个按钮共用一把锁，
// 放行与丢弃同时点也只发一个请求；失败后解锁并保留条目，可重试。
const inboxBusy = new Map();
const inboxErrors = new Map();

const INBOX_KIND = {
  report: ['回报', 'green'],
  ask: ['提问', 'violet'],
  held: ['被扣下', 'red'],
  done: ['做完提醒', 'amber'],
  attention: ['等处理提醒', 'amber'],
};

// 扣下原因码 → 人话；具体阈值由后端决定，这里不重复写死。
const INBOX_HELD_REASON = {
  auto: '没有你参与，连续自动来回超过上限，被扣下',
  rate: '同一会话短时间内发得过多，被扣下',
};

/** 来源/去向显示名：先看用户自定义身份，否则原样显示地址（调用方负责 esc）。 */
function inboxAddrName(ref) {
  if (!ref) return '未知来处';
  if (ref === 'user') return '你';
  if (ref === 'webhook') return 'Webhook 接入';
  const ids = (state.overview && state.overview.identities) || [];
  const id = ids.find((i) => i && i.target === ref);
  return id && id.name ? id.name : ref;
}

/** 未完成通知数：pending 待转告 + notified 已转告未确认。 */
function inboxPendingCount(overview = state.overview) {
  const notices = overview && Array.isArray(overview.notices) ? overview.notices : [];
  return notices.filter((n) => n && n.status !== 'done').length;
}

/** 原型 pending / relayed / done 三段文案对应真实 pending / notified / done。 */
function inboxNoticeStatus(n) {
  if (n.status === 'done') return '已看';
  if (n.status === 'notified') {
    return n.notifiedTo === 'webhook' ? '已叫醒 Webhook 接入' : `已转到「${n.notifiedTo || '会话'}」`;
  }
  return '待转告';
}

function inboxErrText(err) {
  if (!err) return '未知错误';
  const msg = err.message ? String(err.message) : String(err);
  return err.code && err.code !== msg ? `${msg}（${err.code}）` : msg;
}

function viewInbox() {
  const data = state.overview || {};
  const notices = Array.isArray(data.notices) ? data.notices : [];
  const held = Array.isArray(data.held) ? data.held : [];
  const pending = notices.filter((n) => n && n.status !== 'done');
  const done = notices.filter((n) => n && n.status === 'done');

  const notice = (n) => {
    const key = `notice:${n.id}`;
    const busy = inboxBusy.has(key);
    const err = inboxErrors.get(key);
    const [label, tone] = INBOX_KIND[n.kind] || [String(n.kind || '消息'), ''];
    return '<div class="notice' + (n.status === 'done' ? ' done' : '') + '">' +
      '<span class="avatar a-user">你</span>' +
      '<div class="n-main"><div class="n-head">' + chip(label, tone) +
      `<b>${esc(inboxAddrName(n.from))}</b>` +
      `<span style="margin-left:auto">${esc(ago(n.createdAt))}</span></div>` +
      `<div class="n-text">${esc(n.text)}</div>` +
      '<div class="n-foot">' + chip(inboxNoticeStatus(n)) +
      (n.status !== 'done'
        ? (busy ? '<span class="chip">处理中…</span>'
          : `<button class="linkbtn" type="button" data-act="inbox.mark-seen" data-id="${esc(n.id)}">已看</button>`)
        : '') +
      (err ? `<span class="form-err">${esc(err)}</span>` : '') +
      '</div></div></div>';
  };

  const heldCard = (h) => {
    const key = `held:${h.taskId}`;
    const busy = inboxBusy.get(key) || '';
    const err = inboxErrors.get(key);
    const reason = INBOX_HELD_REASON[h.heldReason] || h.heldReason || '防死循环扣下，等用户决定';
    return '<div class="notice held-card">' + avatar(h.from) +
      '<div class="n-main"><div class="n-head">' + chip('被扣下', 'red', reason) +
      `<b>${esc(h.fromName || inboxAddrName(h.from))}</b><span>→</span>` +
      `<b>${esc(h.toName || inboxAddrName(h.to))}</b>` +
      `<span style="margin-left:auto">${esc(ago(h.at))}</span></div>` +
      `<div class="n-text">${esc(h.text)}</div>` +
      (err ? `<div class="form-err">${esc(err)}</div>` : '') +
      '</div><div class="n-actions">' +
      `<button class="btn sm primary" type="button" data-act="inbox.release" data-task="${esc(h.taskId)}"${busy ? ' disabled' : ''}>` +
      `${busy === 'release' ? '放行中…' : '放行'}</button>` +
      `<button class="btn sm ghost" type="button" data-act="inbox.drop" data-task="${esc(h.taskId)}"${busy ? ' disabled' : ''}>` +
      `${busy === 'drop' ? '丢弃中…' : '丢弃'}</button>` +
      '</div></div>';
  };

  const pendingPg = paginate(pending, 'inboxPending', INBOX_PAGE_SIZE);
  const donePg = paginate(done, 'inboxDone', INBOX_PAGE_SIZE);

  return (pending.length
    ? pendingPg.items.map(notice).join('') + pagerHtml('inboxPending', pendingPg, true)
    : '<div class="empty" style="margin-bottom:14px"><b>没有待办</b></div>') +

    '<div class="block"><div class="block-head"><h2>被扣下的消息</h2>' +
    `<span class="sub">${held.length ? `${held.length} 条等你决定` : ''}</span></div>` +
    (held.length ? held.map(heldCard).join('') : '<div class="empty"><b>没有被扣下的消息</b></div>') +
    '</div>' +

    (done.length
      ? '<div class="block"><div class="block-head"><h2>已经处理完的</h2><span class="sub">' +
        `${done.length} 条</span></div><div class="panel"><div class="panel-body" style="padding:6px 15px">` +
        donePg.items.map(notice).join('') + '</div>' + pagerHtml('inboxDone', donePg) + '</div></div>'
      : '');
}

/** 标记已看：POST /api/ack，通知 id 必须是数值。成功后先本地置为已处理再拉取真实状态。 */
async function inboxMarkSeen(el) {
  const id = Number(el.dataset.id);
  if (!Number.isInteger(id) || id < 1) return;
  const key = `notice:${id}`;
  if (inboxBusy.has(key)) return;
  inboxBusy.set(key, 'ack');
  inboxErrors.delete(key);
  renderView();
  try {
    await api('/api/ack', { method: 'POST', body: JSON.stringify({ id }) });
    inboxBusy.delete(key);
    const n = ((state.overview && state.overview.notices) || []).find((x) => x && x.id === id);
    if (n) {
      n.status = 'done';
      n.doneBy = 'ack';
      n.doneAt = Date.now();
    }
    setNavCount('inbox', inboxPendingCount());
    toast('已标记已看');
    renderView();
    await refresh();
  } catch (err) {
    inboxBusy.delete(key);
    const text = `已看失败：${inboxErrText(err)}`;
    inboxErrors.set(key, text);
    toast(text);
    renderView();
  }
}

/** 放行 / 丢弃扣下的消息：POST /api/release|drop，标识用任务的 taskId。 */
async function inboxHeldAction(el, op) {
  const taskId = el.dataset.task || '';
  if (!taskId) return;
  const key = `held:${taskId}`;
  if (inboxBusy.has(key)) return;
  const verb = op === 'release' ? '放行' : '丢弃';
  inboxBusy.set(key, op);
  inboxErrors.delete(key);
  renderView();
  try {
    await api(op === 'release' ? '/api/release' : '/api/drop', {
      method: 'POST', body: JSON.stringify({ taskId }),
    });
    inboxBusy.delete(key);
    const data = state.overview;
    if (data && Array.isArray(data.held)) data.held = data.held.filter((h) => h && h.taskId !== taskId);
    toast(`已${verb}`);
    renderView();
    await refresh();
  } catch (err) {
    inboxBusy.delete(key);
    const text = `${verb}失败：${inboxErrText(err)}`;
    inboxErrors.set(key, text);
    toast(text);
    renderView();
  }
}

onAction('inbox.mark-seen', (el) => { void inboxMarkSeen(el); });
onAction('inbox.release', (el) => { void inboxHeldAction(el, 'release'); });
onAction('inbox.drop', (el) => { void inboxHeldAction(el, 'drop'); });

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
  hostAction: null, // { host, action, phase: 'running'|'done', result }
  confirmKey: '', // 危险动作（重启宿主等）的两步确认键 "<host>:<action>"
  test: null, // { host, phase: 'running'|'done', result }
};
let connectConfirmTimer = null;
let connectLoading = null; // 进行中的加载 Promise

const CONNECT_CHECK_DOT = { ok: 'on', warn: 'warn', error: 'off', info: 'idle' };
const CONNECT_CHECK_LABEL = { ok: '通过', warn: '注意', error: '不通过', info: '说明' };
const CONNECT_INSTALL_LABEL = { install: '安装', update: '更新', fix: '修复' };
const CONNECT_HOST_ACTION_LABEL = {
  restart: '重启宿主',
  'install-and-restart': '退出、安装并重启',
  'restart-companion': '重启伴随桥',
  'upgrade-cli': '升级 Codex CLI',
  'open-dir': '打开市场目录',
};
const CONNECT_CONFIRM_ACTIONS = { restart: true, 'install-and-restart': true };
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

const CLAUDE_SLEEP_WINDOW_MS = 30 * 60_000;

/** 异常人话诊断：宿主正常在线且无关键告警时返回 null（不打扰）；异常时给一句原因 + 快捷按钮。 */
function connectDiagnosis(item) {
  const h = item.connect || {};
  const d = item.doctor;
  if (d && d.detected !== true) return null;
  const host = item.host;
  const main = connectMainBridge(item);
  const online = connectOnline(item);
  const installed = connectInstalled(item);
  const queued = Number(h.queued) || 0;
  const seen = main && main.lastSeen;
  const offlineMs = seen ? Math.max(0, Date.now() - seen) : Infinity;

  if (host === 'claude') {
    if (installed === false) return null;
    if (!online) {
      const bridges = Array.isArray(h.bridges) ? h.bridges : [];
      const hasEventsOnly = bridges.some((b) => b && b.kind === 'events') && !main;
      if (hasEventsOnly || !seen) {
        return {
          tone: 'amber',
          title: '还差一步：未开启值班会话',
          hint: '在 Claude 里新开一个空闲会话，输入 /msgbox-duty 并保持开着，就能接收其他工具发来的消息。',
          copyText: '/msgbox-duty',
          copyLabel: '复制 /msgbox-duty',
        };
      }
      if (offlineMs <= CLAUDE_SLEEP_WINDOW_MS) {
        return {
          tone: 'amber',
          title: `值班会话可能已休眠（${ago(seen)}）${queued > 0 ? ` · ${queued} 条消息排队等唤醒` : ''}`,
          hint: 'Claude 桌面端在内存紧张时会自动暂停空闲会话。点开值班会话发一句消息即可立刻唤醒；释放内存可减少休眠。',
        };
      }
      return {
        tone: 'red',
        title: `Claude 值班会话已离线（${ago(seen)}）${queued > 0 ? ` · ${queued} 条消息排队` : ''}`,
        hint: '请确认 Claude 桌面端已打开且值班会话未关闭；必要时开一个空闲会话重新输入 /msgbox-duty。',
        copyText: '/msgbox-duty',
        copyLabel: '复制 /msgbox-duty',
      };
    }
    return null;
  }

  if (host === 'codex') {
    const cliBad = connectCheck(item, 'codex.cli');
    if (cliBad && cliBad.level === 'error') {
      return {
        tone: 'red',
        title: 'Codex 命令行版本不足（需要 0.172+）',
        hint: 'Codex 桥依赖新版内置 app-server，请先升级全局命令行后再安装或重启。',
        copyText: 'npm install -g @openai/codex@latest',
        copyLabel: '复制升级命令',
      };
    }
    if (installed !== false && !online) {
      return {
        tone: 'amber',
        title: 'Codex 桥未启动',
        hint: 'Codex 桥由 hub 顺带拉起，请重启 hub；如刚装完插件，请先从托盘彻底退出 Codex 桌面端再重开。',
      };
    }
    return null;
  }

  if (host === 'antigravity') {
    if (installed !== false && !online) {
      return {
        tone: 'amber',
        title: 'Antigravity 桥离线',
        hint: '请确认 Antigravity 桌面 App 已打开，且 Plugins → Installed → Msgbox → Automations 中的 Msgbox bridge 为 Running。',
      };
    }
    return null;
  }

  if (host === 'dsh') {
    const procWarn = connectCheck(item, 'dsh.desktop') || connectCheck(item, 'dsh.process');
    if (procWarn && procWarn.level === 'warn' && (installed === false || connectOutdated(item))) {
      return {
        tone: 'amber',
        title: 'dsh 桌面端正在运行，点下方按钮可自动退出、安装并重开',
        hint: '如不想自动关闭，也可以先从系统托盘手动退出 DeepSeek Harness 再点「一键安装/更新」。',
      };
    }
    if (installed !== false && !online) {
      return {
        tone: 'amber',
        title: 'dsh 桌面端未启动或插件未加载',
        hint: '可在第 3 步直接点「重启 DeepSeek Harness」，桌面端重开后插件桥会自动连上 hub。',
      };
    }
    return null;
  }

  if (host === 'zcode') {
    if (installed !== false && !online) {
      return {
        tone: 'amber',
        title: 'ZCode 未启动或插件未启用',
        hint: '请打开或重启 ZCode 桌面端；若刚拉取了新代码，请在 ZCode 插件市场刷新 msgbox-local 并点更新。',
      };
    }
    if (online && connectOutdated(item)) {
      return {
        tone: 'amber',
        title: 'ZCode 插件有新版可更新',
        hint: 'ZCode 安装时会复制插件文件，请在 ZCode 插件市场刷新 msgbox-local 并点击更新。',
      };
    }
  }
  return null;
}

function connectDiagnosisHtml(item) {
  const diag = connectDiagnosis(item);
  if (!diag) return '';
  return `<div class="diag-tip ${diag.tone || ''}">` +
    '<div class="dt-body">' +
    `<div class="dt-title">${esc(diag.title)}</div>` +
    `<div class="dt-hint">${esc(diag.hint)}</div>` +
    '</div>' +
    (diag.copyText
      ? `<div class="dt-act"><button class="btn sm" type="button" data-act="copy" data-copy="${esc(diag.copyText)}">${esc(diag.copyLabel || '复制')}</button></div>`
      : '') +
    '</div>';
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
    if (item.host === 'claude' && seen && Date.now() - seen <= CLAUDE_SLEEP_WINDOW_MS) {
      return { tone: 'amber', dot: 'warn', label: '可能已休眠', line: `${ago(seen)}暂停 · 唤醒后自动恢复` };
    }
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
    `<span class="ci-main"><span class="ci-name">${esc(item.name)}</span>` +
    `<span class="ci-sub">${esc(sub)}</span></span>` +
    `<span class="dot ${st.dot}"></span></button>`;
}

function connectListHtml(detected, undetected, webhook) {
  const configured = Boolean(state.overview && state.overview.webhookConfigured);
  const webName = webhook && webhook.name ? webhook.name : 'Webhook 接入';
  const webItem = '<button class="conn-item" type="button" data-act="connect.select" data-host="webhook"' +
    ` aria-pressed="${state.hostSel === 'webhook' ? 'true' : 'false'}">` +
    '<span class="avatar a-webhook">W</span>' +
    `<span class="ci-main"><span class="ci-name">${esc(webName)}</span>` +
    `<span class="ci-sub">${configured ? '已配置' : '可选 · 未配置'}</span></span>` +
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
    'not-found': '未找到启动路径',
    unsupported: '当前系统不支持自动执行',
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

function connectActionRunning() {
  return Boolean(
    (connectState.install && connectState.install.phase === 'running')
    || (connectState.hostAction && connectState.hostAction.phase === 'running'),
  );
}

function connectHostActionBtn(host, action, label, confirmLabel, cls = '') {
  const key = `${host}:${action}`;
  const busy = connectActionRunning();
  const pending = connectState.confirmKey === key;
  const text = pending ? (confirmLabel || '再次点击确认') : label;
  const btnCls = pending ? 'danger' : cls;
  return `<button class="btn${btnCls ? ' ' + btnCls : ''} sm" type="button" data-act="connect.host-action"` +
    ` data-host="${esc(host)}" data-action="${esc(action)}"${busy ? ' disabled' : ''}>${esc(text)}</button>`;
}

function connectHostActionResultHtml(item, actions) {
  const run = connectState.hostAction;
  if (!run || run.host !== item.host) return '';
  if (Array.isArray(actions) && !actions.includes(run.action)) return '';
  if (run.phase === 'running') {
    return '<div class="testbox running"><span class="spinner"></span><span>正在' +
      esc(CONNECT_HOST_ACTION_LABEL[run.action] || run.action) + '，请稍候…</span></div>';
  }
  const result = run.result || { httpStatus: 0, ok: false, body: {} };
  const body = result.body || {};
  const status = body.status || 'failed';
  const errorCode = connectBodyErrorCode(body);
  const message = connectBodyMessage(body);
  const ok = result.ok === true && status === 'done';
  const head = (ok ? '✓ ' : '✕ ') + connectInstallStatusLabel(status) + (message ? '：' + message : '');
  let html = `<div class="testbox ${ok ? 'ok' : 'fail'}"><span>${esc(head)}</span></div>`;
  if (!ok && errorCode) {
    html += '<div class="sec-note mono" style="margin-top:6px;overflow-wrap:anywhere">错误码：' + esc(errorCode) + '</div>';
  }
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
  const running = connectActionRunning();
  const dshDesktop = item.host === 'dsh' ? connectCheck(item, 'dsh.desktop') : null;
  const dshRunning = Boolean(dshDesktop && dshDesktop.level === 'warn');
  let html = '<div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">';
  if (action.kind === 'copy-market') {
    html += `<button class="btn primary sm" type="button" data-act="connect.copy-market">${esc(action.label)}</button>` +
      connectHostActionBtn('zcode', 'open-dir', '打开市场目录', '', '') +
      '<span class="faint" style="font-size:11.5px">ZCode 需要在界面内确认授权，装完可在第 3 步一键重启</span>';
  } else if (action.kind === 'run') {
    if (item.host === 'dsh' && dshRunning) {
      html += connectHostActionBtn(
        'dsh',
        'install-and-restart',
        '退出、安装并重启 dsh',
        '确认退出 dsh 并安装重启？',
        'primary',
      ) +
        '<button class="btn sm ghost" type="button" data-act="connect.install"' +
        ` data-host="${esc(item.host)}" data-action="${esc(action.action)}"${running ? ' disabled' : ''}>` +
        (running ? '处理中…' : esc(action.label)) + '</button>';
    } else {
      html += '<button class="btn primary sm" type="button" data-act="connect.install"' +
        ` data-host="${esc(item.host)}" data-action="${esc(action.action)}"${running ? ' disabled' : ''}>` +
        (running ? '处理中…' : esc(action.label)) + '</button>';
    }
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
    html += '<div class="warnbar" style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<span style="flex:1;min-width:200px">Codex CLI 前置不满足：' + esc(cliBad.detail) +
      (cliBad.fixHint ? '。先运行 ' + esc(cliBad.fixHint) : '') +
      '。升级 CLI 不是更新桥插件，安装/更新会被后端拒绝。</span>' +
      connectHostActionBtn('codex', 'upgrade-cli', '一键升级 Codex CLI', '', 'primary') +
      '</div>';
  }
  html += connectInstallResultHtml(item);
  html += connectHostActionResultHtml(item, ['install-and-restart', 'upgrade-cli', 'open-dir']);
  if (d) html += connectManualStepsHtml(d.manualSteps, '体检建议的人工步骤');
  return html;
}

function connectOnlineStepHtml(item) {
  const main = connectMainBridge(item);
  const online = connectOnline(item);
  let statusBox;
  if (online) {
    const extra = main
      ? (main.version ? ' · v' + main.version : '') + (main.lastSeen ? ' · 最近心跳 ' + ago(main.lastSeen) : '')
      : '';
    statusBox = `<div class="testbox ok"><span>✓ 桥在线${esc(extra)}</span></div>`;
  } else {
    const seen = main && main.lastSeen;
    statusBox = '<div class="testbox fail"><span>✕ ' +
      (seen ? '桥 ' + esc(ago(seen)) + '断开' : '还没收到桥的心跳') + '</span></div>';
  }
  const acts = [];
  if (connectIsDetected(item) || connectInstalled(item) === true) {
    const confirmTip = item.host === 'antigravity'
      ? '确认重启？会关闭当前 Antigravity 窗口'
      : `确认重启 ${item.name}？（会关闭正在运行的窗口）`;
    acts.push(connectHostActionBtn(item.host, 'restart', `重启 ${item.name}`, confirmTip, online ? 'ghost' : ''));
  }
  if (item.host === 'codex') {
    acts.push(connectHostActionBtn('codex', 'restart-companion', '重启伴随桥', '', online ? 'ghost' : 'primary'));
  }
  if (item.host === 'claude' && !online) {
    acts.push('<button class="btn sm ghost" type="button" data-act="copy" data-copy="/msgbox-duty">复制 /msgbox-duty</button>');
  }
  const bar = acts.length
    ? `<div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">${acts.join('')}</div>`
    : '';
  return statusBox + bar + connectHostActionResultHtml(item, ['restart', 'restart-companion']);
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

function connectFallbackBarHtml(item) {
  const installed = connectInstalled(item);
  const ready = installed === true && !connectOutdated(item) && !connectFixable(item) && connectOnline(item);
  const instFail = connectState.install && connectState.install.host === item.host
    && connectState.install.phase === 'done'
    && !(connectState.install.result && connectState.install.result.ok && connectState.install.result.body && connectState.install.result.body.status === 'done');
  const actFail = connectState.hostAction && connectState.hostAction.host === item.host
    && connectState.hostAction.phase === 'done'
    && !(connectState.hostAction.result && connectState.hostAction.result.ok && connectState.hostAction.result.body && connectState.hostAction.result.body.status === 'done');
  if (ready && !instFail && !actFail) return '';
  return '<div class="diag-tip" style="margin-top:12px">' +
    '<div class="dt-body">' +
    '<div class="dt-title">自动步骤没走通或需要 AI 助手协助？</div>' +
    '<div class="dt-hint">可以复制提示词交给本机能执行命令的 agent，它会按步骤帮你检查环境、安装插件并验证连通。</div>' +
    '</div>' +
    '<div class="dt-act" style="display:flex;gap:6px;flex-wrap:wrap">' +
    `<button class="btn sm" type="button" data-act="connect.copy-prompt" data-host="${esc(item.host)}">复制给 Agent 的提示词</button>` +
    '</div></div>';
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
    connectDiagnosisHtml(item) +
    connectStepsHtml(item) +
    connectFallbackBarHtml(item) +
    '</div>' + connectFoldsHtml(item);
}

// ---- Webhook 接入（票 07）---------------------------------------------------
//
// 状态与要复制的原文都来自 /api/webhook/setup；地址和密钥只写不读，表单不回填，
// 已保存时只改占位文字。5 秒刷新会重画整个接入页：地址、密钥靠
// data-edit-region="webhook-form" 的共享编辑保护保留，折叠区靠 data-fold 保留。

const WEBHOOK_REFRESH_MS = 5000;
const WEBHOOK_CONFIG_ERROR = {
  'invalid-input': '没存上：地址必须是 https 开头的完整网址，密钥不能有空格或换行',
  unsupported: '没存上：这台电脑上 hub 不能代写环境变量，请按 docs/webhook/setup.md 手动设置',
  'write-failed': '没存上：写环境变量失败了，再试一次；还不行就按 docs/webhook/setup.md 手动设置',
};
const WEBHOOK_TEST_FAILURE = {
  unconfigured: '还没填地址和密钥',
  unauthorized: '对方拒绝了：密钥不对',
  'not-found': '地址不对：对方说没有这个入口',
  http: '对方返回了错误',
  timeout: '超时：对方没有及时响应',
  dns: '找不到这个域名，检查地址有没有写错',
  refused: '连接被拒绝，对方的服务可能没开',
  tls: '证书有问题（过期、自签或域名不符）',
  network: '连不上对方',
};

const webhookState = {
  setup: null, // /api/webhook/setup 原样
  loadedAt: 0, // 上次读取尝试时间（失败也记，避免渲染时连环重试）
  loading: null, // 进行中的读取 Promise
  error: null, // 读取失败的原因
  action: null, // { kind: 'save' | 'clear', phase: 'running' }：保存/断开进行中
  msg: null, // { tone: 'ok' | 'error', text }
  test: null, // { phase: 'running' | 'done', result, error }
  showKey: false,
  clearPending: false, // 断开的两步确认
};
let webhookClearTimer = null;

/** 统一读接口：保留 HTTP 状态、错误码和受控说明；网络异常由调用方 catch。 */
async function webhookRequest(path, body) {
  const init = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) };
  const r = await apiFull(path, init);
  const b = r.body || {};
  const err = b.error && typeof b.error === 'object' ? b.error : null;
  return {
    httpStatus: r.httpStatus,
    ok: r.ok,
    body: b,
    errorCode: (err && err.code) || b.errorCode || (r.ok ? '' : `http-${r.httpStatus}`),
    message: b.message || (err && err.message) || '',
  };
}

/** 概览里的 webhookConfigured 也用于左侧列表；读到/改到真实状态时同步一次。 */
function webhookSyncOverview(configured) {
  if (state.overview && typeof state.overview === 'object') {
    state.overview.webhookConfigured = Boolean(configured);
  }
}

/** 只提交填了的那几项；两个都空、地址不是 https、密钥含空白都在本地拦下并说明原因。 */
function webhookConfigBody(url, key) {
  const u = String(url == null ? '' : url).trim();
  const k = String(key == null ? '' : key).trim();
  if (!u && !k) return { error: '先填地址和密钥' };
  if (u && (!/^https:\/\/[^\s/]+/i.test(u) || /\s/.test(u))) return { error: '地址要以 https:// 开头' };
  if (k && /\s/.test(k)) return { error: '密钥里不能有空格或换行' };
  const body = {};
  if (u) body.url = u;
  if (k) body.key = k;
  return { body };
}

/** 三段复制文本：和旧版管理页同一口径，原样来自 setup.texts。 */
function webhookBundleText(texts) {
  if (!texts || !texts.instructions || !texts.wake || !texts.skill) return null;
  return [
    '请把下面三段分别存好：第一段作为你的长期指令；第二段是你收到 msgbox webhook 时的例行步骤；第三段存成名为“msgbox”的技能（如果已有旧的“msgbox 调度”技能，用它替换）。',
    '',
    '===== 第一段：长期指令 =====',
    '',
    texts.instructions,
    '',
    '===== 第二段：收到 webhook 时 =====',
    '',
    texts.wake,
    '',
    '===== 第三段：msgbox 技能 =====',
    '',
    texts.skill,
  ].join('\n');
}

function webhookCopyText(kind) {
  const s = webhookState.setup;
  const texts = s && s.texts;
  if (kind === 'bundle') return webhookBundleText(texts);
  if (kind === 'cli') return (s && s.cli) || '';
  return (texts && texts[kind]) || '';
}

function webhookMsText(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
}

function webhookTestFailText(result) {
  const why = WEBHOOK_TEST_FAILURE[result && result.failure] || '没收到';
  return result && result.httpStatus ? `${why}（HTTP ${result.httpStatus}）` : why;
}

/** 测试结果/上次测试的一行文案；成功带 HTTP 状态与真实耗时。 */
function webhookTestText(result) {
  if (!result) return '还没测过';
  const when = result.at ? `（${ago(result.at)}）` : '';
  if (result.ok) {
    const parts = [`收到 HTTP ${result.httpStatus}`];
    if (typeof result.ms === 'number') parts.push(webhookMsText(result.ms));
    return parts.join(' · ') + when;
  }
  return `没收到：${webhookTestFailText(result)}` + when;
}

function webhookConfigErrorText(res) {
  const code = res && res.errorCode;
  if (code && WEBHOOK_CONFIG_ERROR[code]) return WEBHOOK_CONFIG_ERROR[code];
  if (res && res.httpStatus === 0) return '没存上：连不上 hub';
  const msg = res && res.message;
  return msg ? `没存上：${msg}` : `没存上：HTTP ${(res && res.httpStatus) || '—'}`;
}

async function loadWebhookSetup() {
  if (webhookState.loading) return webhookState.loading;
  webhookState.loading = (async () => {
    try {
      const r = await webhookRequest('/api/webhook/setup');
      if (!r.ok) {
        if (r.httpStatus === 401 || r.errorCode === 'unauthorized') {
          connectSetUnauthorized();
          return;
        }
        webhookState.error = r.message || `HTTP ${r.httpStatus}`;
      } else {
        webhookState.setup = r.body;
        webhookState.error = null;
        if (typeof r.body.configured === 'boolean') webhookSyncOverview(r.body.configured);
      }
    } catch (err) {
      webhookState.error = (err && err.message) || '网络错误';
    } finally {
      webhookState.loading = null;
      webhookState.loadedAt = Date.now();
    }
    renderConnectIfActive();
  })();
  return webhookState.loading;
}

function webhookWarnHtml(s) {
  let html = '';
  if (webhookState.error) {
    html += '<div class="warnbar" style="margin-top:12px"><span>Webhook 状态刷新失败：' +
      esc(webhookState.error) + '（显示的是上次结果）</span></div>';
  }
  if (s.available === false) {
    return html + '<div class="warnbar" style="margin-top:12px"><span>这个 hub 没有开启 webhook 管线（只有测试环境会这样），下面的保存和测试用不了。</span></div>';
  }
  if (s.canSave === false) {
    return html + '<div class="warnbar" style="margin-top:12px"><span>这台电脑上 hub 不能代写环境变量，请按 docs/webhook/setup.md 手动设置；已保存的配置仍可测试。</span></div>';
  }
  return html;
}

function webhookStatusHtml(s) {
  const urlText = s.urlSet
    ? (s.urlOrigin ? `${s.urlOrigin}/…` : '已设置')
    : '未设置';
  return '<div class="sec-note" style="margin-top:8px;display:flex;gap:12px;flex-wrap:wrap;align-items:center">' +
    '<span>地址 ' + chip(urlText, s.urlSet ? (s.urlHttps ? 'green' : 'amber') : '',
      s.urlSet && s.urlHttps === false ? '不是 https 地址' : '') + '</span>' +
    '<span>密钥 ' + chip(s.keySet ? '已设置' : '未设置', s.keySet ? 'green' : '') + '</span></div>';
}

function webhookMsgHtml() {
  const m = webhookState.msg;
  if (!m) return '';
  if (m.tone === 'error') return `<div class="form-err" role="alert" style="margin-top:8px">${esc(m.text)}</div>`;
  return `<div class="sec-note" role="status" style="margin-top:8px;color:var(--ok)">${esc(m.text)}</div>`;
}

function webhookTestResultHtml(s) {
  const run = webhookState.test;
  if (run && run.phase === 'running') {
    return '<div class="testbox running"><span class="spinner"></span><span>正在把测试推送发给接入方…</span></div>';
  }
  if (run && run.error) {
    return '<div class="testbox fail"><span>✕ ' + esc(run.error) + '</span></div>';
  }
  const last = s.lastTest;
  if (last) {
    return last.ok
      ? '<div class="testbox ok"><span>✓ ' + esc(webhookTestText(last)) + '</span></div>'
      : '<div class="testbox fail"><span>✕ ' + esc(webhookTestText(last)) + '</span></div>';
  }
  return '<div class="sec-note" style="margin-top:10px">最近测试：还没测过</div>';
}

function webhookWizardHtml(s) {
  const texts = (s && s.texts) || {};
  const bundle = webhookBundleText(texts);
  const cli = (s && s.cli) || '';
  const dis = (v) => (v ? '' : ' disabled');
  const copyBtn = (kind, label, cls) => `<button class="btn${cls ? ' ' + cls : ''} sm" type="button"` +
    ` data-act="webhook.copy" data-kind="${kind}"${dis(webhookCopyText(kind))}>${esc(label)}</button>`;
  return '<details class="fold" data-fold="webhook-wizard" style="margin-top:16px">' +
    '<summary>完整的五步接入</summary><div class="fold-body">' +
    '<ol class="install-list" style="margin-top:10px">' +
    '<li><span class="num">1</span><div style="min-width:0;flex:1">确认接入方能接 HTTPS POST，并能在这台电脑上执行 msgbox 命令。</div></li>' +
    '<li><span class="num">2</span><div style="min-width:0;flex:1">把三份说明（长期指令、被叫醒时做什么、msgbox 技能）一起复制给接入方。' +
    '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
    copyBtn('bundle', '复制三段（一起）', 'primary') +
    copyBtn('instructions', '只复制长期指令') +
    copyBtn('wake', '只复制被叫醒时') +
    copyBtn('skill', '只复制技能') +
    `<button class="btn sm" type="button" data-act="webhook.download-skill"${dis(texts.skill)}>下载技能文件</button>` +
    '</div>' +
    '<div class="sec-note" style="margin-top:10px">在接入方的设置里，只放行下面这一条命令，不要设成“始终允许全部命令”：</div>' +
    (cli
      ? `<div class="cmd"><code>${esc(cli)}</code>` +
        '<button class="linkbtn" type="button" data-act="webhook.copy" data-kind="cli">复制</button></div>'
      : '<div class="sec-note" style="margin-top:6px">没有读到 cli.txt；接入方运行 <code>msgbox status</code> 看看该怎么调用。</div>') +
    '<details class="fold" data-fold="webhook-bundle" style="margin-top:10px"><summary>看要复制的原文</summary>' +
    '<div class="fold-body"><pre class="mono" style="white-space:pre-wrap;overflow-wrap:anywhere;margin:0;color:var(--ink-2)">' +
    esc(bundle || '找不到 docs/webhook 里的原文，仓库可能不完整。') +
    '</pre></div></details>' +
    '</div></li>' +
    '<li><span class="num">3</span><div style="min-width:0;flex:1">在上面填地址和密钥，保存后立即生效。</div></li>' +
    '<li><span class="num">4</span><div style="min-width:0;flex:1">发一条测试推送，接入方应该回一句“收到 msgbox 测试”。</div></li>' +
    '<li><span class="num">5</span><div style="min-width:0;flex:1">对它说“看看 msgbox 状态”，确认它真的能执行命令。</div></li>' +
    '</ol>' +
    '<p class="sec-note" style="margin-top:10px">推送正文只有类型、会话地址、一句摘要和建议命令，不含会话全文。</p>' +
    '</div></details>';
}

function connectWebhookDetail() {
  const s = webhookState.setup;
  const configured = s ? Boolean(s.configured) : Boolean(state.overview && state.overview.webhookConfigured);
  const label = s && s.available === false ? '不可用' : configured ? '已配置' : '未配置';
  const head = '<div class="detail-card optional"><div class="detail-head">' +
    '<span class="avatar a-webhook lg">W</span>' +
    '<div><h2>Webhook 接入</h2><div class="dh-sub">可选 · 给不能装插件的宿主用</div></div>' +
    `<div class="dh-actions">${chip(label, s && s.available === false ? 'amber' : configured ? 'green' : '')}</div></div>`;
  if (!s) {
    if (webhookState.error) {
      return head +
        '<div class="warnbar" style="margin-top:12px"><span>Webhook 配置读取失败：' + esc(webhookState.error) + '</span></div>' +
        '<div style="margin-top:10px"><button class="btn sm" type="button" data-act="webhook.reload">重试</button></div></div>';
    }
    return head + '<div class="testbox running" style="margin-top:12px"><span class="spinner"></span>' +
      '<span>正在读取 Webhook 配置…</span></div></div>';
  }

  const canSave = s.available !== false && s.canSave !== false;
  const noSave = canSave ? '' : ' disabled';
  const busy = Boolean(webhookState.action && webhookState.action.phase === 'running');
  const testBusy = Boolean(webhookState.test && webhookState.test.phase === 'running');
  // 保存/断开在等后端时锁住这两个框：请求发出去之后才输入的内容不属于这次提交，不能被结果清掉。
  const lockInput = busy ? ' disabled' : noSave;
  const hasConfig = Boolean(s.urlSet || s.keySet);
  const actionKind = webhookState.action ? webhookState.action.kind : '';
  const saveLabel = busy && actionKind === 'save' ? '保存中…' : '保存';
  const clearLabel = busy && actionKind === 'clear' ? '断开中…' : webhookState.clearPending ? '确认断开？' : '断开';
  return head +
    '<div class="state-strip">' + (configured
      ? 'hub 会把短通知推给你的接入方，由它在本机执行 msgbox 命令。'
      : '现在没配。不影响上面几个宿主，其他功能照常；等你真的需要接一个不能装插件的宿主时再来。') + '</div>' +
    webhookStatusHtml(s) +
    webhookWarnHtml(s) +
    '<div class="form" data-edit-region="webhook-form" style="display:grid;gap:9px;max-width:520px;margin-top:14px">' +
    '<div class="field"><label for="whUrl">webhook 地址</label>' +
    `<input id="whUrl" inputmode="url" placeholder="${s.urlSet ? '已设置，留空表示不改' : 'https://…'}"` +
    ` autocomplete="off" spellcheck="false"${lockInput}>` +
    '<small>接入方给的接收地址，必须 https 开头</small></div>' +
    '<div class="field"><label for="whKey">密钥</label>' +
    '<div style="display:flex;gap:6px;align-items:center">' +
    `<input id="whKey" type="${webhookState.showKey ? 'text' : 'password'}"` +
    ` placeholder="${s.keySet ? '已设置，留空表示不改' : '接入方给的密钥'}"` +
    ` autocomplete="new-password" spellcheck="false" style="flex:1;min-width:0"${lockInput}>` +
    `<button class="linkbtn" type="button" data-act="webhook.toggle-key"` +
    ` aria-pressed="${webhookState.showKey}"${lockInput}>${webhookState.showKey ? '隐藏' : '显示'}</button>` +
    '</div><small>hub 推送时放在 Authorization: Bearer 后面</small></div>' +
    '<div class="form-foot" style="flex-wrap:wrap">' +
    `<button class="btn primary" type="button" data-act="webhook.save"${busy || testBusy ? ' disabled' : noSave}>${saveLabel}</button>` +
    `<button class="btn ghost" type="button" data-act="webhook.test"` +
    `${busy || testBusy || s.available === false ? ' disabled' : ''}>${testBusy ? '发送中…' : '发一条测试推送'}</button>` +
    (hasConfig
      ? `<button class="btn ${webhookState.clearPending ? 'danger' : 'ghost'}" type="button" data-act="webhook.clear"` +
        `${busy || testBusy ? ' disabled' : noSave}>${clearLabel}</button>`
      : '') +
    '<span class="sec-note">地址和密钥只写不读，保存后立即生效。</span>' +
    '</div>' +
    webhookMsgHtml() +
    '</div>' +
    webhookTestResultHtml(s) +
    webhookWizardHtml(s) +
    '</div>';
}

/** 保存/断开都走这里；进行中不再发第二次请求。 */
async function runWebhookAction(kind, body) {
  if (webhookState.action && webhookState.action.phase === 'running') return;
  webhookState.action = { kind, phase: 'running' };
  webhookState.msg = null;
  renderConnectIfActive();
  let res;
  try {
    res = await webhookRequest('/api/webhook/config', body);
  } catch (err) {
    res = { httpStatus: 0, ok: false, body: {}, errorCode: 'network', message: (err && err.message) || '网络错误' };
  }
  if (!res.ok && (res.httpStatus === 401 || res.errorCode === 'unauthorized')) {
    webhookState.action = null;
    connectSetUnauthorized();
    return;
  }
  if (res.ok) {
    const r = res.body || {};
    webhookState.setup = { ...(webhookState.setup || {}), ...r, configured: Boolean(r.configured) };
    webhookSyncOverview(r.configured);
    webhookClearFields();
    webhookState.showKey = false;
    webhookState.clearPending = false;
    webhookState.loadedAt = Date.now();
    webhookState.msg = {
      tone: 'ok',
      text: kind === 'clear'
        ? '已断开：地址和密钥都清掉了'
        : r.configured ? '已保存，已经生效。可以发条测试推送。'
          : r.urlSet ? '已保存地址，还差密钥。' : r.keySet ? '已保存密钥，还差地址。' : '已保存。',
    };
    toast(webhookState.msg.text);
  } else {
    webhookState.msg = { tone: 'error', text: webhookConfigErrorText(res) };
  }
  if (webhookClearTimer) { clearTimeout(webhookClearTimer); webhookClearTimer = null; }
  webhookState.action = null;
  renderConnectIfActive();
}

/** 成功后把输入框清空（defaultValue 一起清，刷新时编辑保护不会把旧值还回来）。 */
function webhookClearFields() {
  for (const el of $$('[data-edit-region="webhook-form"] input')) {
    el.value = '';
    el.defaultValue = '';
  }
}

function runWebhookSave() {
  const s = webhookState.setup || {};
  if (s.available === false || s.canSave === false) return undefined;
  const urlEl = $('#whUrl');
  const keyEl = $('#whKey');
  const built = webhookConfigBody(urlEl ? urlEl.value : '', keyEl ? keyEl.value : '');
  if (built.error) {
    webhookState.msg = { tone: 'error', text: built.error };
    renderConnectIfActive();
    if (urlEl && built.error.startsWith('地址')) {
      try { urlEl.focus(); } catch { /* 忽略 */ }
    }
    return undefined;
  }
  return runWebhookAction('save', built.body);
}

function runWebhookClear() {
  const s = webhookState.setup || {};
  if (s.available === false || s.canSave === false) return undefined;
  if (webhookState.action && webhookState.action.phase === 'running') return undefined;
  if (!(s.urlSet || s.keySet)) return undefined;
  if (!webhookState.clearPending) {
    webhookState.clearPending = true;
    renderConnectIfActive();
    if (webhookClearTimer) clearTimeout(webhookClearTimer);
    webhookClearTimer = setTimeout(() => {
      webhookClearTimer = null;
      webhookState.clearPending = false;
      renderConnectIfActive();
    }, 4000);
    return undefined;
  }
  if (webhookClearTimer) { clearTimeout(webhookClearTimer); webhookClearTimer = null; }
  webhookState.clearPending = false;
  return runWebhookAction('clear', { clear: true });
}

async function runWebhookTest() {
  if (webhookState.test && webhookState.test.phase === 'running') return;
  if (webhookState.action && webhookState.action.phase === 'running') return;
  const s = webhookState.setup || {};
  if (s.available === false) {
    toast('这个 hub 没有开启 webhook 管线，测试推送用不了');
    return;
  }
  webhookState.test = { phase: 'running' };
  renderConnectIfActive();
  let res;
  try {
    res = await webhookRequest('/api/webhook/test', {});
  } catch (err) {
    res = { httpStatus: 0, ok: false, body: {}, errorCode: 'network', message: (err && err.message) || '网络错误' };
  }
  if (!res.ok && (res.httpStatus === 401 || res.errorCode === 'unauthorized')) {
    webhookState.test = null;
    connectSetUnauthorized();
    return;
  }
  if (res.ok) {
    // 完成结果只进 setup.lastTest：5 秒刷新读回后也是同一份，刷新不会留下旧的绿色结果。
    const result = (res.body && res.body.result) || null;
    webhookState.test = null;
    if (result) webhookState.setup = { ...(webhookState.setup || {}), lastTest: result };
    webhookState.loadedAt = Date.now();
    toast(result && result.ok ? '测试推送已经被接入方收到' : '测试推送没成功');
  } else {
    const text = res.errorCode === 'rate-limited'
      ? '一分钟最多测 5 次，稍等再试'
      : `没发出去：${res.message || res.errorCode || `HTTP ${res.httpStatus}`}`;
    webhookState.test = { phase: 'done', error: text };
  }
  renderConnectIfActive();
}

function downloadWebhookSkill() {
  const text = webhookCopyText('skill');
  if (!text) {
    toast('找不到 docs/webhook 里的原文，仓库可能不完整');
    return;
  }
  try {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'msgbox-skill.md';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已下载 msgbox-skill.md');
  } catch {
    toast('浏览器不让下载，请展开原文手动复制');
  }
}

onAction('webhook.reload', () => {
  webhookState.loadedAt = 0;
  void loadWebhookSetup();
});

onAction('webhook.save', () => {
  runWebhookSave();
});

onAction('webhook.test', () => {
  void runWebhookTest();
});

onAction('webhook.clear', () => {
  runWebhookClear();
});

onAction('webhook.toggle-key', (el) => {
  const input = $('#whKey');
  if (!input) return;
  webhookState.showKey = input.type === 'password';
  input.type = webhookState.showKey ? 'text' : 'password';
  if (el) {
    el.textContent = webhookState.showKey ? '隐藏' : '显示';
    el.setAttribute('aria-pressed', String(webhookState.showKey));
  }
});

onAction('webhook.copy', (el) => {
  const text = webhookCopyText(el.dataset.kind || '');
  if (!text) {
    toast('找不到 docs/webhook 里的原文，仓库可能不完整');
    return;
  }
  void copy(text);
});

onAction('webhook.download-skill', () => {
  downloadWebhookSkill();
});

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
  // Webhook 详情与其余接入状态同频刷新；读取只打 /api/webhook/setup，失败也会记时间，避免连环重试。
  if (selected === 'webhook' && !webhookState.loading
    && Date.now() - webhookState.loadedAt >= WEBHOOK_REFRESH_MS) {
    void loadWebhookSetup();
  }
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

async function runConnectHostAction(host, action) {
  if (!host || !action || connectActionRunning()) return;
  const key = `${host}:${action}`;
  if (CONNECT_CONFIRM_ACTIONS[action] && connectState.confirmKey !== key) {
    connectState.confirmKey = key;
    renderConnectIfActive();
    if (connectConfirmTimer) clearTimeout(connectConfirmTimer);
    connectConfirmTimer = setTimeout(() => {
      connectConfirmTimer = null;
      if (connectState.confirmKey === key) {
        connectState.confirmKey = '';
        renderConnectIfActive();
      }
    }, 5000);
    return;
  }
  if (connectConfirmTimer) { clearTimeout(connectConfirmTimer); connectConfirmTimer = null; }
  connectState.confirmKey = '';
  const item = connectItemByHost(host);
  connectState.hostAction = { host, action, phase: 'running', result: null };
  renderConnectIfActive();
  let result;
  try {
    const r = await apiFull('/api/connect/host-action', {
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
  connectState.hostAction = { host, action, phase: 'done', result };
  const body = result.body;
  if (result.ok && body.status === 'done') {
    toast(`${item.name}：${body.message || (CONNECT_HOST_ACTION_LABEL[action] || action) + '完成'}`);
  } else {
    toast(`${item.name}：${connectInstallStatusLabel(body.status || 'failed')}` +
      `${connectBodyMessage(body) ? ' · ' + connectBodyMessage(body) : ''}`);
  }
  await loadConnect({ doctor: true });
  if (result.ok && body.status === 'done' && (action === 'restart' || action === 'install-and-restart' || action === 'restart-companion')) {
    setTimeout(() => { void loadConnect({ doctor: true }); }, 4000);
  }
}

onAction('connect.select', (el) => {
  state.hostSel = el.dataset.host || '';
  connectState.confirmKey = '';
  renderView();
});

onAction('connect.host-action', (el) => {
  void runConnectHostAction(el.dataset.host || '', el.dataset.action || '');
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

// 身份视图私有状态：列表以 GET /api/identities 为准，概览里的 identities 只做首次读取前的兜底。
const IDENTITY_SYNC_MS = 1000; // 只防一次操作里连着重画时重复读；5 秒轮询和手动刷新都会补一次真实列表
const identityState = {
  list: null, // null = 还没读到过；[] = 真没有身份
  loadAt: 0,
  loading: false,
  loadError: '',
  edit: null, // 正在编辑的记录快照；null = 新建
  newTarget: '', // 从会话抽屉跳来「设为身份」时预填的指向地址
  prefill: false, // 刚进入编辑或预填的那一次重画：下拉要预填指定指向，而不是沿用旧表单
  confirm: '', // 已点删除、等轻量确认的名字
  rowError: null, // { name, text }
  formError: '',
  saving: false,
  removing: '',
};

/** 列表读取结果优先；首次读取前先用概览里的同一份数据。 */
function identityList() {
  if (identityState.list !== null) return identityState.list;
  return state.overview && Array.isArray(state.overview.identities) ? state.overview.identities : [];
}

/** 指向的显示名：整个宿主显示宿主名，会话显示会话标题/身份名，兜底原地址。 */
function identityTargetName(target) {
  if (target === 'user') return '你';
  if (target === 'webhook') return 'Webhook 接入';
  if (target.indexOf(':') <= 0) return hostMeta(target).name;
  return addrName(target);
}

/**
 * 重画时下拉该选哪个值：表单已经渲染出来就沿用这一刻的值（哪怕它刚掉出 getSessions()），
 * 只有刚进入编辑（prefill）或表单还没渲染时才回到编辑对象的原指向。
 */
function identityCurrentTarget({ hasForm, liveTarget, editTarget, prefill }) {
  if (prefill || !hasForm) return editTarget || '';
  return liveTarget == null ? '' : String(liveTarget);
}

/**
 * 生成指向下拉的选项。selected 是这一刻表单上的指向：即使已经掉出最新的宿主/会话列表，
 * 也要留一个选项——共享的 restoreEditing 只按 select.value 回填，没有对应选项就会变回空，
 * 保存时就会误写成 target:null。保存或取消后表单清空，这个选项自然消失。
 */
function identityTargetOptions({ hostRows = [], sessions = [], selected = '' }) {
  const known = new Set();
  const opt = (value, label) => {
    known.add(value);
    return `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(label)}</option>`;
  };
  const hostOpts = hostRows.length
    ? '<optgroup label="本机宿主">' +
      hostRows.map((h) => opt(h.host, `${h.name || hostMeta(h.host).name}（${h.host}）`)).join('') +
      '</optgroup>'
    : '';
  const sessionOpts = sessions.length
    ? '<optgroup label="已有会话">' +
      sessions.map((s) => opt(s.ref, `${s.title}（${hostMeta(s.host).name}）`)).join('') +
      '</optgroup>'
    : '';
  const keepOpts = selected && !known.has(selected)
    ? '<optgroup label="当前选择">' +
      opt(selected, `${identityTargetName(selected)} · ${selected}`) +
      '</optgroup>'
    : '';
  return `<option value=""${selected === '' ? ' selected' : ''}>不指向</option>` + keepOpts + hostOpts + sessionOpts;
}

/** 身份接口的失败文案：invalid-input 统一成人话，其余保留受控 message 和错误码。 */
function identityErrText(err) {
  if (!err) return '未知错误';
  const code = err.code ? String(err.code) : '';
  if (code === 'invalid-input') return '名字、别名或指向不合法（invalid-input）';
  const msg = err.message ? String(err.message) : String(err);
  return code && code !== msg ? `${msg}（${code}）` : msg;
}

/**
 * 只读补一次真实身份列表：身份页每次渲染时按 IDENTITY_SYNC_MS 节流触发，首次进入必读。
 * 失败只记在列表上，不打断正在填写的表单；读到后重画当前视图。
 */
async function syncIdentities() {
  if (identityState.loading || !token || state.gate) return;
  if (Date.now() - identityState.loadAt < IDENTITY_SYNC_MS) return;
  identityState.loading = true;
  identityState.loadAt = Date.now();
  try {
    const r = await api('/api/identities');
    identityState.list = Array.isArray(r.identities) ? r.identities : [];
    identityState.loadError = '';
  } catch (err) {
    identityState.loadError = `身份读取失败：${identityErrText(err)}`;
  } finally {
    identityState.loading = false;
    identityState.loadAt = Date.now();
  }
  if (state.view === 'identities' && !state.gate) renderView();
}

/**
 * 把表单字段清空并把默认值一起改掉：编辑保护按“值 ≠ 默认值”判断脏，只清 value 会在
 * 下一次重渲染时把旧内容又还原回来。取消编辑、保存成功、换编辑对象前都先走这里。
 */
function identityResetFields() {
  const form = $('#identityForm');
  if (!form) return;
  for (const f of $$('input, select', form)) {
    if (f.tagName === 'SELECT') {
      for (const o of f.options) {
        o.selected = o.value === '';
        o.defaultSelected = o.selected;
      }
    } else {
      f.value = '';
      f.defaultValue = '';
    }
  }
}

/** 表单当前值：手动地址优先于下拉选择（两者在页面上互斥）。 */
function identityFormValues() {
  const name = $('#idName');
  const aliases = $('#idAlias');
  const addr = $('#idAddr');
  const target = $('#idTarget');
  const description = $('#idDesc');
  return {
    name: name ? name.value.trim() : '',
    aliases: aliases ? aliases.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean) : [],
    target: (addr && addr.value.trim()) || (target && target.value.trim()) || '',
    description: description ? description.value.trim() : '',
  };
}

/** 进入编辑态：预填该记录；换对象前先清脏并解除保护，避免旧值被还原到新表单。 */
function identityStartEdit(name) {
  if (identityState.edit && identityState.edit.name === name) return; // 已在编辑它，别冲掉未保存的改动
  const rec = identityList().find((i) => i && i.name === name);
  if (!rec) return;
  identityState.edit = {
    name: String(rec.name || ''),
    aliases: Array.isArray(rec.aliases) ? rec.aliases.filter((a) => typeof a === 'string') : [],
    target: typeof rec.target === 'string' ? rec.target : '',
    description: typeof rec.description === 'string' ? rec.description : '',
  };
  identityState.confirm = '';
  identityState.rowError = null;
  identityState.formError = '';
  // 点行进编辑时把旧表单的焦点交出去：否则 captureEditing 会把清空后的旧值快照又还原回来，
  // 盖掉下面按编辑对象做的预填。
  const active = document.activeElement;
  if (active && active.closest && active.closest('#identityForm') && typeof active.blur === 'function') active.blur();
  unmarkEditing('identity-form');
  identityResetFields();
  identityState.prefill = true; // 这一次重画用编辑对象的原指向，之后沿用表单里实际选着的值
  renderView();
  identityState.prefill = false;
  markEditing('identity-form');
}

/** 取消编辑：回到空的新建表单，并解除编辑区保护。 */
function identityCancelEdit() {
  identityState.edit = null;
  identityState.newTarget = '';
  identityState.formError = '';
  const active = document.activeElement;
  if (active && active.closest && active.closest('#identityForm') && typeof active.blur === 'function') active.blur();
  unmarkEditing('identity-form');
  identityResetFields();
  renderView();
}

/** 从会话抽屉跳来「设为身份」：已有指向该会话的身份就进编辑，否则进新建并预填该会话。 */
function identityNewForTarget(ref) {
  if (!ref) return;
  const existing = identityList().find((i) => i && i.target === ref);
  closeSession();
  state.view = 'identities';
  if (existing) {
    identityState.newTarget = '';
    identityStartEdit(existing.name);
    renderNav();
    return;
  }
  identityState.edit = null;
  identityState.newTarget = ref;
  identityState.formError = '';
  identityState.prefill = true;
  unmarkEditing('identity-form');
  renderAll();
  identityState.prefill = false;
  const nameInput = $('#idName');
  if (nameInput) { try { nameInput.focus(); } catch { /* 忽略 */ } }
}

/** 删除的轻量确认：只切确认态，不发请求；再点“确认删除”才提交。 */
function identityAskRemove(name) {
  if (!name || identityState.removing) return;
  identityState.confirm = name;
  identityState.rowError = null;
  renderView();
}

function identityCancelRemove() {
  if (identityState.removing) return;
  identityState.confirm = '';
  renderView();
}

/** 保存：新建与编辑都走 POST /api/identity；编辑时支持改名（带 renameFrom）。 */
async function identitySave() {
  if (identityState.saving || identityState.removing) return;
  const form = identityFormValues();
  const name = form.name;
  const renameFrom = identityState.edit && identityState.edit.name !== name ? identityState.edit.name : null;
  if (!name) {
    identityState.formError = '先起个名字';
    renderView();
    return;
  }
  if (renameFrom && identityList().some((i) => i && i.name === name)) {
    identityState.formError = `名字「${name}」已存在，请换一个`;
    renderView();
    return;
  }
  identityState.saving = true;
  identityState.formError = '';
  renderView();
  try {
    const r = await api('/api/identity', {
      method: 'POST',
      body: JSON.stringify({
        name,
        ...(renameFrom ? { renameFrom } : {}),
        aliases: form.aliases,
        target: form.target || null,
        description: form.description,
      }),
    });
    identityState.list = Array.isArray(r.identities) ? r.identities : identityState.list;
    identityState.loadAt = Date.now();
    identityState.saving = false;
    identityState.edit = null;
    identityState.newTarget = '';
    identityState.confirm = '';
    identityState.rowError = null;
    unmarkEditing('identity-form');
    identityResetFields();
    toast(`已保存「${name}」`);
    renderView();
    await refresh();
  } catch (err) {
    // 失败不清表单：保存按钮和字段都在编辑区里，重画时会把当前值还原回来。
    identityState.saving = false;
    identityState.formError = `保存失败：${identityErrText(err)}`;
    toast(identityState.formError);
    renderView();
  }
}

/** 删除：确认后才发 POST /api/identity { name, remove: true }；成功后移除该记录。 */
async function identityRemove(name) {
  if (!name || identityState.saving || identityState.removing) return;
  if (identityState.confirm !== name) return; // 没经过轻量确认不删
  identityState.removing = name;
  identityState.rowError = null;
  renderView();
  try {
    const r = await api('/api/identity', {
      method: 'POST',
      body: JSON.stringify({ name, remove: true }),
    });
    identityState.list = Array.isArray(r.identities)
      ? r.identities
      : (identityState.list || []).filter((i) => i && i.name !== name);
    identityState.loadAt = Date.now();
    identityState.removing = '';
    identityState.confirm = '';
    if (identityState.edit && identityState.edit.name === name) {
      identityState.edit = null;
      identityState.formError = '';
      unmarkEditing('identity-form');
      identityResetFields();
    }
    toast(`已删除「${name}」`);
    renderView();
    await refresh();
  } catch (err) {
    identityState.removing = '';
    identityState.rowError = { name, text: `删除失败：${identityErrText(err)}` };
    toast(identityState.rowError.text);
    renderView();
  }
}

function viewIdentities() {
  void syncIdentities(); // 首次进入必读；之后按 IDENTITY_SYNC_MS 节流

  const ids = identityList();
  const edit = identityState.edit;
  const editingName = edit ? edit.name : '';

  // 指向选项：不指向 / 当前选择 / 本机宿主 / 已有会话。重画前表单里选着的指向即使已经
  // 掉出最新 getSessions()，也要保留在下拉里，否则共享的 restoreEditing 会把空值填回来。
  const hostRows = ((state.overview && state.overview.table) || []).filter((h) => h && h.host);
  const sessions = getSessions().filter((s) => s.ref && s.ref.indexOf(':') > 0);
  const liveForm = $('#identityForm');
  const liveTarget = liveForm && $('#idTarget') ? $('#idTarget').value : null;
  const currentTarget = identityCurrentTarget({
    hasForm: Boolean(liveForm),
    liveTarget,
    editTarget: edit ? edit.target : (identityState.newTarget || ''),
    prefill: identityState.prefill,
  });
  const targetOptions = identityTargetOptions({ hostRows, sessions, selected: currentTarget });

  const rows = ids.map((i) => {
    const name = i && i.name != null ? String(i.name) : '';
    const aliases = i && Array.isArray(i.aliases) ? i.aliases.filter((a) => typeof a === 'string') : [];
    const target = i && typeof i.target === 'string' ? i.target : '';
    const desc = i && typeof i.description === 'string' ? i.description : '';
    const confirming = identityState.confirm === name;
    const removing = identityState.removing === name;
    const rowErr = identityState.rowError && identityState.rowError.name === name
      ? identityState.rowError.text : '';
    const actions = confirming
      ? '<span class="form-err" style="font-size:11.5px">删除？</span>' +
        `<button class="linkbtn" type="button" data-act="identities.remove-confirm" data-name="${esc(name)}"` +
        `${removing ? ' disabled' : ''}>${removing ? '删除中…' : '确认删除'}</button>` +
        `<button class="linkbtn" type="button" data-act="identities.cancel-remove" data-name="${esc(name)}"` +
        `${removing ? ' disabled' : ''}>取消</button>`
      : `<button class="linkbtn" type="button" data-act="identities.remove" data-name="${esc(name)}">删除</button>`;
    return '<div class="idrow" data-act="identities.edit" data-name="' + esc(name) + '"' +
      ` title="点击编辑「${esc(name)}」"` +
      ` style="cursor:pointer${edit && edit.name === name ? ';background:var(--accent-soft)' : ''}">` +
      '<span class="iname">' + esc(name) +
      aliases.map((a) => `<span class="alias">${esc(a)}</span>`).join('') + '</span>' +
      `<span class="itarget" title="${esc(target)}">` +
      esc(target ? `${identityTargetName(target)} · ${target}` : '—') + '</span>' +
      `<span class="muted" style="font-size:12px">${esc(desc)}` +
      `<span style="display:inline-flex;align-items:center;gap:8px;margin-left:8px">${actions}</span>` +
      `${rowErr ? `<span class="form-err" style="display:block">${esc(rowErr)}</span>` : ''}` +
      '</span></div>';
  }).join('');

  const busy = identityState.saving || Boolean(identityState.removing);
  return '<div class="idgrid">' +
    '<div class="panel"><div class="panel-head"><h2>名字</h2>' +
    `<button class="btn sm" type="button" data-act="identities.cancel" style="margin-left:10px"${busy ? ' disabled' : ''}>+ 新建身份</button>` +
    `<span class="right sec-note">${ids.length} 条 · 点击可编辑</span></div>` +
    (identityState.loadError ? `<p class="form-err" style="padding:8px 15px">${esc(identityState.loadError)}</p>` : '') +
    (rows || '<div class="empty" style="margin:14px"><b>还没有名字</b></div>') +
    '</div>' +
    `<div class="panel"><div class="panel-head"><h2>${edit ? '编辑' : '新建'}</h2>` +
    '<span class="right sec-note">可指向任意宿主或单个会话</span>' +
    '</div>' +
    '<div class="panel-body pad"><div class="form" id="identityForm" data-edit-region="identity-form">' +
    '<div class="field"><label for="idName">名字</label>' +
    `<input id="idName" maxlength="40" placeholder="如 前端、审稿" autocomplete="off" value="${esc(edit ? editingName : '')}">` +
    '</div>' +
    '<div class="field"><label for="idTarget">指向</label>' +
    `<select class="select" id="idTarget" style="width:100%">${targetOptions}</select>` +
    '<input id="idAddr" aria-label="手动输入指向地址" placeholder="或手动输入地址，如 zcode:sess_…"' +
    ' autocomplete="off">' +
    '<small>选宿主或已有会话，也可以手动输入一个地址；两者只填一个。</small></div>' +
    '<div class="field"><label for="idAlias">别名</label>' +
    `<input id="idAlias" placeholder="fe, 前端会话" autocomplete="off" value="${esc(edit ? edit.aliases.join(', ') : '')}"></div>` +
    '<div class="field"><label for="idDesc">备注</label>' +
    `<input id="idDesc" placeholder="备注" autocomplete="off" value="${esc(edit ? edit.description : '')}"></div>` +
    '<div class="form-foot">' +
    `<button class="btn primary" type="button" data-act="identities.save"${busy ? ' disabled' : ''}>` +
    `${identityState.saving ? '保存中…' : '保存'}</button>` +
    (edit ? `<button class="btn ghost" type="button" data-act="identities.cancel"${busy ? ' disabled' : ''}>取消</button>` : '') +
    `<span class="form-err">${esc(identityState.formError)}</span>` +
    '</div></div></div></div></div>';
}

onAction('identities.edit', (el) => identityStartEdit(el.dataset.name));
onAction('identities.save', () => { void identitySave(); });
onAction('identities.cancel', () => identityCancelEdit());
onAction('identities.remove', (el) => identityAskRemove(el.dataset.name));
onAction('identities.cancel-remove', () => identityCancelRemove());
onAction('identities.remove-confirm', (el) => { void identityRemove(el.dataset.name); });

// 指向的两种输入方式互斥：选了下拉就清手动地址，手动输入了就把下拉退回“不指向”。
document.addEventListener('change', (e) => {
  if (!e.target || e.target.id !== 'idTarget') return;
  const addr = $('#idAddr');
  if (addr && e.target.value) addr.value = '';
});
document.addEventListener('input', (e) => {
  if (!e.target || e.target.id !== 'idAddr') return;
  const target = $('#idTarget');
  if (target && e.target.value.trim()) target.value = '';
});

/* ============================================================================
 * 视图 6/6 · 高级与调试
 * ========================================================================== */

// 叫醒结论：[短标签, 颜色, 解释]。键以 hub 真实写进事件 wake 的结论为准（webhook.js /
// hub.js 的 setEventWake），共 18 种；文案沿用旧版前端。原型的 verdict 字段是假数据的叫法。
const WAKE = {
  woke: ['叫醒了', 'green', '已把事件推给 webhook 接入方'],
  'woke-retry': ['补发后叫醒', 'green', '第一次推送失败，后来补发成功'],
  'stale-woke': ['兜底叫醒', 'amber', '暂停等后台超过 60 分钟一直没继续，兜底叫醒一次'],
  'stale-resolved': ['已停下', 'green', '暂停中的后台任务其实已经没了（hub 复查发现，或 ZCode 重启把它们结束了），补记了一条“停下”事件按做完处理'],
  paused: ['暂停，没叫醒', 'amber', '停下时还有后台任务在跑，等它们回来、真做完再叫醒'],
  'no-interest': ['没订阅', '', '这个会话没订阅这类事件，按规则不叫醒'],
  absorbed: ['已去重', 'blue', '这一轮 agent 已主动 notify/ask 过，做完不再重复提醒'],
  debounced: ['合并', 'blue', '60 秒内同会话同类事件已推过一次，合并'],
  queued: ['推送失败，排队重试', 'red', '推给 webhook 接入方 失败，正在退避重试'],
  'gave-up': ['推送放弃', 'red', '重试用尽或超过 24 小时，没送到 webhook 接入方'],
  unconfigured: ['只记录', '', '没接入 webhook（它只是可选的一种接入方式），这条事件只记录、不推送'],
  'no-session': ['无会话', '', '事件没带会话，无法匹配订阅'],
  'type-not-wake': ['不叫醒类', '', '桥上下线这类事件从不叫醒'],
  internal: ['内部错误', 'red', 'hub 决策时出错，看 hub 日志'],
  peer: ['送进对方会话', 'violet', '回报/提问送回了发消息的会话，或把做完/等处理提醒送进了订阅它的会话，没有叫醒 webhook 接入方（msgbox talks 可查）'],
  user: ['给你', 'violet', '没有来处（你直接在会话里交代的），放进“给你的”，由你最近输入的会话转告'],
  held: ['被扣下', 'red', '防死循环：这条回报没有送出，等你在“给你的”里放行或丢弃'],
  'stale-peer': ['兜底提醒订阅会话', 'amber', '暂停等后台超过 60 分钟一直没继续，兜底提醒了订阅它的会话'],
};

// 「提醒类」筛选与原型同一口径：真叫醒过的、送进对方会话的、给用户的都算。
const WAKE_REMIND = new Set(['woke', 'woke-retry', 'stale-woke', 'stale-peer', 'peer', 'user']);

/** 一条事件的结论：真实字段是 wake；旧事件还没记结论时按类型给说明。 */
function advWake(e) {
  const code = e.wake;
  if (!code) {
    if (e.type === 'bridge.online' || e.type === 'bridge.offline') return WAKE['type-not-wake'];
    return ['—', '', '这条事件发生在 hub 开始记录结论之前'];
  }
  if (WAKE[code]) return WAKE[code];
  // 兜底检查可能记下 18 种之外的 stale-*：按「兜底未叫醒」显示，并带上原结论。
  if (code.startsWith('stale-')) {
    const inner = WAKE[code.slice(6)];
    return ['兜底未叫醒', '', `暂停兜底检查：${inner ? inner[0] : code}`];
  }
  return [code, '', ''];
}

/** 事件说明：一句话讲清这条事件是什么；回报/提问带上正文，扣下带上连续第几条。 */
function advEventNote(e) {
  const d = e.data || {};
  const brief = eventBrief(e);
  if ((e.type === 'agent.notify' || e.type === 'agent.ask')
    && typeof d.message === 'string' && d.message) {
    return `${brief}：${d.message.length > 40 ? `${d.message.slice(0, 40)}…` : d.message}`;
  }
  if (e.type === 'chain.held' && Number.isInteger(d.hop)) return `${brief}（连续第 ${d.hop} 条）`;
  return brief;
}

function viewAdvanced() {
  const all = ((state.overview && state.overview.events) || []).slice()
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  const sessions = getSessions();
  const byRef = new Map(sessions.map((s) => [s.ref, s]));
  const f = state.advFilter;
  const shown = all.filter((e) => {
    if (f === 'wake') return WAKE_REMIND.has(e.wake);
    if (f === 'held') return e.wake === 'held';
    if (f === 'bridge') return String(e.type || '').startsWith('bridge.');
    return true;
  });
  const evPg = paginate(shown, 'advEvents', PAGE_SIZE);
  const phPg = paginate(sessions, 'advPhases', PAGE_SIZE);
  const seg = (k, label) => '<button type="button" data-act="advanced.filter"' +
    ` data-filter="${k}" aria-pressed="${f === k}">${label}</button>`;

  const rows = evPg.items.map((e) => {
    const [label, tone, why] = advWake(e);
    const s = e.sessionRef ? byRef.get(e.sessionRef) : null;
    const name = e.sessionRef ? (s ? s.title : e.sessionRef) : '—';
    return '<tr><td class="t">' + hhmm(e.at) +
      `<br><span style="font-size:10.5px">${ago(e.at)}</span></td>` +
      `<td class="n">${esc(e.id)}</td>` +
      `<td>${esc(name)}</td>` +
      `<td><span class="et">${esc(e.type)}</span><div class="ew">${esc(advEventNote(e))}</div></td>` +
      `<td>${chip(label, tone, why)}</td></tr>`;
  }).join('');

  const gloss = Object.values(WAKE).map(([label, tone, why]) =>
    `<div><span class="gw">${chip(label, tone)}</span><span class="gd">${esc(why)}</span></div>`).join('');

  const phases = phPg.items.length ? phPg.items.map((s) => {
    const p = phaseOf(s);
    return '<div style="display:flex;gap:10px;align-items:center;padding:6px 0;' +
      'border-bottom:1px solid var(--line);font-size:12.5px">' +
      `<span style="flex:1">${esc(s.title)} <span class="faint mono">${esc(s.ref)}</span></span>` +
      chip(p.label, p.tone, p.why) + '</div>';
  }).join('') : '<div class="empty"><b>还没有会话记录</b></div>';

  return '<div class="toolbar" style="margin-top:16px">' +
    '<div class="segs" role="group" aria-label="筛选事件">' +
    seg('all', '全部') + seg('wake', '提醒类') + seg('held', '被扣下') + seg('bridge', '桥上下线') +
    '</div><span class="tb-spacer"></span>' +
    `<span class="sec-note">${shown.length} / ${all.length} 条</span></div>` +

    '<div class="panel" style="overflow-x:auto"><table class="etable">' +
    '<thead><tr><th>时间</th><th>#</th><th>会话</th><th>事件（原始类型）</th><th>hub 的结论</th></tr></thead>' +
    '<tbody>' + (rows
      || '<tr><td colspan="5" style="padding:18px;text-align:center;color:var(--faint)">没有符合筛选的事件</td></tr>') +
    '</tbody></table>' + pagerHtml('advEvents', evPg) + '</div>' +

    // 展开状态由共享的 captureFolds / restoreFolds 按 data-fold 还原，5 秒刷新不收起。
    '<details class="fold" data-fold="advanced-terms" style="margin-top:20px"><summary>术语</summary>' +
    `<div class="fold-body"><div class="gloss">${gloss}</div></div></details>` +

    '<div class="block"><div class="block-head"><h2>会话现在的阶段</h2>' +
    `<span class="sub">${sessions.length} 个</span></div>` +
    '<div class="panel"><div class="panel-body" style="padding:6px 15px">' + phases + '</div>' +
    pagerHtml('advPhases', phPg) + '</div></div>';
}

onAction('advanced.filter', (el) => {
  state.advFilter = el.dataset.filter || 'all';
  state.pages.advEvents = 1;
  renderView();
});
onAction('pager.go', (el) => {
  const key = el.dataset.key;
  const page = Number(el.dataset.page);
  if (!key || !Object.prototype.hasOwnProperty.call(state.pages, key) || !Number.isInteger(page) || page < 1) return;
  state.pages[key] = page;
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
onAction('theme', () => setTheme(resolvedTheme() === 'dark' ? 'light' : 'dark'));
onAction('theme.set', (el) => setTheme(el.dataset.themeVal));
onAction('refresh', () => {
  state.focusEdit = true;
  refresh({ manual: true }).finally(() => { state.focusEdit = false; });
});
onAction('drawer.close', () => closeSession());
onAction('copy', (el) => copy(el.dataset.copy || ''));
onAction('session.open', (el) => openSession(el.dataset.ref));
onAction('session.name', (el) => identityNewForTarget(el.dataset.ref));

function setTheme(next) {
  if (!THEMES.includes(next)) return;
  state.theme = next;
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
