// discipline.test.js — 共用沟通纪律（docs/prompts/hub-discipline.md）逐字出现在各插件技能和 webhook 接入方技能里；
// hub 启动时写 cli.txt（一行本机 CLI 写法，不含令牌）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startHub } from './helpers/hub.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BEGIN = '<!-- msgbox-discipline:begin -->';
const END = '<!-- msgbox-discipline:end -->';

function block(rel) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  assert.ok(a >= 0 && b > a, `${rel} 缺少纪律标记`);
  assert.equal(text.indexOf(BEGIN, a + 1), -1, `${rel} 有两段纪律`);
  return text.slice(a + BEGIN.length, b).trim();
}

const SOURCE = 'docs/prompts/hub-discipline.md';
const COPIES = [
  'zcode-bridge/plugins/msgbox-bridge/skills/msgbox-callback/SKILL.md',
  'claude-bridge/plugins/msgbox-claude-bridge/skills/msgbox/SKILL.md',
  'docs/webhook/skill.md',
  'antigravity-bridge/rules/AGENTS.md',
  'codex-bridge/skills/msgbox/SKILL.md',
];

test('共用纪律逐字出现在插件规则、技能和 webhook 接入方技能里', () => {
  const want = block(SOURCE);
  assert.match(want, /## 纪律/);
  assert.match(want, /从哪来回哪去/);
  for (const rel of COPIES) assert.equal(block(rel), want, `${rel} 与 ${SOURCE} 不一致`);
});

test('hub 启动时写 cli.txt：一行 CLI 写法，不含令牌', async () => {
  const ctx = await startHub({ config: { cli: 'node "/opt/msgbox/bin/msgbox.mjs"' } });
  try {
    const text = fs.readFileSync(path.join(ctx.dir, 'cli.txt'), 'utf8');
    assert.equal(text, 'node "/opt/msgbox/bin/msgbox.mjs"\n');
    assert.ok(!text.includes(ctx.token));
  } finally {
    await ctx.stop();
  }
});
