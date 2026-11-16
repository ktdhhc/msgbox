// cli.js — 最小分发骨架（票01 仅 serve；票02 扩展其余命令）。
// 输出约定：单行 JSON 到 stdout；错误也输出 JSON 且退出码非 0。
import { createHub } from './hub.js';

export const NOT_IMPLEMENTED = Object.freeze(['status', 'hosts', 'projects', 'list', 'read', 'create', 'send', 'wait', 'task', 'watch', 'unwatch', 'events', 'ask']);

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function emitError(code) {
  emit({ ok: false, error: code });
  return 1;
}

/** 启动前台 hub；SIGINT/SIGTERM 优雅关闭。 */
async function serve(argv) {
  const options = {};
  if (argv.port !== undefined) options.port = Number(argv.port);
  const hub = createHub(options);
  const { port } = await hub.start();
  emit({ ok: true, command: 'serve', port, state: 'listening' });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await hub.stop();
      emit({ ok: true, command: 'serve', state: 'stopped' });
      process.exitCode = 0;
    } catch {
      emitError('internal');
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  // HTTP server 自身保活事件循环；此处不阻塞返回。
  return 0;
}

/**
 * CLI 入口。返回进程退出码。
 * @param {string[]} args process.argv.slice(2)
 */
export async function run(args = []) {
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === '-h') {
    emit({ ok: true, usage: 'msgbox serve | <command> (票01 仅实现 serve)' });
    return 0;
  }
  if (command === 'serve') {
    // 仅识别 --port <n>；未知参数保守忽略（票02 完善解析）。
    const portIdx = rest.indexOf('--port');
    const argv = portIdx >= 0 && rest[portIdx + 1] ? { port: rest[portIdx + 1] } : {};
    return serve(argv);
  }
  if (NOT_IMPLEMENTED.includes(command)) {
    return emitError('not-implemented');
  }
  return emitError('unknown-command');
}

export default run;
