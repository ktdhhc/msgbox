// roles.js — msgbox 各方身份：角色表、别名、转发时附带的身份说明。
//
// 为什么要有：各方对 hub 上的其他链接方没有固定认知，全靠对话记忆；ZCode 这种
// 经常新开会话的尤其容易认错（例如把“完成后通知 Grok”理解成通知宿主里同名的
// agent）。hub 是唯一事实来源：角色表决定各方怎么称呼、怎么联系；hub 转发的每条
// send/create 正文末尾附一段身份说明，新会话第一条消息就带着上下文。
//
// 新宿主接入：在 /bridge/hello 里带 role（必须是表内角色），或按 host 默认映射。

import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 默认角色表。name 是正式称呼；aliases 只用于容错识别，说明里一律用 name。 */
export const DEFAULT_ROLES = Object.freeze([
  Object.freeze({
    role: 'dispatcher',
    name: '调度员',
    aliases: Object.freeze(['调度bot', '调度 bot', 'Grok bot', 'Grok', 'grok', '调度']),
    hosts: Object.freeze(['grok']),
    duty: '在聊天里对接用户，给其他各方派活、收回报',
    reach: 'notify（汇报）/ ask（要对方决定）都会送到调度员',
  }),
  Object.freeze({
    role: 'pm',
    name: '产品经理',
    aliases: Object.freeze(['PM', 'Claude Code', 'Claude', 'claude']),
    hosts: Object.freeze(['claude']),
    duty: '定需求、写交接单、验收',
    reach: '调度员用 msgbox send claude:<会话> 派活',
  }),
  Object.freeze({
    role: 'builder',
    name: '施工方',
    aliases: Object.freeze(['ZCode', 'zcode', '施工']),
    hosts: Object.freeze(['zcode']),
    duty: '按交接单写代码、跑测试、回报结果',
    reach: '调度员用 msgbox send zcode:<会话> 派活',
  }),
]);

export const ROLE_IDS = Object.freeze(DEFAULT_ROLES.map((r) => r.role));

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'msgbox.mjs');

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

/** 收件宿主里怎么回报：ZCode 用命令完整路径，Claude 用插件工具。 */
function callbackLines(host, dispatcherName) {
  if (host === 'claude') {
    return [
      `汇报用 msgbox_notify 工具，要对方决定用 msgbox_ask 工具，都会送到${dispatcherName}。`,
    ];
  }
  return [
    `汇报：node ${BIN} notify "<一句话结果>"`,
    `要对方决定：node ${BIN} ask "<问题>"`,
    `两者都会送到${dispatcherName}。查各方称呼：node ${BIN} whoami`,
  ];
}

/**
 * 附在转发正文末尾的身份说明。fromRole 为发送方角色 id；未知发送方按调度员。
 * 只陈述事实与回报方式，不判断对方要不要回报（那由正文决定）。
 */
export function identityFooter({ host, fromRole }, roles = DEFAULT_ROLES) {
  const dispatcher = roleById('dispatcher', roles);
  const from = roleById(fromRole, roles) ?? dispatcher;
  const to = roleForHost(host, roles);
  const dName = dispatcher?.name ?? '调度员';
  const aliasNote = dispatcher?.aliases?.length ? `（别名：${dispatcher.aliases.slice(0, 3).join('、')}）` : '';
  const lines = [
    '',
    '---',
    `[msgbox] 这条消息由${from?.name ?? dName}经 msgbox 转发${to ? `，你在 msgbox 里的身份是${to.name}` : ''}。`,
    `正文要求“完成后通知/回报${dName}${aliasNote}”时：`,
    ...callbackLines(host, dName),
  ];
  return lines.join('\n');
}

/**
 * 拆出正文与身份说明：返回 { body, fromRole }。fromRole 从说明里的发送方名推回角色 id，
 * 供旧记录（任务表还没有 fromRole 列时）补发送方；没有说明返回 null。
 */
export function splitIdentityFooter(prompt, roles = DEFAULT_ROLES) {
  if (typeof prompt !== 'string') return { body: '', fromRole: null };
  const i = prompt.indexOf('\n\n---\n[msgbox] 这条消息由');
  if (i < 0) return { body: prompt, fromRole: null };
  const m = /\[msgbox\] 这条消息由(.+?)经 msgbox 转发/.exec(prompt.slice(i));
  return { body: prompt.slice(0, i), fromRole: m ? resolveRole(m[1], roles)?.role ?? null : null };
}

/** 已附过说明的正文不再重复附（重试、转发链）。 */
export function hasIdentityFooter(prompt) {
  return typeof prompt === 'string' && prompt.includes('\n[msgbox] 这条消息由');
}

export function withIdentityFooter(prompt, opts, roles = DEFAULT_ROLES) {
  if (typeof prompt !== 'string' || hasIdentityFooter(prompt)) return prompt;
  return `${prompt}\n${identityFooter(opts, roles)}`;
}
