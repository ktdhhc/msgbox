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
import { DEFAULTS, STATUS, isTerminalStatus } from './protocol.js';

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
  status        TEXT NOT NULL
);
`;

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
  }

  close() {
    // node:sqlite 在已关闭的库上再次 close 会抛 ERR_INVALID_STATE；
    // 重启测试里会先 stop 再 stop，这里做幂等。
    try {
      this.db.close();
    } catch {
      /* 已关闭 */
    }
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

  // ---- tasks --------------------------------------------------------------
  submitTask({
    host,
    action,
    input,
    sessionRef = null,
    requestId = randomUUID(),
    now = Date.now(),
  }) {
    const expiresAt = now + this.config.taskLifetimeMs;
    this.db
      .prepare(
        `INSERT INTO tasks
           (taskId, host, action, input, status, requestId, sessionRef,
            createdAt, expiresAt, nextDispatchAt, retries)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        randomUUID(),
        host,
        action,
        JSON.stringify(input ?? {}),
        STATUS.QUEUED,
        requestId,
        sessionRef,
        now,
        expiresAt,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE rowid = last_insert_rowid()')
      .get();
    return toTask(row);
  }

  getTask(taskId) {
    return toTask(this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId));
  }

  listTasks({ status, host, limit = 200 } = {}) {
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
      // 1) 总寿命到期 → expired（含 claimed，避免超时重派把超期任务复活）。
      this.db
        .prepare(
          `UPDATE tasks SET status = ?, finishedAt = ?
           WHERE status IN (?, ?) AND expiresAt <= ? AND finishedAt IS NULL`,
        )
        .run(STATUS.EXPIRED, now, STATUS.QUEUED, STATUS.CLAIMED, now);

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
        const placeholders = sessions.map(() => '?').join(',');
        sql += ` AND sessionRef IN (${placeholders})`;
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
      const row = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
      if (!row) return { status: 'not-found' };
      if (isTerminalStatus(row.status)) return { status: 'already-terminal', task: toTask(row) };
      if (requestId != null && requestId !== row.requestId) {
        return { status: 'ignored-attempt-mismatch', task: toTask(row) };
      }

      const setAwaitingIdle =
        ok && (row.action === 'create' || row.action === 'send') && row.sessionRef ? 1 : 0;
      this.db
        .prepare(
          `UPDATE tasks
              SET status = ?, ok = ?, result = ?, errorCode = ?, finishedAt = ?,
                  awaitingIdle = ?, claimedBy = NULL
            WHERE taskId = ? AND status NOT IN (?, ?, ?)`,
        )
        .run(
          ok ? STATUS.DONE : STATUS.FAILED,
          ok ? 1 : 0,
          result == null ? null : JSON.stringify(result),
          errorCode,
          now,
          setAwaitingIdle,
          taskId,
          STATUS.DONE,
          STATUS.FAILED,
          STATUS.EXPIRED,
        );
      const current = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
      return { status: 'completed', task: toTask(current) };
    });
  }

  /**
   * 冷启动重试：换新 requestId、retries+1、延迟再派发。
   * 不重置 createdAt/expiresAt；达到上限则标记 failed 终态。
   */
  retryTaskWithNewRequestId({ taskId, now = Date.now(), delayMs } = {}) {
    const delay = delayMs ?? this.config.coldStartRetryDelayMs;
    return this._transaction(() => {
      const row = this.db.prepare('SELECT * FROM tasks WHERE taskId = ?').get(taskId);
      if (!row) return { status: 'not-found' };
      if (isTerminalStatus(row.status)) return { status: 'already-terminal', task: toTask(row) };

      if (row.retries >= this.config.maxRetries) {
        this.db
          .prepare(
            `UPDATE tasks SET status = ?, ok = 0, errorCode = ?, finishedAt = ?,
                    claimedBy = NULL
             WHERE taskId = ? AND status NOT IN (?, ?, ?)`,
          )
          .run(
            STATUS.FAILED,
            'retry-exhausted',
            now,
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
  upsertBridge({ bridgeId, host, version = null, capabilities = null, sessions = null, now = Date.now() }) {
    this.db
      .prepare(
        `INSERT INTO bridges (bridgeId, host, version, capabilities, sessions, lastSeen, online)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(bridgeId) DO UPDATE SET
           host = excluded.host,
           version = excluded.version,
           capabilities = excluded.capabilities,
           sessions = excluded.sessions,
           lastSeen = excluded.lastSeen,
           online = 1`,
      )
      .run(
        bridgeId,
        host,
        version,
        capabilities == null ? null : JSON.stringify(capabilities),
        sessions == null ? null : JSON.stringify(sessions),
        now,
      );
    return this.getBridge(bridgeId);
  }

  getBridge(bridgeId) {
    const row = this.db.prepare('SELECT * FROM bridges WHERE bridgeId = ?').get(bridgeId);
    if (!row) return null;
    return {
      bridgeId: row.bridgeId,
      host: row.host,
      version: row.version ?? null,
      capabilities: parseJson(row.capabilities, null),
      sessions: parseJson(row.sessions, null),
      lastSeen: row.lastSeen,
      online: Boolean(row.online),
    };
  }

  listBridges() {
    return this.db
      .prepare('SELECT * FROM bridges ORDER BY lastSeen DESC')
      .all()
      .map((row) => ({
        bridgeId: row.bridgeId,
        host: row.host,
        version: row.version ?? null,
        capabilities: parseJson(row.capabilities, null),
        sessions: parseJson(row.sessions, null),
        lastSeen: row.lastSeen,
        online: Boolean(row.online),
      }));
  }

  markBridgesOffline({ now = Date.now(), timeoutMs } = {}) {
    const t = timeoutMs ?? this.config.onlineTimeoutMs;
    return this.db
      .prepare('UPDATE bridges SET online = 0 WHERE online = 1 AND lastSeen < ?')
      .run(now - t).changes;
  }

  // ---- events -------------------------------------------------------------
  appendEvent({ type, sessionRef = null, at = Date.now(), data = null }) {
    const info = this.db
      .prepare('INSERT INTO events (type, sessionRef, at, data) VALUES (?, ?, ?, ?)')
      .run(type, sessionRef, at, data == null ? null : JSON.stringify(data));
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
      }));
  }

  // ---- webhook_queue（票02 实现发送；此处仅建表与最小入队）----------------
  enqueueWebhook({
    sourceEventId = null,
    dedupeKey = null,
    payload = null,
    now = Date.now(),
    dueAt = now,
    nextSendAt = now,
  }) {
    const info = this.db
      .prepare(
        `INSERT INTO webhook_queue
           (sourceEventId, dedupeKey, payload, createdAt, dueAt, nextSendAt, attempts, status)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        sourceEventId,
        dedupeKey,
        payload == null ? null : JSON.stringify(payload),
        now,
        dueAt,
        nextSendAt,
        'queued',
      );
    return Number(info.lastInsertRowid);
  }
}

export default Store;
