// appserver.mjs — 和官方 `codex app-server`（stdio JSON-RPC，一行一条）说话的最小客户端。
//
// 每次用都起一个新进程、用完就关：Codex 给每个加载过的会话加独占写锁
// （CODEX_HOME\thread-writer-locks\<id>.lock），只有进程退出才放。常驻一个进程会把
// 桥碰过的会话全锁住，用户在 Codex 桌面端就打不开它们了。
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

// 从别的宿主里启动桥时会继承它们的会话变量；Codex 的命令再继承下去，msgbox 命令行
// 就会把发送方认成那个宿主的会话。起 app-server 前清掉。
const INHERITED_SESSION_VARS = /^(CLAUDECODE|CLAUDE_CODE_|ZCODE_|DSH_|ANTIGRAVITY_|MSGBOX_SESSION$|CODEX_THREAD_ID$|CODEX_SESSION_ID$)/;

export function cleanEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!INHERITED_SESSION_VARS.test(k)) out[k] = v;
  return out;
}

export class AppServerError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

/**
 * 起一个 app-server 进程并完成握手。返回 { call, on, close, onRequest }。
 * bin 默认 PATH 上的 `codex`（npm 装的是 codex.cmd，Windows 上要经 shell 才找得到）。
 */
export async function openAppServer({
  bin = process.env.MSGBOX_CODEX_BIN || 'codex',
  env = cleanEnv(),
  spawnFn = spawn,
  timeoutMs = 30000,
  clientName = 'msgbox',
  version = '0.1.0',
} = {}) {
  const useShell = process.platform === 'win32' && !/\.exe$/i.test(bin);
  // 经 shell 时整条命令写成一个字符串（bin 来自本机配置，不是外部输入）。
  const child = spawnFn(useShell ? `"${bin}" app-server` : bin, useShell ? [] : ['app-server'], {
    shell: useShell, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events = new EventEmitter();
  const pending = new Map();
  let nextId = 0;
  let buf = '';
  let closed = false;
  let requestHandler = async () => ({ decision: 'decline' });

  const write = (obj) => { if (!closed) child.stdin.write(JSON.stringify(obj) + '\n'); };
  const failAll = (code) => {
    for (const p of pending.values()) p.reject(new AppServerError(code));
    pending.clear();
  };
  child.on('error', () => { closed = true; failAll('codex-unavailable'); events.emit('exit'); });
  child.on('exit', () => { closed = true; failAll('codex-exited'); events.emit('exit'); });
  child.stderr.on('data', () => {}); // 只读掉，免得管道塞满；内容可能含路径和正文，不记。
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, n);
      buf = buf.slice(n + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && !msg.method) {
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new AppServerError('codex-error', String(msg.error.message ?? '')));
        else p.resolve(msg.result);
      } else if (msg.id != null && msg.method) {
        // app-server 反过来问我们（审批、提问等）。
        Promise.resolve()
          .then(() => requestHandler(msg.method, msg.params ?? {}))
          .then((result) => write({ jsonrpc: '2.0', id: msg.id, result }))
          .catch(() => write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'declined' } }));
      } else if (msg.method) {
        events.emit('notification', msg.method, msg.params ?? {});
      }
    }
  });

  function call(method, params = {}, ms = timeoutMs) {
    if (closed) return Promise.reject(new AppServerError('codex-exited'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = ms > 0 ? setTimeout(() => {
        pending.delete(id);
        reject(new AppServerError('codex-timeout'));
      }, ms) : null;
      pending.set(id, { resolve, reject, timer });
      write({ jsonrpc: '2.0', id, method, params });
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    try { child.stdin.end(); } catch { /* 已关 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    failAll('codex-exited');
  }

  try {
    await call('initialize', { clientInfo: { name: clientName, title: 'msgbox', version } });
    write({ jsonrpc: '2.0', method: 'initialized', params: {} });
  } catch (error) {
    close();
    throw error instanceof AppServerError && error.code === 'codex-exited'
      ? new AppServerError('codex-unavailable') : error;
  }

  return {
    call,
    close,
    on: (name, fn) => events.on(name, fn),
    off: (name, fn) => events.off(name, fn),
    onRequest: (fn) => { requestHandler = fn; },
    get closed() { return closed; },
  };
}

/** “会话被桌面端占着”：别的进程（通常是 Codex 桌面端）加载了它，拿着写锁。 */
export function isLockedError(error) {
  return error instanceof AppServerError && /active writer|thread-store conflict/i.test(error.detail ?? '');
}
export function isNotFoundError(error) {
  return error instanceof AppServerError && /not found|no rollout|unknown thread|does not exist/i.test(error.detail ?? '');
}
