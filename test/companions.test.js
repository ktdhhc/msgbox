// companions.test.js — msgbox serve 顺带拉起 Codex 桥：开关、崩溃有限重启、已有一份在跑不起第二份。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startCodexCompanion, companionMode, bridgeProcessAlive, ALREADY_RUNNING_EXIT } from '../src/companions.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function harness({ installed = true, fileConfig = {}, running = () => false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cxh-'));
  if (installed) {
    fs.mkdirSync(path.join(home, 'skills', 'msgbox'), { recursive: true });
    fs.writeFileSync(path.join(home, 'skills', 'msgbox', 'SKILL.md'), 'x');
  }
  const children = [];
  const timers = [];
  let t = 1_000_000;
  const c = startCodexCompanion({
    repoRoot: root, dataDir: home, fileConfig, env: { CODEX_HOME: home },
    spawnFn: (node, args, opts) => {
      const ch = new EventEmitter();
      ch.pid = 100 + children.length;
      ch.args = args;
      ch.opts = opts;
      ch.kill = () => { ch.killed = true; ch.emit('exit', null); };
      children.push(ch);
      return ch;
    },
    setTimer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
    clearTimer: (h) => { h.cleared = true; },
    now: () => t,
    alreadyRunning: running,
  });
  const fire = () => { const h = timers.shift(); assert.ok(h, '应有一个定时器'); if (!h.cleared) h.fn(); return h; };
  return { c, children, timers, fire, dir: home, advance: (ms) => { t += ms; } };
}

test('开关：缺省 auto，true / false / on / off', () => {
  assert.equal(companionMode({}), 'auto');
  assert.equal(companionMode({ companions: { codex: true } }), 'on');
  assert.equal(companionMode({ companions: { codex: 'off' } }), 'off');
});

test('auto 且没装 Codex 插件：不拉起；关掉时也不拉起', () => {
  const a = harness({ installed: false });
  assert.equal(a.c.status().reason, 'not-installed');
  assert.equal(a.timers.length, 0);
  const b = harness({ fileConfig: { companions: { codex: false } } });
  assert.equal(b.c.status().reason, 'off');
  assert.equal(b.timers.length, 0);
});

test('装了就延时拉起；崩了退避重启，10 分钟内超过 5 次就放弃；stop 杀掉子进程', () => {
  const h = harness();
  assert.equal(h.fire().ms, 2000);
  assert.equal(h.children.length, 1);
  assert.match(h.children[0].args[0], /codex-bridge[\\/]bridge[\\/]main\.mjs$/);
  assert.equal(h.children[0].opts.env.MSGBOX_PARENT_PID, String(process.pid));
  assert.equal(h.c.status().running, true);
  for (let i = 1; i <= 5; i++) {
    h.children.at(-1).emit('exit', 1);
    assert.equal(h.c.status().reason, 'restarting');
    const timer = h.fire();
    assert.equal(timer.ms, Math.min(60000, 2000 * 2 ** (i - 1)));
    h.advance(1000);
  }
  assert.equal(h.children.length, 6);
  h.children.at(-1).emit('exit', 1);
  assert.equal(h.c.status().gaveUp, true);
  assert.equal(h.timers.length, 0);

  const g = harness();
  g.fire();
  g.c.stop();
  assert.equal(g.children[0].killed, true);
  assert.equal(g.c.status().running, false);
});

test('已有一份桥在跑：退出码 3 或 pid 文件里的进程还活着都不算崩溃，一分钟后再看', () => {
  const h = harness();
  h.fire();
  h.children[0].emit('exit', ALREADY_RUNNING_EXIT);
  assert.equal(h.c.status().external, true);
  assert.equal(h.c.status().restarts, 0);
  assert.equal(h.timers[0].ms, 60000);

  let online = true;
  const o = harness({ running: () => online });
  o.fire();
  assert.equal(o.children.length, 0);
  assert.equal(o.c.status().reason, 'external');
  online = false;
  o.fire();
  assert.equal(o.children.length, 1);
});

test('pid 文件：进程活着才算有桥在跑；文件缺失、坏、指向已退出的进程都不算', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxa-'));
  assert.equal(bridgeProcessAlive(dir), false);
  fs.writeFileSync(path.join(dir, 'codex-bridge.pid'), 'junk');
  assert.equal(bridgeProcessAlive(dir), false);
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  fs.writeFileSync(path.join(dir, 'codex-bridge.pid'), String(dead));
  assert.equal(bridgeProcessAlive(dir), false);
  const live = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)']);
  fs.writeFileSync(path.join(dir, 'codex-bridge.pid'), String(live.pid));
  assert.equal(bridgeProcessAlive(dir), true);
  live.kill();
});

test('桥防重复：pid 文件里的进程还活着就以退出码 3 退出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-'));
  fs.writeFileSync(path.join(dir, 'codex-bridge.pid'), String(process.pid));
  const r = spawnSync(process.execPath, [path.join(root, 'codex-bridge', 'bridge', 'main.mjs')], {
    env: { ...process.env, MSGBOX_DATA_DIR: dir }, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(r.status, ALREADY_RUNNING_EXIT);
  assert.match(r.stdout, /already-running/);
});

test('auto 且一开始没装：装上后 recheck 就拉起，不用重启 hub', () => {
  const h = harness({ installed: false });
  assert.equal(h.c.recheck(), false);
  assert.equal(h.timers.length, 0);
  // 模拟装上：harness 的 CODEX_HOME 是 dataDir
  const codexHomeDir = h.dir;
  fs.mkdirSync(path.join(codexHomeDir, 'skills', 'msgbox'), { recursive: true });
  fs.writeFileSync(path.join(codexHomeDir, 'skills', 'msgbox', 'SKILL.md'), 'x');
  assert.equal(h.c.recheck(), true);
  assert.equal(h.c.status().enabled, true);
  h.fire();
  assert.equal(h.children.length, 1);
  assert.equal(h.c.recheck(), false); // 已经在管了
});

test('restart：主动重启杀掉旧子进程并重新拉起，不计入崩溃次数', () => {
  const h = harness();
  h.fire();
  assert.equal(h.children.length, 1);
  const r = h.c.restart();
  assert.equal(r.ok, true);
  assert.equal(h.children[0].killed, true);
  assert.equal(h.c.status().restarts, 0, '主动重启不算崩溃重启');
  assert.equal(h.timers.length, 1);
  h.fire();
  assert.equal(h.children.length, 2);
  assert.equal(h.c.status().running, true);
});
