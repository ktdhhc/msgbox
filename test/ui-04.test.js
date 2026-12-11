// ui-04.test.js — 「给你的」：三段渲染、真实标识、防重复点击与失败反馈的静态口径，
// 以及页面依赖的 /api/overview notices/held + /api/ack、/api/release、/api/drop 契约。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, createClock } from './helpers/hub.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const js = fs.readFileSync(path.join(root, 'src', 'ui', 'app.js'), 'utf8');

test('app.js 给你的视图：三段、真实标识、防重复与失败反馈', () => {
  const start = js.indexOf('视图 3/6 · 给你的');
  const end = js.indexOf('视图 4/6 · 接入');
  assert.ok(start >= 0 && end > start, '找不到给你的视图区');
  const inbox = js.slice(start, end);

  // 具名动作：已看 / 放行 / 丢弃，各自真实调接口。
  assert.match(inbox, /onAction\('inbox\.mark-seen'/);
  assert.match(inbox, /onAction\('inbox\.release'/);
  assert.match(inbox, /onAction\('inbox\.drop'/);
  assert.match(inbox, /api\('\/api\/ack'/);
  assert.match(inbox, /api\(op === 'release' \? '\/api\/release' : '\/api\/drop'/);

  // 通知用数值 id，扣下任务用 taskId。
  assert.match(inbox, /data-act="inbox\.mark-seen" data-id="\$\{esc\(n\.id\)\}"/);
  assert.match(inbox, /data-act="inbox\.release" data-task="\$\{esc\(h\.taskId\)\}"/);
  assert.match(inbox, /data-act="inbox\.drop" data-task="\$\{esc\(h\.taskId\)\}"/);

  // 三个区域与空态。
  assert.match(inbox, /没有待办/);
  assert.match(inbox, /被扣下的消息/);
  assert.match(inbox, /没有被扣下的消息/);
  assert.match(inbox, /已经处理完的/);

  // 真实 pending / notified / done 文案。
  assert.match(inbox, /待转告/);
  assert.match(inbox, /已转到/);
  assert.match(inbox, /已看/);

  // 防重复：通知与扣下任务各一把锁；放行、丢弃共用扣下任务那把。
  assert.match(inbox, /const inboxBusy = new Map\(\)/);
  assert.match(inbox, /const key = `notice:\$\{id\}`/);
  assert.match(inbox, /const key = `held:\$\{taskId\}`/);
  assert.equal((inbox.match(/if \(inboxBusy\.has\(key\)\) return;/g) || []).length, 2);
  assert.match(inbox, /busy === 'release' \? '放行中…' : '放行'/);
  assert.match(inbox, /busy === 'drop' \? '丢弃中…' : '丢弃'/);
  assert.equal((inbox.match(/disabled' : ''\}/g) || []).length, 2, '放行、丢弃两个按钮都要在忙碌时禁用');

  // 失败：内联原因 + Toast，条目保留（失败分支不改动列表）。
  assert.match(inbox, /inboxErrors\.set\(key, text\)/);
  assert.match(inbox, /class="form-err">\$\{esc\(err\)\}/);
  assert.match(inbox, /toast\(text\)/);
  const catchBodies = [...inbox.matchAll(/\} catch \(err\) \{([\s\S]*?)\n  \}/g)].map((m) => m[1]);
  assert.equal(catchBodies.length, 2, '已看与放行/丢弃各有一个失败分支');
  for (const body of catchBodies) {
    assert.doesNotMatch(body, /data\.held\s*=|n\.status\s*=/, '失败分支不能提前移除条目');
  }

  // 后端文本（来源、地址、正文、错误）一律转义。
  assert.match(inbox, /esc\(n\.text\)/);
  assert.match(inbox, /esc\(h\.text\)/);
  assert.match(inbox, /esc\(inboxAddrName\(n\.from\)\)/);
  assert.match(inbox, /esc\(h\.fromName \|\| inboxAddrName\(h\.from\)\)/);
  assert.match(inbox, /esc\(h\.toName \|\| inboxAddrName\(h\.to\)\)/);

  // 成功后立即刷新；导航计数用未完成通知数。
  assert.equal((inbox.match(/await refresh\(\);/g) || []).length, 2);
  assert.match(js, /setNavCount\('inbox', inboxPendingCount\(data\)\)/);
  assert.match(js, /setNavCount\('inbox', inboxPendingCount\(\)\)/);
});

test('overview 的 notices/held 与 ack/release/drop：真实标识，成功后状态可再读', async () => {
  const clock = createClock(30_000_000);
  const ctx = await startHub({ clock });
  try {
    const store = ctx.hub.store;
    const nPending = store.addNotice({
      kind: 'report', from: 'zcode:s1', session: 'zcode:s1',
      text: '<b>待转告</b>', now: clock.now(),
    });
    const nNotified = store.addNotice({
      kind: 'ask', from: 'zcode:s2', session: 'zcode:s2',
      text: '要哪种？', now: clock.now(),
    });
    store.markNoticeNotified(nNotified.id, { to: 'zcode:u1', now: clock.now() });
    const nDone = store.addNotice({
      kind: 'done', from: 'zcode:s3', session: 'zcode:s3',
      text: '做完了', now: clock.now(),
    });
    store.markNoticeDone(nDone.id, { by: 'ack', now: clock.now() });

    const heldA = store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:a', prompt: '<i>请放行我</i>' },
      sessionRef: 'zcode:a', fromAddr: 'zcode:b', fromSession: 'zcode:b',
      heldReason: 'auto', hop: 4, chainId: 'chain-a', now: clock.now(),
    });
    const heldB = store.submitTask({
      host: 'zcode', action: 'send', input: { session: 'zcode:b', prompt: '请丢弃我' },
      sessionRef: 'zcode:b', fromAddr: 'zcode:a', fromSession: 'zcode:a',
      heldReason: 'rate', hop: 2, chainId: 'chain-b', now: clock.now(),
    });
    const heldNoticeA = store.addNotice({
      kind: 'held', from: 'zcode:b', session: 'zcode:a', taskId: heldA.taskId,
      text: `被扣下：${heldA.taskId}`, now: clock.now(),
    });
    const heldNoticeB = store.addNotice({
      kind: 'held', from: 'zcode:a', session: 'zcode:b', taskId: heldB.taskId,
      text: `被扣下：${heldB.taskId}`, now: clock.now(),
    });

    const overview = async () => {
      const r = await ctx.post('/api/overview', undefined, { method: 'GET', raw: '' });
      assert.equal(r.status, 200);
      return r.body;
    };

    const ov = await overview();
    assert.deepEqual(ov.notices.map((n) => n.id), [heldNoticeB.id, heldNoticeA.id, nDone.id, nNotified.id, nPending.id]);
    assert.equal(typeof nPending.id, 'number');
    assert.equal(ov.notices.find((n) => n.id === nPending.id).status, 'pending');
    assert.equal(ov.notices.find((n) => n.id === nNotified.id).status, 'notified');
    assert.equal(ov.notices.find((n) => n.id === nNotified.id).notifiedTo, 'zcode:u1');
    assert.equal(ov.notices.find((n) => n.id === nDone.id).status, 'done');
    assert.equal(ov.notices.find((n) => n.id === nPending.id).text, '<b>待转告</b>', 'HTML 正文原样返回，由页面转义');

    assert.deepEqual(new Set(ov.held.map((h) => h.taskId)), new Set([heldA.taskId, heldB.taskId]));
    const a = ov.held.find((h) => h.taskId === heldA.taskId);
    assert.equal(a.delivery, 'held');
    assert.equal(a.heldReason, 'auto');
    assert.equal(a.from, 'zcode:b');
    assert.equal(a.text, '<i>请放行我</i>');

    // 已看：数值通知 ID；成功后 overview 再读仍是已处理。
    const ack = await ctx.post('/api/ack', { id: nPending.id });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.notice.status, 'done');
    assert.equal((await overview()).notices.find((n) => n.id === nPending.id).status, 'done');

    // 放行：taskId；成功后从 held 移除，任务进入 queued，对应通知自动已完成。
    const rel = await ctx.post('/api/release', { taskId: heldA.taskId });
    assert.equal(rel.status, 200);
    assert.equal(rel.body.task.delivery, 'pending');
    assert.equal(ctx.hub.store.getTask(heldA.taskId).status, 'queued');
    const ovAfterRelease = await overview();
    assert.equal(ovAfterRelease.held.some((h) => h.taskId === heldA.taskId), false);
    assert.equal(store.getNotice(heldNoticeA.id).status, 'done');
    assert.equal(store.getNotice(heldNoticeA.id).doneBy, 'released');

    // 丢弃：taskId；从 held 移除，再读取仍保持丢弃结果。
    const drop = await ctx.post('/api/drop', { taskId: heldB.taskId });
    assert.equal(drop.status, 200);
    assert.equal(drop.body.task.delivery, 'dropped');
    const dropped = ctx.hub.store.getTask(heldB.taskId);
    assert.equal(dropped.status, 'failed');
    assert.equal(dropped.errorCode, 'dropped');
    assert.equal((await overview()).held.some((h) => h.taskId === heldB.taskId), false);
    assert.equal((await overview()).held.some((h) => h.taskId === heldB.taskId), false);
    assert.equal(store.getNotice(heldNoticeB.id).doneBy, 'dropped');

    // 重复操作不再生效；失败体是受控 { ok:false, error:{ code, message } }，页面按文字展示。
    const againRelease = await ctx.post('/api/release', { taskId: heldA.taskId });
    assert.equal(againRelease.status, 409);
    assert.equal(againRelease.body.ok, false);
    assert.equal(againRelease.body.error.code, 'not-held');
    assert.equal(typeof againRelease.body.error.message, 'string');
    assert.equal((await ctx.post('/api/drop', { taskId: heldB.taskId })).status, 409);

    const missing = await ctx.post('/api/ack', { id: 999_999 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'notice-not-found');
    assert.equal(typeof missing.body.error.message, 'string');
    const badId = await ctx.post('/api/ack', { id: '<img src=x onerror=alert(1)>' });
    assert.equal(badId.status, 400);
  } finally { await ctx.stop(); }
});
