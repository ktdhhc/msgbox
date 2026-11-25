// webhook-access.test.js — 0.4.0：webhook 是兜底的通用接入方式，地址就叫 webhook，不点名任何模型。
// 旧环境变量照读；0.4.0 早期写成 grok 的记录自动改成 webhook。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.js';
import { resolveWebhookConfig, WEBHOOK_ENV_NAMES, LEGACY_WEBHOOK_ENV_NAMES } from '../src/webhook.js';

test('webhook 配置：新变量名优先，没设时照读旧的 GROK_WEBHOOK_*', () => {
  assert.deepEqual(WEBHOOK_ENV_NAMES, { url: 'MSGBOX_WEBHOOK_URL', key: 'MSGBOX_WEBHOOK_KEY' });
  const legacy = { [LEGACY_WEBHOOK_ENV_NAMES.url]: 'https://old', [LEGACY_WEBHOOK_ENV_NAMES.key]: 'k-old' };
  assert.deepEqual(resolveWebhookConfig({ env: legacy, platform: 'linux' }), { url: 'https://old', key: 'k-old' });
  const both = { ...legacy, MSGBOX_WEBHOOK_URL: 'https://new', MSGBOX_WEBHOOK_KEY: 'k-new' };
  assert.deepEqual(resolveWebhookConfig({ env: both, platform: 'linux' }), { url: 'https://new', key: 'k-new' });
  // Windows：注册表逐项先查新名字，再查旧名字。
  const reg = (name) => ({ GROK_WEBHOOK_URL: 'https://reg-old', MSGBOX_WEBHOOK_KEY: 'k-reg-new' })[name] ?? null;
  assert.deepEqual(resolveWebhookConfig({ env: {}, platform: 'win32', readRegistry: reg }), { url: 'https://reg-old', key: 'k-reg-new' });
  assert.equal(resolveWebhookConfig({ env: {}, platform: 'linux' }), null);
});

test('旧数据：地址 grok / dispatcher 的订阅、任务、给用户的消息、身份和事件都改成 webhook', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msgbox-wh-'));
  const dbPath = path.join(dir, 'm.db');
  try {
    let store = new Store({ dbPath });
    const db = store.db;
    db.exec(`INSERT INTO watched_sessions (sessionRef, subscriber, createdAt) VALUES ('zcode:a', 'grok', 1), ('zcode:b', 'dispatcher', 1),
               ('zcode:c', 'grok', 1), ('zcode:c', 'webhook', 2);
             INSERT INTO identities (name, target, updatedAt) VALUES ('老板', 'grok', 1);
             INSERT INTO user_notices (kind, fromAddr, status, createdAt, notifiedTo) VALUES ('report', 'grok', 'notified', 1, 'grok');
             INSERT INTO events (type, at, data) VALUES ('agent.notify', 1, '{"to":"grok","x":1}');`);
    store.close();
    store = new Store({ dbPath });
    try {
      const subs = store.db.prepare('SELECT sessionRef, subscriber FROM watched_sessions ORDER BY sessionRef').all();
      assert.deepEqual(subs.map((r) => [r.sessionRef, r.subscriber]), [['zcode:a', 'webhook'], ['zcode:b', 'webhook'], ['zcode:c', 'webhook']]);
      assert.equal(store.db.prepare("SELECT target FROM identities WHERE name = '老板'").get().target, 'webhook');
      const n = store.db.prepare('SELECT fromAddr, notifiedTo FROM user_notices').get();
      assert.deepEqual([n.fromAddr, n.notifiedTo], ['webhook', 'webhook']);
      assert.deepEqual(JSON.parse(store.db.prepare('SELECT data FROM events').get().data), { to: 'webhook', x: 1 });
    } finally { store.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
