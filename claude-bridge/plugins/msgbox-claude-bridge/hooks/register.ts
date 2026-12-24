import type { Register } from 'claude-code'

// msgbox Claude Code bridge (docs/bot-bridge-design.md §8).
//
// Every open session runs one copy of this module:
//   - reports `session.idle` when the main agent stops (Stop hook), with `data.background` = how
//     much background work (shells, subagents, monitors, workflows) is still in flight, so the hub
//     can tell "paused, waiting for background work" from "done"; and `session.needs_attention`
//     when a permission dialog is about to be shown;
//   - gives the model msgbox_notify / msgbox_ask (report or ask; back to whoever messaged this session,
//     else to the user), msgbox_send / msgbox_list (message a peer's session), msgbox_watch, msgbox_ack.
//   - 0.3.1: hello declares role 'pm' (产品经理); tool texts use the 调度员 name with its aliases.
//   - 0.3.2: rename → set_session_title. A title the user set themselves needs their approval,
//     which plugin code cannot show, so that comes back as `deny` → failed / rename-denied.
//   - 0.3.3: msgbox_send / msgbox_list let this session message 施工方 (ZCode) or another Claude
//     session directly. The hub routes the recipient's notify/ask back here instead of to 调度员,
//     and notify/ask here go back to whoever sent this session its latest msgbox message
//     (to: "调度员" forces the dispatcher). 调度员 reads these talks with `msgbox talks`.
//   - 0.3.4: msgbox_list shows ZCode session ids (ZCode rows carry session as an object).
//   - 0.3.5: the msgbox skill explains the <msgbox_reminder> footer the hub now adds.
//   - 0.3.6: subscriptions. A session can be watched by several parties; whoever subscribes is the
//     one reminded when it stops or waits (调度员 by webhook, a session by a message the hub puts in
//     it). msgbox_watch subscribes or cancels for this session, for 调度员, or for another session;
//     msgbox_send takes notify_on to subscribe this session to the target's done / attention.
//   - 0.3.7: keep the duty session alive. The duty session records its desktop session id in the
//     store; every other open session checks the hub once a minute and, when claude-bridge has been
//     offline for over 2 minutes (the app was quit and reopened, which does not restart sessions),
//     sends the duty session a short message so the desktop starts it again. At most one wake per
//     10 minutes across all sessions.
//   - 0.4.0: msgbox has no fixed roles any more. Every party is an address (zcode:… / claude:… / webhook /
//     user) and the user may name any of them (msgbox identity). hello declares actions / events
//     instead of a role; to / for take any address, "用户", "webhook", or a name the user defined; a
//     report with no origin goes to the user's inbox, and the hub relays it through the session the
//     user typed in last. UserPromptSubmit reports `user.input` (no content) so the hub knows where
//     the user is; prompts that msgbox itself put in the session are skipped. msgbox_ack confirms
//     a relayed message was passed on to the user.
//   - 0.4.1: no model or role is singled out by default. The party woken by webhook is just the
//     address `webhook` (the fallback way in for hosts that can't load a plugin); tool texts name
//     no model.
//   - 0.4.2: msgbox_send / msgbox_list / msgbox_watch take any host, not just zcode / claude. Which
//     hosts can send or list comes from the hub (/api/hosts), so a newly connected host (e.g. dsh)
//     works without a plugin update.
//   - 0.4.3: msgbox_send takes delivery: queue (default) or steer (into the running turn). Steer
//     needs the target host to declare the `steer` action (dsh does); the hub refuses it otherwise.
// The duty session (chosen with /msgbox-duty) also pulls hub tasks for host `claude` and runs them
// with the desktop's own session tools: list / projects / read / send. Only one copy pulls, so a
// host-level task never runs in a random session.
//
// `create` is not supported: Claude Desktop refuses start_session when a plugin's code calls it,
// and also in a plugin-started turn of a session under Remote Control (tested 2026-11-18).
//
// Never logs prompts, transcripts or the hub token.

const VERSION = '0.4.4'
const HOST = 'claude'
// What the duty session can do for the hub, and what every session reports (0.4.0 hello).
const DUTY_ACTIONS = ['list', 'projects', 'read', 'send', 'models', 'rename']
const EVENTS = ['events.idle', 'events.attention', 'events.userInput']
const DUTY_BRIDGE = 'claude-bridge'
const EVENT_BRIDGE = 'claude-events'
const DUTY_KEY = 'dutyEngineSessionId'
// The duty session's desktop id (local_…), which send_message needs to wake it.
const DUTY_LOCAL_KEY = 'dutyLocalSessionId'
// Last time any session tried to wake the duty session (shared through the store).
const DUTY_WAKE_KEY = 'dutyWakeAt'
const WAKE_CHECK_EVERY_MS = 20_000
const DUTY_OFFLINE_FOR_MS = 50_000
const WAKE_EVERY_MS = 10 * 60_000
const WAKE_QUEUED_EVERY_MS = 90_000
const WAKE_TEXT = 'msgbox：hub 显示值班会话离线，这条消息只是把它重新唤醒，不用做任何事，回复“在”即可。'
const PULL_EVERY_MS = 2000
const HEARTBEAT_EVERY_MS = 15000

// Module state (starts over on reload).
let hub: { port: number; token: string } | null = null
let localId: string | null = null
let engineId: string | null = null
let pulling = false
let lastHelloAt = 0
let lastWakeCheckAt = 0
let dutyLocalSaved = false
const helloed = new Set<string>()

function message(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/Bearer\s+\S+/g, 'Bearer <token>').slice(0, 300)
}

function cleanText(value: unknown): string {
  // Prompt files written by Windows PowerShell start with a BOM.
  return String(value ?? '').replace(/^﻿/, '').trim()
}

/** Text of a $.tool.call result, whatever shape the tool answered in. */
function toolText(res: any): string {
  if (!res) return ''
  if (typeof res.text === 'string') return res.text
  const r = res.result
  if (typeof r === 'string') return r
  if (Array.isArray(r)) return r.map((b: any) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
  return JSON.stringify(r ?? '')
}

/** hub.json lives in MSGBOX_DATA_DIR, else %USERPROFILE%\.msgbox (same rule as the hub). */
async function hubJsonPath($: any): Promise<string> {
  const dataDir = await $.env.get('MSGBOX_DATA_DIR')
  if (dataDir) return `${dataDir}/hub.json`
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  return `${home}/.msgbox/hub.json`
}

async function loadHub($: any, force = false) {
  if (hub && !force) return hub
  try {
    const parsed = JSON.parse(await $.fs.read(await hubJsonPath($)))
    hub = Number.isInteger(parsed.port) && typeof parsed.token === 'string' ? { port: parsed.port, token: parsed.token } : null
  } catch {
    hub = null
  }
  return hub
}

/** POST to the hub (GET when body is undefined); re-reads hub.json once on 401 (the token changes when the hub restarts fresh). */
async function hubPost($: any, path: string, body: unknown): Promise<any> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cfg = await loadHub($, attempt > 0)
    if (!cfg) throw new Error('hub-config-missing')
    const res = await $.http.fetch(`http://127.0.0.1:${cfg.port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (res.status === 401 && attempt === 0) continue
    let parsed: any = null
    try { parsed = JSON.parse(res.text) } catch { /* keep null */ }
    if (!res.ok) throw new Error(`hub-http-${res.status}${parsed?.error ? `:${typeof parsed.error === 'string' ? parsed.error : parsed.error.code}` : ''}`)
    return parsed
  }
  throw new Error('hub-unauthorized')
}

async function myLocalId($: any): Promise<string | null> {
  if (localId) return localId
  try {
    const info = JSON.parse(toolText(await $.tool.call({ tool: 'mcp__ccd_session_mgmt__get_session', session_id: 'self' })))
    if (typeof info.sessionId === 'string') localId = info.sessionId
  } catch { /* desktop tools unavailable (terminal session): events go without a session ref */ }
  return localId
}

async function isDuty($: any): Promise<boolean> {
  try {
    engineId = engineId ?? (await $.session.id())
    return (await $.store.get(DUTY_KEY)) === engineId
  } catch {
    return false
  }
}

async function hello($: any, bridgeId: string, capabilities: string[]) {
  // The event identity declares no actions (it never pulls tasks); the duty bridge declares what it runs.
  const declared = bridgeId === DUTY_BRIDGE ? { actions: DUTY_ACTIONS, events: EVENTS } : { events: EVENTS }
  await hubPost($, '/bridge/hello', { host: HOST, bridgeId, version: VERSION, capabilities, ...declared })
  helloed.add(bridgeId)
}

async function postEvent($: any, type: string, data?: { [k: string]: unknown }) {
  const id = await myLocalId($)
  const event = { type, session: id ? `${HOST}:${id}` : undefined, at: await $.clock.now(), data }
  try {
    if (!helloed.has(EVENT_BRIDGE)) await hello($, EVENT_BRIDGE, ['events'])
    await hubPost($, '/bridge/event', { bridgeId: EVENT_BRIDGE, events: [event] })
  } catch (e) {
    if (message(e).includes('bridge-not-found')) helloed.delete(EVENT_BRIDGE)
    // The hub may be down; an event lost here is not retried (same as the ZCode bridge).
  }
}

// ---- duty: run hub tasks with the desktop session tools ----------------------------------

function stripHost(ref: unknown): string {
  const s = String(ref ?? '')
  return s.startsWith(`${HOST}:`) ? s.slice(HOST.length + 1) : s
}

async function runList($: any, input: any) {
  const limit = Number.isInteger(input?.limit) ? input.limit : 20
  const raw = JSON.parse(toolText(await $.tool.call({ tool: 'mcp__ccd_session_mgmt__list_sessions', limit: Math.min(200, limit * 3) })))
  const q = typeof input?.query === 'string' ? input.query.toLowerCase() : ''
  const rows = (Array.isArray(raw) ? raw : [])
    .filter((s: any) => !q || String(s.title ?? '').toLowerCase().includes(q))
    .filter((s: any) => !input?.project || String(s.cwd ?? '').toLowerCase() === String(input.project).toLowerCase())
    .slice(0, limit)
    .map((s: any) => ({
      session: `${HOST}:${s.sessionId}`,
      title: s.title,
      status: s.isRunning ? 'running' : 'idle',
      project: s.cwd,
      updatedAt: s.lastActivityAt,
      archived: s.isArchived === true,
    }))
  return { sessions: rows }
}

async function runProjects($: any, input: any) {
  // Claude Code has no projects; a project is a working folder.
  const raw = JSON.parse(toolText(await $.tool.call({ tool: 'mcp__ccd_session_mgmt__list_sessions', limit: 200 })))
  const q = typeof input?.query === 'string' ? input.query.toLowerCase() : ''
  const folders = [...new Set((Array.isArray(raw) ? raw : []).map((s: any) => String(s.cwd ?? '')).filter(Boolean))]
    .filter(f => !q || f.toLowerCase().includes(q))
  return { projects: folders.map(f => ({ project: f, title: f })) }
}

async function runRead($: any, input: any) {
  const id = stripHost(input.session)
  if (input.view === 'messages') {
    const text = toolText(await $.tool.call({ tool: 'mcp__ccd_session_mgmt__list_events', session_id: id, limit: Number.isInteger(input.limit) ? input.limit : 10 }))
    return { view: 'messages', session: `${HOST}:${id}`, text }
  }
  const info = JSON.parse(toolText(await $.tool.call({ tool: 'mcp__ccd_session_mgmt__get_session', session_id: id })))
  return {
    view: 'summary',
    session: `${HOST}:${id}`,
    summary: {
      title: info.title,
      status: info.isRunning ? 'running' : 'idle',
      project: info.cwd,
      model: info.model,
      updatedAt: info.lastActivityAt,
      archived: info.isArchived === true,
    },
  }
}

/**
 * Switch the target's model before sending (send --model). The desktop asks the user before
 * changing another session's model unless a permission rule allows it; plugin code cannot show
 * that prompt, so a refusal comes back as `deny`. Returns null when the switch went through.
 */
async function switchModel($: any, id: string, model: string): Promise<null | { status: 'failed'; reason: string; detail: string }> {
  const res = await $.tool.call({ tool: 'mcp__ccd_session_mgmt__set_session_model', session_id: id, model })
  if (res?.deny !== undefined) return { status: 'failed', reason: 'model-denied', detail: String(res.deny).slice(0, 300) }
  const text = toolText(res)
  if (res?.isError === true || /not one of|unknown model|invalid model|must be one of/i.test(text)) {
    return { status: 'failed', reason: 'model-invalid', detail: text.slice(0, 1200) }
  }
  return null
}

/**
 * The desktop has no "list models" tool, but set_session_model answers an unknown id with the
 * picker's list ("Unknown model "x". Available: "a", "b", …") and changes nothing. Ask about
 * another session (it refuses this one) with an id that cannot exist, and parse the list.
 */
async function runModels($: any) {
  const self = await myLocalId($)
  const raw = JSON.parse(toolText(await $.tool.call({ tool: 'mcp__ccd_session_mgmt__list_sessions', limit: 20 })))
  const other = (Array.isArray(raw) ? raw : []).find((s: any) => s.sessionId && s.sessionId !== self)
  if (!other) throw new Error('no-session-to-ask')
  const res = await $.tool.call({ tool: 'mcp__ccd_session_mgmt__set_session_model', session_id: other.sessionId, model: '__msgbox_list_models__' })
  if (res?.deny !== undefined) throw new Error('models-denied')
  const text = toolText(res)
  const tail = text.split(/Available:/i)[1] ?? ''
  const ids = [...tail.matchAll(/"([^"]+)"/g)].map(m => m[1])
  if (ids.length === 0) throw new Error('models-unparsed')
  return { models: ids.map(id => ({ id, providerId: 'anthropic', modelId: id, label: id, providerName: 'Claude' })) }
}

async function runSend($: any, input: any) {
  const id = stripHost(input.session)
  if (typeof input.model === 'string' && input.model) {
    const refused = await switchModel($, id, cleanText(input.model))
    if (refused) return refused
  }
  const res = await $.tool.call({ tool: 'mcp__ccd_session_mgmt__send_message', session_id: id, message: cleanText(input.prompt) })
  // status 'failed' (not 'rejected'): the hub retries every 'rejected' as a cold start, which a
  // refusal or a closed target is not.
  if (res?.deny !== undefined) return { status: 'failed', reason: 'denied', detail: String(res.deny).slice(0, 200) }
  const text = toolText(res)
  const delivery = (text.match(/delivery:\s*([a-z_]+)/i) ?? [])[1]
  if (delivery === 'delivered') return { status: 'accepted', admission: 'accepted', delivery: 'start_now', session: `${HOST}:${id}` }
  if (delivery === 'queued') return { status: 'accepted', admission: 'accepted', delivery: 'queued', session: `${HOST}:${id}` }
  return { status: 'failed', reason: 'not-delivered', detail: text.slice(0, 200) }
}

async function runRename($: any, input: any) {
  const id = stripHost(input.session)
  const title = cleanText(input.title).trim()
  if (!id || !title) return { status: 'failed', reason: 'invalid-input' }
  const res = await $.tool.call({ tool: 'mcp__ccd_session_mgmt__set_session_title', session_id: id, title })
  if (res?.deny !== undefined) return { status: 'failed', reason: 'rename-denied', detail: String(res.deny).slice(0, 200) }
  const text = toolText(res)
  if (res?.isError === true || /not found|no session|unknown session|declined|cannot/i.test(text)) {
    return { status: 'failed', reason: 'not-renamed', detail: text.slice(0, 200) }
  }
  return { status: 'applied', session: `${HOST}:${id}` }
}

async function runTask($: any, task: any): Promise<{ ok: boolean; result: unknown }> {
  const input = task.input ?? {}
  switch (task.action) {
    case 'list': return { ok: true, result: await runList($, input) }
    case 'projects': return { ok: true, result: await runProjects($, input) }
    case 'read': return { ok: true, result: await runRead($, input) }
    case 'models': return { ok: true, result: await runModels($) }
    case 'send': { const r = await runSend($, input); return { ok: r.status === 'accepted', result: r } }
    case 'rename': { const r = await runRename($, input); return { ok: r.status === 'applied', result: r } }
    case 'create':
      return {
        ok: false,
        result: {
          creation: 'failed',
          reason: 'unsupported',
          detail: 'Claude Code sessions cannot be created through msgbox; create it in the desktop app, then use send.',
        },
      }
    default: return { ok: false, result: { error: 'unsupported-action', action: task.action } }
  }
}

/**
 * Run in every session that is not the duty session: when the hub says claude-bridge has been
 * offline for a while, message the duty session so the desktop starts its process again (a quit
 * and reopened app leaves every session stopped until something sends to it).
 */
async function wakeDutyIfDown($: any, now: number) {
  if (now - lastWakeCheckAt < WAKE_CHECK_EVERY_MS) return
  lastWakeCheckAt = now
  const dutyLocal = await $.store.get(DUTY_LOCAL_KEY)
  if (typeof dutyLocal !== 'string' || !dutyLocal) return
  const me = await myLocalId($)
  if (!me || me === dutyLocal) return
  const c = await hubPost($, '/api/connect', undefined)
  const claudeHost = ((c?.hosts ?? []) as any[]).find(h => h?.host === HOST)
  const duty = ((claudeHost?.bridges ?? []) as any[]).find(b => b?.bridgeId === DUTY_BRIDGE)
  if (!duty || duty.online || !Number.isFinite(duty.lastSeen)) return
  const queued = Number(claudeHost?.queued) || 0
  // 有排队任务时立刻允许唤醒（冷却 90 秒）；无排队任务时等离线满 50 秒、10 分钟最多唤醒一次。
  if (queued === 0 && now - duty.lastSeen < DUTY_OFFLINE_FOR_MS) return
  const last = Number(await $.store.get(DUTY_WAKE_KEY)) || 0
  const cooldown = queued > 0 ? WAKE_QUEUED_EVERY_MS : WAKE_EVERY_MS
  if (now - last < cooldown) return
  await $.store.set(DUTY_WAKE_KEY, now)
  await $.tool.call({ tool: 'mcp__ccd_session_mgmt__send_message', session_id: dutyLocal, message: WAKE_TEXT })
}

async function pullOnce($: any) {
  if (pulling) return
  pulling = true
  try {
    const now = await $.clock.now()
    if (!(await isDuty($))) {
      await wakeDutyIfDown($, now)
      return
    }
    if (!dutyLocalSaved) {
      const me = await myLocalId($)
      if (me) {
        if ((await $.store.get(DUTY_LOCAL_KEY)) !== me) await $.store.set(DUTY_LOCAL_KEY, me)
        dutyLocalSaved = true
      }
    }
    if (!helloed.has(DUTY_BRIDGE) || now - lastHelloAt > HEARTBEAT_EVERY_MS) {
      await hello($, DUTY_BRIDGE, ['sessions.read', 'sessions.send', 'models'])
      // The duty session also keeps the shared event identity alive, so `msgbox status`
      // shows claude-events online while Claude Code is running with a duty session.
      await hello($, EVENT_BRIDGE, ['events'])
      lastHelloAt = now
    }
    const body = await hubPost($, '/bridge/pull', { bridgeId: DUTY_BRIDGE, waitMs: 0 })
    for (const task of body?.tasks ?? []) {
      let outcome: { ok: boolean; result: unknown }
      try {
        outcome = await runTask($, task)
      } catch (e) {
        outcome = { ok: false, result: { error: 'bridge-exception', detail: message(e) } }
      }
      await hubPost($, '/bridge/result', { bridgeId: DUTY_BRIDGE, taskId: task.taskId, requestId: task.requestId, ...outcome })
    }
  } catch (e) {
    if (message(e).includes('bridge-not-found')) helloed.delete(DUTY_BRIDGE)
  } finally {
    pulling = false
  }
}

// ---- agent tools ------------------------------------------------------------------------

/** Where the hub sent a notify/ask: a session, the webhook party, or the user's inbox. */
function deliveredTo(r: any): string {
  if (r?.held) return `${r.to}, but the hub held it (loop guard); the user decides whether to let it through`
  if (r?.to === 'user') return `the user (inbox notice ${r.noticeId ?? '?'}; the hub relays it through the session the user typed in last)`
  if (r?.to === 'webhook') return 'the webhook party (woken by webhook)'
  return `${r?.to ?? '?'} directly`
}

async function askOrNotify($: any, kind: 'ask' | 'notify', text: string, toRaw: string): Promise<string> {
  const id = await myLocalId($)
  const session = id ? `${HOST}:${id}` : undefined
  const to = toRaw || undefined
  try {
    if (kind === 'notify') {
      try {
        const r = await hubPost($, '/api/notify', { message: text, session, to })
        return `Sent to ${deliveredTo(r)}.`
      } catch (e) {
        // A hub without /api/notify answers 404 or 400 invalid-input for the unknown route;
        // fall back to ask, which also wakes the bot.
        if (!/^hub-http-(404|400)/.test(message(e))) throw e
      }
    }
    const r = await hubPost($, '/api/ask', { message: text, session, to })
    return `Sent to ${deliveredTo(r)} (event ${r?.eventId ?? '?'}). The answer, if any, arrives later as a new message in this session.`
  } catch (e) {
    return `Could not reach the msgbox hub (${message(e)}). Is "msgbox serve" running?`
  }
}

// A session address is <host>:<id> for any host the hub knows (same shape the hub accepts).
// Which hosts exist and what they can do comes from the hub (/api/hosts), not a list here,
// so a newly connected host works without a plugin update.
const SESSION_RE = /^([A-Za-z0-9._-]{1,64}):[A-Za-z0-9._:-]{1,120}$/
const SESSION_HINT = 'session must look like <host>:<id> (e.g. zcode:sess_…, claude:local_…, dsh:session-…); find it with msgbox_list.'

type HostRow = { host: string; online: boolean; actions: string[] }

/** Hosts the hub knows that can be reached through a bridge, with what they can do now. */
async function hubHosts($: any): Promise<HostRow[]> {
  const r = await hubPost($, '/api/hosts', undefined)
  if (Array.isArray(r?.table)) {
    return (r.table as any[])
      .filter(h => h && typeof h.host === 'string' && h.via !== 'webhook')
      .map(h => ({ host: h.host, online: h.online === true, actions: Array.isArray(h.actions) ? h.actions : [] }))
  }
  // Hubs before 0.4.0 only answer the bridge list.
  const byHost = new Map<string, HostRow>()
  for (const b of (r?.hosts ?? []) as any[]) {
    if (!b || typeof b.host !== 'string') continue
    const row = byHost.get(b.host) ?? { host: b.host, online: false, actions: [] }
    if (b.online) row.online = true
    for (const a of Array.isArray(b.actions) ? b.actions : []) if (!row.actions.includes(a)) row.actions.push(a)
    byHost.set(b.host, row)
  }
  return [...byHost.values()]
}

/**
 * Check that the hub has a host that can run `action`. Returns the host row, or a message for the
 * model naming the hosts that can.
 */
async function hostFor($: any, host: string, action: string): Promise<HostRow | string> {
  const rows = await hubHosts($)
  const can = rows.filter(h => h.actions.includes(action))
  const names = can.map(h => `${h.host}${h.online ? '' : ' (offline)'}`).join(', ') || 'none'
  const row = rows.find(h => h.host === host)
  if (!row) return `The hub has no host "${host}". Hosts that can ${action}: ${names}.`
  if (!row.actions.includes(action)) return `Host "${host}" cannot ${action} through msgbox${row.online ? '' : ' (it is offline)'}. Hosts that can: ${names}.`
  return row
}

/** msgbox_send: message another party's session (any host the hub can send to). */
async function sendToSession($: any, target: string, text: string, notifyOn: string[] | null = null, delivery: string | null = null): Promise<string> {
  const m = SESSION_RE.exec(target)
  if (!m) return SESSION_HINT
  if (!text) return 'message is empty.'
  const id = await myLocalId($)
  if (target === `${HOST}:${id}`) return 'That is this session itself.'
  try {
    const h = await hostFor($, m[1], 'send')
    if (typeof h === 'string') return h
    if (delivery === 'steer' && !h.actions.includes('steer')) {
      return `Host "${m[1]}" cannot steer (put a message into the turn it is running); send without delivery to queue it after that turn.`
    }
    const r = await hubPost($, '/api/call', {
      host: m[1], action: 'send', input: { session: target, prompt: text, ...(delivery ? { delivery } : {}) },
      fromSession: id ? `${HOST}:${id}` : undefined, waitMs: 15000,
      ...(notifyOn ? { notifyOn } : {}),
    })
    const res = r?.result ?? {}
    if (r?.status === 'held') return `Held by the hub's loop guard (${r.heldReason}, hop ${r.hop}); not sent. The user was told and decides (msgbox release / drop ${r.taskId}). Wrap up and report to the user instead of retrying.`
    if (r?.status === 'pending') return `Queued for ${target} (task ${r.taskId}); the host has not confirmed yet${h.online ? '' : ` (${m[1]} is offline; the hub sends it when it is back)`}.`
    // Receipt statuses from the hub protocol (RECEIPT): ZCode / Claude answer accepted; other
    // bridges (dsh) answer start_now or queued; { accepted: '…' } also counts.
    const accepted = ['accepted', 'start_now', 'queued'].includes(res.status) || res.admission === 'accepted' || typeof res.accepted === 'string'
    if (r?.status === 'done' && accepted) {
      // dsh answers status queued when the session was busy; with steer that means it went into the running turn.
      const how = res.status !== 'queued' ? '' : res.delivery === 'steer' ? ' into the turn it is running (steer)' : ' (it is busy; queued after its current turn)'
      const sub = notifyOn ? ` This session is subscribed (once) to its ${notifyOn.join(' + ')}.` : ''
      return `Delivered to ${target}${how}${r?.hop ? ` (hop ${r.hop})` : ''}. Its reply (msgbox notify/ask) comes back to this session as a new message.${sub}`
    }
    return `Not delivered to ${target}: ${res.reason ?? r?.errorCode ?? r?.status ?? 'unknown'}.`
  } catch (e) {
    return `Could not reach the msgbox hub (${message(e)}). Is "msgbox serve" running?`
  }
}

/** msgbox_list: sessions of a host, to find the id msgbox_send needs. */
async function listSessions($: any, host: string, query: string): Promise<string> {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(host)) return 'host must be a host name the hub lists, e.g. zcode, claude or dsh (see `msgbox hosts`).'
  try {
    const h = await hostFor($, host, 'list')
    if (typeof h === 'string') return h
    if (!h.online) return `${host} is offline right now, so its sessions cannot be listed.`
    const input: Record<string, unknown> = { limit: 20 }
    if (query) input.query = query
    const r = await hubPost($, '/api/call', { host, action: 'list', input, waitMs: 15000 })
    if (r?.status !== 'done') return `Could not list ${host} sessions: ${r?.errorCode ?? r?.status ?? 'unknown'}.`
    // Claude's duty session and dsh answer { sessions: [{ session: '<host>:…', … }] }; ZCode passes
    // the host's own list through.
    const res = r.result
    const rows = (Array.isArray(res) ? res : res?.sessions ?? res?.items ?? []) as any[]
    if (rows.length === 0) return `No ${host} sessions${query ? ` matching "${query}"` : ''}.`
    return rows.map(s => {
      // ZCode rows carry session as an object ({ sessionId, project, … }).
      const raw = typeof s.session === 'object' && s.session ? s.session.sessionId : s.session
      const sid = String(raw ?? s.sessionId ?? s.id ?? '?')
      const ref = sid.startsWith(`${host}:`) ? sid : `${host}:${sid}`
      return `${ref}  ${s.status ?? ''}  ${String(s.title ?? s.name ?? '').slice(0, 80)}`
    }).join('\n')
  } catch (e) {
    return `Could not reach the msgbox hub (${message(e)}). Is "msgbox serve" running?`
  }
}

/** to: any address, "用户", "webhook", or a name the user defined; the hub resolves it. */
function toOf(e: unknown): string {
  return cleanText((e as { to?: unknown }).to).slice(0, 128)
}

/** "done", "attention", "done,attention" or an array of them; anything else → null. */
function watchKinds(v: unknown): string[] | null {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(',')).map(x => cleanText(x)).filter(Boolean)
  if (list.length === 0 || list.some(k => k !== 'done' && k !== 'attention')) return null
  return [...new Set(list)]
}

const KIND_NAMES: Record<string, string> = { done: '做完', attention: '等审批/提问' }

/** msgbox_watch: subscribe / cancel / list who is reminded when a session stops or waits. */
async function watch($: any, x: { session?: unknown; action?: unknown; on?: unknown; once?: unknown; for?: unknown }): Promise<string> {
  const session = cleanText(x.session)
  // No host check here: a subscription only needs the session's events, which the hub takes from
  // any host; an offline host's session can still be watched.
  if (!SESSION_RE.test(session)) return SESSION_HINT
  const action = cleanText(x.action) || 'watch'
  const id = await myLocalId($)
  const me = id ? `${HOST}:${id}` : null
  const name = (s: string) => (s === 'webhook' ? 'the webhook party' : s === 'user' ? 'the user' : s === me ? 'this session' : s)
  try {
    if (action === 'list') {
      const r = await hubPost($, `/api/watches?session=${encodeURIComponent(session)}`, undefined)
      const rows = (r?.watches ?? []) as any[]
      if (rows.length === 0) return `Nobody is subscribed to ${session}.`
      return rows.map(w => `${name(w.subscriber)}: ${w.on.map((k: string) => KIND_NAMES[k] ?? k).join(' + ')}${w.once ? ' (once)' : ''}`).join('\n')
    }
    if (action !== 'watch' && action !== 'unwatch') return 'action must be watch, unwatch or list.'
    const forRaw = cleanText(x.for)
    const all = action === 'unwatch' && forRaw.toLowerCase() === 'all'
    let subscriber: string | null = null
    if (!all) {
      if (!forRaw || ['me', '我', 'self'].includes(forRaw.toLowerCase())) subscriber = me
      else subscriber = forRaw.slice(0, 128) // a session id, "webhook", "用户", or a name the user defined
      if (!subscriber) return 'Could not tell this session\'s own id; pass for explicitly.'
    }
    if (action === 'watch') {
      const on = x.on === undefined || x.on === null || x.on === '' ? ['done'] : watchKinds(x.on)
      if (!on) return 'on must be done, attention, or both.'
      const r = await hubPost($, '/api/watch', { session, subscriber, on, once: x.once === true })
      return `${name(r?.subscriber ?? subscriber!)} is now reminded when ${session} ${on.map(k => (k === 'done' ? 'finishes a turn' : 'waits for approval/answer')).join(' or ')}${r?.once ? ' (once)' : ''}. Subscribers now: ${(r?.subscribers ?? []).map(name).join(', ')}.`
    }
    const r = await hubPost($, '/api/unwatch', all ? { session, all: true } : { session, subscriber })
    const left = (r?.subscribers ?? []) as string[]
    return `Cancelled ${r?.removed ?? 0} subscription(s) on ${session}. ${left.length ? `Still subscribed: ${left.map(name).join(', ')}.` : 'Nobody is subscribed now.'}`
  } catch (e) {
    return `Could not reach the msgbox hub (${message(e)}). Is "msgbox serve" running?`
  }
}

/** msgbox_ack: a relayed message (【给用户的…】) was passed on to the user. */
async function ack($: any, raw: unknown): Promise<string> {
  const id = Number(cleanText(raw))
  if (!Number.isInteger(id) || id < 1) return 'id must be the number after "msgbox ack" in the relayed message.'
  const me = await myLocalId($)
  try {
    const r = await hubPost($, '/api/ack', { id, ...(me ? { by: `${HOST}:${me}` } : {}) })
    return `Marked notice ${id} as passed on to the user (${r?.notice?.status ?? 'done'}).`
  } catch (e) {
    if (message(e).includes('notice-not-found')) return `No notice ${id} in the hub.`
    return `Could not reach the msgbox hub (${message(e)}). Is "msgbox serve" running?`
  }
}

/** Prompts msgbox itself put in this session (forwards, reminders, the duty wake) are not the user typing. */
function fromMsgbox(prompt: string): boolean {
  return prompt.includes('<msgbox_reminder>') || prompt.includes(WAKE_TEXT)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    try { engineId = await $.session.id() } catch { /* keep null */ }
    await $.tool.register({
      name: 'msgbox_notify',
      description:
        "Send a short report through the local msgbox hub. By default it goes back to whoever sent this session its latest msgbox message (another session, or the webhook party); if nobody did (the user asked you here directly), it goes to the user's inbox and the hub relays it through the session the user typed in last. Use only when the message or the task asked for a report, or for a scheduled check-in; reminders marked 知会 need no reply. Keep it under 200 characters; put details in this session.",
      inputSchema: { type: 'object', properties: { message: { type: 'string', description: 'Short report, under 200 characters.' }, to: { type: 'string', description: 'Optional: a session id, "webhook", "用户" (the user), or a name the user defined (msgbox identity).' } }, required: ['message'] },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'msgbox_ask',
      description:
        'Ask a question via the local msgbox hub when you need a decision and the user is not watching this session. Like msgbox_notify it goes back to whoever sent this session its latest msgbox message, else to the user. Returns at once; the answer arrives later as a new message here.',
      inputSchema: { type: 'object', properties: { question: { type: 'string' }, to: { type: 'string', description: 'Optional: a session id, "webhook", "用户", or a name the user defined.' } }, required: ['question'] },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'msgbox_send',
      description:
        'Message another session directly through the local msgbox hub: any host the hub can send to, e.g. a ZCode session (zcode:<id>), a DeepSeek Harness session (dsh:<id>) or another Claude Code session (claude:<id>); `msgbox hosts` lists the hosts. Use when the user asks you to send something to a session (by id, or by a name the user defined; check msgbox_list or `msgbox identities`). Their reports (msgbox notify/ask) come back to this session as new messages. The hub counts hops on a back-and-forth chain and holds a message when it runs too long; then stop and report to the user. To reach the webhook party or the user, use msgbox_notify with to.',
      inputSchema: {
        type: 'object',
        properties: {
          session: { type: 'string', description: 'Target session, e.g. zcode:sess_… or dsh:session-… (from msgbox_list).' },
          message: { type: 'string', description: 'The full message to put in that session.' },
          notify_on: { type: 'string', description: 'Optional: "done", "attention" or "done,attention" — remind this session (once) when that session finishes its turn / waits for approval. Use it when you hand off work and need to know it finished even if they forget to report.' },
          delivery: { type: 'string', enum: ['queue', 'steer'], description: 'Optional. "queue" (default): if that session is busy, the message waits until its current turn ends. "steer": put the message into the turn it is running now, so it changes course without stopping. Only hosts that declare steer (currently dsh) accept it; others answer that they cannot. Use steer only when the user asks to redirect or correct running work.' },
        },
        required: ['session', 'message'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'msgbox_list',
      description:
        'List sessions of a host through the local msgbox hub, to find the session id msgbox_send needs: e.g. host "zcode" (ZCode), "claude" (Claude Code) or "dsh" (DeepSeek Harness), or any other host the hub lists as able to list (`msgbox hosts`); an unknown host gets the list of hosts that can. Optional query filters by title.',
      inputSchema: {
        type: 'object',
        properties: { host: { type: 'string', description: 'Host name, e.g. zcode, claude or dsh.' }, query: { type: 'string' } },
        required: ['host'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'msgbox_watch',
      description:
        'Subscribe to a session of any host (zcode:…, claude:…, dsh:…) through the local msgbox hub, so someone is reminded when it finishes a turn (on "done") or waits for approval/an answer (on "attention"). A session can have several subscribers; each is reminded separately: the webhook party by webhook, the user through their inbox, a session by a new message. for: "me" (default, this session), "webhook", "用户", another session id, or a name the user defined — so you can subscribe or cancel on someone else\'s behalf when the user asks. action "unwatch" cancels (for: "all" cancels everyone\'s); "list" shows who is subscribed.',
      inputSchema: {
        type: 'object',
        properties: {
          session: { type: 'string', description: 'The session being watched, e.g. zcode:sess_… (from msgbox_list).' },
          action: { type: 'string', enum: ['watch', 'unwatch', 'list'], description: 'Default watch.' },
          on: { type: 'string', description: '"done" (default), "attention" or "done,attention".' },
          once: { type: 'boolean', description: 'End the subscription after the first reminder of a finished turn.' },
          for: { type: 'string', description: '"me" (default), "webhook", "用户", a session id, a name the user defined, or "all" (unwatch only).' },
        },
        required: ['session'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'msgbox_ack',
      description:
        'Confirm that a message the hub relayed for the user (it starts with 【给用户的…】 and ends with "msgbox ack <id>") was passed on to the user word for word. Call it right after telling the user. Do not reply to the original sender on the user\'s behalf.',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The number after "msgbox ack".' } }, required: ['id'] },
      isDeferred: false,
    })
    await $.command.register({ name: 'msgbox-duty', description: 'Make this session the msgbox duty session (runs hub tasks for Claude Code). "/msgbox-duty off" to stop.' })
    $.clock.every(PULL_EVERY_MS, () => { void pullOnce($) })
    return started
  })

  on('command.run', { command: 'msgbox-duty' }, async ($, e) => {
    const id = engineId ?? (await $.session.id())
    if (e.args.trim() === 'off') {
      if ((await $.store.get(DUTY_KEY)) === id) {
        await $.store.delete(DUTY_KEY)
        await $.store.delete(DUTY_LOCAL_KEY)
      }
      return { text: 'msgbox: this session is no longer the duty session.' }
    }
    await $.store.set(DUTY_KEY, id)
    const local = await myLocalId($)
    if (local) await $.store.set(DUTY_LOCAL_KEY, local)
    dutyLocalSaved = !!local
    helloed.delete(DUTY_BRIDGE)
    return { text: 'msgbox: this session is now the duty session; it runs hub tasks for host "claude". Keep it open.' }
  })

function clipShort(value: unknown, max = 160): string | undefined {
  if (typeof value !== 'string') return undefined
  const s = Array.from(value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
  if (!s.length) return undefined
  return s.length > max ? `${s.slice(0, max - 1).join('')}…` : s.join('')
}

function backgroundTaskNames(tasks: unknown[]): string[] {
  const out: string[] = []
  for (const t of tasks) {
    const obj = t && typeof t === 'object' ? (t as Record<string, unknown>) : null
    const label = clipShort(
      typeof t === 'string' ? t : (obj?.description ?? obj?.name ?? obj?.type ?? obj?.command ?? obj?.id),
      60,
    )
    if (label && !out.includes(label)) out.push(label)
    if (out.length >= 5) break
  }
  return out
}

function permissionDetail(tool: string, input: unknown): { detail?: string; options?: string[] } {
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : null
  if (!obj) return {}
  if (tool === 'AskUserQuestion') {
    const q0 = Array.isArray(obj.questions) && obj.questions[0] && typeof obj.questions[0] === 'object'
      ? (obj.questions[0] as Record<string, unknown>)
      : null
    const detail = clipShort(q0?.question ?? obj.question ?? obj.prompt, 160)
    const rawOpts = Array.isArray(q0?.options) ? q0.options : []
    const options = rawOpts
      .map((o: any) => clipShort(typeof o === 'string' ? o : (o?.label ?? o?.title), 40))
      .filter((x): x is string => Boolean(x))
      .slice(0, 5)
    return { ...(detail ? { detail } : {}), ...(options.length ? { options } : {}) }
  }
  const detail = clipShort(obj.description ?? obj.command ?? obj.file_path ?? obj.path ?? obj.pattern ?? obj.url, 160)
  return detail ? { detail } : {}
}

  // Stop fires when the main agent ends its turn (subagents use SubagentStop). background_tasks
  // lists in-flight background work; scheduled wake-ups (session_crons) are not counted.
  on('classic.Stop', async ($, e, next) => {
    const ev = e as { background_tasks?: unknown[]; last_assistant_message?: unknown; stop_reason?: unknown }
    const tasks = Array.isArray(ev.background_tasks) ? ev.background_tasks : []
    const bgTasks = tasks.length > 0 ? backgroundTaskNames(tasks) : []
    const summary = clipShort(ev.last_assistant_message, 160)
    const reason = String(ev.stop_reason ?? '').toLowerCase()
    const kind = reason === 'interrupted' || reason === 'cancelled' || reason === 'canceled' ? 'interrupted' : 'stop'
    void postEvent($, 'session.idle', {
      kind,
      background: tasks.length,
      ...(bgTasks.length ? { backgroundTasks: bgTasks } : {}),
      ...(summary ? { summary } : {}),
    })
    return next(e)
  })

  // StopFailure fires on API/model errors when Stop does not fire (supported in newer Claude Code runtimes).
  try {
    ;(on as any)('classic.StopFailure', async ($: any, e: any, next: any) => {
      const err = clipShort(e?.error_type ?? e?.error?.message ?? e?.error ?? e?.reason ?? 'stop-failure', 160) ?? 'stop-failure'
      const summary = clipShort(e?.last_assistant_message, 160)
      void postEvent($, 'session.idle', {
        kind: 'error',
        error: err,
        background: 0,
        ...(summary ? { summary } : {}),
      })
      return next(e)
    })
  } catch { /* older Claude Code plugin runtimes that do not know StopFailure */ }

  // The user typed in this session: tell the hub (no content), so messages for the user are relayed
  // here. Prompts msgbox put here itself (forwards with <msgbox_reminder>, the duty wake) do not count.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const prompt = String((e as { prompt?: unknown }).prompt ?? '')
    if (!fromMsgbox(prompt)) void postEvent($, 'user.input')
    return next(e)
  })

  // Only when the permission dialog is really about to be shown (tool.check also fires for asks
  // that auto mode settles by itself, which gave false alarms).
  on('classic.PermissionRequest', async ($, e, next) => {
    // AskUserQuestion shows its dialog through the same path: report it as a question.
    const ev = e as { tool_name?: unknown; tool_input?: unknown }
    const tool = String(ev.tool_name ?? '')
    const extra = permissionDetail(tool, ev.tool_input)
    void postEvent($, 'session.needs_attention', {
      kind: tool === 'AskUserQuestion' ? 'question' : 'approval',
      ...(tool && tool !== 'AskUserQuestion' ? { tool: clipShort(tool, 80) } : {}),
      ...extra,
    })
    return next(e)
  })

  on('tool.call', { tool: 'mcp__msgbox-claude-bridge__msgbox_notify' }, async ($, e) => ({
    result: await askOrNotify($, 'notify', cleanText((e as { message?: unknown }).message).slice(0, 2000), toOf(e)),
  }))

  on('tool.call', { tool: 'mcp__msgbox-claude-bridge__msgbox_ask' }, async ($, e) => ({
    result: await askOrNotify($, 'ask', cleanText((e as { question?: unknown }).question).slice(0, 2000), toOf(e)),
  }))

  on('tool.call', { tool: 'mcp__msgbox-claude-bridge__msgbox_send' }, async ($, e) => {
    const x = e as { session?: unknown; message?: unknown; notify_on?: unknown; delivery?: unknown }
    let notifyOn: string[] | null = null
    if (x.notify_on !== undefined && x.notify_on !== null && x.notify_on !== '') {
      notifyOn = watchKinds(x.notify_on)
      if (!notifyOn) return { result: 'notify_on must be done, attention, or done,attention.' }
    }
    const delivery = cleanText(x.delivery) || null
    if (delivery && delivery !== 'queue' && delivery !== 'steer') return { result: 'delivery must be queue or steer.' }
    return { result: await sendToSession($, cleanText(x.session), cleanText(x.message).slice(0, 60000), notifyOn, delivery) }
  })

  on('tool.call', { tool: 'mcp__msgbox-claude-bridge__msgbox_watch' }, async ($, e) => ({
    result: await watch($, e as any),
  }))

  on('tool.call', { tool: 'mcp__msgbox-claude-bridge__msgbox_ack' }, async ($, e) => ({
    result: await ack($, (e as { id?: unknown }).id),
  }))

  on('tool.call', { tool: 'mcp__msgbox-claude-bridge__msgbox_list' }, async ($, e) => {
    const x = e as { host?: unknown; query?: unknown }
    return { result: await listSessions($, cleanText(x.host), cleanText(x.query)) }
  })
}
