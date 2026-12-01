// notices.js — 0.4.0「给用户」：没有来处的回报 / 提问、扣下的消息、订阅给用户的提醒，怎么送到用户手上。
//
// 流程（用户 2026-11-25 定）：
//  1. 待通知：先存进 hub（user_notices，status=pending）。管理页“给你的”、msgbox inbox 都能查。
//  2. 由用户最近亲手输入过的会话转告：hub 记着 user.input 事件（只有会话和时间），把消息作为一条
//     --kind user-notice 的转发送进那个会话，由它原话转告。user-notice 不算防死循环的跳数。
//     用户最近输入的地方就是发出这条消息的会话本身时，用户已经在那儿看到了，直接记已完成。
//  3. 已完成：收到的一方 msgbox ack <id>，或用户在那个会话里接着亲手输入了，或管理页手动标。
//  4. 没确认：30 分钟后用户最近用的会话换了，就转进新的那个；同一条最多提醒 3 次。
//  5. 兜底：24 小时内找不到用户亲手输入过的会话，叫醒 webhook 接入方 转告（webhook 接入方 也可能就是用户最近用的地方）。
//
// 只记受控日志：动作、引用、次数；消息正文不进日志。

import { WEBHOOK, USER, hostOf, displayName } from './hosts.js';
import { DEFAULTS, EVENTS } from './protocol.js';

export const NOTICE_EVENT = Object.freeze({
  report: EVENTS.USER_REPORT,
  ask: EVENTS.USER_ASK,
  held: EVENTS.CHAIN_HELD,
  done: EVENTS.USER_REPORT,
  attention: EVENTS.USER_REPORT,
});

const KIND_LABEL = Object.freeze({
  report: '回报', ask: '提问', held: '消息被扣下', done: '做完提醒', attention: '等处理提醒',
});

export function createNotices({
  store,
  log,
  now,
  remindMs = DEFAULTS.NOTICE_REMIND_MS,
  maxAttempts = DEFAULTS.NOTICE_MAX_ATTEMPTS,
  activeWindowMs = DEFAULTS.USER_ACTIVE_WINDOW_MS,
  // forward({ target, notice, prompt }) → task|null：把转告作为一条 user-notice 转发送进会话。
  forward,
  // wakeWebhook(notice) → Promise<boolean>：叫醒 webhook 接入方 转告。
  wakeWebhook,
  identities = () => [],
}) {
  let ticking = false;

  function promptFor(n) {
    const ids = identities();
    const from = n.from ? `${displayName(n.from, { identities: ids })}（${n.from}）` : '未知来处';
    const head = `【给用户的${KIND_LABEL[n.kind] ?? '消息'}】来自 ${from}：`;
    return [
      head,
      n.text,
      '',
      `请在下一次回复用户时原话转告（不要当成派给你的活，也不要替用户回复发送方）；用户看到后执行 msgbox ack ${n.id}。`,
    ].join('\n');
  }

  async function sendTo(n, address) {
    if (address === WEBHOOK) {
      let ok = false;
      try {
        ok = await wakeWebhook(n);
      } catch {
        ok = false;
      }
      store.markNoticeNotified(n.id, { to: WEBHOOK, now: now() });
      log('notice.webhook', { action: 'notice', status: ok ? 'woke' : 'not-woke' });
      return;
    }
    const task = forward({ target: address, notice: n, prompt: promptFor(n) });
    store.markNoticeNotified(n.id, { to: address, now: now() });
    log('notice.forwarded', { action: 'notice', host: hostOf(address) ?? undefined, taskId: task?.taskId });
  }

  async function deliver(n) {
    const t = now();
    const last = store.lastUserInput({ since: t - activeWindowMs });
    if (n.status === 'pending') {
      if (last && n.session && last.address === n.session) {
        store.markNoticeDone(n.id, { by: 'seen-in-source', now: t });
        log('notice.seen-in-source', { action: 'notice' });
        return;
      }
      await sendTo(n, last ? last.address : WEBHOOK);
      return;
    }
    if (n.status !== 'notified' || n.attempts >= maxAttempts) return;
    if (n.notifiedAt != null && t - n.notifiedAt < remindMs) return;
    if (last && last.address !== n.notifiedTo && last.address !== n.session) {
      await sendTo(n, last.address);
    } else if (!last && n.notifiedTo !== WEBHOOK) {
      await sendTo(n, WEBHOOK);
    }
  }

  /** 新消息：存库后立即试送一次（不阻塞调用方）。 */
  function add(fields) {
    const n = store.addNotice({ ...fields, now: now() });
    log('notice.added', { action: 'notice', eventType: NOTICE_EVENT[n.kind] });
    void deliver(n).catch(() => log('notice.internal'));
    return n;
  }

  /** 定时：待通知的送出去，没确认的到点换地方再提醒。 */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      for (const n of store.listNotices({ status: 'open', limit: 200 })) {
        await deliver(n);
      }
    } catch {
      log('notice.internal');
    } finally {
      ticking = false;
    }
  }

  /** 用户在 address 亲手输入了：转告进那里的消息都算看到了。 */
  function onUserInput(address, at) {
    for (const n of store.noticesNotifiedTo(address)) {
      if (n.notifiedAt != null && at >= n.notifiedAt) {
        store.markNoticeDone(n.id, { by: 'user-input', now: now() });
        log('notice.done', { action: 'notice', status: 'user-input' });
      }
    }
  }

  function ack(id, by = 'ack') {
    const n = store.getNotice(id);
    if (!n) return null;
    const done = store.markNoticeDone(id, { by, now: now() });
    if (done) log('notice.done', { action: 'notice', status: by });
    return done ?? n;
  }

  return { add, tick, deliver, onUserInput, ack, USER };
}

export default createNotices;
