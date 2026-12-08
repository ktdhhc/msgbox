// hosts.js — msgbox 0.4.0：宿主表、地址、用户自定义身份、转发说明 v2（取代 roles.js）。
//
// 0.4.0 起 hub 不再分调度员 / 产品经理 / 施工方。每一方只是一个地址：
//   zcode:sess_…   ZCode 的会话
//   claude:local_… Claude Code 的会话
//   webhook        webhook 接入方：不能装插件或插件不兼容的宿主走这条兜底的通用接入（没有会话，只能经 webhook 叫醒）
//   user           用户收件箱（没有来处的回报送这里，再由用户最近用的会话转告）
// 宿主之间只差插件和接入方式，不默认区分模型或角色。用户可以给任一宿主或会话起名字、加别名
// （identities），例如把“前端”指到某个 ZCode 会话。

export const WEBHOOK = 'webhook';
export const USER = 'user';

/** 默认宿主表。legacyRole 只为读 0.3.x 的旧记录（任务表 fromRole 列），不参与解析称呼。 */
export const DEFAULT_HOSTS = Object.freeze([
  Object.freeze({
    host: 'zcode',
    name: 'ZCode',
    aliases: Object.freeze(['zcode']),
    via: 'bridge',
    legacyRole: 'builder',
  }),
  Object.freeze({
    host: 'claude',
    name: 'Claude Code',
    aliases: Object.freeze(['claude', 'claude code']),
    via: 'bridge',
    legacyRole: 'pm',
  }),
  Object.freeze({
    host: 'dsh',
    name: 'DeepSeek Harness',
    aliases: Object.freeze(['dsh', 'deepseek harness']),
    via: 'bridge',
  }),
  Object.freeze({
    host: 'antigravity',
    name: 'Antigravity',
    aliases: Object.freeze(['antigravity', 'agy']),
    via: 'bridge',
  }),
  Object.freeze({
    host: 'codex',
    name: 'Codex',
    aliases: Object.freeze(['codex']),
    via: 'bridge',
  }),
  Object.freeze({
    host: WEBHOOK,
    name: 'Webhook 接入',
    aliases: Object.freeze(['webhook', 'web hook']),
    via: 'webhook',
    legacyRole: 'dispatcher',
  }),
]);

/** 旧版插件握手不报动作时，按宿主给的默认动作（0.3.x 插件实际支持的）。 */
export const DEFAULT_ACTIONS = Object.freeze({
  zcode: Object.freeze(['projects', 'models', 'list', 'read', 'create', 'send', 'mode', 'rename', 'wait']),
  claude: Object.freeze(['projects', 'models', 'list', 'read', 'send', 'rename']),
  webhook: Object.freeze([]),
});
export const DEFAULT_EVENTS = Object.freeze({
  zcode: Object.freeze(['events.idle', 'events.attention']),
  claude: Object.freeze(['events.idle', 'events.attention']),
  webhook: Object.freeze(['wake']),
});

const USER_NAMES = ['用户', 'user', '你'];
const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '');

export function hostOf(address) {
  if (typeof address !== 'string') return null;
  const i = address.indexOf(':');
  return i > 0 ? address.slice(0, i) : address === WEBHOOK ? WEBHOOK : null;
}

export function hostEntry(host, hosts = DEFAULT_HOSTS) {
  return hosts.find((h) => h.host === host) ?? null;
}

const SESSION_RE = /^[A-Za-z0-9._-]{1,64}:[A-Za-z0-9._:-]{1,120}$/;
export function isSessionAddress(v) {
  return typeof v === 'string' && SESSION_RE.test(v) && v.length <= 128;
}

/** 地址合法：会话、webhook、user。 */
export function isAddress(v) {
  return v === WEBHOOK || v === USER || isSessionAddress(v);
}

/** 旧角色 id（dispatcher / pm / builder）→ 地址或宿主。dispatcher 就是 webhook 接入方。 */
export function legacyRoleAddress(role) {
  if (role === 'dispatcher') return WEBHOOK;
  const h = DEFAULT_HOSTS.find((x) => x.legacyRole === role);
  return h ? h.host : null;
}

/**
 * 把一段称呼解析成地址：
 *   - 已是地址（会话 / webhook / user）原样；
 *   - 用户身份（identities 的名字或别名）→ 它指向的地址（可再指向别的身份，最多 4 层）；
 *   - “用户 / user” → user；
 *   - 宿主名或别名（含旧角色名）：webhook → webhook；其他宿主返回 { host }（只说是哪个宿主，没有具体会话）。
 * 认不出返回 null。返回 { address } 或 { host }。
 */
export function resolveName(text, { identities = [], hosts = DEFAULT_HOSTS } = {}, depth = 0) {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw) return null;
  if (isSessionAddress(raw)) return { address: raw };
  const t = norm(raw);
  if (depth < 4) {
    const id = identities.find((x) => norm(x.name) === t || (x.aliases ?? []).some((a) => norm(a) === t));
    if (id && id.target) {
      const r = resolveName(id.target, { identities, hosts }, depth + 1);
      if (r) return { ...r, identity: id.name };
    }
  }
  if (t === WEBHOOK) return { address: WEBHOOK };
  if (USER_NAMES.some((n) => norm(n) === t)) return { address: USER };
  const h = hosts.find((x) => [x.host, x.name, ...x.aliases].some((n) => norm(n) === t));
  if (h) return h.host === WEBHOOK ? { address: WEBHOOK } : { host: h.host };
  return null;
}

/** 一个地址的显示名：用户身份的名字优先，其次宿主名。 */
export function displayName(address, { identities = [], hosts = DEFAULT_HOSTS } = {}) {
  if (address === USER) return '用户';
  const id = identities.find((x) => x.target === address);
  if (id) return id.name;
  const h = hostEntry(hostOf(address), hosts);
  if (!h) return address ?? '';
  return address === WEBHOOK ? h.name : `${h.name} 会话`;
}

// ---- 转发说明 v2 --------------------------------------------------------------

const NL = String.fromCharCode(10);
const REMINDER_OPEN = '<msgbox_reminder>';
const REMINDER_CLOSE = '</msgbox_reminder>';
// 旧格式（2026-11-20 之前的转发记录）：正文后接空行、"---"、"[msgbox] 这条消息由…经 msgbox 转发…"
const OLD_MARK = `${NL}${NL}---${NL}[msgbox] `;
const FROM_RE = /msgbox recv\b.*?--from (\S+)/;
const OLD_RE = /\[msgbox\] (?:这条消息由|这是)(.+?)(?:（[^）]*）)?经 msgbox /;

// recv --kind：hub 代送的回报、提问、订阅提醒、给用户的转告。
export const FOOTER_KINDS = Object.freeze({
  notify: 'report', ask: 'question', done: 'done', attention: 'attention', 'user-notice': 'user-notice',
});

/**
 * 附在转发正文末尾的说明：包在 <msgbox_reminder> 里的几行伪命令，含义写在各插件技能的共用纪律里。
 *
 *   msgbox recv [--kind K] --from <发送方地址>[（名字）] --as <收件方地址>[（名字）] [--hop N]
 *   msgbox reply …            要回话时怎么回（统一回给发送方；知会类注明不用回）
 *   [已第 N 跳，请收口…]      跳数到提醒线时才有
 *   msgbox := node "<CLI 路径>"   本机 CLI 的写法（hub 知道自己在哪），不用在技能里写死
 */
export function footerV2({
  from, to, kind = null, hop = null, wrapUp = false, noticeId = null, cli = null, identities = [],
}) {
  const label = (a) => {
    const id = identities.find((x) => x.target === a);
    return id ? `${a}（${id.name}）` : a;
  };
  const k = kind && FOOTER_KINDS[kind] ? ` --kind ${FOOTER_KINDS[kind]}` : '';
  const hopPart = Number.isInteger(hop) && hop >= 2 ? ` --hop ${hop}` : '';
  const idPart = noticeId != null ? ` --id ${noticeId}` : '';
  const recv = `msgbox recv${k} --from ${label(from)} --as ${label(to)}${hopPart}${idPart}`;
  let reply;
  if (kind === 'user-notice') reply = `msgbox reply ack ${noticeId ?? '<id>'}   # 原话转告用户后确认；不要替用户回发送方`;
  else if (kind === 'done' || kind === 'attention' || kind === 'notify') {
    reply = `msgbox reply send ${from}   # 知会，不用回；只有还有下一步时才发`;
  } else if (from === WEBHOOK) reply = 'msgbox reply notify|ask   # 要求回报时才回';
  else if (from === USER) reply = 'msgbox reply notify|ask --to 用户   # 要求回报时才回';
  else reply = `msgbox reply send ${from}   # 对方提问或要求回报时才回`;
  const lines = [REMINDER_OPEN, recv, reply];
  if (wrapUp && Number.isInteger(hop)) lines.push(`已第 ${hop} 跳，请收口：把进展报给用户，不再继续来回。`);
  if (cli) lines.push(`msgbox := ${cli}`);
  lines.push(REMINDER_CLOSE);
  return ['', ...lines].join(NL);
}

/** 已附过说明的正文不再重复附（重试、转发链）。 */
export function hasFooter(prompt) {
  return typeof prompt === 'string' && (prompt.includes(REMINDER_OPEN) || prompt.includes(OLD_MARK.slice(1)));
}

export function withFooter(prompt, opts) {
  if (typeof prompt !== 'string' || hasFooter(prompt)) return prompt;
  return `${prompt}${NL}${footerV2(opts)}`;
}

/**
 * 拆出正文与说明：返回 { body, from }。from 是发送方地址；三种格式都认：
 *   v2  --from claude:local_x（名字） / --from webhook / --from user
 *   v1  --from 产品经理（0.3.x 旧角色名，推回宿主名；调度员 → webhook）
 *   旧  [msgbox] 这条消息由调度员…
 * 没有说明 from 为 null。
 */
/** 只用来读 0.3.x 旧消息里的角色名，不参与解析称呼。 */
const LEGACY_ROLE_NAMES = Object.freeze({ 调度员: WEBHOOK, 产品经理: 'claude', 施工方: 'zcode' });

export function splitFooter(prompt) {
  if (typeof prompt !== 'string') return { body: '', from: null };
  const toAddr = (name) => {
    const n = String(name ?? '').replace(/（.*$/, '');
    if (isAddress(n)) return n;
    if (LEGACY_ROLE_NAMES[n]) return LEGACY_ROLE_NAMES[n];
    const r = resolveName(n);
    return r?.address ?? r?.host ?? null;
  };
  const ni = prompt.lastIndexOf(`${NL}${NL}${REMINDER_OPEN}`);
  if (ni >= 0) {
    const m = FROM_RE.exec(prompt.slice(ni));
    return { body: prompt.slice(0, ni), from: m ? toAddr(m[1]) : null };
  }
  const i = prompt.indexOf(OLD_MARK);
  if (i < 0) return { body: prompt, from: null };
  const m = OLD_RE.exec(prompt.slice(i));
  return { body: prompt.slice(0, i), from: m ? toAddr(m[1]) : null };
}
