// 启动 Codex 桥：node codex-bridge/bridge/main.mjs。
// `msgbox serve` 默认会顺带拉起它（见 src/companions.js）；也可以自己单独运行。
//
// 同一时间只跑一份：数据目录下 codex-bridge.pid 记着在跑的那份；它还活着，这一份就以退出码 3
// 退出（hub 认得这个码，不当崩溃）。被 hub 拉起时（MSGBOX_PARENT_PID），hub 进程没了就跟着退出。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from './bridge.mjs';

const ALREADY_RUNNING = 3;
const dataDir = process.env.MSGBOX_DATA_DIR || path.join(os.homedir(), '.msgbox');
const pidFile = path.join(dataDir, 'codex-bridge.pid');

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

function claimPidFile() {
  fs.mkdirSync(dataDir, { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(pidFile, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const other = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (other !== process.pid && alive(other)) return false;
      fs.rmSync(pidFile, { force: true }); // 上一份没走正常退出，留下的旧文件
    }
  }
  return false;
}

if (!claimPidFile()) {
  console.log(JSON.stringify({ ok: false, bridge: 'codex-bridge', state: 'already-running' }));
  process.exit(ALREADY_RUNNING);
}
const release = () => {
  try { if (Number(fs.readFileSync(pidFile, 'utf8').trim()) === process.pid) fs.rmSync(pidFile, { force: true }); } catch { /* 已删 */ }
};
process.on('exit', release);

const bridge = createBridge();
const stop = () => { bridge.stop(); setTimeout(() => process.exit(0), 1500).unref(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

const parent = Number(process.env.MSGBOX_PARENT_PID);
if (Number.isInteger(parent) && parent > 0) {
  setInterval(() => { if (!alive(parent)) stop(); }, 10000).unref();
}

console.log(JSON.stringify({ ok: true, bridge: 'codex-bridge', state: 'running' }));
await bridge.run();
