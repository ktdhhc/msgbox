// msgbox 控制台（0.4.0）：查看为主；“给你的”“已扣下”“身份”三处可以操作。令牌从链接 #token=… 读入
// sessionStorage 后立即从地址栏抹掉。
'use strict';

const TOKEN_KEY = 'msgbox.token';
const $ = (id) => document.getElementById(id);

function readToken() {
  const m = /(?:^|[#&])token=([^&]+)/.exec(location.hash);
  if (m) {
    const t = decodeURIComponent(m[1]);
    try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* 忽略 */ }
    history.replaceState(null, '', location.pathname);
    return t;
  }
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}
const token = readToken();

async function api(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    const code = typeof body.error === 'object' ? body.error?.code : body.error;
    throw new Error(code || `HTTP ${res.status}`);
  }
  return body;
}

// ---- 文案 -------------------------------------------------------------------

const BRIDGE_NAMES = {
  'zcode-bridge': ['ZCode 桥', '派活、读会话、报停下事件'],
  'claude-bridge': ['Claude 值班会话', '替 hub 在 Claude 桌面端派活'],
  'claude-events': ['Claude 事件', '所有 Claude 会话停下/等审批时上报'],
};

// 叫醒结论：[短标签, 颜色, 解释]
const WAKE = {
  'woke': ['叫醒了', 'green', '已把事件推给 webhook 接入方'],
  'woke-retry': ['补发后叫醒', 'green', '第一次推送失败，后来补发成功'],
  'stale-woke': ['兜底叫醒', 'amber', '暂停等后台超过 60 分钟一直没继续，兜底叫醒一次'],
  'stale-resolved': ['已停下', 'green', '暂停中的后台任务其实已经没了（hub 复查发现，或 ZCode 重启把它们结束了），补记了一条“停下”事件按做完处理'],
  'paused': ['暂停，没叫醒', 'amber', '停下时还有后台任务在跑，等它们回来、真做完再叫醒'],
  'no-interest': ['没订阅', '', '这个会话没订阅这类事件，按规则不叫醒'],
  'absorbed': ['已去重', 'blue', '这一轮 agent 已主动 notify/ask 过，做完不再重复提醒'],
  'debounced': ['合并', 'blue', '60 秒内同会话同类事件已推过一次，合并'],
  'queued': ['推送失败，排队重试', 'red', '推给 webhook 接入方 失败，正在退避重试'],
  'gave-up': ['推送放弃', 'red', '重试用尽或超过 24 小时，没送到 webhook 接入方'],
  'unconfigured': ['只记录', '', '没接入 webhook（它只是可选的一种接入方式），这条事件只记录、不推送'],
  'no-session': ['无会话', '', '事件没带会话，无法匹配订阅'],
  'type-not-wake': ['不叫醒类', '', '桥上下线这类事件从不叫醒'],
  'internal': ['内部错误', 'red', 'hub 决策时出错，看 hub 日志'],
  'peer': ['送进对方会话', 'violet', '回报/提问送回了发消息的会话，或把做完/等处理提醒送进了订阅它的会话，没有叫醒 webhook 接入方（msgbox talks 可查）'],
  'user': ['给你', 'violet', '没有来处（你直接在会话里交代的），放进“给你的”，由你最近输入的会话转告'],
  'held': ['被扣下', 'red', '防死循环：这条回报没有送出，等你在“给你的”里放行或丢弃'],
  'stale-peer': ['兜底提醒订阅会话', 'amber', '暂停等后台超过 60 分钟一直没继续，兜底提醒了订阅它的会话'],
};
// 订阅者 / 发送方显示名：身份名优先，其次 webhook 接入方、用户、会话标题。
function addrName(a) {
  if (!a) return '未知';
  const id = (last?.identities || []).find((i) => i.target === a);
  if (id) return id.name;
  if (a === 'webhook' || a === 'dispatcher') return 'Webhook 接入';
  if (a === 'user') return '用户';
  return shortName(a);
}
const subscriberName = addrName;
function wakeTitle(ev, base) {
  if (!Array.isArray(ev.wakeDetail)) return base;
  const lines = ev.wakeDetail.map((d) => `${subscriberName(d.subscriber)}：${(WAKE[d.result] || [d.result])[0]}`);
  return [base, '各订阅者：', ...lines].filter(Boolean).join('\n');
}
function wakeInfo(ev) {
  if (ev.wake) {
    if (WAKE[ev.wake]) {
      const [l, c, t] = WAKE[ev.wake];
      return [l, c, wakeTitle(ev, t)];
    }
    if (ev.wake.startsWith('stale-')) return ['兜底未叫醒', '', `暂停兜底检查：${(WAKE[ev.wake.slice(6)] || [ev.wake])[0]}`];
    return [ev.wake, '', ''];
  }
  if (ev.type === 'bridge.online' || ev.type === 'bridge.offline') return WAKE['type-not-wake'];
  return ['—', '', '这条事件发生在 hub 开始记录结论之前'];
}

function describe(ev) {
  const d = ev.data || {};
  switch (ev.type) {
    case 'session.idle': {
      const bg = Number.isInteger(d.background) ? d.background : null;
      if (d.kind === 'recheck') return ['复查确认：已经停下（没有后台任务）', 'green'];
      if (d.kind === 'restart') return ['ZCode 重启：后台任务已被结束，按停下处理', 'amber'];
      if (bg > 0) return [`停下了，还有 ${bg} 个后台任务在跑`, 'amber'];
      return [bg === 0 ? '停下了（没有后台任务）' : '停下了', 'green'];
    }
    case 'session.needs_attention': {
      if (d.kind === 'question') return ['在等你回答问题', 'red'];
      if (d.kind === 'approval') return ['在等你审批', 'red'];
      return ['需要你处理（审批或提问）', 'red'];
    }
    case 'agent.notify': return [`回报给${addrName(d.to ?? 'webhook')}：${d.message ?? ''}`, 'blue'];
    case 'agent.ask': return [`问${addrName(d.to ?? 'webhook')}：${d.message ?? ''}`, 'blue'];
    case 'user.input': return [`你在这里亲手输入了${d.inputOrigin === 'mobile' ? '（手机）' : ''}`, ''];
    case 'peer.message': return [`收到 ${addrName(d.from)} 用宿主自带工具发来的消息`, 'violet'];
    case 'chain.held': return [`一条消息被扣下：${HELD_REASON[d.reason] ?? d.reason ?? ''}（第 ${d.hop ?? '?'} 跳）`, 'red'];
    case 'bridge.online': return ['桥上线', ''];
    case 'bridge.offline': return ['桥离线', 'red'];
    case 'host.stuck': return [`${d.host === 'claude' ? 'Claude 值班会话' : d.host === 'zcode' ? 'ZCode 桥' : d.host ?? '宿主'}离线，${d.queued ?? '?'} 条任务排队送不出去`, 'red'];
    default: return [ev.type, ''];
  }
}

function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
function clock(ms) {
  const d = new Date(ms);
  const today = new Date();
  const hhmmss = d.toLocaleTimeString('zh-CN', { hour12: false });
  return d.toDateString() === today.toDateString() ? hhmmss : `${d.getMonth() + 1}/${d.getDate()} ${hhmmss}`;
}

// ---- DOM 小工具（只用 textContent，不拼 HTML）-------------------------------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'class') node.className = v;
    else if (k === 'title') node.title = v;
    else if (k === 'onclick') node.addEventListener('click', v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}
const chip = (text, color, title) => el('span', { class: `chip ${color || ''}`, title }, text);

// ---- 会话名（向两个桥要列表，1 分钟一次）--------------------------------------

const titles = new Map(); // sessionRef -> { title, status, source: 'live'|'saved', at }
let titlesAt = 0;
// 标题和宿主报的实时状态（在跑 / 等处理 / 空闲）每 15 秒问一次在线的桥。
async function loadTitles(hosts) {
  if (Date.now() - titlesAt < 15000) return;
  titlesAt = Date.now();
  // 只问在线的派活桥（离线桥的 list 会排队干等）。
  const online = new Set(hosts.filter((b) => b.online && b.bridgeId !== 'claude-events').map((b) => b.host));
  for (const host of online) {
    try {
      const r = await api('/api/call', { method: 'POST', body: JSON.stringify({ host, action: 'list', input: { limit: 200 }, waitMs: 8000 }) });
      for (const s of r.result?.sessions || []) {
        const ref = typeof s.session === 'string' ? s.session : s.session?.sessionId ? `${host}:${s.session.sessionId}` : null;
        if (ref) titles.set(ref, { title: s.title, status: s.status, source: s.statusSource || 'saved', at: Date.now() });
      }
    } catch { /* 桥离线时只显示会话 id */ }
  }
}
const HOST_LABEL = { zcode: 'ZCode', claude: 'Claude', dsh: 'DSH', webhook: 'Webhook', user: '用户' };
const HELD_REASON = { hop: '同一条对话链跳数到上限', pair: '两个会话短时间来回太多', rate: '一个会话短时间发得太多' };
const hostOf = (ref) => (ref ? ref.split(':')[0] : null);
function hostTag(host) {
  if (!host) return null;
  // 悬停显示用户给这个宿主起的身份名（如果有）。
  const names = (last?.table || []).find((h) => h.host === host)?.identities || [];
  return el('span', { class: `host ${host}`, title: names.join('、') }, HOST_LABEL[host] || host);
}
/** 事件的宿主：有会话按前缀；桥上下线等无会话事件按 data.host。 */
const eventHost = (e) => hostOf(e.sessionRef) || e.data?.host || null;

function sessionLabel(ref, fallbackHost) {
  if (!ref) return el('div', {}, hostTag(fallbackHost), el('span', { class: 'ref' }, '（无会话）'));
  const t = titles.get(ref);
  const id = (last?.identities || []).find((i) => i.target === ref);
  return el('div', {},
    el('div', { class: 'title' }, hostTag(hostOf(ref)), t?.title || '', id ? chip(id.name, 'violet', '你给它起的名字') : null),
    el('div', { class: 'ref' }, ref));
}
function shortName(ref) {
  const t = titles.get(ref);
  return t?.title ? `${t.title}（${ref.split(':')[0]}）` : ref;
}

// ---- 渲染 -------------------------------------------------------------------

let selected = '';
let party = ''; // '' 全部 | 'webhook' | 宿主名（zcode / claude …）
let last = null;
let tab = 'sessions';
const PAGE = { sessions: 15, events: 25 };
const page = { sessions: 0, events: 0 };

try { tab = sessionStorage.getItem('msgbox.tab') || tab; } catch { /* 忽略 */ }
try { party = sessionStorage.getItem('msgbox.party') || ''; } catch { /* 忽略 */ }
if (!['sessions', 'events', 'inbox', 'identities', 'connect'].includes(tab)) tab = 'sessions';

function showTab(name) {
  tab = name;
  try { sessionStorage.setItem('msgbox.tab', name); } catch { /* 忽略 */ }
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  if (name === 'connect' && token) loadConnect();
}

function setParty(next) {
  party = party === next ? '' : next; // 再点一次取消
  try { sessionStorage.setItem('msgbox.party', party); } catch { /* 忽略 */ }
  page.sessions = 0; page.events = 0;
  render();
}

// 与 webhook 接入方 有关的事件：推给它的（叫醒/补发/兜底/排队/放弃）和回报给它的。
const TO_DISPATCHER = new Set(['woke', 'woke-retry', 'stale-woke', 'queued', 'gave-up']);
const isDispatcherEvent = (e) => TO_DISPATCHER.has(e.wake)
  || ((e.type === 'agent.notify' || e.type === 'agent.ask') && (e.data?.to ?? 'webhook') === 'webhook');
function eventInParty(e, p = party) {
  if (!p) return true;
  if (p === 'webhook') return isDispatcherEvent(e);
  return eventHost(e) === p;
}
function sessionInParty(ref, data, p = party) {
  if (!p) return true;
  if (p === 'webhook') {
    return data.events.some((e) => e.sessionRef === ref && isDispatcherEvent(e)) ||
      (data.forwards || []).some((x) => x.sessionRef === ref && x.from === 'webhook');
  }
  return hostOf(ref) === p;
}

// ---- 转发：经 hub 送进某个会话的消息（create / send）-------------------------
// [短标签, 颜色, 解释]
const DELIVERY = {
  delivered: ['已送达', 'green', '宿主已接收这条消息'],
  queued: ['已排队', 'blue', '对方正忙，消息在宿主那边排队，轮到时自动开始'],
  pending: ['等回执', 'blue', '已交给桥，宿主还没回执'],
  held: ['已扣下', 'red', '防死循环：没有派出去，等你放行或丢弃'],
  dropped: ['已丢弃', '', '被扣下后你选择了丢弃'],
  retrying: ['重试中', 'amber', '宿主拒收过，hub 正在换新请求重试'],
  rejected: ['被拒', 'red', '宿主拒收，重试也没送进去'],
  failed: ['出错', 'red', '桥执行时出错，看 hub 日志'],
  expired: ['过期', 'red', '24 小时内没完成'],
};
function forwardInParty(x, p = party) {
  if (!p) return true;
  return x.host === p || hostOf(x.from) === p || (p === 'webhook' && x.from === 'webhook');
}
function deliveryInfo(x) {
  const [l, c, t] = DELIVERY[x.delivery] || [x.delivery, '', ''];
  let why = t;
  if (x.reason) why += '（' + x.reason + '）';
  else if (x.delivery === 'failed' && x.errorCode) why += '（' + x.errorCode + '）';
  if (x.retries > 0) why += ' · 重试 ' + x.retries + ' 次';
  return [l, c, why];
}

/** 取第 n 页并画翻页条；页码越界时夹回。 */
function paginate(kind, list) {
  const size = PAGE[kind];
  const pages = Math.max(1, Math.ceil(list.length / size));
  page[kind] = Math.min(page[kind], pages - 1);
  const p = page[kind];
  const bar = $(`${kind}Pager`);
  bar.replaceChildren();
  if (list.length > size) {
    const go = (n) => { page[kind] = n; render(); };
    bar.append(
      el('button', { onclick: () => go(0), ...(p === 0 ? { disabled: '' } : {}) }, '« 最新'),
      el('button', { onclick: () => go(p - 1), ...(p === 0 ? { disabled: '' } : {}) }, '‹ 上一页'),
      el('span', {}, `第 ${p + 1} / ${pages} 页`),
      el('button', { onclick: () => go(p + 1), ...(p >= pages - 1 ? { disabled: '' } : {}) }, '下一页 ›'));
  }
  return list.slice(p * size, (p + 1) * size);
}

/** webhook 接入方 没有桥：靠 webhook 叫醒，状态从最近的叫醒结论推出。 */
function dispatcherState(data) {
  const woke = data.events.find((e) => e.wake === 'woke' || e.wake === 'woke-retry' || e.wake === 'stale-woke');
  const failing = data.events.find((e) => e.wake === 'queued' || e.wake === 'gave-up');
  const failedLater = failing && (!woke || failing.id > woke.id);
  if (!data.webhookConfigured) return { dot: 'idle', chip: chip('未接入', '', '可选的接入方式：给不能装插件的宿主用。没接入时事件照常记录'), woke, off: true };
  if (failedLater) return { dot: 'off', chip: chip('最近推送失败', 'red', WAKE[failing.wake][2]), woke };
  return { dot: 'on', chip: chip('已接入', 'green', 'webhook 已配置，最近没有推送失败'), woke };
}

function partyCounts(data, p) {
  const refs = new Set();
  let n = 0;
  let m = 0;
  for (const e of data.events) {
    if (!eventInParty(e, p)) continue;
    n += 1;
    if (e.sessionRef) refs.add(e.sessionRef);
  }
  for (const x of data.forwards || []) {
    if (!forwardInParty(x, p)) continue;
    m += 1;
    if (x.sessionRef) refs.add(x.sessionRef);
  }
  return refs.size + ' 个会话 · ' + n + ' 条事件 · ' + m + ' 条转发';
}

function partyButton(id, cls, ...children) {
  return el('button', {
    class: 'party ' + (cls || '') + (party === id ? ' active' : ''),
    'aria-pressed': party === id ? 'true' : 'false',
    onclick: () => setParty(id),
  }, ...children);
}

function renderParties(data) {
  const box = $('parties');
  box.replaceChildren();
  const table = data.table || [];
  box.append(partyButton('', '', el('div', { class: 'name' }, '全部'), el('div', { class: 'sub' }, partyCounts(data, ''))));

  for (const h of table) {
    const named = h.identities?.length ? el('div', { class: 'aliases' }, '名字：' + h.identities.join('、')) : null;
    if (h.via === 'webhook') {
      const st = dispatcherState(data);
      box.append(partyButton(h.host, '',
        el('div', { class: 'name' }, el('span', { class: 'dot ' + st.dot }), hostTag(h.host), h.name, st.chip),
        named,
        el('div', { class: 'sub' }, st.off ? '给不能装插件的宿主用，需要时再配' : st.woke ? '最近叫醒 ' + ago(st.woke.at, data.now) + '（#' + st.woke.id + '）' : '最近没有叫醒过'),
        el('div', { class: 'sub' }, el('span', {
          class: 'textlink', role: 'link', tabindex: '0',
          onclick: (e) => { e.stopPropagation(); showTab('connect'); },
        }, st.off ? '去接入 →' : '接入设置 →')),
        el('div', { class: 'sub' }, partyCounts(data, h.host))));
      continue;
    }
    const bridges = h.bridges || [];
    const allOn = bridges.length > 0 && bridges.every((x) => x.online);
    box.append(partyButton(h.host, '',
      el('div', { class: 'name' }, el('span', { class: 'dot ' + (allOn ? 'on' : 'off') }), hostTag(h.host), h.name,
        chip(bridges.length ? (allOn ? '在线' : '有桥离线') : '没连上', allOn ? 'green' : 'red')),
      named,
      ...bridges.map((x) => {
        const [name] = BRIDGE_NAMES[x.bridgeId] || [x.bridgeId];
        return el('div', { class: 'sub' }, (x.online ? '● ' : '○ ') + name + ' · v' + (x.version || '?') + ' · 心跳 ' + ago(x.lastSeen, data.now));
      }),
      h.actions ? el('div', { class: 'sub', title: h.actions.join(', ') }, '能做：' + h.actions.length + ' 种动作') : null,
      el('div', { class: 'sub' }, partyCounts(data, h.host))));
  }
  const u = data.user || {};
  box.append(el('div', { class: 'party', style: 'cursor:default' },
    el('div', { class: 'name' }, el('span', { class: 'host user' }, '用户'), '你'),
    el('div', { class: 'sub' }, u.lastInput ? '最近在 ' + addrName(u.lastInput) + ' 输入（' + ago(u.lastInputAt, data.now) + '）' : (data.webhookConfigured ? '24 小时内没在会话里输入过：给你的消息由 webhook 接入方转告' : '24 小时内没在会话里输入过：给你的消息先留在“给你的”里'))));
}

function partyLabel(data) {
  if (!party) return '';
  const h = (data.table || []).find((x) => x.host === party);
  return '只看 ' + (h?.name || party) + ' 的';
}

// 会话现在的阶段：hub 按事件推出的（停下后又有输入/送达就算在跑）和宿主列表里的实时状态，谁新用谁。
// 宿主重新开始跑时不报事件（比如你在 ZCode 里点了批准），所以实时状态比较新时以它为准。
// 只信宿主的实时状态（ZCode 插件 0.4.3 起列表带 statusSource: 'live'，来自 onDidChangeList）；
// 'saved' 是上一轮的结果（ZCode 的 listSessions 永远不会是“在跑”），它说空闲不作数。
function phaseOf(ref, data) {
  const hub = data.phases?.[ref];
  const live = titles.get(ref);
  const trusted = live?.status && (live.source === 'live' || live.status !== 'idle');
  const liveNewer = trusted && live.at && live.at >= (hub?.at ?? 0);
  const bg = hub?.background;
  // 0.4.4：对不上结束记录、又不是最近一轮启动的后台命令，可能已在会话忙时结束（ZCode 不留痕迹），不算在跑，只在提示里说。
  const unsureNote = hub?.unsure > 0 ? `；另有 ${hub.unsure} 个较早的后台命令没找到结束记录（多半已在会话忙时结束），没算进去` : '';
  if (liveNewer) {
    if (live.status === 'running') return ['在跑', 'blue', '宿主报告主 agent 正在运行'];
    if (live.status === 'needs_attention') return ['等你处理', 'red', '宿主报告会话在等审批/提问'];
    if (live.status === 'idle') {
      if (hub?.phase === 'paused' && bg > 0) return [`暂停 · 后台 ${bg}`, 'amber', '主 agent 停下了，后台任务还没回来' + unsureNote];
      return ['已停下', 'green', bg == null ? '宿主报告主 agent 空闲；这个会话读不到后台任务数，后台可能还有任务' : '宿主报告主 agent 空闲' + unsureNote];
    }
  }
  if (!hub || hub.phase === 'unknown') return ['未知', '', '还没收到它的停下事件'];
  if (hub.phase === 'running') {
    const why = { 'user-input': '停下后你又在里面输入了', agent: '停下后它又发了回报/提问', delivered: '停下后又有消息送进去了', answered: '停下后审批/提问已经答了' }[hub.via] || '停下后又动起来了';
    return ['在跑', 'blue', why];
  }
  if (hub.phase === 'waiting-you') return ['等你处理', 'red', '最近一次是等审批/提问'];
  if (hub.phase === 'paused') return [`暂停 · 后台 ${bg}`, 'amber', '主 agent 停下了，后台任务还没回来' + unsureNote];
  return ['已停下', 'green', bg == null ? '最近一次停下（读不到后台任务数）' : '最近一次停下时没有确定在跑的后台任务' + unsureNote];
}

function subText(list) {
  if (!list || !list.length) return chip('无订阅', '', '这个会话停下/等审批都不会提醒谁（agent 主动 notify/ask 仍会送出）');
  return el('div', {}, ...list.map((w) => {
    const kinds = w.on.map((k) => (k === 'done' ? '做完' : k === 'attention' ? '等审批/提问' : k)).join(' + ');
    return el('div', {}, el('span', { class: 'why' }, `${subscriberName(w.subscriber ?? 'webhook')}：`),
      chip(kinds, 'blue'), ' ', el('span', { class: 'why' }, w.once ? '一次性' : '持续'));
  }));
}

function renderSessions(data) {
  const watches = new Map();
  for (const w of data.watches) watches.set(w.sessionRef, [...(watches.get(w.sessionRef) || []), w]);
  const refs = [];
  const seen = new Set();
  for (const e of data.events) {
    if (e.sessionRef && !seen.has(e.sessionRef)) { seen.add(e.sessionRef); refs.push(e.sessionRef); }
  }
  for (const x of data.forwards || []) {
    if (x.sessionRef && !seen.has(x.sessionRef)) { seen.add(x.sessionRef); refs.push(x.sessionRef); }
  }
  for (const w of data.watches) if (!seen.has(w.sessionRef)) { seen.add(w.sessionRef); refs.push(w.sessionRef); }
  const lastAt = new Map();
  for (const e of data.events) if (e.sessionRef) lastAt.set(e.sessionRef, Math.max(lastAt.get(e.sessionRef) ?? 0, e.at));
  for (const x of data.forwards || []) if (x.sessionRef) lastAt.set(x.sessionRef, Math.max(lastAt.get(x.sessionRef) ?? 0, x.at));
  refs.sort((a, b) => (lastAt.get(b) ?? 0) - (lastAt.get(a) ?? 0));
  const shown = refs.filter((r) => sessionInParty(r, data));
  $('partyNote').textContent = partyLabel(data);

  const body = $('sessions');
  body.replaceChildren();
  $('countSessions').textContent = `${shown.length}`;
  if (!shown.length) body.append(el('tr', {}, el('td', { colspan: 5, class: 'empty' }, '没有符合条件的会话')));
  for (const ref of paginate('sessions', shown)) {
    const lastEv = data.events.find((e) => e.sessionRef === ref);
    const lastWake = data.events.find((e) => e.sessionRef === ref && e.wake);
    const [pl, pc, pt] = phaseOf(ref, data);
    const wi = lastWake ? wakeInfo(lastWake) : null;
    body.append(el('tr', {
      class: `clickable ${selected === ref ? 'selected' : ''}`,
      onclick: () => { selected = ref; page.events = 0; $('sessionFilter').value = ref; showTab('events'); render(); },
    },
    el('td', {}, sessionLabel(ref), (data.identities || []).some((i) => i.target === ref) ? null
      : el('button', { class: 'link', title: '给这个会话起个名字', onclick: (e) => { e.stopPropagation(); startIdentity({ target: ref }); } }, '起名')),
    el('td', {}, chip(pl, pc, pt)),
    el('td', {}, subText(watches.get(ref))),
    el('td', {}, wi ? el('div', {}, chip(wi[0], wi[1], wi[2]), el('div', { class: 'why' }, `#${lastWake.id} · ${ago(lastWake.at, data.now)}`)) : el('span', { class: 'why' }, '—')),
    el('td', { class: 'time' }, lastEv ? `${clock(lastEv.at)}（${ago(lastEv.at, data.now)}）` : '—')));
  }

  const sel = $('sessionFilter');
  const keep = sel.value;
  sel.replaceChildren(el('option', { value: '' }, '全部'), ...shown.map((r) => el('option', { value: r }, shortName(r))));
  sel.value = shown.includes(keep) ? keep : '';
  if (sel.value !== selected) selected = sel.value;
}

function forwardRow(x) {
  const PREVIEW = 140;
  const head = x.text.length > PREVIEW ? x.text.slice(0, PREVIEW) + '…' : x.text;
  const KIND = { notify: '回报', ask: '提问', done: '做完提醒', attention: '等处理提醒', 'user-notice': '转告给你' };
  const [dl, dc, dt] = deliveryInfo(x);
  const hop = Number.isInteger(x.hop) ? ' · 第 ' + x.hop + ' 跳' : '';
  return el('tr', { class: 'fwd' },
    el('td', { class: 'time', title: new Date(x.at).toLocaleString('zh-CN') }, clock(x.at)),
    el('td', { class: 'id', title: '任务 ' + x.taskId }, '转发'),
    el('td', {}, sessionLabel(x.sessionRef, x.host)),
    el('td', {}, el('div', { class: 'msg' },
      chip((KIND[x.kind] || '转发') + '：' + addrName(x.from) + ' → ' + (x.sessionRef ? addrName(x.sessionRef) : (x.toName || x.host)) + (x.action === 'create' ? '（新会话）' : '') + hop, 'violet'),
      ' ', head),
    x.text.length > PREVIEW || x.truncated
      ? el('details', {}, el('summary', {}, '展开全文'), el('div', { class: 'msg full' }, x.text + (x.truncated ? '\n…（太长，只显示前 4000 字）' : '')))
      : null),
    el('td', {}, chip(dl, dc, dt), el('div', { class: 'why' }, dt)));
}

function renderEvents(data) {
  const hideBridge = $('hideBridge').checked;
  const onlyWoke = $('onlyWoke').checked;
  const showFwd = $('showFwd').checked;
  const evs = data.events.filter((e) =>
    (!selected || e.sessionRef === selected) &&
    eventInParty(e) &&
    (!hideBridge || !e.type.startsWith('bridge.')) &&
    (!onlyWoke || /woke/.test(e.wake || '')))
    .map((e) => ({ kind: 'event', at: e.at, e }));
  const fwds = showFwd && !onlyWoke
    ? (data.forwards || []).filter((x) => (!selected || x.sessionRef === selected) && forwardInParty(x))
      .map((x) => ({ kind: 'fwd', at: x.at, x }))
    : [];
  const list = evs.concat(fwds).sort((p, q) => q.at - p.at);
  const total = data.events.length + (data.forwards || []).length;
  $('eventCount').textContent = '符合 ' + list.length + ' / 最近 ' + total + ' 条（事件 ' + evs.length + '、转发 ' + fwds.length + '）' + (party ? ' · ' + partyLabel(data) : '');
  $('countEvents').textContent = String(total);
  const body = $('events');
  body.replaceChildren();
  if (!list.length) body.append(el('tr', {}, el('td', { colspan: 5, class: 'empty' }, '没有符合条件的记录')));
  for (const item of paginate('events', list)) {
    if (item.kind === 'fwd') { body.append(forwardRow(item.x)); continue; }
    const e = item.e;
    const [what, wc] = describe(e);
    const [wl, wcol, wt] = wakeInfo(e);
    body.append(el('tr', {},
      el('td', { class: 'time', title: new Date(e.at).toLocaleString('zh-CN') }, clock(e.at)),
      el('td', { class: 'id' }, e.id),
      el('td', {}, sessionLabel(e.sessionRef, eventHost(e))),
      el('td', {}, el('div', { class: 'msg' }, chip(what.split('：')[0], wc), what.includes('：') ? ` ${what.slice(what.indexOf('：') + 1)}` : '')),
      el('td', {}, chip(wl, wcol, wt), el('div', { class: 'why' }, wt))));
  }
}

function renderLegend() {
  const box = $('legend');
  const row = ([l, c, t]) => el('div', {}, chip(l, c), ' ', el('span', { class: 'why' }, t));
  box.replaceChildren(
    el('h3', {}, '事件：hub 的结论'),
    ...Object.values(WAKE).map(row),
    el('h3', {}, '转发：消息有没有送进会话'),
    ...Object.values(DELIVERY).map(row));
}

// ---- 给你的、已扣下、身份（可以操作）---------------------------------------
const NOTICE_KIND = { report: '回报', ask: '提问', held: '被扣下', done: '做完提醒', attention: '等处理提醒' };
const NOTICE_STATUS = {
  pending: ['待通知', 'amber', '还没送到你手上'],
  notified: ['已转告', 'blue', '已转进你最近输入的会话（或叫了 webhook 接入方），等你看到'],
  done: ['已完成', 'green', '你已经看到了'],
};
async function act(path, body) {
  try {
    await api(path, { method: 'POST', body: JSON.stringify(body) });
    await refresh();
  } catch (err) {
    $('error').textContent = '操作失败：' + err.message;
    $('error').hidden = false;
  }
}

function renderInbox(data) {
  const notices = data.notices || [];
  const open = notices.filter((n) => n.status !== 'done');
  $('countInbox').textContent = open.length ? String(open.length) : '';
  const body = $('notices');
  body.replaceChildren();
  if (!notices.length) body.append(el('tr', {}, el('td', { colspan: 5, class: 'empty' }, '还没有给你的消息')));
  for (const n of notices.slice(0, 60)) {
    const [sl, sc, st] = NOTICE_STATUS[n.status] || [n.status, '', ''];
    const where = n.status === 'done'
      ? (n.doneBy === 'seen-in-source' ? '你当时就在那个会话里' : n.doneBy === 'user-input' ? '你在转告的会话里接着输入了' : '确认人：' + (n.doneBy || '—'))
      : n.notifiedTo ? '转告到 ' + addrName(n.notifiedTo) + ' · 第 ' + n.attempts + ' 次' : '';
    body.append(el('tr', {},
      el('td', { class: 'time' }, clock(n.createdAt)),
      el('td', {}, chip(NOTICE_KIND[n.kind] || n.kind, n.kind === 'held' || n.kind === 'ask' ? 'red' : 'blue'), el('div', { class: 'why' }, '来自 ' + addrName(n.from))),
      el('td', {}, el('div', { class: 'msg' }, n.text)),
      el('td', {}, chip(sl, sc, st), el('div', { class: 'why' }, where)),
      el('td', {}, n.status !== 'done' ? el('button', { onclick: () => act('/api/ack', { id: n.id, by: 'ui' }) }, '标为已看到') : null)));
  }

  const held = data.held || [];
  $('countHeld').textContent = held.length ? '（' + held.length + '）' : '';
  const hb = $('held');
  hb.replaceChildren();
  if (!held.length) hb.append(el('tr', {}, el('td', { colspan: 4, class: 'empty' }, '没有被扣下的消息')));
  for (const x of held) {
    hb.append(el('tr', {},
      el('td', { class: 'time' }, clock(x.at)),
      el('td', {}, addrName(x.from) + ' → ' + (x.sessionRef ? addrName(x.sessionRef) : x.toName), el('div', { class: 'why' }, (HELD_REASON[x.heldReason] || x.heldReason || '') + ' · 第 ' + (x.hop ?? '?') + ' 跳')),
      el('td', {}, el('div', { class: 'msg' }, x.text.length > 300 ? x.text.slice(0, 300) + '…' : x.text)),
      el('td', {},
        el('button', { onclick: () => act('/api/release', { taskId: x.taskId }) }, '放行'), ' ',
        el('button', { onclick: () => act('/api/drop', { taskId: x.taskId }) }, '丢弃'))));
  }
}

// ---- 身份 -------------------------------------------------------------------
// 表单：名字 / 指向（下拉选会话或接入方，也能手动填）/ 别名 / 说明。编辑时改了名字就先存新名字、
// 再删旧名字。删除点两下确认，不弹浏览器对话框。

let editingName = null; // 正在编辑的身份原名
let pendingDelete = null; // 等第二下确认的身份名
let pendingTimer = null;
let targetSig = '';
const MANUAL = '__manual';
const normName = (x) => String(x || '').trim().toLowerCase();

/** 页面上见过的会话：事件、转发、订阅、标题缓存，再加身份已指向的会话。 */
function knownSessions(data) {
  const refs = new Set();
  for (const e of data.events) if (e.sessionRef) refs.add(e.sessionRef);
  for (const x of data.forwards || []) if (x.sessionRef) refs.add(x.sessionRef);
  for (const w of data.watches || []) if (w.sessionRef) refs.add(w.sessionRef);
  for (const ref of titles.keys()) refs.add(ref);
  for (const i of data.identities || []) if (i.target && i.target.includes(':')) refs.add(i.target);
  return [...refs].sort((a, b) => (titles.get(b)?.title ? 1 : 0) - (titles.get(a)?.title ? 1 : 0) || a.localeCompare(b));
}

function hostName(host, data) {
  return (data.table || []).find((h) => h.host === host)?.name || HOST_LABEL[host] || host;
}

/** 指向的分组选项：[组名, [[值, 文字], …]]。 */
function targetGroups(data) {
  const sessions = knownSessions(data).map((ref) => {
    const t = titles.get(ref);
    const host = hostName(hostOf(ref), data);
    return [ref, t?.title ? `${t.title}（${host}）` : `${ref}（${host}）`];
  });
  const parties = [];
  for (const h of data.table || []) {
    if (h.via === 'webhook') parties.push(['webhook', h.name + (data.webhookConfigured ? '' : '（未接入）')]);
    else parties.push([h.host, `${h.name}（整个宿主，新开会话时用）`]);
  }
  if (!parties.some(([v]) => v === 'webhook')) parties.push(['webhook', 'Webhook 接入']);
  parties.push(['user', '用户（你）']);
  return [
    ['', [['', '不指向（只是一个称呼）']]],
    ['会话', sessions],
    ['接入方', parties],
    ['', [[MANUAL, '手动填地址或名字…']]],
  ];
}

function targetHint(value, data) {
  if (!value) return '只是一个称呼，不能用它发消息';
  if (value === MANUAL) return '填会话地址（如 zcode:sess_…、claude:local_…）、宿主名，或另一个已有的名字';
  if (value === 'webhook') return data.webhookConfigured ? '发给这个名字 = 交给 webhook 接入方' : '发给这个名字 = 交给 webhook 接入方（现在没接入，只记录）';
  if (value === 'user') return '发给这个名字 = 放进“给你的”，由你最近输入的会话转告';
  if (value.includes(':')) return '发给这个名字 = 送进这个会话';
  return `指向整个 ${hostName(value, data)}：新开会话时可以用这个名字`;
}

/** 表格里“指向”一格：认得的显示成名字，下面一行小字是原始地址。 */
function targetCell(target, data) {
  if (!target) return el('span', { class: 'why' }, '不指向（只是称呼）');
  if (target === 'webhook') return el('div', {}, hostTag('webhook'), 'Webhook 接入', data.webhookConfigured ? null : el('span', { class: 'why' }, '（未接入）'));
  if (target === 'user') return el('div', {}, el('span', { class: 'host user' }, '用户'), '你');
  if (!target.includes(':')) return el('div', {}, hostTag(target), hostName(target, data), el('span', { class: 'why' }, '（整个宿主）'));
  const t = titles.get(target);
  return el('div', {},
    el('div', { class: 'title' }, hostTag(hostOf(target)), t?.title || el('span', { class: 'why' }, '（标题未知）')),
    el('div', { class: 'ref' }, target));
}

function fillTargetPick(data) {
  const pick = $('idTargetPick');
  const groups = targetGroups(data);
  const sig = JSON.stringify(groups);
  if (sig === targetSig) return;
  targetSig = sig;
  const keep = pick.value;
  pick.replaceChildren(...groups.map(([label, opts]) => {
    const nodes = opts.map(([v, text]) => el('option', { value: v }, text));
    if (!label) return nodes;
    return opts.length ? el('optgroup', { label }, nodes) : [];
  }).flat());
  pick.value = keep;
  if (pick.value !== keep) pick.value = '';
}

/** 让下拉框选中某个指向；不在列表里的放进手动框。 */
function setTarget(value) {
  const pick = $('idTargetPick');
  pick.value = value || '';
  if ((value || '') !== pick.value) {
    pick.value = MANUAL;
    $('idTarget').value = value;
  } else {
    $('idTarget').value = '';
  }
  syncTarget();
}

function syncTarget() {
  const manual = $('idTargetPick').value === MANUAL;
  $('idTarget').hidden = !manual;
  $('idTargetHint').textContent = targetHint($('idTargetPick').value, last || { table: [] });
}

function showIdMessage(kind, text) {
  $('idError').hidden = kind !== 'error';
  $('idOk').hidden = kind !== 'ok';
  if (kind === 'error') $('idError').textContent = text;
  if (kind === 'ok') $('idOk').textContent = text;
}

function resetIdentityForm() {
  editingName = null;
  $('identityForm').reset();
  for (const id of ['idName', 'idAliases', 'idTarget']) $(id).removeAttribute('aria-invalid');
  setTarget('');
  $('identityForm').classList.remove('editing');
  $('idFormTitle').textContent = '新建身份';
  $('idEditing').textContent = '';
  $('idCancel').hidden = true;
  $('idSave').textContent = '保存';
}

/** 打开身份页并预填表单：编辑已有身份，或从会话页“起名”过来只带指向。 */
function startIdentity(i) {
  resetIdentityForm();
  if (last) fillTargetPick(last);
  if (i.name) {
    editingName = i.name;
    $('idName').value = i.name;
    $('idAliases').value = (i.aliases || []).join('，');
    $('idDesc').value = i.description || '';
    $('identityForm').classList.add('editing');
    $('idFormTitle').textContent = `编辑「${i.name}」`;
    $('idEditing').textContent = '改名字会把原来的名字换掉';
    $('idCancel').hidden = false;
    $('idSave').textContent = '保存修改';
  }
  setTarget(i.target || '');
  showIdMessage(null);
  showTab('identities');
  $('identityForm').scrollIntoView({ block: 'nearest' });
  $('idName').focus();
}

/** 本地先查一遍：名字、别名不能和别的身份撞。返回错误文字或 null。 */
function checkIdentity(body) {
  if (!body.name) return ['idName', '名字不能为空'];
  if ([...body.name].length > 40) return ['idName', '名字最多 40 字'];
  if (body.aliases.length > 10) return ['idAliases', '别名最多 10 个'];
  if (body.aliases.some((a) => [...a].length > 40)) return ['idAliases', '每个别名最多 40 字'];
  const others = (last?.identities || []).filter((x) => x.name !== editingName);
  for (const word of [body.name, ...body.aliases]) {
    const hit = others.find((x) => normName(x.name) === normName(word) || (x.aliases || []).some((a) => normName(a) === normName(word)));
    if (hit) return [word === body.name ? 'idName' : 'idAliases', `“${word}”已经是「${hit.name}」的名字或别名`];
  }
  if ($('idTargetPick').value === MANUAL && !body.target) return ['idTarget', '手动填的指向是空的；不想指向就选“不指向”'];
  return null;
}

async function saveIdentity() {
  const pick = $('idTargetPick').value;
  const target = pick === MANUAL ? $('idTarget').value.trim() : pick;
  const body = {
    name: $('idName').value.trim(),
    aliases: [...new Set($('idAliases').value.split(/[,，、]/).map((x) => x.trim()).filter(Boolean))],
  };
  if (target) body.target = target;
  if ($('idDesc').value.trim()) body.description = $('idDesc').value.trim();
  for (const id of ['idName', 'idAliases', 'idTarget']) $(id).removeAttribute('aria-invalid');
  const bad = checkIdentity(body);
  if (bad) {
    $(bad[0]).setAttribute('aria-invalid', 'true');
    $(bad[0]).focus();
    showIdMessage('error', bad[1]);
    return;
  }
  const renamedFrom = editingName && editingName !== body.name ? editingName : null;
  try {
    await api('/api/identity', { method: 'POST', body: JSON.stringify(body) });
    if (renamedFrom) await api('/api/identity', { method: 'POST', body: JSON.stringify({ name: renamedFrom, remove: true }) });
    resetIdentityForm();
    showIdMessage('ok', renamedFrom ? `已把「${renamedFrom}」改名为「${body.name}」` : `已保存「${body.name}」`);
    await refresh();
  } catch (err) {
    if (err.message === 'invalid-input' && body.target) $(pick === MANUAL ? 'idTarget' : 'idTargetPick').setAttribute('aria-invalid', 'true');
    showIdMessage('error', err.message === 'invalid-input'
      ? '没存上：hub 认不出这个指向。要填会话地址（如 zcode:sess_…）、宿主名、webhook、用户，或另一个已有的名字'
      : '没存上：' + err.message);
  }
}

async function removeIdentity(name) {
  if (pendingDelete !== name) {
    pendingDelete = name;
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => { pendingDelete = null; if (last) renderIdentities(last); }, 4000);
    renderIdentities(last);
    return;
  }
  pendingDelete = null;
  clearTimeout(pendingTimer);
  try {
    await api('/api/identity', { method: 'POST', body: JSON.stringify({ name, remove: true }) });
    if (editingName === name) resetIdentityForm();
    showIdMessage('ok', `已删除「${name}」`);
    await refresh();
  } catch (err) {
    showIdMessage('error', '没删掉：' + err.message);
  }
}

function renderIdentities(data) {
  const ids = data.identities || [];
  $('countIdentities').textContent = ids.length ? String(ids.length) : '';
  fillTargetPick(data);
  syncTarget();
  const body = $('identityRows');
  body.replaceChildren();
  if (!ids.length) {
    body.append(el('tr', {}, el('td', { colspan: 4, class: 'empty' },
      '还没有自定义身份。在上面填个名字、选它指向哪个会话，或者去“会话”页点会话旁的“起名”。')));
  }
  for (const i of ids) {
    const confirming = pendingDelete === i.name;
    body.append(el('tr', { class: editingName === i.name ? 'selected' : '' },
      el('td', {},
        el('div', { class: 'title' }, i.name),
        (i.aliases || []).length ? el('div', {}, ...(i.aliases || []).map((a) => el('span', { class: 'alias' }, a))) : null),
      el('td', {}, targetCell(i.target, data)),
      el('td', { class: 'why' }, i.description || ''),
      el('td', { style: 'white-space:nowrap' },
        el('button', { onclick: () => startIdentity(i) }, '编辑'), ' ',
        el('button', { class: confirming ? 'danger' : '', onclick: () => removeIdentity(i.name) }, confirming ? '确认删除？' : '删除'))));
  }
}

$('identityForm').addEventListener('submit', (e) => { e.preventDefault(); saveIdentity(); });
$('idTargetPick').addEventListener('change', () => {
  syncTarget();
  if ($('idTargetPick').value === MANUAL) $('idTarget').focus();
});
$('idCancel').addEventListener('click', () => { resetIdentityForm(); showIdMessage(null); });
for (const id of ['idName', 'idAliases', 'idTarget', 'idDesc']) {
  $(id).addEventListener('input', () => { $(id).removeAttribute('aria-invalid'); if (!$('idOk').hidden) showIdMessage(null); });
}

// ---- 接入（webhook 向导）----------------------------------------------------------
// 状态和要复制的原文从 /api/webhook/setup 读；地址和密钥只写不读，页面上只显示域名。
// 表单输入框不随定时刷新重画，只更新状态文字。

let setup = null;
let connectOpened = false; // 第一次拿到状态后，已接好的就把 1、2 步收起来
let clearPending = false;
let clearTimer = null;
const TEST_FAILURE = {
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
const CONFIG_ERRORS = {
  'invalid-input': '没存上：地址必须是 https 开头的完整网址，密钥不能有空格或换行',
  unsupported: '没存上：这台电脑上 hub 不能代写环境变量，请按 docs/webhook/setup.md 手动设置',
  'write-failed': '没存上：写环境变量失败了，再试一次；还不行就按 docs/webhook/setup.md 手动设置',
};

function copiedBefore() {
  try { return localStorage.getItem('msgbox.webhookCopied') === '1'; } catch { return false; }
}

function bundleText(t) {
  if (!t?.instructions || !t?.wake || !t?.skill) return null;
  return [
    '请把下面三段分别存好：第一段作为你的长期指令；第二段是你收到 msgbox webhook 时的例行步骤；第三段存成名为“msgbox”的技能（如果已有旧的“msgbox 调度”技能，用它替换）。',
    '',
    '===== 第一段：长期指令 =====',
    '',
    t.instructions,
    '',
    '===== 第二段：收到 webhook 时 =====',
    '',
    t.wake,
    '',
    '===== 第三段：msgbox 技能 =====',
    '',
    t.skill,
  ].join('\n');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = el('textarea', { style: 'position:fixed;left:-9999px;top:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

function flash(id, text, isError = false) {
  const node = $(id);
  node.className = isError ? 'form-error' : 'form-ok';
  node.textContent = text;
  node.hidden = false;
  clearTimeout(node._t);
  node._t = setTimeout(() => { node.textContent = ''; }, 4000);
}

async function copyPart(kind) {
  const t = setup?.texts;
  const text = kind === 'bundle' ? bundleText(t) : t?.[kind];
  if (!text) return flash('copyMsg', '找不到 docs/webhook 里的原文，仓库可能不完整', true);
  if (!(await copyText(text))) return flash('copyMsg', '复制失败：浏览器不让写剪贴板，请展开“看要复制的原文”手动复制', true);
  if (kind === 'bundle' || kind === 'skill') {
    try { localStorage.setItem('msgbox.webhookCopied', '1'); } catch { /* 忽略 */ }
  }
  flash('copyMsg', kind === 'bundle' ? '已复制三段，贴给接入方吧' : '已复制');
  renderConnect();
}

function testLine(r, now) {
  if (!r) return el('span', { class: 'why' }, '还没测过');
  const when = r.at ? '（' + ago(r.at, now) + '）' : '';
  if (r.ok) return el('span', {}, chip('收到了', 'green'), ` HTTP ${r.httpStatus} · ${r.ms < 1000 ? r.ms + ' 毫秒' : (r.ms / 1000).toFixed(1) + ' 秒'} ${when}`);
  const why = TEST_FAILURE[r.failure] || '失败';
  return el('span', {}, chip('没收到', 'red'), ' ' + why + (r.httpStatus ? `（HTTP ${r.httpStatus}）` : '') + ' ' + when);
}

function setStepDone(n, done) {
  const d = $('step' + n);
  d.classList.toggle('done', done);
  d.querySelector('.step-done').hidden = !done;
}

function renderConnect() {
  if (!setup) return;
  const s = setup;
  const now = last?.now ?? Date.now();
  const woke = (last?.events || []).find((e) => e.wake === 'woke' || e.wake === 'woke-retry' || e.wake === 'stale-woke');
  const saved = s.urlSet && s.keySet;
  const tested = Boolean(s.lastTest?.ok) || Boolean(woke);

  $('connectUnavailable').hidden = s.available !== false;
  $('connectState').replaceChildren(
    el('span', {}, '地址 ', s.urlSet ? chip(s.urlOrigin ? s.urlOrigin + '/…' : '已设置', s.urlHttps ? 'green' : 'amber', s.urlHttps ? '' : '不是 https 地址') : chip('未设置')),
    el('span', {}, '密钥 ', s.keySet ? chip('已设置', 'green') : chip('未设置')),
    el('span', {}, '最近测试 ', testLine(s.lastTest, now)),
    el('span', {}, '最近叫醒 ', woke ? `${ago(woke.at, now)}（#${woke.id}）` : '没有'),
  );
  $('countConnect').textContent = saved ? '✓' : '';

  setStepDone(1, saved);
  setStepDone(2, saved);
  setStepDone(3, copiedBefore());
  setStepDone(4, saved);
  setStepDone(5, tested);
  if (!connectOpened) {
    connectOpened = true;
    if (saved) { $('step1').open = false; $('step2').open = false; }
    if (saved && copiedBefore()) $('step3').open = false;
  }

  // 第 3 步：原文和放行命令
  const bundle = bundleText(s.texts);
  $('bundlePreview').textContent = bundle || '找不到 docs/webhook 里的原文，仓库可能不完整。';
  for (const id of ['copyBundle', 'copyInstr', 'copyWake', 'copySkill', 'dlSkill']) $(id).disabled = !bundle;
  $('cliLine').textContent = s.cli || '（hub 没有写 cli.txt，运行 msgbox status 看看）';

  // 第 4 步：已保存的状态和按钮
  $('whSaved').textContent = saved
    ? `已接好：地址 ${s.urlOrigin ? s.urlOrigin + '/…' : '已设置'}，密钥已设置。要换就重新填，只填要换的那一项。`
    : s.urlSet ? '地址已设置，还差密钥。' : s.keySet ? '密钥已设置，还差地址。' : '';
  $('whUrl').placeholder = s.urlSet ? '已设置，留空表示不改' : 'https://…';
  $('whKey').placeholder = s.keySet ? '已设置，留空表示不改' : '接入方给的密钥';
  $('whClear').hidden = !(s.urlSet || s.keySet);
  $('whClear').textContent = clearPending ? '确认断开？' : '断开';
  $('whClear').classList.toggle('danger', clearPending);
  $('whClearLegacy').hidden = !s.legacyPresent;
  $('whClearLegacy').title = s.legacyInUse ? '现在还在用旧变量名 GROK_WEBHOOK_*；先保存新的再清' : '旧变量 GROK_WEBHOOK_* 还在，已被新值覆盖';
  for (const id of ['whUrl', 'whKey', 'whSave', 'whClear', 'whClearLegacy']) $(id).disabled = !s.canSave;
  if (!s.canSave && s.available !== false) {
    $('whSaved').textContent = '这台电脑上 hub 不能代写环境变量，请按 docs/webhook/setup.md 手动设置。' + ($('whSaved').textContent ? ' ' + $('whSaved').textContent : '');
  }
  $('whTest').disabled = s.available === false;
  if (!$('whTestResult').dataset.busy) $('whTestResult').replaceChildren(s.lastTest ? testLine(s.lastTest, now) : '');
}

async function loadConnect() {
  try {
    setup = (await api('/api/webhook/setup'));
    renderConnect();
  } catch (err) {
    $('connectState').replaceChildren(el('span', { class: 'form-error' }, '读不到接入状态（' + err.message + '）'));
  }
}

function showWh(kind, text) {
  $('whError').hidden = kind !== 'error';
  $('whOk').hidden = kind !== 'ok';
  if (kind === 'error') $('whError').textContent = text;
  if (kind === 'ok') $('whOk').textContent = text;
}

async function saveWebhook(body, okText) {
  try {
    const r = await api('/api/webhook/config', { method: 'POST', body: JSON.stringify(body) });
    $('whUrl').value = '';
    $('whKey').value = '';
    $('whKey').type = 'password';
    $('whKeyShow').textContent = '显示';
    showWh('ok', okText(r));
    await loadConnect();
    refresh();
  } catch (err) {
    showWh('error', CONFIG_ERRORS[err.message] || '没存上：' + err.message);
  }
}

$('whForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('whUrl').value.trim();
  const key = $('whKey').value.trim();
  for (const id of ['whUrl', 'whKey']) $(id).removeAttribute('aria-invalid');
  if (!url && !key) { $('whUrl').setAttribute('aria-invalid', 'true'); $('whUrl').focus(); return showWh('error', '先填地址和密钥'); }
  if (url && !/^https:\/\/[^\s/]+/i.test(url)) { $('whUrl').setAttribute('aria-invalid', 'true'); $('whUrl').focus(); return showWh('error', '地址要以 https:// 开头'); }
  if (key && /\s/.test(key)) { $('whKey').setAttribute('aria-invalid', 'true'); $('whKey').focus(); return showWh('error', '密钥里不能有空格或换行'); }
  const body = {};
  if (url) body.url = url;
  if (key) body.key = key;
  saveWebhook(body, (r) => (r.configured ? '已保存，已经生效。去第 5 步发条测试吧' : r.urlSet ? '已保存地址，还差密钥' : '已保存密钥，还差地址'));
});
$('whKeyShow').addEventListener('click', () => {
  const show = $('whKey').type === 'password';
  $('whKey').type = show ? 'text' : 'password';
  $('whKeyShow').textContent = show ? '隐藏' : '显示';
  $('whKeyShow').setAttribute('aria-pressed', String(show));
});
$('whClear').addEventListener('click', () => {
  if (!clearPending) {
    clearPending = true;
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => { clearPending = false; renderConnect(); }, 4000);
    return renderConnect();
  }
  clearPending = false;
  clearTimeout(clearTimer);
  saveWebhook({ clear: true }, () => '已断开：地址和密钥都清掉了');
});
$('whClearLegacy').addEventListener('click', () => saveWebhook({ clearLegacy: true }, () => '旧变量已清掉'));
$('whTest').addEventListener('click', async () => {
  const out = $('whTestResult');
  out.dataset.busy = '1';
  $('whTest').disabled = true;
  out.replaceChildren(el('span', { class: 'why' }, '发送中…'));
  try {
    const r = await api('/api/webhook/test', { method: 'POST', body: '{}' });
    if (setup) setup.lastTest = r.result;
    out.replaceChildren(testLine(r.result, Date.now()));
  } catch (err) {
    out.replaceChildren(el('span', { class: 'form-error' }, err.message === 'rate-limited' ? '一分钟最多测 5 次，稍等再试' : '没发出去：' + err.message));
  } finally {
    delete out.dataset.busy;
    $('whTest').disabled = false;
    loadConnect();
  }
});
$('copyBundle').addEventListener('click', () => copyPart('bundle'));
$('copyInstr').addEventListener('click', () => copyPart('instructions'));
$('copyWake').addEventListener('click', () => copyPart('wake'));
$('copySkill').addEventListener('click', () => copyPart('skill'));
$('dlSkill').addEventListener('click', () => {
  const text = setup?.texts?.skill;
  if (!text) return;
  const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' })), download: 'msgbox-skill.md' });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  try { localStorage.setItem('msgbox.webhookCopied', '1'); } catch { /* 忽略 */ }
  renderConnect();
});
for (const b of document.querySelectorAll('[data-copy-el]')) {
  b.addEventListener('click', async () => {
    const ok = await copyText($(b.dataset.copyEl).textContent);
    const old = b.textContent;
    b.textContent = ok ? '已复制' : '复制失败';
    setTimeout(() => { b.textContent = old; }, 1500);
  });
}
$('nameWebhook').addEventListener('click', () => startIdentity({ target: 'webhook' }));
for (const id of ['whUrl', 'whKey']) $(id).addEventListener('input', () => { $(id).removeAttribute('aria-invalid'); if (!$('whOk').hidden) showWh(null); });

function render() {
  if (!last) return;
  renderParties(last);
  renderSessions(last);
  renderEvents(last);
  renderInbox(last);
  renderIdentities(last);
  if (tab === 'connect') renderConnect();
}

async function refresh() {
  if (!token) { $('needToken').hidden = false; $('hubState').replaceChildren(el('span', { class: 'dot off' }), '缺少令牌'); return; }
  try {
    last = await api('/api/overview?limit=300');
    $('error').hidden = true;
    $('hubState').replaceChildren(el('span', { class: 'dot on' }), `hub 运行中 · 端口 ${last.port}`);
    $('refreshed').textContent = `刷新于 ${clock(last.now)}`;
    render();
    loadTitles(last.hosts).then(render, () => {});
  } catch (err) {
    const msg = err.message === 'unauthorized'
      ? '令牌无效：hub 可能换了令牌，请用最新的链接重新打开。'
      : `连不上 hub（${err.message}）。hub 可能没在运行。`;
    $('error').textContent = msg;
    $('error').hidden = false;
    $('hubState').replaceChildren(el('span', { class: 'dot off' }), '未连接');
  }
}

$('refresh').addEventListener('click', () => { titlesAt = 0; refresh(); });
$('sessionFilter').addEventListener('change', (e) => { selected = e.target.value; page.events = 0; render(); });
$('hideBridge').addEventListener('change', () => { page.events = 0; render(); });
$('onlyWoke').addEventListener('change', () => { page.events = 0; render(); });
$('showFwd').addEventListener('change', () => { page.events = 0; render(); });
for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
function toggleLegend(open) {
  const pop = $('legendPop');
  const next = open ?? pop.hidden;
  pop.hidden = !next;
  $('legendBtn').setAttribute('aria-expanded', String(next));
  try { sessionStorage.setItem('msgbox.legend', next ? '1' : ''); } catch { /* 忽略 */ }
}
$('legendBtn').addEventListener('click', () => toggleLegend());
$('legendClose').addEventListener('click', () => toggleLegend(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('legendPop').hidden) toggleLegend(false); });
try { if (sessionStorage.getItem('msgbox.legend')) toggleLegend(true); } catch { /* 忽略 */ }

showTab(tab);
renderLegend();
refresh();
setInterval(() => { if ($('auto').checked && !document.hidden) refresh(); }, 5000);
