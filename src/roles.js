// roles.js — msgbox 各方身份：角色表、别名、转发时附带的身份说明。
//
// 为什么要有：各方对 hub 上的其他链接方没有固定认知，全靠对话记忆；ZCode 这种
// 经常新开会话的尤其容易认错（例如把“完成后通知 Grok”理解成通知宿主里同名的
// agent）。hub 是唯一事实来源：角色表决定各方怎么称呼、怎么联系；hub 转发的每条
// send/create 正文末尾附一段身份说明，新会话第一条消息就带着上下文。
//
// 新宿主接入：在 /bridge/hello 里带 role（必须是表内角色），或按 host 默认映射。

/** 默认角色表。name 是正式称呼；aliases 只用于容错识别，说明里一律用 name。 */
export const DEFAULT_ROLES = Object.freeze([
  Object.freeze({
    role: 'dispatcher',
    name: '调度员',
    aliases: Object.freeze(['调度bot', '调度 bot', 'Grok bot', 'Grok', 'grok', '调度']),
    hosts: Object.freeze(['grok']),
    duty: '在聊天里对接用户，给其他各方派活、收回报',
    reach: 'notify（汇报）/ ask（要对方决定）默认送到调度员；会话最近的消息是别的一方直接发来的则送回对方',
  }),
  Object.freeze({
    role: 'pm',
    name: '产品经理',
    aliases: Object.freeze(['PM', 'Claude Code', 'Claude', 'claude']),
    hosts: Object.freeze(['claude']),
    duty: '定需求、写交接单、验收',
    reach: 'msgbox send claude:<会话> 派活（施工方也可直接发）',
  }),
  Object.freeze({
    role: 'builder',
    name: '施工方',
    aliases: Object.freeze(['ZCode', 'zcode', '施工']),
    hosts: Object.freeze(['zcode']),
    duty: '按交接单写代码、跑测试、回报结果',
    reach: 'msgbox send zcode:<会话> 派活（产品经理也可直接发）',
  }),
]);

export const ROLE_IDS = Object.freeze(DEFAULT_ROLES.map((r) => r.role));

/** 某宿主默认的角色（表里没有返回 null）。 */
export function roleForHost(host, roles = DEFAULT_ROLES) {
  return roles.find((r) => r.hosts.includes(host)) ?? null;
}

export function roleById(id, roles = DEFAULT_ROLES) {
  return roles.find((r) => r.role === id) ?? null;
}

/** 按正式名、别名或角色 id 找角色（不分大小写、忽略空白）；找不到返回 null。 */
export function resolveRole(text, roles = DEFAULT_ROLES) {
  if (typeof text !== 'string') return null;
  const norm = (s) => s.toLowerCase().replace(/\s+/g, '');
  const t = norm(text);
  if (!t) return null;
  return roles.find((r) => [r.role, r.name, ...r.aliases].some((n) => norm(n) === t)) ?? null;
}

/**
 * 附在转发正文末尾的身份说明：两行伪命令，包在 <msgbox_reminder> 里，含义写在两边插件的 skill 里。
 *
 *   msgbox recv [--kind report|question] --from <发送方> [--session <发送方会话> --direct] --as <收件方>
 *   msgbox reply <notify|ask --to <回报送到哪>> | <send <发送方会话>>
 *
 * 调度员发的（或没带发送方会话）：回报 notify/ask 送调度员。产品经理/施工方直接发来的：
 * notify/ask 由 hub 送回发送方会话。hub 代送的回报/提问（--kind）：要回话就 send 回去。
 * fromRole 为发送方角色 id；未知发送方按调度员。只陈述事实，不判断对方要不要回报。
 */
export function identityFooter({ host, fromRole, fromSession = null, peerKind = null }, roles = DEFAULT_ROLES) {
  const dispatcher = roleById('dispatcher', roles);
  const from = roleById(fromRole, roles) ?? dispatcher;
  const to = roleForHost(host, roles);
  const fromName = from?.name ?? '调度员';
  const peer = Boolean(fromSession && from && from.role !== 'dispatcher');
  // hub 代送的：回报、提问，或订阅的「做完 / 等处理」提醒。
  const KIND = { notify: 'report', ask: 'question', done: 'done', attention: 'attention' };
  const kind = peer && KIND[peerKind] ? ` --kind ${KIND[peerKind]}` : '';
  const recv = `msgbox recv${kind} --from ${fromName}${peer ? ` --session ${fromSession} --direct` : ''}${to ? ` --as ${to.name}` : ''}`;
  const reply = !peer
    ? `msgbox reply notify|ask --to ${dispatcher?.name ?? '调度员'}` // 没带发送方会话：回报总是送调度员
    : peerKind
      ? `msgbox reply send ${fromSession}`
      : `msgbox reply notify|ask --to ${fromSession}`;
  return ['', REMINDER_OPEN, recv, reply, REMINDER_CLOSE].join(NL);
}

const NL = String.fromCharCode(10);
const REMINDER_OPEN = '<msgbox_reminder>';
const REMINDER_CLOSE = '</msgbox_reminder>';
// 旧格式（2026-11-20 之前的转发记录）：正文后接空行、"---"、"[msgbox] 这条消息由…经 msgbox 转发…"
const OLD_MARK = `${NL}${NL}---${NL}[msgbox] `;
const NEW_RE = /msgbox recv\b.*?--from (\S+)/;
const OLD_RE = /\[msgbox\] (?:这条消息由|这是)(.+?)(?:（[^）]*）)?经 msgbox /;

/**
 * 拆出正文与身份说明：返回 { body, fromRole }。fromRole 从说明里的发送方名推回角色 id，
 * 供旧记录（任务表还没有 fromRole 列时）补发送方；没有说明返回 null。新旧两种格式都认。
 */
export function splitIdentityFooter(prompt, roles = DEFAULT_ROLES) {
  if (typeof prompt !== 'string') return { body: '', fromRole: null };
  const ni = prompt.lastIndexOf(`${NL}${NL}${REMINDER_OPEN}`);
  if (ni >= 0) {
    const m = NEW_RE.exec(prompt.slice(ni));
    return { body: prompt.slice(0, ni), fromRole: m ? resolveRole(m[1], roles)?.role ?? null : null };
  }
  const i = prompt.indexOf(OLD_MARK);
  if (i < 0) return { body: prompt, fromRole: null };
  const m = OLD_RE.exec(prompt.slice(i));
  return { body: prompt.slice(0, i), fromRole: m ? resolveRole(m[1], roles)?.role ?? null : null };
}

/** 已附过说明的正文不再重复附（重试、转发链）。 */
export function hasIdentityFooter(prompt) {
  return typeof prompt === 'string' && (prompt.includes(REMINDER_OPEN) || prompt.includes(OLD_MARK.slice(1)));
}

export function withIdentityFooter(prompt, opts, roles = DEFAULT_ROLES) {
  if (typeof prompt !== 'string' || hasIdentityFooter(prompt)) return prompt;
  return `${prompt}${NL}${identityFooter(opts, roles)}`;
}
