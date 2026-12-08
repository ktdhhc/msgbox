// 启动 Codex 桥：node codex-bridge/bridge/main.mjs（和 hub 一样，自己开着，不设开机自启）。
import { createBridge } from './bridge.mjs';

const bridge = createBridge();
const stop = () => { bridge.stop(); setTimeout(() => process.exit(0), 1500).unref(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
console.log(JSON.stringify({ ok: true, bridge: 'codex-bridge', state: 'running' }));
await bridge.run();
