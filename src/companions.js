// companions.js — hub 顺带拉起的随行进程（目前只有 Codex 桥）。
//
// 别的插件都住在宿主进程里；Codex 没有能装进去的插件接口，桥只能单独跑。为了不让用户再多开
// 一个窗口，`msgbox serve` 启动时把它拉起来，hub 停它也停；桥崩了有限次重启。
//
// 开关：数据目录 config.json 的 companions.codex：
//   "auto"（缺省）＝装过 Codex 插件（CODEX_HOME\skills\msgbox 在）才拉起；true＝总是；false＝不拉起。
// 桥自己防重复：已有一份在跑（用户手动起的、或上一个 hub 留下的）就以退出码 3 退出，
// 这时不算崩溃，隔一分钟再看一次，那一份没了再接手。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const ALREADY_RUNNING_EXIT = 3;
const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60 * 1000;
const EXTERNAL_RECHECK_MS = 60 * 1000;

export function codexHome(env = process.env) {
  return env.CODEX_HOME || path.join(env.USERPROFILE || os.homedir(), '.codex');
}

/** 数据目录 codex-bridge.pid 记的那份桥还活着吗（桥启动时写、退出时删）。 */
export function bridgeProcessAlive(dataDir) {
  let pid;
  try {
    pid = Number(fs.readFileSync(path.join(dataDir, 'codex-bridge.pid'), 'utf8').trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** 开关取值：auto / on / off。 */
export function companionMode(fileConfig) {
  const v = fileConfig?.companions?.codex;
  if (v === true || v === 'on') return 'on';
  if (v === false || v === 'off') return 'off';
  return 'auto';
}

/** auto 时看 Codex 插件装没装（install.mjs 会放技能文件）。 */
export function codexInstalled(env = process.env) {
  try {
    return fs.existsSync(path.join(codexHome(env), 'skills', 'msgbox', 'SKILL.md'));
  } catch {
    return false;
  }
}

/**
 * 起随行进程。返回 { stop(), status() }。
 * spawnFn / now / timers 可注入，测试用。
 */
export function startCodexCompanion({
  repoRoot, dataDir, fileConfig = {}, log = () => {}, spawnFn = spawn, env = process.env,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, node = process.execPath,
  // 已有一份桥在跑（pid 文件里的进程还活着）就不再起。不看 hub 里的心跳：hub 刚重启时库里还留着
  // 上一个 hub 时期的心跳，看着“在线”，其实那份桥已经跟着旧 hub 退出了（2026-12-08 因此每次重启离线 80 秒）。
  alreadyRunning = () => bridgeProcessAlive(dataDir), firstDelayMs = 2000,
} = {}) {
  const mode = companionMode(fileConfig);
  const script = path.join(repoRoot, 'codex-bridge', 'bridge', 'main.mjs');
  const state = {
    mode, enabled: false, running: false, pid: null, external: false, restarts: 0, gaveUp: false,
    reason: null, startedAt: null,
  };
  let child = null;
  let timer = null;
  let stopped = false;
  const crashes = [];

  if (mode === 'off') state.reason = 'off';
  else if (mode === 'auto' && !codexInstalled(env)) state.reason = 'not-installed';
  else if (!fs.existsSync(script)) state.reason = 'missing-script';
  else state.enabled = true;

  function schedule(ms) {
    if (stopped) return;
    timer = setTimer(() => { timer = null; launch(); }, ms);
    timer?.unref?.();
  }

  function launch() {
    if (stopped) return;
    if (alreadyRunning()) {
      state.external = true;
      state.reason = 'external';
      return schedule(EXTERNAL_RECHECK_MS);
    }
    try {
      child = spawnFn(node, [script], {
        // 桥据此知道自己是被 hub 拉起的：hub 进程没了（被强杀、没走 stop）它也自己退出。
        env: { ...env, MSGBOX_PARENT_PID: String(process.pid), MSGBOX_DATA_DIR: dataDir },
        stdio: 'ignore', windowsHide: true,
      });
    } catch {
      state.reason = 'spawn-failed';
      return onExit(1);
    }
    state.running = true;
    state.external = false;
    state.pid = child.pid ?? null;
    state.startedAt = now();
    log('companion.started', { host: 'codex', status: 'ok' });
    const launched = child;
    let done = false;
    const fin = (code) => {
      if (done) return;
      done = true;
      if (launched._intentionalStop) return;
      onExit(code);
    };
    launched.once('error', () => fin(1));
    launched.once('exit', (code) => fin(code));
  }

  function onExit(code) {
    child = null;
    state.running = false;
    state.pid = null;
    if (stopped) return;
    if (code === ALREADY_RUNNING_EXIT) {
      // 已有一份在跑：交给它，过一会儿再看。
      state.external = true;
      state.reason = 'external';
      return schedule(EXTERNAL_RECHECK_MS);
    }
    const t = now();
    crashes.push(t);
    while (crashes.length && t - crashes[0] > RESTART_WINDOW_MS) crashes.shift();
    if (crashes.length > MAX_RESTARTS) {
      state.gaveUp = true;
      state.reason = 'gave-up';
      log('companion.gave-up', { host: 'codex', status: 'failed' });
      return;
    }
    state.restarts += 1;
    state.reason = 'restarting';
    log('companion.exited', { host: 'codex', status: 'restarting' });
    schedule(Math.min(60000, 2000 * 2 ** (crashes.length - 1)));
  }

  if (state.enabled) schedule(firstDelayMs);

  return {
    status: () => ({ ...state }),
    /** auto 模式下之前没装插件：现在装上了就拉起桥，不用重启 hub（接入页一键安装后、管理页刷新时调）。 */
    recheck() {
      if (stopped || state.enabled || state.reason !== 'not-installed') return false;
      if (!codexInstalled(env)) return false;
      if (!fs.existsSync(script)) { state.reason = 'missing-script'; return false; }
      state.enabled = true;
      state.reason = null;
      log('companion.enabled', { host: 'codex', status: 'ok' });
      schedule(firstDelayMs);
      return true;
    },
    /** 手动重启随行进程（接入页「重启伴随桥」用，无需重启整个 hub）。 */
    restart() {
      if (stopped) return { ok: false, reason: 'stopped' };
      if (mode === 'off') return { ok: false, reason: 'off' };
      if (!fs.existsSync(script)) {
        state.reason = 'missing-script';
        return { ok: false, reason: 'missing-script' };
      }
      if (mode === 'auto' && !codexInstalled(env)) {
        state.reason = 'not-installed';
        return { ok: false, reason: 'not-installed' };
      }
      if (timer) { clearTimer(timer); timer = null; }
      crashes.length = 0;
      state.gaveUp = false;
      state.enabled = true;
      state.reason = null;
      if (child) {
        const c = child;
        c._intentionalStop = true;
        child = null;
        state.running = false;
        state.pid = null;
        try { c.kill(); } catch { /* 已退出 */ }
      }
      log('companion.restarted', { host: 'codex', status: 'ok' });
      schedule(200);
      return { ok: true, reason: null };
    },
    stop() {
      stopped = true;
      if (timer) { clearTimer(timer); timer = null; }
      if (child) {
        const c = child;
        child = null;
        state.running = false;
        try { c.kill(); } catch { /* 已退出 */ }
      }
    },
  };
}
