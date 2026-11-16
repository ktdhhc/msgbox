// cli.test.js — 最小 serve 分发骨架（票01 不测真实 serve 阻塞路径）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { run, NOT_IMPLEMENTED } from '../src/cli.js';

// 捕获 stdout 单行 JSON。
function captureStdout(fn) {
  const chunks = [];
  const orig = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(chunk);
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      process.stdout.write = orig;
    })
    .then((code) => ({ code, lines: chunks.join('').trim().split('\n') }));
}

test('无参数 / --help 输出合法 usage JSON', async () => {
  for (const args of [[], ['--help']]) {
    const { code, lines } = await captureStdout(() => run(args));
    assert.equal(code, 0);
    assert.equal(lines.length, 1);
    const json = JSON.parse(lines[0]);
    assert.equal(json.ok, true);
    assert.match(json.usage, /serve/);
  }
});

test('未实现命令输出 not-implemented 且退出码非 0', async () => {
  for (const cmd of NOT_IMPLEMENTED) {
    const { code, lines } = await captureStdout(() => run([cmd]));
    assert.equal(code, 1);
    const json = JSON.parse(lines[0]);
    assert.equal(json.ok, false);
    assert.equal(json.error, 'not-implemented');
  }
});

test('未知命令输出 unknown-command 且退出码非 0', async () => {
  const { code, lines } = await captureStdout(() => run(['bogus']));
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(lines[0]), { ok: false, error: 'unknown-command' });
});
