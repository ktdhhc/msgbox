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
      if (d.kind === 'restart') return '宿主重启后停下';
      if (bg > 0) return `停下了，后台还有 ${bg} 个任务`;
      return '停下了';
    }
    case 'session.needs_attention':
      if (d.kind === 'approval') return '在等你审批';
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

function viewOverview() {
  return placeholderPanel('概览', '待办、宿主和会话会在接通后显示');
}

// 01 预留：03 在本区替换占位并补齐概览动作。
onAction('overview.open-session', (el) => openSession(el.dataset.ref));

/* ============================================================================
 * 视图 2/6 · 会话
 * ========================================================================== */

// 会话视图自用的两个图标（搜索框、行尾箭头），与共享图标一样是内联 SVG。
const I_SEARCH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3 3"/></svg>';
const I_CHEV = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>';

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

  const rows = shown.map((s) => {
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
    '</div>';
}

// 02：状态分段、宿主图标筛选、关键字搜索和会话行。
onAction('sessions.open', (el) => openSession(el.dataset.ref));
onAction('sessions.phase', (el) => {
  state.phaseFilter = el.dataset.phase || 'all';
  renderView();
});
onAction('sessions.host', (el) => {
  state.hostFilter = el.dataset.host || 'all';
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
  renderView();
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || el.id !== 'sessSearch') return;
  state.query = el.value;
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

  return (pending.length
    ? pending.map(notice).join('')
    : '<div class="empty" style="margin-bottom:14px"><b>没有待办</b></div>') +

    '<div class="block"><div class="block-head"><h2>被扣下的消息</h2>' +
    `<span class="sub">${held.length ? `${held.length} 条等你决定` : ''}</span></div>` +
    (held.length ? held.map(heldCard).join('') : '<div class="empty"><b>没有被扣下的消息</b></div>') +
    '</div>' +

    (done.length
      ? '<div class="block"><div class="block-head"><h2>已经处理完的</h2><span class="sub">' +
        `${done.length} 条</span></div><div class="panel"><div class="panel-body" style="padding:6px 15px">` +
        done.map(notice).join('') + '</div></div></div>'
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
 * ========================================================================== */

function viewConnect() {
  return placeholderPanel('接入', '宿主体检、安装和 Webhook 配置会在接通后显示');
}

// 01 预留：06/07 在本区替换占位并补齐宿主选择、安装、测试和 Webhook。
onAction('connect.select', (el) => {
  state.hostSel = el.dataset.host || '';
  renderView();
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
  prefill: false, // 刚进入编辑的那一次重画：下拉要预填编辑对象的原指向，而不是沿用旧表单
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
    aliases: aliases ? aliases.value.split(',').map((x) => x.trim()).filter(Boolean) : [],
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
  identityState.formError = '';
  unmarkEditing('identity-form');
  identityResetFields();
  renderView();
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

/** 保存：新建与编辑都走 POST /api/identity；编辑时名字锁定，只改指向、别名和说明。 */
async function identitySave() {
  if (identityState.saving || identityState.removing) return;
  const form = identityFormValues();
  const name = identityState.edit ? identityState.edit.name : form.name;
  if (!name) {
    identityState.formError = '先起个名字';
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
        name, aliases: form.aliases, target: form.target || null, description: form.description,
      }),
    });
    identityState.list = Array.isArray(r.identities) ? r.identities : identityState.list;
    identityState.loadAt = Date.now();
    identityState.saving = false;
    identityState.edit = null;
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
    editTarget: edit ? edit.target : '',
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
    `<span class="right sec-note">${ids.length}</span></div>` +
    (identityState.loadError ? `<p class="form-err" style="padding:8px 15px">${esc(identityState.loadError)}</p>` : '') +
    (rows || '<div class="empty" style="margin:14px"><b>还没有名字</b></div>') +
    '</div>' +
    `<div class="panel"><div class="panel-head"><h2>${edit ? '编辑' : '新建'}</h2>` +
    `${edit ? `<span class="right sec-note">${esc(editingName)}</span>` : ''}</div>` +
    '<div class="panel-body pad"><div class="form" id="identityForm" data-edit-region="identity-form">' +
    '<div class="field"><label for="idName">名字</label>' +
    (edit
      ? `<input id="idName" maxlength="40" autocomplete="off" value="${esc(editingName)}" readonly` +
        ' title="编辑时名字不变；要改名请删除后重建"><small>编辑时名字不变；要改名请删除后重建。</small>'
      : '<input id="idName" maxlength="40" placeholder="如 前端、审稿" autocomplete="off">') +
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
