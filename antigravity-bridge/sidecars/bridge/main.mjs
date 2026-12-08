import { createBridge } from './bridge.mjs';
const bridge = createBridge();
process.once('SIGINT', () => bridge.stop());
process.once('SIGTERM', () => bridge.stop());
await bridge.run();
