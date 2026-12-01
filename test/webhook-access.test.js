// webhook-access.test.js — 0.4.0：webhook 是兜底的通用接入方式，地址就叫 webhook，不点名任何模型。
// 0.3.x 的旧订阅者 dispatcher 自动改成 webhook。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.js';
import { resolveWebhookConfig, WEBHOOK_ENV_NAMES } from '../src/webhook.js';

test('webhook 配置：读 MSGBOX_WEBHOOK_*；Windows 注册表优先', () => {
  assert.deepEqual(WEBHOOK_ENV_NAMES, { url: 'MSGBOX_WEBHOOK_URL', key: 'MSGBOX_WEBHOOK_KEY' });
  const env = { MSGBOX_WEBHOOK_URL: 'https://new', MSGBOX_WEBHOOK_KEY: 'k-new' };
  assert.deepEqual(resolveWebhookConfig({ env, platform: 'linux' }), { url: 'https://new', key: 'k-new' });
  // Windows：注册表逐项先查，缺失回退进程环境。
  const reg = (name) => ({ MSGBOX_WEBHOOK_URL: 'https://reg' })[name] ?? null;
  assert.deepEqual(resolveWebhookConfig({ env, platform: 'win32', readRegistry: reg }), { url: 'https://reg', key: 'k-new' });
  assert.equal(resolveWebhookConfig({ env: {}, platform: 'linux' }), null);
});

test('旧数据：0.3.x 的订阅者 dispatcher 改成 webhook', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-wh-'));
  const dbPath = path.join(dir, 'm.db');
  try {
    let store = new Store({ dbPath });
    store.db.exec(`INSERT INTO watched_sessions (sessionRef, subscriber, createdAt) VALUES ('zcode:b', 'dispatcher', 1),
               ('zcode:c', 'dispatcher', 1), ('zcode:c', 'webhook', 2);`);
    store.close();
    store = new Store({ dbPath });
    try {
      const subs = store.db.prepare('SELECT sessionRef, subscriber FROM watched_sessions ORDER BY sessionRef').all();
      assert.deepEqual(subs.map((r) => [r.sessionRef, r.subscriber]), [['zcode:b', 'webhook'], ['zcode:c', 'webhook']]);
    } finally { store.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
