// logging.test.js — H9/02.7 哨兵扫描：专用标记作 prompt、会话正文、hub 令牌、
// webhook URL 与密钥，覆盖成功、HTTP 失败、超时、连接异常；扫描本轮日志
// 零命中标记，且日志仍有动作、引用与受控错误码。全程本地假 webhook。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { startHub } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { startFakeWebhook } from './helpers/fake-webhook.js';

// 哨兵标记（02.7）：任何一项都不允许出现在日志中。
const MARKERS = {
  prompt: 'PROMPT-SENTINEL-a11c',
  sessionContent: 'CONTENT-SENTINEL-b22d',
  token: 'TOKEN-SENTINEL-c33e5f6a7b8c9d0e1f2a3b4c5d6e7f80',
  url: 'URL-SENTINEL-d44f',
  key: 'KEY-SENTINEL-e55a',
  askMessage: 'ASK-SENTINEL-f66b',
  notifyMessage: 'NOTIFY-SENTINEL-g77c',
  // 摘要哨兵：notify 摘要取调用方文本（去 Cc + 截 200），仍不得进日志。
  notifySummary: 'NOTIFY-SUMMARY-SENTINEL-h88d',
};

const SESSION_A = 'zcode:SELFTEST-log-a'; // webhook 成功
const SESSION_B = 'zcode:SELFTEST-log-b'; // webhook HTTP 500
const SESSION_C = 'zcode:SELFTEST-log-c'; // webhook 超时（abort）
const SESSION_D = 'zcode:SELFTEST-log-d'; // webhook 连接异常（服务已停）
const SESSION_E = 'zcode:SELFTEST-log-e'; // 票06 notify 连接异常（服务已停）

async function readAllLogs(dir) {
  const logsDir = path.join(dir, 'logs');
  if (!fs.existsSync(logsDir)) return '';
  let text = '';
  for (const f of fs.readdirSync(logsDir)) {
    text += fs.readFileSync(path.join(logsDir, f), 'utf8');
  }
  return text;
}

test('02.7 日志哨兵扫描：prompt/正文/令牌/URL/密钥零命中，动作与受控错误码保留', async () => {
  const fake = await startFakeWebhook({
    // 同一假服务按会话分流三种行为：成功 / HTTP 失败 / 超时。
    respond: async (record) => {
      const session = record.body && record.body.session;
      if (session === SESSION_B) return { status: 500 };
      if (session === SESSION_C) {
        await new Promise((r) => setTimeout(r, 400)); // hub 100ms 超时中止
        return { status: 200 };
      }
      return { status: 200 };
    },
  });
  // 配置的 webhook URL 携带 URL 哨兵（服务不校验路径，POST 照常到达）。
  const webhookUrl = `${fake.url}/${MARKERS.url}`;

  const ctx = await startHub({
    fileLog: true, // 本用例必须落真实日志文件
    token: MARKERS.token, // hub 令牌本身用哨兵串
    webhook: {
      url: webhookUrl,
      key: MARKERS.key,
      debounceMs: 60_000,
      backoffMs: (n) => 50 * 2 ** (n - 1),
      sendTimeoutMs: 100, // SESSION_C 触发超时异常
    },
  });
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: {
      create: () => ({ ok: true, result: { creation: 'created', session: SESSION_A } }),
      send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }),
      read: () => ({
        ok: true,
        result: { summary: 'S', messages: [{ role: 'user', text: MARKERS.sessionContent }] },
      }),
    },
  });
  try {
    // 1) 关注列表（动作日志）。
    await ctx.post('/api/watch', { session: SESSION_A });
    await ctx.post('/api/watch', { session: SESSION_B });
    await ctx.post('/api/watch', { session: SESSION_C });
    await ctx.post('/api/watch', { session: SESSION_D });

    // 2) create/send：prompt 哨兵进 hub 与桥，日志不得出现。
    const created = await ctx.post('/api/call', {
      host: 'zcode', action: 'create', input: { prompt: MARKERS.prompt }, waitMs: 3000,
    });
    assert.equal(created.body.status, 'done');

    const sent = await ctx.post('/api/call', {
      host: 'zcode', action: 'send',
      input: { session: SESSION_A, prompt: `${MARKERS.prompt}-send` }, waitMs: 3000,
    });
    assert.equal(sent.body.status, 'done');

    // 3) read：会话正文哨兵只进 result，不进日志。
    const read = await ctx.post('/api/call', {
      host: 'zcode', action: 'read',
      input: { session: SESSION_A, view: 'messages' }, waitMs: 3000,
    });
    assert.equal(read.body.status, 'done');
    assert.equal(JSON.stringify(read.body.result).includes(MARKERS.sessionContent), true);

    // 4) ask：问题正文只进事件数据。
    await ctx.post('/api/ask', { message: MARKERS.askMessage, session: SESSION_A });

    // 4b) 票06 notify：原文与摘要（含 Cc 控制字符、超长）只进事件/webhook 正文，绝不进日志。
    const notifyText = `${MARKERS.notifyMessage}\u0000${MARKERS.notifySummary}-${'长'.repeat(250)}`;
    await ctx.post('/api/notify', { message: notifyText, session: SESSION_A });
    // 停服后 notify 走网络异常路径，异常原文同样不进日志（见 step 7 之后）。

    // 5) 参数错误（受控错误码路径）。
    await ctx.post('/api/call', { host: 'zcode', action: 'bogus', input: {} });
    await ctx.post('/api/call', { host: 'zcode', action: 'send', input: { session: 'bad ref', prompt: 'x' } });

    // 6) 事件 → 叫醒：A 成功、B HTTP 500、C 超时。
    bridge.postEvent([
      { type: 'session.idle', session: SESSION_A, data: { note: MARKERS.sessionContent } },
      { type: 'session.idle', session: SESSION_B },
      { type: 'session.idle', session: SESSION_C },
    ]);
    await fake.waitFor(2, { timeoutMs: 5000 }); // A 与 B 都到达（C 中途被 hub 中止）
    await new Promise((r) => setTimeout(r, 300)); // 等 B/C 的入队日志写盘

    // 7) 连接异常：先停假服务，再上报 D 的 idle。
    await fake.stop();
    bridge.postEvent([{ type: 'session.idle', session: SESSION_D }]);
    // 票06 异常路径：停服后 notify 走网络错误 → 入队重试，异常原文/正文不进日志。
    await ctx.post('/api/notify', { message: `${MARKERS.notifyMessage}-NETERR`, session: SESSION_E });
    await new Promise((r) => setTimeout(r, 300));

    // ---- 扫描日志 ----
    const logText = await readAllLogs(ctx.dir);
    assert.ok(logText.length > 0, '应有日志文件产出');
    for (const [name, marker] of Object.entries(MARKERS)) {
      assert.equal(logText.includes(marker), false, `日志不得包含${name}哨兵`);
    }

    // ---- 日志仍保留动作、引用与受控错误码 ----
    for (const code of [
      'api.call.submitted', 'api.call.completed', 'api.ask', 'api.notify', 'api.watch',
      'webhook.sent', 'webhook.queued', 'unknown-action', 'invalid-input',
      'bridge.event',
    ]) {
      assert.ok(logText.includes(code), `日志应包含受控码 ${code}`);
    }
    assert.ok(logText.includes(SESSION_A), '日志应包含会话引用');
    assert.ok(logText.includes('host'),'日志应包含 host 引用');

    // ---- 业务仍正确：webhook 队列承载失败项（正文不含 URL/密钥）----
    const queueRows = ctx.hub.store.db
      .prepare('SELECT dedupeKey, payload FROM webhook_queue WHERE status = ?')
      .all('queued');
    assert.equal(queueRows.length, 4); // B(HTTP失败)、C(超时)、D(连接异常)、notify(连接异常)
    const queuedPayloads = queueRows.map((r) => r.payload).join('\n');
    assert.equal(queuedPayloads.includes(MARKERS.key), false);
    assert.equal(queuedPayloads.includes(MARKERS.url), false);
    assert.equal(queuedPayloads.includes(MARKERS.token), false);
  } finally {
    bridge.stop();
    await ctx.stop();
    await fake.stop();
    try {
      fs.rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* 忽略 */ }
  }
});
