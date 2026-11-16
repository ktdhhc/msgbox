// test/index.js — `node --test test/` 入口。
// 本 Node 构建把目录参数当作模块入口而非自动发现目录，故显式汇总各测试文件。
import './protocol.test.js';
import './store.test.js';
import './hub.test.js';
import './cli.test.js';
