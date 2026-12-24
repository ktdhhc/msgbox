// store.js — SQLite 持久化：tasks / events / bridges / webhook_queue。
//
// 关键约束（票01 关键设计决定 5/6）：
//  - 领取与状态更新全部走事务，不建内存锁。
//  - 领取超时以「原 requestId」恢复派发；冷启动重试才由 hub 调
//    retryTaskWithNewRequestId 换新 ID，不重置创建时间与 24h 期限。
//  - 终态不退回 queued；首个结果生效，重复结果幂等忽略。
//  - input/result 以 JSON 存库是必要的（供桥执行），但任何方法都不记日志正文。

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DEFAULTS, STATUS, ACTIONS, isTerminalStatus, SESSION_REF_FIELD } from './protocol.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  taskId          TEXT PRIMARY KEY,
  host            TEXT NOT NULL,
  action          TEXT NOT NULL,
  input           TEXT NOT NULL,
  status          TEXT NOT NULL,
  requestId       TEXT NOT NULL,
  sessionRef      TEXT,
  createdAt       INTEGER NOT NULL,
  expiresAt       INTEGER NOT NULL,
  nextDispatchAt  INTEGER NOT NULL,
  claimedBy       TEXT,
  claimedAt       INTEGER,
  retries         INTEGER NOT NULL DEFAULT 0,
  ok              INTEGER,
  result          TEXT,
  errorCode       TEXT,
  finishedAt      INTEGER,
  awaitingIdle    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_host ON tasks(host);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  type        TEXT NOT NULL,
  sessionRef  TEXT,
  at          INTEGER NOT NULL,
  data        TEXT
);

CREATE TABLE IF NOT EXISTS bridges (
  bridgeId     TEXT PRIMARY KEY,
  host         TEXT NOT NULL,
  version      TEXT,
  capabilities TEXT,
  sessions     TEXT,
  lastSeen     INTEGER NOT NULL,
  online       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS webhook_queue (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  sourceEventId INTEGER,
  dedupeKey     TEXT,
  payload       TEXT,
  createdAt     INTEGER NOT NULL,
  dueAt         INTEGER NOT NULL,
  nextSendAt    INTEGER NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL,
  sentAt        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_webhook_queue_status ON webhook_queue(status, nextSendAt);

CREATE TABLE IF NOT EXISTS watched_sessions (
  sessionRef  TEXT NOT NULL,
  subscriber  TEXT NOT NULL DEFAULT 'dispatcher',
  createdAt   INTEGER NOT NULL,
  onDone      INTEGER NOT NULL DEFAULT 1,
  onAttention INTEGER NOT NULL DEFAULT 0,
  once        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (sessionRef, subscriber)
);
`;

// 票01 旧库升级：webhook_queue 若无 sentAt 列则补上（CREATE IF NOT EXISTS 不会加列）。
function migrateWebhookQueue(db) {
  const cols = db.prepare('PRAGMA table_info(webhook_queue)').all().map((c) => c.name);
  if (!cols.includes('sentAt')) {
    db.exec('ALTER TABLE webhook_queue ADD COLUMN sentAt INTEGER');
  }
}

// 订阅升级：旧关注列表只有「做完叫醒」语义，补列后默认 onDone=1、onAttention=0、once=0；
// tasks 补 notifyOn（create/send 派活时附带的订阅，逗号分隔的 done/attention）。
function migrateSubscriptions(db) {
  const w = db.prepare('PRAGMA table_info(watched_sessions)').all().map((c) => c.name);
  if (!w.includes('onDone')) db.exec('ALTER TABLE watched_sessions ADD COLUMN onDone INTEGER NOT NULL DEFAULT 1');
  if (!w.includes('onAttention')) db.exec('ALTER TABLE watched_sessions ADD COLUMN onAttention INTEGER NOT NULL DEFAULT 0');
  if (!w.includes('once')) db.exec('ALTER TABLE watched_sessions ADD COLUMN once INTEGER NOT NULL DEFAULT 0');
  // 多方订阅（2026-11-23）：一个会话可被多方订阅，主键改为 (会话, 订阅者)；旧订阅都是调度员的。
  if (!w.includes('subscriber')) {
    db.exec(`BEGIN;
      CREATE TABLE watched_sessions_v2 (
        sessionRef  TEXT NOT NULL,
        subscriber  TEXT NOT NULL DEFAULT 'dispatcher',
        createdAt   INTEGER NOT NULL,
        onDone      INTEGER NOT NULL DEFAULT 1,
        onAttention INTEGER NOT NULL DEFAULT 0,
        once        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (sessionRef, subscriber));
      INSERT INTO watched_sessions_v2 (sessionRef, subscriber, createdAt, onDone, onAttention, once)
        SELECT sessionRef, 'dispatcher', createdAt, onDone, onAttention, once FROM watched_sessions;
      DROP TABLE watched_sessions;
      ALTER TABLE watched_sessions_v2 RENAME TO watched_sessions;
      COMMIT;`);
  }
  const t = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  if (!t.includes('notifyOn')) db.exec('ALTER TABLE tasks ADD COLUMN notifyOn TEXT');
  // 每条事件的叫醒结论（woke / paused / no-interest …），供管理页解释「为什么叫醒或没叫醒」。
  const e = db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
  if (!e.includes('wake')) db.exec('ALTER TABLE events ADD COLUMN wake TEXT');
  // 多方订阅时每个订阅者各自的结论：[{ subscriber, result }]（JSON）。
  if (!e.includes('wakeDetail')) db.exec('ALTER TABLE events ADD COLUMN wakeDetail TEXT');
  // 0.4.0：hub 收到事件的时刻（与任务表同一个时钟；at 是桥报的时刻），对话链按它判定“这一轮做完之后”。
  if (!e.includes('recvAt')) db.exec('ALTER TABLE events ADD COLUMN recvAt INTEGER');
  // 转发（create/send）的发送方角色；旧任务为 null，读时从正文身份说明推断。
  if (!t.includes('fromRole')) db.exec('ALTER TABLE tasks ADD COLUMN fromRole TEXT');
  // 各方直接沟通：发送方的会话（产品经理/施工方从自己会话里发时才有），
  // 以及 hub 代为送回的回报/提问（peerKind = notify / ask；普通转发为 null）。
  if (!t.includes('fromSession')) db.exec('ALTER TABLE tasks ADD COLUMN fromSession TEXT');
  if (!t.includes('peerKind')) db.exec('ALTER TABLE tasks ADD COLUMN peerKind TEXT');
  // 桥握手声明的角色（dispatcher / pm / builder…）；旧桥不带则为 null，按 host 默认映射。
  const b = db.prepare('PRAGMA table_info(bridges)').all().map((c) => c.name);
  if (!b.includes('role')) db.exec('ALTER TABLE bridges ADD COLUMN role TEXT');
  // 宿主主进程 pid 与「看到它换了」的时刻：pid 变了说明宿主重启过，之前的后台任务都已结束。
  if (!b.includes('hostPid')) db.exec('ALTER TABLE bridges ADD COLUMN hostPid INTEGER');
  if (!b.includes('hostStartedAt')) db.exec('ALTER TABLE bridges ADD COLUMN hostStartedAt INTEGER');
  // 0.4.0：动作级能力与事件能力（握手 actions / events；旧桥没有为 null，按宿主给默认）。
  if (!b.includes('actions')) db.exec('ALTER TABLE bridges ADD COLUMN actions TEXT');
  if (!b.includes('events')) db.exec('ALTER TABLE bridges ADD COLUMN events TEXT');
  // 插件报的可切权限档位（dsh 等）：管理页「接入」显示用。
  if (!b.includes('modes')) db.exec('ALTER TABLE bridges ADD COLUMN modes TEXT');
  // 0.4.0 去角色：发送方地址（会话 / webhook / user），防死循环的对话链与跳数。
  if (!t.includes('fromAddr')) db.exec('ALTER TABLE tasks ADD COLUMN fromAddr TEXT');
  if (!t.includes('chainId')) db.exec('ALTER TABLE tasks ADD COLUMN chainId TEXT');
  if (!t.includes('hop')) db.exec('ALTER TABLE tasks ADD COLUMN hop INTEGER');
  if (!t.includes('heldReason')) db.exec('ALTER TABLE tasks ADD COLUMN heldReason TEXT');
  // 0.4.0：0.3.x 的旧订阅者 'dispatcher' 改成 webhook 这个地址（主键冲突时保留已有的 webhook 那条）。
  db.exec(`DELETE FROM watched_sessions WHERE subscriber = 'dispatcher'
             AND EXISTS (SELECT 1 FROM watched_sessions w2 WHERE w2.sessionRef = watched_sessions.sessionRef AND w2.subscriber = 'webhook');
           UPDATE watched_sessions SET subscriber = 'webhook' WHERE subscriber = 'dispatcher';`);
}

const SCHEMA_040 = `
CREATE TABLE IF NOT EXISTS identities (
  name        TEXT PRIMARY KEY,
  aliases     TEXT,
  target      TEXT,
  description TEXT,
  updatedAt   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_notices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  fromAddr    TEXT,
  sessionRef  TEXT,
  text        TEXT,
  status      TEXT NOT NULL,
  createdAt   INTEGER NOT NULL,
  eventId     INTEGER,
  taskId      TEXT,
  chainId     TEXT,
  notifiedTo  TEXT,
  notifiedAt  INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  doneAt      INTEGER,
  doneBy      TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_notices_status ON user_notices(status);
CREATE INDEX IF NOT EXISTS idx_tasks_fromSession ON tasks(fromSession);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, sessionRef);
`;

function toNotice(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    from: row.fromAddr ?? null,
    session: row.sessionRef ?? null,
    text: row.text ?? '',
    status: row.status,
    createdAt: row.createdAt,
    eventId: row.eventId ?? null,
    taskId: row.taskId ?? null,
    chainId: row.chainId ?? null,
    notifiedTo: row.notifiedTo ?? null,
    notifiedAt: row.notifiedAt ?? null,
    attempts: row.attempts,
    doneAt: row.doneAt ?? null,
    doneBy: row.doneBy ?? null,
  };
}

function toIdentity(row) {
  return {
    name: row.name,
    aliases: parseJson(row.aliases, []),
    target: row.target ?? null,
    description: row.description ?? null,
    updatedAt: row.updatedAt,
  };
}

function subscriptionOf(row) {
  if (!row) return null;
  const on = [];
  if (row.onDone) on.push('done');
  if (row.onAttention) on.push('attention');
  return {
    sessionRef: row.sessionRef, subscriber: row.subscriber ?? 'webhook', on, once: Boolean(row.once), createdAt: row.createdAt,
  };
}

function parseJson(text, fallback) {
  if (text == null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function toTask(row) {
  if (!row) return null;
  return {
    taskId: row.taskId,
    host: row.host,
    action: row.action,
    input: parseJson(row.input, {}),
    status: row.status,
    requestId: row.requestId,
    sessionRef: row.sessionRef ?? null,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    nextDispatchAt: row.nextDispatchAt,
    claimedBy: row.claimedBy ?? null,
    claimedAt: row.claimedAt ?? null,
    retries: row.retries,
    ok: row.ok == null ? null : Boolean(row.ok),
    result: parseJson(row.result, null),
    errorCode: row.errorCode ?? null,
    finishedAt: row.finishedAt ?? null,
    awaitingIdle: Boolean(row.awaitingIdle),
    fromRole: row.fromRole ?? null,
    fromSession: row.fromSession ?? null,
    peerKind: row.peerKind ?? null,
    fromAddr: row.fromAddr ?? null,
    chainId: row.chainId ?? null,
    hop: row.hop ?? null,
    heldReason: row.heldReason ?? null,
  };
}

export class Store {
  constructor({
    dataDir,
    dbPath,
    config = {},
  } = {}) {
    this.config = {
      claimTimeoutMs: config.claimTimeoutMs ?? DEFAULTS.CLAIM_TIMEOUT_MS,
      taskLifetimeMs: config.taskLifetimeMs ?? DEFAULTS.TASK_LIFETIME_MS,
      coldStartRetryDelayMs:
        config.coldStartRetryDelayMs ?? DEFAULTS.COLD_START_RETRY_DELAY_MS,
      maxRetries: config.maxRetries ?? DEFAULTS.MAX_RETRIES,
      onlineTimeoutMs: config.onlineTimeoutMs ?? DEFAULTS.ONLINE_TIMEOUT_MS,
    };

    let resolved = dbPath;
    if (!resolved) {
      if (!dataDir) throw new TypeError('dataDir or dbPath is required');
      fs.mkdirSync(dataDir, { recursive: true });
      resolved = path.join(dataDir, 'msgbox.sqlite');
    } else if (resolved !== ':memory:') {
      const parent = path.dirname(resolved);
      if (parent) fs.mkdirSync(parent, { recursive: true });
    }

    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    migrateWebhookQueue(this.db);
    migrateSubscriptions(this.db);
    this.db.exec(SCHEMA_040);
    this.closed = false;
  }

  close() {
    // 仅忽略「已关闭」这一幂等情形；其余异常照常抛出。
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  // ---- 内部事务助手 -------------------------------------------------------
  _transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* 忽略回滚失败，保留原始异常 */
      }
      throw err;
    }
  }

  /**
   * 统一时间状态维护（B4）：把到总寿命的非终态任务标记为 expired，
   * 把心跳超时的桥标记为 offline。在查询、领取、结果处理边界调用，
   * 不建后台调度框架。now 由调用方注入（注入时钟便于短时测试）。
   */
  refreshTimeState({ now = Date.now(), timeoutMs } = {}) {
    return this._transaction(() => this._refreshTimeStateUnchecked({ now, timeoutMs }));
  }

  /** 不带事务的版本，供已在事务内的 claimTasks / completeTask 复用。 */
  _refreshTimeStateUnchecked({ now = Date.now(), timeoutMs } = {}) {
    const t = timeoutMs ?? this.config.onlineTimeoutMs;
    const expired = this.db
      .prepare(
        `UPDATE tasks SET status = ?, finishedAt = ?
         WHERE status IN (?, ?) AND expiresAt <= ? AND finishedAt IS NULL`,
      )
      .run(STATUS.EXPIRED, now, STATUS.QUEUED, STATUS.CLAIMED, now).changes;
    const offline = this.db
      .prepare('UPDATE bridges SET online = 0 WHERE online = 1 AND lastSeen < ?')
      .run(now - t).changes;
    return { expired, offline };
  }

  // ---- tasks --------------------------------------------------------------
  submitTask({
    host,
    action,
    input,
    sessionRef = null,
    requestId = randomUUID(),
    notifyOn = null,
    fromRole = null,
    fromSession = null,
    peerKind = null,
    fromAddr = null,
    chainId = null,
    hop = null,
    heldReason = null,
    now = Date.now(),
  }) {
    const expiresAt = now + this.config.taskLifetimeMs;
    const notify = Array.isArray(notifyOn) && notifyOn.length > 0 ? notifyOn.join(',') : null;
    this.db
      .prepare(
        `INSERT INTO tasks
           (taskId, host, action, input, status, requestId, sessionRef,
            createdAt, expiresAt, nextDispatchAt, retries, notifyOn, fromRole, fromSession, peerKind,
            fromAddr, chainId, hop, heldReason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        host,
        action,
        JSON.stringify(input ?? {}),
        heldReason ? STATUS.HELD : STATUS.QUEUED,
        requestId,
        sessionRef,
        now,
        expiresAt,
        now,
        notify,
        fromRole,
        fromSession,
        peerKind,
        fromAddr,
        chainId,
        Number.isInteger(hop) ? hop : null,
        heldReason,
      );
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE rowid = last_insert_rowid()')
      .get();
    // send 提交时已知会话：立即挂一次性订阅（在宿主可能报 idle 之前）。
    if (notify && sessionRef) {
      this.watchSession({ sessionRef, subscriber: fromSession ?? 'webhook', on: notify.split(','), once: true, now });
    }
    return toTask(row);
  }

  getTask(taskId, { now } = {}) {
    if (now !== undefined) this.refreshTimeState({ now });
    return toTask(this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId));
  }

  listTasks({ status, host, limit = 200, now } = {}) {
    if (now !== undefined) this.refreshTimeState({ now });
    let sql = 'SELECT * FROM tasks WHERE 1=1';
    const args = [];
    if (status) {
      sql += ' AND status = ?';
      args.push(status);
    }
    if (host) {
      sql += ' AND host = ?';
      args.push(host);
    }
    sql += ' ORDER BY createdAt ASC LIMIT ?';
    args.push(limit);
    return this.db.prepare(sql).all(...args).map(toTask);
  }

  /**
   * 事务性领取：先过期、再把领取超时的 claimed 以原 requestId 恢复 queued，
   * 最后选取并原子置为 claimed。返回给桥的任务列表。
   */
  claimTasks({ bridgeId, host, sessions, now = Date.now() }) {
    return this._transaction(() => {
      // 1) 统一时间状态维护：总寿命到期 → expired（含 claimed，
      //    避免超时重派把超期任务复活）；心跳超时桥 → offline。
      this._refreshTimeStateUnchecked({ now });

      // 2) 领取超时 → 原 requestId 恢复派发（仅非终态、未过期）。
      this.db
        .prepare(
          `UPDATE tasks
              SET status = ?, claimedBy = NULL, claimedAt = NULL, nextDispatchAt = ?
            WHERE status = ? AND claimedAt IS NOT NULL
              AND (?) - claimedAt >= ? AND expiresAt > ?`,
        )
        .run(
          STATUS.QUEUED,
          now,
          STATUS.CLAIMED,
          now,
          this.config.claimTimeoutMs,
          now,
        );

      // 3) 选取 queued 且到派发时间、未过期的任务。
      let sql =
        'SELECT * FROM tasks WHERE status = ? AND host = ? AND nextDispatchAt <= ? AND expiresAt > ?';
      const args = [STATUS.QUEUED, host, now, now];
      if (Array.isArray(sessions) && sessions.length > 0) {
        // 票02：会话过滤只约束「会话级」任务；host 级动作（list/projects/
        // create 及无会话引用的 wait）sessionRef 为 NULL，任何桥都可领，
        // 否则声明了 sessions 的桥永远收不到这些任务。
        const placeholders = sessions.map(() => '?').join(',');
        sql += ` AND (sessionRef IS NULL OR sessionRef IN (${placeholders}))`;
        args.push(...sessions);
      }
      sql += ' ORDER BY createdAt ASC';
      const rows = this.db.prepare(sql).all(...args);

      const update = this.db
        .prepare(
          `UPDATE tasks SET status = ?, claimedBy = ?, claimedAt = ?
           WHERE taskId = ? AND status = ?`,
        );
      const claimed = [];
      for (const row of rows) {
        const changed = update.run(STATUS.CLAIMED, bridgeId, now, row.taskId, STATUS.QUEUED);
        if (changed.changes !== 1) continue;
        const current = this.db
          .prepare('SELECT * FROM tasks WHERE taskId = ?')
          .get(row.taskId);
        claimed.push({
          taskId: current.taskId,
          requestId: current.requestId,
          action: current.action,
          input: parseJson(current.input, {}),
        });
      }
      return claimed;
    });
  }

  /**
   * 记录终态结果。幂等：终态重复结果不重复终结；带 requestId 但与当前
   * attempt 不匹配则忽略（由 hub 记受控日志）；缺省按当前 attempt 接受。
   */
  completeTask({
    taskId,
    requestId,
    ok,
    result = null,
    errorCode = null,
    now = Date.now(),
  }) {
    return this._transaction(() => {
      // B4：事务内先做时间状态维护；已超期则不接受结果，返回 expired。
      this._refreshTimeStateUnchecked({ now });
      const row = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
      if (!row) return { status: 'not-found' };
      // 超期须先于通用终态判断（expired 也属终态）；已终态的超期任务才算 expired。
      if (row.status === STATUS.EXPIRED || (row.expiresAt <= now && !isTerminalStatus(row.status))) {
        return { status: 'expired', task: toTask(row) };
      }
      if (isTerminalStatus(row.status)) {
        return { status: 'already-terminal', task: toTask(row) };
      }
      if (requestId != null && requestId !== row.requestId) {
        return { status: 'ignored-attempt-mismatch', task: toTask(row) };
      }

      // B3：create 成功回执里带 `session`，据此写 sessionRef；send 沿用提交时引用。
      let sessionRef = row.sessionRef;
      if (row.action === 'create' && ok) {
        const reported = result && typeof result === 'object' ? result[SESSION_REF_FIELD] : null;
        if (typeof reported === 'string' && reported) sessionRef = reported;
      }
      // B2：保留桥回传的结构化 result，不用外层 ok 决定丢弃；
      // B3（复审）：awaitingIdle 仅限 create/send 成功且确有会话引用；
      //   read/list/wait/projects 即便带 sessionRef 也绝不置位。
      const isWakeAction = row.action === ACTIONS.CREATE || row.action === ACTIONS.SEND;
      const setAwaitingIdle = ok && isWakeAction && sessionRef ? 1 : 0;
      this.db
        .prepare(
          `UPDATE tasks
              SET status = ?, ok = ?, result = ?, errorCode = ?, finishedAt = ?,
                  sessionRef = ?, awaitingIdle = ?, claimedBy = NULL
            WHERE taskId = ? AND status NOT IN (?, ?, ?)`,
        )
        .run(
          ok ? STATUS.DONE : STATUS.FAILED,
          ok ? 1 : 0,
          // result 一律按结构化回执保存（失败/部分成功同样可见）。
          result == null ? null : JSON.stringify(result),
          errorCode,
          now,
          sessionRef,
          setAwaitingIdle,
          taskId,
          STATUS.DONE,
          STATUS.FAILED,
          STATUS.EXPIRED,
        );
      // create 成功后才知道会话：此时挂上派活时要求的一次性订阅。
      if (ok && row.action === ACTIONS.CREATE && sessionRef && row.notifyOn) {
        this.watchSession({
          sessionRef, subscriber: row.fromSession ?? 'webhook', on: row.notifyOn.split(','), once: true, now,
        });
      }
      const current = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
      return { status: 'completed', task: toTask(current) };
    });
  }

  /**
   * 冷启动重试：换新 requestId、retries+1、延迟再派发。
   * 不重置 createdAt/expiresAt；达到上限则标记 failed 终态。
   * 延迟逐次拉长（基准 ×1、×3、×6，默认 5s/15s/30s）：ZCode 冷会话实测 3×5s 不够。
   */
  retryTaskWithNewRequestId({ taskId, result = null, now = Date.now(), delayMs } = {}) {
    return this._transaction(() => {
      const row = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
      if (!row) return { status: 'not-found' };
      const delay = delayMs ?? this.config.coldStartRetryDelayMs * [1, 3, 6][Math.min(row.retries, 2)];
      if (isTerminalStatus(row.status)) return { status: 'already-terminal', task: toTask(row) };

      if (row.retries >= this.config.maxRetries) {
        // B2（复审）：耗尽终结时保存桥最终结构化回执，不再丢成 result:null。
        this.db
          .prepare(
            `UPDATE tasks SET status = ?, ok = 0, errorCode = ?, finishedAt = ?,
                    result = ?, claimedBy = NULL
             WHERE taskId = ? AND status NOT IN (?, ?, ?)`,
          )
          .run(
            STATUS.FAILED,
            'retry-exhausted',
            now,
            result == null ? null : JSON.stringify(result),
            taskId,
            STATUS.DONE,
            STATUS.FAILED,
            STATUS.EXPIRED,
          );
        const current = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
        return { status: 'exhausted', task: toTask(current) };
      }

      this.db
        .prepare(
          `UPDATE tasks
              SET status = ?, requestId = ?, retries = retries + 1,
                  nextDispatchAt = ?, claimedBy = NULL, claimedAt = NULL,
                  result = NULL, errorCode = NULL, awaitingIdle = 0
            WHERE taskId = ? AND status NOT IN (?, ?, ?)`,
        )
        .run(
          STATUS.QUEUED,
          randomUUID(),
          now + delay,
          taskId,
          STATUS.DONE,
          STATUS.FAILED,
          STATUS.EXPIRED,
        );
      const current = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
      return { status: 'retried', task: toTask(current) };
    });
  }

  // ---- bridges ------------------------------------------------------------
  upsertBridge({
    bridgeId, host, version = null, capabilities = null, sessions = null, role = null,
    actions = null, events = null, modes = null, now = Date.now(),
  }) {
    this.db
      .prepare(
        `INSERT INTO bridges (bridgeId, host, version, capabilities, sessions, role, actions, events, modes, lastSeen, online)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(bridgeId) DO UPDATE SET
           host = excluded.host,
           version = excluded.version,
           capabilities = excluded.capabilities,
           sessions = excluded.sessions,
           role = excluded.role,
           actions = excluded.actions,
           events = excluded.events,
           modes = excluded.modes,
           lastSeen = excluded.lastSeen,
           online = 1`,
      )
      .run(
        bridgeId,
        host,
        version,
        capabilities == null ? null : JSON.stringify(capabilities),
        sessions == null ? null : JSON.stringify(sessions),
        role,
        actions == null ? null : JSON.stringify(actions),
        events == null ? null : JSON.stringify(events),
        modes == null ? null : JSON.stringify(modes),
        now,
      );
    return this.getBridge(bridgeId);
  }

  getBridge(bridgeId, { now } = {}) {
    if (now !== undefined) this.refreshTimeState({ now });
    const row = this.db.prepare('SELECT * FROM bridges WHERE bridgeId = ?').get(bridgeId);
    if (!row) return null;
    return {
      bridgeId: row.bridgeId,
      host: row.host,
      version: row.version ?? null,
      capabilities: parseJson(row.capabilities, null),
      sessions: parseJson(row.sessions, null),
      role: row.role ?? null,
      actions: parseJson(row.actions, null),
      events: parseJson(row.events, null),
      modes: parseJson(row.modes, null),
      hostPid: row.hostPid ?? null,
      hostStartedAt: row.hostStartedAt ?? null,
      lastSeen: row.lastSeen,
      online: Boolean(row.online),
    };
  }

  /**
   * 记录桥报来的宿主主进程 pid。pid 和上次不同 → 宿主重启过，hostStartedAt 记为 now；
   * 第一次见到（之前没有 pid）不知道宿主何时启动，hostStartedAt 留空。
   * 返回 { restarted, hostStartedAt }。
   */
  noteBridgeHostPid({ bridgeId, hostPid, now = Date.now() }) {
    const row = this.db.prepare('SELECT hostPid, hostStartedAt FROM bridges WHERE bridgeId = ?').get(bridgeId);
    if (!row) return { restarted: false, hostStartedAt: null };
    const restarted = row.hostPid != null && row.hostPid !== hostPid;
    const hostStartedAt = restarted ? now : (row.hostPid == null ? null : row.hostStartedAt ?? null);
    this.db.prepare('UPDATE bridges SET hostPid = ?, hostStartedAt = ? WHERE bridgeId = ?')
      .run(hostPid, hostStartedAt, bridgeId);
    return { restarted, hostStartedAt };
  }

  listBridges({ now } = {}) {
    if (now !== undefined) this.refreshTimeState({ now });
    return this.db
      .prepare('SELECT * FROM bridges ORDER BY lastSeen DESC')
      .all()
      .map((row) => ({
        bridgeId: row.bridgeId,
        host: row.host,
        version: row.version ?? null,
        capabilities: parseJson(row.capabilities, null),
        sessions: parseJson(row.sessions, null),
        role: row.role ?? null,
        actions: parseJson(row.actions, null),
        events: parseJson(row.events, null),
        modes: parseJson(row.modes, null),
        hostStartedAt: row.hostStartedAt ?? null,
        lastSeen: row.lastSeen,
        online: Boolean(row.online),
      }));
  }

  /** 每个宿主还在排队（没人领）的任务：条数和最老的入队时刻；只算入队超过 olderThanMs 且没过期的。 */
  queuedByHost({ now = Date.now(), olderThanMs = 0 } = {}) {
    return this.db
      .prepare(
        `SELECT host, COUNT(*) AS queued, MIN(createdAt) AS oldestAt FROM tasks
         WHERE status = ? AND createdAt <= ? AND expiresAt > ? GROUP BY host`,
      )
      .all(STATUS.QUEUED, now - olderThanMs, now)
      .map((r) => ({ host: r.host, queued: Number(r.queued), oldestAt: Number(r.oldestAt) }));
  }

  /**
   * 每个会话还在排队（没人领）、没过期、且带明确会话引用的 create/send 任务数。
   * 管理页会话列表的「排队」用它：已领取、已结束（含宿主回执 queued 的历史记录）、
   * 没有会话引用的宿主级任务都不算。
   */
  queuedBySession({ now = Date.now() } = {}) {
    return this.db
      .prepare(
        `SELECT sessionRef, COUNT(*) AS queued FROM tasks
          WHERE status = ? AND action IN ('create', 'send')
            AND sessionRef IS NOT NULL AND expiresAt > ?
          GROUP BY sessionRef`,
      )
      .all(STATUS.QUEUED, now)
      .map((r) => ({ sessionRef: r.sessionRef, queued: Number(r.queued) }));
  }

  /** 管理页「测一下」没等到桥领走的任务：还在排队就作废，不留到桥上线后再执行。 */
  expireQueuedTask(taskId, { now = Date.now() } = {}) {
    return this.db
      .prepare('UPDATE tasks SET status = ?, finishedAt = ? WHERE taskId = ? AND status = ?')
      .run(STATUS.EXPIRED, now, taskId, STATUS.QUEUED).changes > 0;
  }

  markBridgesOffline({ now = Date.now(), timeoutMs } = {}) {
    const t = timeoutMs ?? this.config.onlineTimeoutMs;
    return this.db
      .prepare('UPDATE bridges SET online = 0 WHERE online = 1 AND lastSeen < ?')
      .run(now - t).changes;
  }

  // ---- events -------------------------------------------------------------
  appendEvent({ type, sessionRef = null, at = Date.now(), data = null, recvAt = at }) {
    const info = this.db
      .prepare('INSERT INTO events (type, sessionRef, at, data, recvAt) VALUES (?, ?, ?, ?, ?)')
      .run(type, sessionRef, at, data == null ? null : JSON.stringify(data), recvAt);
    return Number(info.lastInsertRowid);
  }

  listEvents({ since = 0, limit = 200 } = {}) {
    return this.db
      .prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?')
      .all(since, limit)
      .map((row) => ({
        id: row.id,
        type: row.type,
        sessionRef: row.sessionRef ?? null,
        at: row.at,
        data: parseJson(row.data, null),
        wake: row.wake ?? null,
        wakeDetail: parseJson(row.wakeDetail, null),
      }));
  }

  /** 最近 limit 条事件（新→旧），管理页用。 */
  /** 最近的转发（create/send 任务），新→旧；管理页时间线用。 */
  recentForwards({ limit = 200 } = {}) {
    return this.db
      .prepare("SELECT * FROM tasks WHERE action IN ('create', 'send') ORDER BY createdAt DESC LIMIT ?")
      .all(limit)
      .map(toTask);
  }

  /**
   * 回报该送给谁：送进这个会话的最近一条已送达转发（hub 代送的回报/提问不算）。
   * 那条转发带发送方会话（别的会话直接发来的）就送回那个会话，否则（webhook 接入方 发的、
   * 太久以前的、没有）返回 null，由调用方按发送方定（webhook 接入方 或用户）。
   */
  lastForwardInto(sessionRef, { now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
    if (!sessionRef) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
          WHERE action IN ('create', 'send') AND peerKind IS NULL AND ok = 1
            AND (sessionRef = ? OR json_extract(result, '$.session') = ?)
            AND createdAt >= ?
          ORDER BY createdAt DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionRef, sessionRef, now - maxAgeMs);
    return toTask(row);
  }

  /** 经 hub 的全部转发（0.4.0 起不分角色，含 hub 代送的回报/提问/提醒/给用户的转告），新→旧。 */
  peerForwards({ limit = 200 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE action IN ('create', 'send')
          ORDER BY createdAt DESC, rowid DESC LIMIT ?`,
      )
      .all(limit)
      .map(toTask);
  }

  recentEvents({ limit = 200 } = {}) {
    return this.db
      .prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?')
      .all(limit)
      .map((row) => ({
        id: row.id,
        type: row.type,
        sessionRef: row.sessionRef ?? null,
        at: row.at,
        data: parseJson(row.data, null),
        wake: row.wake ?? null,
        wakeDetail: parseJson(row.wakeDetail, null),
      }));
  }

  setEventWake(eventId, wake, detail = null) {
    if (!Number.isInteger(eventId)) return;
    this.db
      .prepare('UPDATE events SET wake = ?, wakeDetail = ? WHERE id = ?')
      .run(wake, Array.isArray(detail) && detail.length ? JSON.stringify(detail) : null, eventId);
  }

  // ---- webhook_queue（票02：入队、补发、退避、到期放弃）-------------------
  enqueueWebhook({
    sourceEventId = null,
    dedupeKey = null,
    payload = null,
    now = Date.now(),
    dueAt = now,
    nextSendAt = now,
    attempts = 0,
  }) {
    const info = this.db
      .prepare(
        `INSERT INTO webhook_queue
           (sourceEventId, dedupeKey, payload, createdAt, dueAt, nextSendAt, attempts, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sourceEventId,
        dedupeKey,
        payload == null ? null : JSON.stringify(payload),
        now,
        dueAt,
        nextSendAt,
        Math.max(0, Math.floor(attempts)),
        'queued',
      );
    return Number(info.lastInsertRowid);
  }

  /**
   * 同一防抖键已排队未发出的项（票02 设计决定 6：重复事件不生平行项，
   * 失败重试同一队列项）。found 即合并目标。
   */
  findQueuedWebhookByKey(dedupeKey) {
    if (typeof dedupeKey !== 'string' || dedupeKey.length === 0) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM webhook_queue WHERE dedupeKey = ? AND status = ? ORDER BY id ASC LIMIT 1`,
      )
      .get(dedupeKey, 'queued');
    return row ? this._toWebhookItem(row) : null;
  }

  _toWebhookItem(row) {
    return {
      id: row.id,
      sourceEventId: row.sourceEventId ?? null,
      dedupeKey: row.dedupeKey ?? null,
      payload: parseJson(row.payload, null),
      createdAt: row.createdAt,
      dueAt: row.dueAt,
      nextSendAt: row.nextSendAt,
      attempts: row.attempts,
      status: row.status,
      sentAt: row.sentAt ?? null,
    };
  }

  listDueWebhooks({ now = Date.now(), limit = 20 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM webhook_queue
          WHERE status = ? AND nextSendAt <= ? AND dueAt > ?
          ORDER BY nextSendAt ASC LIMIT ?`,
      )
      .all('queued', now, now, limit)
      .map((row) => this._toWebhookItem(row));
  }

  /** 到达 24h 截止（自首次入队算起）的未发出项标记 abandoned；返回被放弃项。 */
  expireDueWebhooks({ now = Date.now(), limit = 100 } = {}) {
    return this._transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM webhook_queue WHERE status = ? AND dueAt <= ? ORDER BY id ASC LIMIT ?`,
        )
        .all('queued', now, limit);
      const update = this.db.prepare(
        `UPDATE webhook_queue SET status = ? WHERE id = ? AND status = ?`,
      );
      const abandoned = [];
      for (const row of rows) {
        if (update.run('abandoned', row.id, 'queued').changes === 1) {
          abandoned.push(this._toWebhookItem(row));
        }
      }
      return abandoned;
    });
  }

  markWebhookSent(id, { now = Date.now() } = {}) {
    this.db
      .prepare(`UPDATE webhook_queue SET status = ?, sentAt = ? WHERE id = ? AND status = ?`)
      .run('sent', now, id, 'queued');
  }

  /** 发送失败：次数 +1、按调用方给的退避推迟；不重置 createdAt/dueAt。 */
  markWebhookFailed(id, { now = Date.now(), nextSendAt } = {}) {
    this.db
      .prepare(
        `UPDATE webhook_queue
            SET attempts = attempts + 1, nextSendAt = ?
          WHERE id = ? AND status = ?`,
      )
      .run(nextSendAt ?? now, id, 'queued');
  }

  /**
   * 指定 4xx 有限重试耗尽 → 受控终态 gave-up。仅从此前 queued 迁移；
   * listDueWebhooks / expireDueWebhooks 只认 queued，故后续 pump（含重启后）跳过。
   * attempts 由调用方给出最终发送次数（不含 URL/key/异常原文）。
   */
  markWebhookGaveUp(id, { now = Date.now(), attempts } = {}) {
    return this.db
      .prepare(
        `UPDATE webhook_queue SET status = ?, attempts = ?, nextSendAt = ?
          WHERE id = ? AND status = ?`,
      )
      .run(
        'gave-up',
        Number.isInteger(attempts) ? attempts : 0,
        now,
        id,
        'queued',
      ).changes;
  }

  // ---- watched_sessions：订阅（会话停下/等处理时叫醒谁）-----------------------
  /**
   * 新增或覆盖一条订阅。一个会话可被多方订阅，每个订阅者一条：subscriber 是
   * 'dispatcher'（调度员，走 webhook）或某个会话引用（claude:… / zcode:…，hub 把提醒送进那个会话）。
   * on ⊆ {done, attention}，缺省 ['done']；
   * once=true 时：订阅含 done 则在第一次「做完」后结束，否则在第一次叫醒后结束。
   */
  watchSession({ sessionRef, subscriber = 'webhook', on = ['done'], once = false, now = Date.now() }) {
    const set = new Set(on);
    const onDone = set.has('done') ? 1 : 0;
    const onAttention = set.has('attention') ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO watched_sessions (sessionRef, subscriber, createdAt, onDone, onAttention, once)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sessionRef, subscriber) DO UPDATE SET
           onDone = excluded.onDone, onAttention = excluded.onAttention, once = excluded.once`,
      )
      .run(sessionRef, subscriber, now, onDone, onAttention, once ? 1 : 0);
    return {
      sessionRef, subscriber, watched: true, on: [...set].filter((k) => k === 'done' || k === 'attention'), once: Boolean(once),
    };
  }

  /** 某订阅者对这个会话的订阅（缺省调度员的）；没有返回 null。 */
  getSubscription(sessionRef, subscriber = 'webhook') {
    return subscriptionOf(
      this.db
        .prepare('SELECT * FROM watched_sessions WHERE sessionRef = ? AND subscriber = ?')
        .get(sessionRef, subscriber),
    );
  }

  /** 这个会话的全部订阅（各订阅者一条，先订先列）。 */
  listSubscriptions(sessionRef) {
    return this.db
      .prepare('SELECT * FROM watched_sessions WHERE sessionRef = ? ORDER BY createdAt ASC, rowid ASC')
      .all(sessionRef)
      .map(subscriptionOf);
  }

  /**
   * 去重：本轮（该会话上一个 idle 事件之后、本 idle 事件之前）是否已有
   * agent.ask / agent.notify 叫醒过 webhook 接入方。maxAgeMs 防止漏报 idle 时把很久以前的
   * 主动汇报算进本轮。
   */
  agentWokeThisTurn({
    sessionRef, idleEventId, subscriber = 'webhook', now = Date.now(), maxAgeMs = 6 * 60 * 60 * 1000,
  }) {
    if (!sessionRef || !Number.isInteger(idleEventId)) return false;
    // webhook：送 webhook 的 notify/ask 才算（旧记录没有 to、也没 routedTo 的按 webhook）；
    // user：送用户收件箱的；会话订阅者：送进它那个会话的。
    const sub = subscriber === 'dispatcher' ? 'webhook' : subscriber;
    const row = this.db
      .prepare(
        `SELECT 1 FROM events
          WHERE sessionRef = ? AND type IN ('agent.ask', 'agent.notify')
            AND (CASE WHEN ? = 'webhook' THEN (json_extract(data, '$.to') = 'webhook'
                                          OR (json_extract(data, '$.to') IS NULL AND json_extract(data, '$.routedTo') IS NULL))
                      WHEN ? = 'user' THEN json_extract(data, '$.to') = 'user'
                      ELSE json_extract(data, '$.routedTo') = ? END)
            AND id < ? AND at >= ?
            AND id > COALESCE((SELECT MAX(id) FROM events
                                WHERE sessionRef = ? AND type = 'session.idle' AND id < ?
                                  AND COALESCE(json_extract(data, '$.background'), 0) = 0), 0)
          LIMIT 1`,
      )
      .get(sessionRef, sub, sub, sub, idleEventId, now - maxAgeMs, sessionRef, idleEventId);
    return Boolean(row);
  }

  /** 会话最近一次状态事件（idle / needs_attention）与最近一次 agent 主动事件。 */
  sessionState(sessionRef) {
    const pick = (types) => {
      const row = this.db
        .prepare(
          `SELECT * FROM events WHERE sessionRef = ? AND type IN (${types.map(() => '?').join(',')})
            ORDER BY id DESC LIMIT 1`,
        )
        .get(sessionRef, ...types);
      return row
        ? { id: row.id, type: row.type, at: row.at, recvAt: row.recvAt ?? row.at, data: parseJson(row.data, null) }
        : null;
    };
    return {
      lastEvent: pick(['session.idle', 'session.needs_attention']),
      lastAgentEvent: pick(['agent.ask', 'agent.notify']),
    };
  }

  /**
   * 会话在最近一次停下（afterEventId / afterAt）之后有没有又动起来：用户在里面输入、它自己发了
   * notify/ask、或有 create/send/answer 成功送进了它。返回最近的一条 { at, via } 或 null。
   * 宿主只在停下时报事件，重新开始跑没有事件，靠这些迹象推断。
   */
  lastResumeAfter(sessionRef, { afterEventId = 0, afterAt = 0 } = {}) {
    const ev = this.db
      .prepare(
        `SELECT type, COALESCE(recvAt, at) AS at FROM events
          WHERE sessionRef = ? AND id > ? AND type IN ('user.input', 'agent.ask', 'agent.notify')
          ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionRef, afterEventId);
    const task = this.db
      .prepare(
        `SELECT action, COALESCE(finishedAt, createdAt) AS at FROM tasks
          WHERE action IN ('create', 'send', 'answer') AND ok = 1
            AND (sessionRef = ? OR json_extract(result, '$.session') = ?)
            AND COALESCE(finishedAt, createdAt) > ?
          ORDER BY COALESCE(finishedAt, createdAt) DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionRef, sessionRef, afterAt);
    const a = ev ? { at: ev.at, via: ev.type === 'user.input' ? 'user-input' : 'agent' } : null;
    const b = task ? { at: task.at, via: task.action === 'answer' ? 'answered' : 'delivered' } : null;
    if (!a) return b;
    if (!b) return a;
    return a.at >= b.at ? a : b;
  }

  /**
   * 订阅了 done、最近一次状态事件是「暂停等后台」（idle 且 background>0）、
   * 且已停在那里超过 olderThanMs 的会话。用于暂停兜底叫醒。
   */
  /**
   * 停下等后台已久、之后再没新状态事件的会话（每会话只看最近一次状态事件）。
   * 兜底叫醒过（wake 以 stale- 开头）的不再列出，重启 hub 也不会重复叫醒。
   * all=true 时连没订阅的也列出（只用于复查纠正状态，不叫醒），只看 maxAgeMs 内的。
   */
  listStalePaused({ now = Date.now(), olderThanMs, all = false, maxAgeMs = 3 * 24 * 60 * 60 * 1000 }) {
    return this.db
      .prepare(
        `SELECT e.id AS id, e.sessionRef AS sessionRef, e.at AS at, e.data AS data,
                EXISTS (SELECT 1 FROM watched_sessions w WHERE w.sessionRef = e.sessionRef AND w.onDone = 1) AS watched
           FROM (SELECT sessionRef, MAX(id) AS id FROM events
                  WHERE sessionRef IS NOT NULL AND type IN ('session.idle', 'session.needs_attention')
                  GROUP BY sessionRef) last
           JOIN events e ON e.id = last.id
          WHERE e.type = 'session.idle'
            AND COALESCE(json_extract(e.data, '$.kind'), '') <> 'error'
            AND COALESCE(json_extract(e.data, '$.background'), 0) > 0
            AND COALESCE(e.wake, '') NOT LIKE ?
            AND e.at <= ? AND e.at >= ?
            AND (? = 1 OR watched = 1)`,
      )
      // 兜底跳过所有 stale-*；复查只跳过已复查纠正过的（兜底叫醒过的仍可被复查纠正状态）。
      .all(all ? 'stale-resolved' : 'stale-%', now - olderThanMs, all ? now - maxAgeMs : 0, all ? 1 : 0)
      .map((r) => ({
        eventId: r.id,
        sessionRef: r.sessionRef,
        at: r.at,
        data: parseJson(r.data, null),
        subscribed: Boolean(r.watched),
      }));
  }

  /** 取消某订阅者的订阅（缺省调度员的）；all=true 取消这个会话的全部订阅。 */
  unwatchSession({ sessionRef, subscriber = 'webhook', all = false }) {
    const info = all
      ? this.db.prepare('DELETE FROM watched_sessions WHERE sessionRef = ?').run(sessionRef)
      : this.db.prepare('DELETE FROM watched_sessions WHERE sessionRef = ? AND subscriber = ?').run(sessionRef, subscriber);
    return { sessionRef, subscriber: all ? null : subscriber, watched: false, removed: Number(info.changes) };
  }

  isSessionWatched(sessionRef) {
    const row = this.db
      .prepare('SELECT 1 FROM watched_sessions WHERE sessionRef = ?')
      .get(sessionRef);
    return Boolean(row);
  }

  listWatchedSessions() {
    return this.db
      .prepare('SELECT * FROM watched_sessions ORDER BY createdAt ASC, rowid ASC')
      .all()
      .map(subscriptionOf);
  }

  // ---- 0.4.0 防死循环：对话链、来回次数、扣下的消息 ------------------------
  /** 用户最近一次在这个会话里亲手输入（user.input）的时刻；没有返回 0。 */
  lastUserInputAt(sessionRef) {
    const row = this.db
      .prepare(`SELECT MAX(COALESCE(recvAt, at)) AS at FROM events WHERE sessionRef = ? AND type = 'user.input'`)
      .get(sessionRef);
    return Number(row?.at ?? 0) || 0;
  }

  /**
   * 能叫起这个会话一轮的最近一条已送达消息：create / send、回报、提问，
   * 不含订阅提醒（done / attention）和给用户的转告。用来判定会话 X 现在发出的消息接哪条链。
   * 传入 from 时只看该发送方送进来的最近一条（用于按会话对独立分链，防止其他会话的高跳数串链）。
   */
  lastTriggerInto(sessionRef, { from = null } = {}) {
    let sql = `SELECT * FROM tasks
          WHERE action IN ('create', 'send') AND ok = 1
            AND (sessionRef = ? OR json_extract(result, '$.session') = ?)
            AND COALESCE(peerKind, '') NOT IN ('user-notice', 'done', 'attention')`;
    const args = [sessionRef, sessionRef];
    if (from) {
      sql += ` AND COALESCE(fromAddr, fromSession) = ?`;
      args.push(from);
    }
    sql += ` ORDER BY COALESCE(finishedAt, createdAt) DESC, rowid DESC LIMIT 1`;
    const row = this.db.prepare(sql).get(...args);
    return toTask(row);
  }

  /** 一条链里最近一条已送达的消息（webhook 接入方带 --chain 接上原链时用）。 */
  lastInChain(chainId) {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks WHERE chainId = ? AND ok = 1
          ORDER BY COALESCE(finishedAt, createdAt) DESC, rowid DESC LIMIT 1`,
      )
      .get(chainId);
    return toTask(row);
  }

  /**
   * 送进这个会话的最近一条已送达消息（不含给用户的转告）；since 之后送达的才算。
   * 用来判定会话 X 现在发出的消息属于哪条链。
   */
  lastDeliveredInto(sessionRef, { since = 0 } = {}) {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
          WHERE action IN ('create', 'send') AND ok = 1
            AND (sessionRef = ? OR json_extract(result, '$.session') = ?)
            AND COALESCE(peerKind, '') <> 'user-notice'
            AND COALESCE(finishedAt, createdAt) > ?
          ORDER BY COALESCE(finishedAt, createdAt) DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionRef, sessionRef, since);
    return toTask(row);
  }

  /** 两个会话之间 since 之后互发的条数（订阅提醒与给用户的转告不算；宿主原生互发 peer.message 也算）。 */
  countPairSince(a, b, since) {
    const t = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks
          WHERE action IN ('create', 'send') AND createdAt >= ?
            AND COALESCE(peerKind, '') NOT IN ('done', 'attention', 'user-notice')
            AND ((fromSession = ? AND sessionRef = ?) OR (fromSession = ? AND sessionRef = ?))`,
      )
      .get(since, a, b, b, a);
    const e = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM events
          WHERE type = 'peer.message' AND COALESCE(recvAt, at) >= ?
            AND ((sessionRef = ? AND json_extract(data, '$.from') = ?) OR (sessionRef = ? AND json_extract(data, '$.from') = ?))`,
      )
      .get(since, a, b, b, a);
    return Number(t?.n ?? 0) + Number(e?.n ?? 0);
  }

  /** 一个会话 since 之后向外发的条数（订阅提醒与给用户的转告不算）。 */
  countSentSince(sessionRef, since) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks
          WHERE action IN ('create', 'send') AND fromSession = ? AND createdAt >= ?
            AND COALESCE(peerKind, '') NOT IN ('done', 'attention', 'user-notice')`,
      )
      .get(sessionRef, since);
    return Number(row?.n ?? 0);
  }

  /** 放行扣下的消息：held → queued，立即可派发。返回任务；不是 held 返回 null。 */
  releaseHeld(taskId, { now = Date.now() } = {}) {
    const info = this.db
      .prepare('UPDATE tasks SET status = ?, nextDispatchAt = ?, expiresAt = ? WHERE taskId = ? AND status = ?')
      .run(STATUS.QUEUED, now, now + this.config.taskLifetimeMs, taskId, STATUS.HELD);
    return info.changes === 1 ? this.getTask(taskId) : null;
  }

  /** 丢弃扣下的消息：held → failed（dropped）。 */
  dropHeld(taskId, { now = Date.now() } = {}) {
    const info = this.db
      .prepare('UPDATE tasks SET status = ?, ok = 0, errorCode = ?, finishedAt = ? WHERE taskId = ? AND status = ?')
      .run(STATUS.FAILED, 'dropped', now, taskId, STATUS.HELD);
    return info.changes === 1 ? this.getTask(taskId) : null;
  }

  heldTasks({ limit = 200 } = {}) {
    return this.db
      .prepare('SELECT * FROM tasks WHERE status = ? ORDER BY createdAt DESC LIMIT ?')
      .all(STATUS.HELD, limit)
      .map(toTask);
  }

  // ---- 0.4.0 用户自定义身份 -------------------------------------------------
  listIdentities() {
    return this.db.prepare('SELECT * FROM identities ORDER BY name').all().map(toIdentity);
  }

  setIdentity({ name, renameFrom = null, aliases = [], target = null, description = null, now = Date.now() }) {
    const jsonAliases = JSON.stringify(aliases);
    if (renameFrom && renameFrom !== name) {
      const updated = this.db
        .prepare(
          `UPDATE identities SET name = ?, aliases = ?, target = ?, description = ?, updatedAt = ?
            WHERE name = ?`,
        )
        .run(name, jsonAliases, target, description, now, renameFrom);
      if (Number(updated.changes) > 0) {
        return toIdentity(this.db.prepare('SELECT * FROM identities WHERE name = ?').get(name));
      }
    }
    this.db
      .prepare(
        `INSERT INTO identities (name, aliases, target, description, updatedAt) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET aliases = excluded.aliases, target = excluded.target,
           description = excluded.description, updatedAt = excluded.updatedAt`,
      )
      .run(name, jsonAliases, target, description, now);
    return toIdentity(this.db.prepare('SELECT * FROM identities WHERE name = ?').get(name));
  }

  removeIdentity(name) {
    return Number(this.db.prepare('DELETE FROM identities WHERE name = ?').run(name).changes);
  }

  // ---- 0.4.0 给用户的消息 ----------------------------------------------------
  addNotice({
    kind, from = null, session = null, text = '', eventId = null, taskId = null, chainId = null, now = Date.now(),
  }) {
    const info = this.db
      .prepare(
        `INSERT INTO user_notices (kind, fromAddr, sessionRef, text, status, createdAt, eventId, taskId, chainId)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(kind, from, session, text, now, eventId, taskId, chainId);
    return this.getNotice(Number(info.lastInsertRowid));
  }

  getNotice(id) {
    return toNotice(this.db.prepare('SELECT * FROM user_notices WHERE id = ?').get(id));
  }

  listNotices({ status = null, limit = 100 } = {}) {
    const rows = status === 'open'
      ? this.db.prepare("SELECT * FROM user_notices WHERE status <> 'done' ORDER BY id DESC LIMIT ?").all(limit)
      : status
        ? this.db.prepare('SELECT * FROM user_notices WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, limit)
        : this.db.prepare('SELECT * FROM user_notices ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map(toNotice);
  }

  markNoticeNotified(id, { to, now = Date.now() }) {
    this.db
      .prepare(
        `UPDATE user_notices SET status = 'notified', notifiedTo = ?, notifiedAt = ?, attempts = attempts + 1
          WHERE id = ? AND status <> 'done'`,
      )
      .run(to, now, id);
    return this.getNotice(id);
  }

  markNoticeDone(id, { by, now = Date.now() }) {
    const info = this.db
      .prepare(`UPDATE user_notices SET status = 'done', doneAt = ?, doneBy = ? WHERE id = ? AND status <> 'done'`)
      .run(now, by, id);
    return info.changes === 1 ? this.getNotice(id) : null;
  }

  /** 转告进 session 之后，用户在那个会话里又亲手输入了：这些消息都算用户看到了。 */
  noticesNotifiedTo(address) {
    return this.db
      .prepare("SELECT * FROM user_notices WHERE status = 'notified' AND notifiedTo = ?")
      .all(address)
      .map(toNotice);
  }

  noticeByTask(taskId) {
    return toNotice(this.db.prepare('SELECT * FROM user_notices WHERE taskId = ? ORDER BY id DESC LIMIT 1').get(taskId));
  }

  /** 用户最近亲手输入过的地方：{ address, at, host }；since 之前的不算。 */
  lastUserInput({ since = 0 } = {}) {
    const row = this.db
      .prepare(
        `SELECT sessionRef, COALESCE(recvAt, at) AS at, data FROM events
          WHERE type = 'user.input' AND COALESCE(recvAt, at) >= ?
          ORDER BY COALESCE(recvAt, at) DESC, id DESC LIMIT 1`,
      )
      .get(since);
    if (!row) return null;
    const data = parseJson(row.data, null);
    const address = row.sessionRef ?? (data && data.address === 'webhook' ? 'webhook' : null);
    return address ? { address, at: row.at } : null;
  }

  // ---- 叫醒门槛与 awaitingIdle 收尾（票02 02.4，主管裁定）------------------
  /**
   * 清除该会话全部 awaitingIdle（一次 idle/needs_attention 事件收尾多个
   * 排队任务）。返回清除的行数。
   */
  clearAwaitingIdle(sessionRef) {
    return this.db
      .prepare('UPDATE tasks SET awaitingIdle = 0 WHERE sessionRef = ? AND awaitingIdle = 1')
      .run(sessionRef).changes;
  }

  /**
   * idle 叫醒门槛：该会话有 queued/claimed 任务 ∨ 有 awaitingIdle ∨ 在关注
   * 列表，三者任一成立即应叫醒；全部不成立则不叫醒。
   */
  /** 有没有还没送进这个会话的输入（排队或已领取的 create / send）；读会话之类的任务不算。 */
  hasPendingInput(sessionRef) {
    return Boolean(this.db
      .prepare(`SELECT 1 FROM tasks WHERE sessionRef = ? AND status IN (?, ?) AND action IN ('create', 'send') LIMIT 1`)
      .get(sessionRef, STATUS.QUEUED, STATUS.CLAIMED));
  }

  sessionWakeInterest(sessionRef) {
    const active = this.db
      .prepare(
        `SELECT 1 FROM tasks WHERE sessionRef = ? AND status IN (?, ?) LIMIT 1`,
      )
      .get(sessionRef, STATUS.QUEUED, STATUS.CLAIMED);
    const awaiting = this.db
      .prepare('SELECT 1 FROM tasks WHERE sessionRef = ? AND awaitingIdle = 1 LIMIT 1')
      .get(sessionRef);
    return {
      hasActiveTask: Boolean(active),
      hasAwaitingIdle: Boolean(awaiting),
      watched: this.isSessionWatched(sessionRef),
    };
  }
}

export default Store;
