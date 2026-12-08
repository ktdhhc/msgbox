// cli-v040.test.js — 0.4.0 新命令的 CLI 契约：身份、whoami、给用户的收件箱与 ack、扣下的放行 / 丢弃、
// 会话级动作（能力不够当场拒绝）、wait --settled、--user-active、--from 认不出就报错。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';

const BIN = fileURLToPath(new URL('../bin/msgbox.mjs', import.meta.url));

function cli(args, dataDir, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: path.dirname(BIN),
      env: { MSGBOX_DATA_DIR: dataDir, MSGBOX_CALL_WAIT_MS: '600', MSGBOX_SETTLED_POLL_MS: '50', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    child.stdout.on('data', (c) => out.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      const lines = Buffer.concat(out).toString('utf8').trim().split('\n').filter(Boolean);
      assert.equal(lines.length, 1, `stdout 应为单行 JSON：${JSON.stringify(lines)}`);
      resolve({ code, json: JSON.parse(lines[0]) });
    });
    child.stdin.end();
  });
}

async function env() {
  const ctx = await startHub({ callWaitDefaultMs: 300, callWaitMaxMs: 2000, clock: createClock(3_000_000) });
  const bridge = startFakeBridge({
    hub: { port: ctx.port, token: ctx.token },
    handlers: { send: () => ({ ok: true, result: { status: 'accepted', accepted: 'start_now' } }) },
  });
  return { ctx, bridge, dir: ctx.dir, stop: async () => { bridge.stop(); await ctx.stop(); } };
}

const ME = { ZCODE_SESSION_ID: 'sess_me' };

test('identity / identities / whoami：--target 我 指到调用方会话，whoami 报出身份名', async () => {
  const e = await env();
  try {
    const set = await cli(['identity', '调度员', '--target', '我', '--alias', '总管，boss', '--desc', '统筹'], e.dir, ME);
    assert.equal(set.code, 0, JSON.stringify(set.json));
    assert.equal(set.json.identity.target, 'zcode:sess_me');
    assert.deepEqual(set.json.identity.aliases, ['总管', 'boss']);
    const list = await cli(['identities'], e.dir);
    assert.deepEqual(list.json.identities.map((i) => i.name), ['调度员']);
    const who = await cli(['whoami'], e.dir, ME);
    assert.equal(who.json.you.address, 'zcode:sess_me');
    assert.deepEqual(who.json.you.identities, ['调度员']);
    assert.match(who.json.cli, /msgbox\.mjs"$/);
    const bad = await cli(['identity', 'x', '--remove', '--target', 'webhook'], e.dir);
    assert.notEqual(bad.code, 0);
    assert.equal(bad.json.error.code, 'invalid-input');
    const rm = await cli(['identity', '调度员', '--remove'], e.dir);
    assert.ok(rm.json.removed);
  } finally { await e.stop(); }
});

test('send：发送方会话按运行环境自动带上；--from 认不出报错且不建任务', async () => {
  const e = await env();
  try {
    const r = await cli(['send', 'zcode:s1', '--prompt', '去做'], e.dir, ME);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    const t = e.ctx.hub.getTask(r.json.taskId);
    assert.equal(t.fromAddr, 'zcode:sess_me');
    assert.match(t.input.prompt, /msgbox recv --from zcode:sess_me --as zcode:s1/);

    const before = e.ctx.hub.store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
    const bad = await cli(['send', 'zcode:s1', '--prompt', 'x', '--from', '路人'], e.dir);
    assert.notEqual(bad.code, 0);
    assert.equal(bad.json.error.code, 'invalid-input');
    assert.equal(e.ctx.hub.store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, before);

    const user = await cli(['send', 'zcode:s2', '--prompt', 'x', '--from', '用户'], e.dir);
    assert.equal(e.ctx.hub.getTask(user.json.taskId).fromAddr, 'user');
  } finally { await e.stop(); }
});

test('notify 没有来处 → 给用户；inbox 列出，ack 记已完成；扣下的 release / drop 参数受控', async () => {
  const e = await env();
  try {
    const n = await cli(['notify', '做完了'], e.dir);
    assert.equal(n.json.to, 'user');
    const inbox = await cli(['inbox'], e.dir);
    assert.deepEqual(inbox.json.notices.map((x) => x.id), [n.json.noticeId]);
    assert.deepEqual(inbox.json.held, []);
    const ack = await cli(['ack', String(n.json.noticeId)], e.dir, ME);
    assert.equal(ack.json.notice.status, 'done');
    assert.equal(ack.json.notice.doneBy, 'zcode:sess_me');
    assert.equal((await cli(['inbox'], e.dir)).json.notices.length, 0);
    assert.equal((await cli(['inbox', '--all'], e.dir)).json.notices.length, 1);
    assert.equal((await cli(['ack', 'abc'], e.dir)).json.error.code, 'invalid-input');
    assert.equal((await cli(['ack', '999'], e.dir)).json.error.code, 'notice-not-found');
    assert.equal((await cli(['release'], e.dir)).json.error.code, 'invalid-input');
    assert.equal((await cli(['drop', 'nope'], e.dir)).json.error.code, 'task-not-found');
    // to 写身份名 / 用户也行。
    const to = await cli(['notify', 'x', '--to', '用户', '--session', 'zcode:s1'], e.dir);
    assert.equal(to.json.to, 'user');
  } finally { await e.stop(); }
});

test('会话级动作：旧桥没声明 interrupt 当场拒绝；answer 参数受控', async () => {
  const e = await env();
  try {
    const i = await cli(['interrupt', 'zcode:s1'], e.dir);
    assert.notEqual(i.code, 0);
    assert.equal(i.json.error.code, 'unsupported-by-host');
    // 旧 ZCode 桥没声明 steer：send --delivery steer 当场拒绝。
    const s = await cli(['send', 'zcode:s1', '--prompt', 'x', '--delivery', 'steer'], e.dir);
    assert.equal(s.json.error.code, 'unsupported-by-host');
    for (const args of [
      ['answer', 'zcode:s1'],
      ['answer', 'zcode:s1', '--interaction', 'i1'],
      ['answer', 'zcode:s1', '--interaction', 'i1', '--option', 'a', '--decline'],
      ['interrupt', 'zcode:s1', '--undo'],
      ['open', 'bad session'],
      ['send', 'zcode:s1', '--prompt', 'x', '--delivery', 'now'],
      ['create', '--host', 'zcode', '--prompt', 'x', '--delivery', 'steer'],
    ]) {
      const r = await cli(args, e.dir);
      assert.equal(r.json.error.code, 'invalid-input', args.join(' '));
    }
    await e.ctx.post('/bridge/hello', {
      host: 'zcode', bridgeId: 'bridge-fake', version: '0.4.0', capabilities: [], actions: ['send', 'archive'],
    });
    const a = await cli(['archive', 'zcode:s1', '--undo'], e.dir);
    const t = e.ctx.hub.getTask(a.json.taskId);
    assert.deepEqual(t.input, { session: 'zcode:s1', archived: false });
  } finally { await e.stop(); }
});

test('wait --settled：停稳就返回；等不到报 wait-timeout', async () => {
  const e = await env();
  try {
    const t = await cli(['wait', 'zcode:s1', '--settled', '--timeout', '200'], e.dir);
    assert.notEqual(t.code, 0);
    assert.equal(t.json.error.code, 'wait-timeout');
    await e.bridge.postEvent([{ type: 'session.idle', session: 'zcode:s1', at: 3_000_000, data: { background: 0 } }]);
    const ok = await cli(['wait', 'zcode:s1', '--settled', '--timeout', '2000'], e.dir);
    assert.equal(ok.code, 0, JSON.stringify(ok.json));
    assert.equal(ok.json.settled, true);
    assert.equal((await cli(['wait', 'zcode:s1', '--settled', '--command', 'c1'], e.dir)).json.error.code, 'invalid-input');
  } finally { await e.stop(); }
});

test('--user-active：先记用户最近在 webhook 接入方，再执行命令', async () => {
  const e = await env();
  try {
    const r = await cli(['status', '--user-active'], e.dir);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    const who = await cli(['whoami'], e.dir);
    assert.equal(who.json.user.lastInput, 'webhook');
  } finally { await e.stop(); }
});
