// tools.js — 给 dsh 会话里的模型用的 msgbox 工具，以及注入系统提示词的共用纪律。
//
// 照 Claude 桥的 msgbox_* 工具写：发送方一律取调用工具的会话自己的 id（子代理取它所属的主会话），
// 不让模型自己填，冒充不了别的会话。工具结果是一段给模型看的文字，hub 出错也只回文字、不抛异常。

import fs from 'node:fs';
import { hubRequest, readHubConfig, defaultConfigPath } from './hub.js';

const HOST = 'dsh';
const SESSION_RE = /^[A-Za-z0-9._-]{1,64}:[A-Za-z0-9._:-]{1,120}$/;
const BEGIN = '<!-- msgbox-discipline:begin -->';
const END = '<!-- msgbox-discipline:end -->';
const KIND_NAMES = { done: '做完', attention: '等审批/提问' };

/** discipline.md 里注入给模型的部分：纪律正文 + dsh 的“怎么调用”，去掉标记和给维护者的开头。 */
export function promptText(markdown) {
  const text = String(markdown).replace(/\r\n/g, '\n');
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  if (a < 0 || b < a) return '';
  const body = text.slice(a + BEGIN.length, b).trim();
  const howTo = text.slice(b + END.length).trim();
  return `# msgbox（本机多宿主消息 hub）\n\n${body}\n\n${howTo}`.trim();
}

export function loadPromptText() {
  try {
    return promptText(fs.readFileSync(new URL('./discipline.md', import.meta.url), 'utf8'));
  } catch {
    return '';
  }
}

const clean = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim() : '');

function watchKinds(v) {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => clean(String(x))).filter(Boolean);
  if (list.length === 0 || list.some((k) => k !== 'done' && k !== 'attention')) return null;
  return [...new Set(list)];
}

/**
 * 工具实现（不依赖 dsh，测试直接调）。
 * @param {object} o
 * @param {(agent) => string|undefined} o.sessionOf 由工具调用的 agent 得到“dsh:<主会话 id>”
 */
export function createTools({ configPath = defaultConfigPath(), sessionOf, timeoutMs = 20_000 } = {}) {
  const hub = async (method, route, body, ms = timeoutMs) => hubRequest(readHubConfig(configPath), method, route, body, ms);
  const unreachable = (e) => {
    const code = e?.code ?? 'internal';
    if (code.startsWith('hub-config') || code === 'hub-unreachable' || code === 'request-timeout') {
      return `连不上本机 msgbox hub（${code}）。hub 可能没开；告诉用户，不要换办法重发。`;
    }
    return null;
  };

  function deliveredTo(r) {
    if (r?.held) return `${r.to}，但被 hub 的防死循环扣下了，由用户决定放行还是丢弃`;
    if (r?.to === 'user') return `用户（收件箱第 ${r.noticeId ?? '?'} 条；hub 会经用户最近亲手输入过的会话转告）`;
    return `${r?.to ?? '?'}`;
  }

  async function notifyOrAsk(kind, me, text, to) {
    if (!text) return '内容是空的。';
    try {
      const r = await hub('POST', kind === 'ask' ? '/api/ask' : '/api/notify', { message: text.slice(0, 60_000), session: me, ...(to ? { to } : {}) });
      return kind === 'ask'
        ? `已发给 ${deliveredTo(r)}。回答（如果有）之后会作为一条新消息进这个会话。`
        : `已发给 ${deliveredTo(r)}。`;
    } catch (e) {
      if (e?.code === 'invalid-input') return 'hub 不收：to 认不出，或者写成了自己。用 msgbox_hosts 看有哪些地址和名字。';
      return unreachable(e) ?? `hub 拒绝了（${e?.code ?? 'internal'}）。`;
    }
  }

  async function send(me, args) {
    const target = clean(args.session);
    const text = clean(args.message);
    if (!SESSION_RE.test(target)) return 'session 要写成 <宿主>:<id>（如 zcode:sess_…、claude:local_…、dsh:…），先用 msgbox_list 找。';
    if (!text) return 'message 是空的。';
    if (target === me) return '这就是你自己这个会话。';
    let notifyOn = null;
    if (args.notify_on !== undefined && args.notify_on !== null && args.notify_on !== '') {
      notifyOn = watchKinds(args.notify_on);
      if (!notifyOn) return 'notify_on 只能是 done、attention 或 done,attention。';
    }
    const delivery = clean(args.delivery) || null;
    if (delivery && delivery !== 'queue' && delivery !== 'steer') return 'delivery 只能是 queue 或 steer。';
    const host = target.slice(0, target.indexOf(':'));
    try {
      const r = await hub('POST', '/api/call', {
        host, action: 'send', input: { session: target, prompt: text.slice(0, 60_000), ...(delivery ? { delivery } : {}) },
        ...(me ? { fromSession: me } : {}), waitMs: 15_000, ...(notifyOn ? { notifyOn } : {}),
      });
      const res = r?.result ?? {};
      if (r?.status === 'held') {
        return `被 hub 的防死循环扣下了（${r.heldReason ?? '?'}，第 ${r.hop ?? '?'} 跳），没有送出。用户会收到通知并决定放行或丢弃（任务 ${r.taskId}）。不要重发，把进展报给用户收口。`;
      }
      if (r?.status === 'pending') return `已排队给 ${target}（任务 ${r.taskId}），对方还没确认收到。会自动送达，不要重发。`;
      const accepted = ['accepted', 'start_now', 'queued'].includes(res.status) || res.admission === 'accepted';
      if (r?.status === 'done' && accepted) {
        const sub = notifyOn ? ` 已给这个会话挂上一次性提醒：对方${notifyOn.map((k) => KIND_NAMES[k]).join(' / ')}时通知你。` : '';
        const hop = r?.hop ? `（第 ${r.hop} 跳）` : '';
        const how = res.status !== 'queued' ? '' : res.delivery === 'steer' ? '，插进了它正在跑的这一轮' : '，对方正忙，排在它后面';
        return `已送到 ${target}${hop}${how}。对方的回报会作为新消息回到这个会话。${sub}`;
      }
      return `没送到 ${target}：${res.reason ?? r?.errorCode ?? r?.status ?? 'unknown'}。`;
    } catch (e) {
      if (e?.code === 'unsupported-by-host') {
        return delivery === 'steer'
          ? `${host} 不支持引导（steer），只能排队：去掉 delivery 再发。`
          : `${host} 不支持 send（见 msgbox_hosts）。`;
      }
      return unreachable(e) ?? `没送到 ${target}：${e?.code ?? 'internal'}。`;
    }
  }

  async function list(args) {
    const host = clean(args.host);
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(host)) return 'host 填宿主名，如 zcode、claude、dsh（见 msgbox_hosts）。';
    const query = clean(args.query);
    try {
      const r = await hub('POST', '/api/call', { host, action: 'list', input: { limit: 20, ...(query ? { query } : {}) }, waitMs: 15_000 });
      if (r?.status !== 'done') return `列不出 ${host} 的会话：${r?.errorCode ?? r?.status ?? 'unknown'}。`;
      const res = r.result;
      const rows = Array.isArray(res) ? res : res?.sessions ?? res?.items ?? [];
      if (rows.length === 0) return `${host} 没有${query ? `标题含“${query}”的` : ''}会话。`;
      return rows.slice(0, 50).map((s) => {
        const raw = typeof s.session === 'object' && s.session ? s.session.sessionId : s.session;
        const sid = String(raw ?? s.sessionId ?? s.id ?? '?');
        const ref = sid.startsWith(`${host}:`) ? sid : `${host}:${sid}`;
        const title = s.title ?? s.name ?? s.projections?.title ?? '';
        const status = s.status ?? (s.running === true ? 'running' : s.running === false ? 'idle' : '');
        return `${ref}  ${status}  ${String(title).slice(0, 80)}`.trimEnd();
      }).join('\n');
    } catch (e) {
      if (e?.code === 'unsupported-by-host') return `${host} 不支持 list。`;
      return unreachable(e) ?? `列不出 ${host} 的会话：${e?.code ?? 'internal'}。`;
    }
  }

  async function watch(me, args) {
    const session = clean(args.session);
    if (!SESSION_RE.test(session)) return 'session 要写成 <宿主>:<id>，先用 msgbox_list 找。';
    const action = clean(args.action) || 'watch';
    const name = (s) => (s === 'user' ? '用户' : s === me ? '你这个会话' : s);
    try {
      if (action === 'list') {
        const r = await hub('GET', `/api/watches?session=${encodeURIComponent(session)}`);
        const rows = r?.watches ?? [];
        if (rows.length === 0) return `没有谁订阅 ${session}。`;
        return rows.map((w) => `${name(w.subscriber)}：${(w.on ?? []).map((k) => KIND_NAMES[k] ?? k).join(' + ')}${w.once ? '（一次）' : ''}`).join('\n');
      }
      if (action !== 'watch' && action !== 'unwatch') return 'action 只能是 watch、unwatch 或 list。';
      const forRaw = clean(args.for);
      const all = action === 'unwatch' && forRaw.toLowerCase() === 'all';
      let subscriber = null;
      if (!all) {
        subscriber = !forRaw || ['me', '我', 'self'].includes(forRaw.toLowerCase()) ? me : forRaw.slice(0, 128);
        if (!subscriber) return '认不出你这个会话的 id；请明确写 for。';
      }
      if (action === 'watch') {
        const on = args.on === undefined || args.on === null || args.on === '' ? ['done'] : watchKinds(args.on);
        if (!on) return 'on 只能是 done、attention 或 done,attention。';
        const r = await hub('POST', '/api/watch', { session, subscriber, on, once: args.once === true });
        return `${name(r?.subscriber ?? subscriber)} 会在 ${session} ${on.map((k) => KIND_NAMES[k]).join('或')}时收到提醒${r?.once ? '（一次）' : ''}。现在的订阅者：${(r?.subscribers ?? []).map(name).join('、')}。`;
      }
      const r = await hub('POST', '/api/unwatch', all ? { session, all: true } : { session, subscriber });
      const left = r?.subscribers ?? [];
      return `取消了 ${session} 上 ${r?.removed ?? 0} 个订阅。${left.length ? `还在订阅的：${left.map(name).join('、')}。` : '现在没人订阅了。'}`;
    } catch (e) {
      if (e?.code === 'invalid-input') return 'hub 不收：for 认不出，或者让会话订阅自己。';
      return unreachable(e) ?? `hub 拒绝了（${e?.code ?? 'internal'}）。`;
    }
  }

  async function ack(me, args) {
    const id = Number(clean(String(args.id ?? '')));
    if (!Number.isInteger(id) || id < 1) return 'id 填消息里 msgbox ack 后面的数字。';
    try {
      const r = await hub('POST', '/api/ack', { id, ...(me ? { by: me } : {}) });
      return `已记下第 ${id} 条已转告给用户（${r?.notice?.status ?? 'done'}）。`;
    } catch (e) {
      if (e?.code === 'notice-not-found') return `hub 里没有第 ${id} 条给用户的消息。`;
      return unreachable(e) ?? `hub 拒绝了（${e?.code ?? 'internal'}）。`;
    }
  }

  async function hosts(me) {
    try {
      const r = await hub('GET', `/api/whoami${me ? `?session=${encodeURIComponent(me)}` : '?host=dsh'}`);
      const you = r?.you ?? {};
      const addr = you.address ?? me ?? 'dsh';
      const lines = [`你：${addr}${you.name && you.name !== addr ? `（${you.name}）` : ''}${you.identities?.length ? `，身份 ${you.identities.join('、')}` : ''}`];
      for (const h of r?.hosts ?? []) {
        const acts = h.via === 'webhook' ? '只能叫醒' : (h.actions ?? []).join(' ') || '（无）';
        const ids = h.identities?.length ? `；身份 ${h.identities.join('、')}` : '';
        lines.push(`${h.host}（${h.name}）${h.online ? '在线' : '离线'}：${acts}${ids}`);
      }
      const named = (r?.identities ?? []).filter((i) => i.target).map((i) => `${i.name} → ${i.target}`);
      if (named.length) lines.push(`用户起的名字：${named.join('，')}`);
      if (r?.user?.lastInput) lines.push(`用户最近在 ${r.user.lastInput} 亲手输入过。`);
      return lines.join('\n');
    } catch (e) {
      return unreachable(e) ?? `hub 拒绝了（${e?.code ?? 'internal'}）。`;
    }
  }

  const str = (description) => ({ type: 'string', description });
  const defs = [
    {
      name: 'msgbox_notify',
      description: '经本机 msgbox hub 发一条简短回报。不写 to 就回给最近经 msgbox 给你发消息的一方（另一个会话或别的接入方）；没有来处（用户直接在这里交代的）就进用户收件箱，再由用户最近用的会话转告。只在对方或任务要求回报时用；“知会”类提醒不用回。200 字以内，细节留在本会话。',
      parameters: { type: 'object', properties: { message: str('简短回报，200 字以内。'), to: str('可选：会话地址、"用户"，或用户起的名字。') }, required: ['message'] },
      run: (me, a) => notifyOrAsk('notify', me, clean(a.message), clean(a.to)),
    },
    {
      name: 'msgbox_ask',
      description: '需要对方做决定、而用户不在看这个会话时，经 msgbox hub 提问。收件方同 msgbox_notify。立刻返回；回答之后作为新消息进这个会话。',
      parameters: { type: 'object', properties: { question: str('问题，写清楚要对方决定什么。'), to: str('可选：会话地址、"用户"，或用户起的名字。') }, required: ['question'] },
      run: (me, a) => notifyOrAsk('ask', me, clean(a.question), clean(a.to)),
    },
    {
      name: 'msgbox_send',
      description: '经本机 msgbox hub 直接给另一个会话发消息：ZCode（zcode:…）、Claude Code（claude:…）或另一个 dsh 会话（dsh:…）。用户要你给某个会话发东西时用（地址先用 msgbox_list 找）。对方的回报会作为新消息回到这里。hub 会数来回跳数，太长会扣下，那时停下来报给用户。要发给用户或没有会话的接入方，用 msgbox_notify 加 to。',
      parameters: {
        type: 'object',
        properties: {
          session: str('目标会话地址，如 zcode:sess_…（从 msgbox_list 来）。'),
          message: str('要放进那个会话的完整消息；对方看不到你这边的对话。'),
          notify_on: str('可选："done"、"attention" 或 "done,attention"：对方做完 / 等审批时提醒你（一次）。'),
          delivery: { type: 'string', enum: ['queue', 'steer'], description: '可选。"queue"（缺省）：对方正忙就等它这一轮做完再处理。"steer"：插进对方正在跑的这一轮，让它不停下就改方向。只有声明了 steer 的宿主能用（目前是 dsh），别的会回不支持。只在用户要你纠正或改变对方正在做的事时用。' },
        },
        required: ['session', 'message'],
      },
      run: (me, a) => send(me, a),
    },
    {
      name: 'msgbox_list',
      description: '经 msgbox hub 列出某个宿主的会话，找 msgbox_send 要用的地址。host 填宿主名，如 zcode、claude、dsh（以 msgbox_hosts 为准）；query 按标题过滤。',
      parameters: { type: 'object', properties: { host: str('宿主名，如 zcode、claude、dsh。'), query: str('可选：标题关键词。') }, required: ['host'] },
      run: (_me, a) => list(a),
    },
    {
      name: 'msgbox_watch',
      description: '订阅某个会话：它一轮做完（on "done"）或等审批 / 提问（on "attention"）时提醒订阅者。for："me"（缺省，本会话）、"用户"、会话地址或用户起的名字，所以用户要求时可以替别人订阅或取消。action "unwatch" 取消（for "all" 取消所有人的），"list" 看谁在订阅。',
      parameters: {
        type: 'object',
        properties: {
          session: str('被订阅的会话地址。'),
          action: { type: 'string', enum: ['watch', 'unwatch', 'list'], description: '缺省 watch。' },
          on: str('"done"（缺省）、"attention" 或 "done,attention"。'),
          once: { type: 'boolean', description: '第一次“做完”提醒后自动结束订阅。' },
          for: str('"me"（缺省）、"用户"、会话地址、用户起的名字，或 "all"（只用于 unwatch）。'),
        },
        required: ['session'],
      },
      run: (me, a) => watch(me, a),
    },
    {
      name: 'msgbox_ack',
      description: 'hub 转来给用户的消息（--kind user-notice）已经原话转告给用户后，调它确认。不要替用户回复原发送方。',
      parameters: { type: 'object', properties: { id: str('消息里 msgbox ack / --id 后面的数字。') }, required: ['id'] },
      run: (me, a) => ack(me, a),
    },
    {
      name: 'msgbox_hosts',
      description: '看 msgbox 里有哪些宿主、谁在线、各自能做什么动作，以及你自己的地址和用户起的名字。给别的宿主派动作前、拿不准对方是谁时先查。',
      parameters: { type: 'object', properties: {} },
      run: (me) => hosts(me),
    },
  ];

  /** 按名字跑一个工具；agent 是调用方（dsh 的 exec.agent）。 */
  async function call(name, args, agent) {
    const def = defs.find((d) => d.name === name);
    if (!def) return `没有工具 ${name}。`;
    let me;
    try { me = sessionOf?.(agent); } catch { me = undefined; }
    return def.run(me, args && typeof args === 'object' ? args : {});
  }

  return { defs, call };
}

/** 注册进 dsh：每个工具一份原始 ToolDefinition（不依赖 @deepseek-ai/dsh-tools），外加一节系统提示词。 */
export function mountTools(ctx, { tools, log, text = loadPromptText() } = {}) {
  for (const def of tools.defs) {
    ctx.tools.register({
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      timeoutMs: 30_000,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const started = Date.now();
        try {
          const out = await tools.call(def.name, args, exec?.agent);
          log?.info?.(`tool ${def.name} in ${Date.now() - started}ms`);
          return out;
        } catch {
          log?.warn?.(`tool ${def.name} failed`);
          return 'msgbox 工具内部出错了；告诉用户，不要重试。';
        }
      },
    });
  }
  if (text && ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'msgbox:discipline',
      order: 3200,
      text,
      interpolate: false,
      retirement: 'msgbox 插件已停用：上面 msgbox 的纪律和 msgbox_* 工具不再可用。',
    });
  }
}

export { HOST };
