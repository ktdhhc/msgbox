// cli.test.js — 全命令单行 JSON 契约与 prompt 三种输入（票02 02.2/02.3）。
// CLI 以子进程运行（node bin/msgbox.mjs），hub 用测试内真 hub（随机端口），
// MSGBOX_DATA_DIR 指向独立临时目录；MSGBOX_CALL_WAIT_MS 缩短提交等待。
// 末尾含 B1 接缝用例：CLI → 正式桥（zcode-bridge 插件）→ 假 ctx 端到端。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, createClock } from './helpers/hub.js';
import { startFakeBridge } from './helpers/fake-bridge.js';
import { createBridge } from '../zcode-bridge/plugins/msgbox-bridge/extension.mjs';
import { createFakeCtx } from '../zcode-bridge/test/helpers/fake-ctx.mjs';

// hub 在 send/create 正文末尾附身份说明（roles.js）；断言调用方正文原样在前。
const bodyOf = (p) => String(p).split('\n\n<msgbox_reminder>')[0];

const BIN = fileURLToPath(new URL('../bin/msgbox.mjs', import.meta.url));

const CLI_ENV_WAIT = '600';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `msgbox-cli-${label}-`));
}

/** 运行 CLI 子进程；返回 {code, stdoutLines, stdout, stderr}。 */
function runCli(args, { dataDir, input = null, extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: path.dirname(BIN),
      env: {
        ...(dataDir ? { MSGBOX_DATA_DIR: dataDir } : {}),
        ...(input === null ? {} : {}),
        MSGBOX_CALL_WAIT_MS: CLI_ENV_WAIT,
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const lines = stdout.length === 0 ? [] : stdout.trim().split('\n');
      resolve({ code, stdout, stdoutLines: lines, stderr: Buffer.concat(err).toString('utf8') });
    });
    if (input !== null) child.stdin.end(input, 'utf8');
    else child.stdin.end();
  });
}

function parseSingleJson(r) {
  assert.equal(r.stdoutLines.length, 1, `stdout 应为单行 JSON：${JSON.stringify(r.stdoutLines)}`);
  return JSON.parse(r.stdoutLines[0]);
}

// 每个用例独立 hub + 假桥 + 数据目录；CLI 子进程经 hub.json 发现连接。
// bridge:false 时不起假桥（离线宿主场景）。
async function startCliEnv({ handlers = {}, sessions = null, bridge: withBridge = true, host = 'zcode' } = {}) {
  const dir = tempDir('hub');
  const ctx = await startHub({
    dataDir: dir,
    callWaitDefaultMs: 300,
    callWaitMaxMs: 2000,
    clock: createClock(3_000_000),
  });
  let bridge = null;
  if (withBridge) {
    bridge = startFakeBridge({
      hub: { port: ctx.port, token: ctx.token },
      host,
      handlers,
      ...(sessions ? { sessions } : {}),
    });
  }
  const dataDir = ctx.dir;
  const stop = async () => {
    if (bridge) bridge.stop();
    await ctx.stop();
  };
  return { ctx, bridge, dataDir, stop };
}

// ---- 02.2 输出契约与全命令 ---------------------------------------------------

test('02.2 --help 输出单行合法 JSON（含全部命令提示）', async () => {
  const r = await runCli(['--help']);
  assert.equal(r.code, 0);
  const json = parseSingleJson(r);
  assert.equal(json.ok, true);
  for (const cmd of ['serve', 'status', 'hosts', 'projects', 'list', 'read', 'create', 'send',
    'wait', 'task', 'watch', 'unwatch', 'events', 'ask']) {
    assert.ok(json.usage.includes(cmd), `usage 缺少 ${cmd}`);
  }
});

test('02.2 未知命令输出错误 JSON 且非零退出码', async () => {
  const r = await runCli(['bogus'], { dataDir: tempDir('empty') });
  assert.equal(r.code, 1);
  const json = parseSingleJson(r);
  assert.equal(json.ok, false);
  assert.equal(json.error.code, 'unknown-command');
  assert.equal(typeof json.error.message, 'string');
});

test('票03 --help 含 models 与 send --model 用法', async () => {
  const r = await runCli(['--help']);
  assert.equal(r.code, 0);
  const json = parseSingleJson(r);
  assert.ok(json.usage.includes('models'), `usage 缺少 models：${json.usage}`);
  assert.ok(json.usage.includes('send <session>'), 'usage 缺少 send');
  assert.ok(/send[^\n]*\[--model/.test(json.usage) || /\[--model[^\n]*\]/.test(json.usage.split('send')[1] ?? ''),
    `send 用法缺少 --model：${json.usage}`);
});

test('票04 --help 含 mode 命令与 create --mode 用法', async () => {
  const r = await runCli(['--help']);
  assert.equal(r.code, 0);
  const json = parseSingleJson(r);
  assert.ok(/\bmode\b/.test(json.usage), `usage 缺少 mode 命令：${json.usage}`);
  assert.ok(/create[^\n]*\[--model/.test(json.usage) && /create[^\n]*\[--mode/.test(json.usage)
    || /\[--mode/.test(json.usage.split('create')[1] ?? ''),
    `create 用法缺少 --mode：${json.usage}`);
});

test('票04 mode --help 不依赖 hub 在线，说明三档/仅插件项目/fullAccess 需授权', async () => {
  const r = await runCli(['mode', '--help'], { dataDir: tempDir('modehelp') });
  assert.equal(r.code, 0);
  const json = parseSingleJson(r);
  const text = JSON.stringify(json);
  for (const word of ['build', 'guarded', 'yolo', '插件项目', 'fullAccess', '授权']) {
    assert.ok(text.includes(word), `mode --help 缺少说明「${word}」：${text}`);
  }
});

test('02.2 hub 不可达（无 hub.json）→ hub-unreachable 非零退出', async () => {
  const dir = tempDir('nohub');
  const r = await runCli(['status'], { dataDir: dir });
  assert.equal(r.code, 1);
  const json = parseSingleJson(r);
  assert.equal(json.ok, false);
  assert.equal(json.error.code, 'hub-unreachable');
});

test('02.2 status / hosts 报告 hub 与桥在线情况，单行 JSON', async () => {
  const env = await startCliEnv();
  try {
    await new Promise((r) => setTimeout(r, 80));
    const st = await runCli(['status'], { dataDir: env.dataDir });
    assert.equal(st.code, 0);
    const stJson = parseSingleJson(st);
    assert.equal(stJson.ok, true);
    assert.equal(stJson.hub.port, env.ctx.port);
    assert.equal(stJson.bridges.length, 1);
    assert.equal(stJson.bridges[0].host, 'zcode');
    assert.equal(stJson.bridges[0].online, true);

    const hs = await runCli(['hosts'], { dataDir: env.dataDir });
    assert.equal(hs.code, 0);
    const hsJson = parseSingleJson(hs);
    assert.equal(hsJson.ok, true);
    assert.equal(hsJson.hosts[0].bridgeId, 'bridge-fake');
    assert.deepEqual(hsJson.hosts[0].capabilities, ['sessions.read', 'sessions.write']);
  } finally {
    await env.stop();
  }
});

test('02.2 projects / list / read 经 /api/call 输出回执；查询类无宿主 operation（null）', async () => {
  const env = await startCliEnv({
    handlers: {
      projects: () => ({ ok: true, result: { projects: [{ id: 'p1', name: 'proj' }] } }),
      list: () => ({ ok: true, result: { sessions: [{ id: 's1', status: 'idle', project: null }] } }),
      read: () => ({ ok: true, result: { summary: 'SUM-MARKER', messages: [{ role: 'user', text: 'hi' }] } }),
    },
  });
  try {
    const pj = await runCli(['projects', '--host', 'zcode', '--query', 'proj'], { dataDir: env.dataDir });
    assert.equal(pj.code, 0);
    const pjJson = parseSingleJson(pj);
    assert.equal(pjJson.status, 'done');
    assert.equal(pjJson.taskId.length > 0, true);
    // 查询类动作无宿主 operation 引用 → null（B1 复审裁定）。
    assert.equal(pjJson.operation, null);
    assert.deepEqual(pjJson.result, { projects: [{ id: 'p1', name: 'proj' }] });
    assert.equal(env.bridge.received[0].action, 'projects');

    const ls = await runCli(['list', '--host', 'zcode', '--project', 'p1', '--limit', '5'],
      { dataDir: env.dataDir });
    const lsJson = parseSingleJson(ls);
    assert.equal(lsJson.status, 'done');
    assert.equal(lsJson.operation, null);

    // limit 与正式桥一致收紧为 1–200：201 本地拒绝、不执行宿主动作。
    const badLimit = await runCli(['list', '--host', 'zcode', '--limit', '201'],
      { dataDir: env.dataDir });
    assert.equal(badLimit.code, 1);
    assert.equal(parseSingleJson(badLimit).error.code, 'invalid-input');

    const rd = await runCli(['read', 'zcode:s1', '--messages', '--limit', '10'],
      { dataDir: env.dataDir });
    const rdJson = parseSingleJson(rd);
    assert.equal(rdJson.status, 'done');
    assert.equal(rdJson.operation, null);

    // 不带 --messages 默认 summary 视图。
    const rd2 = await runCli(['read', 'zcode:s1'], { dataDir: env.dataDir });
    const rd2Json = parseSingleJson(rd2);
    assert.equal(rd2Json.status, 'done');
    assert.equal(rd2Json.operation, null);
  } finally {
    await env.stop();
  }
});

test('02.2 create / send 输出同时含 taskId 与宿主 operation 引用；host 收到正文', async () => {
  const env = await startCliEnv({
    handlers: {
      // B1（复审裁定）：成功回执带宿主可等待操作引用 result.operation。
      create: () => ({
        ok: true,
        result: {
          creation: 'created', session: 'zcode:new1',
          operation: { sessionId: 'new1', commandId: 'cmd_create_1' },
        },
      }),
      send: () => ({
        ok: true,
        result: {
          status: 'accepted', accepted: 'start_now',
          operation: { sessionId: 's1', commandId: 'cmd_send_1' },
        },
      }),
    },
  });
  try {
    const cr = await runCli(
      ['create', '--host', 'zcode', '--prompt', 'BUILD-PROMPT-MARKER', '--project', 'p1', '--model', 'm1'],
      { dataDir: env.dataDir },
    );
    assert.equal(cr.code, 0);
    const crJson = parseSingleJson(cr);
    assert.equal(crJson.ok, true);
    assert.equal(crJson.status, 'done');
    assert.ok(crJson.taskId);
    // 顶层 operation = 宿主引用原样（非 hub 派发对象）。
    assert.deepEqual(crJson.operation, { sessionId: 'new1', commandId: 'cmd_create_1' });
    assert.deepEqual(crJson.result, {
      creation: 'created', session: 'zcode:new1',
      operation: { sessionId: 'new1', commandId: 'cmd_create_1' },
    });

    const sd = await runCli(['send', 'zcode:s1', '--prompt', 'SEND-PROMPT-MARKER'],
      { dataDir: env.dataDir });
    assert.equal(sd.code, 0);
    const sdJson = parseSingleJson(sd);
    assert.deepEqual(sdJson.operation, { sessionId: 's1', commandId: 'cmd_send_1' });
  } finally {
    await env.stop();
  }
});

// 票03：models 查询（成功/三种 query/错误）与 send --model 透传。
const MODELS_FIXTURE = [
  { id: 'openai/gpt-4', providerId: 'openai', modelId: 'gpt-4', label: 'gpt-4', providerName: 'OpenAI' },
  { id: 'vendor/glm-4.5-air', providerId: 'vendor', modelId: 'glm-4.5/air', label: 'glm-4.5/air', providerName: 'Vendor LLC' },
];

test('票03 models --host zcode：返回模型数组，字段原样、斜杠 id 不拆', async () => {
  let seenModelsCall = null;
  const env = await startCliEnv({
    handlers: {
      models: () => {
        seenModelsCall = true;
        return { ok: true, result: { models: MODELS_FIXTURE } };
      },
    },
  });
  try {
    const r = await runCli(['models', '--host', 'zcode'], { dataDir: env.dataDir });
    assert.equal(r.code, 0);
    const json = parseSingleJson(r);
    assert.equal(json.ok, true);
    assert.equal(json.status, 'done');
    // 原样保留 id/providerId/modelId/providerName，modelId 内含斜杠不拆分。
    assert.deepEqual(json.result.models, MODELS_FIXTURE);
    assert.equal(json.result.models[1].id, 'vendor/glm-4.5-air');
    assert.equal(json.result.models[1].modelId, 'glm-4.5/air');
    assert.equal(json.operation, null); // 查询类无宿主 operation
    assert.equal(seenModelsCall, true);
  } finally {
    await env.stop();
  }
});

test('票03 models --query：providerName 命中、modelId 命中、无命中（CLI 侧子串过滤）', async () => {
  const env = await startCliEnv({
    handlers: { models: () => ({ ok: true, result: { models: MODELS_FIXTURE } }) },
  });
  try {
    const byProvider = await runCli(['models', '--host', 'zcode', '--query', 'Vendor'],
      { dataDir: env.dataDir });
    assert.equal(byProvider.code, 0);
    assert.deepEqual(parseSingleJson(byProvider).result.models, [MODELS_FIXTURE[1]]);

    // modelId 内含斜杠：按完整 modelId 子串命中。
    const byModel = await runCli(['models', '--host', 'zcode', '--query', 'glm-4.5/air'],
      { dataDir: env.dataDir });
    assert.equal(byModel.code, 0);
    assert.deepEqual(parseSingleJson(byModel).result.models, [MODELS_FIXTURE[1]]);

    const none = await runCli(['models', '--host', 'zcode', '--query', 'NO-SUCH-MODEL'],
      { dataDir: env.dataDir });
    assert.equal(none.code, 0);
    assert.deepEqual(parseSingleJson(none).result.models, []);
  } finally {
    await env.stop();
  }
});

test('票03 models 错误路径：桥回错误码经 hub 到 CLI 可读，不外泄正文', async () => {
  const env = await startCliEnv({
    handlers: { models: () => ({ ok: false, error: 'unavailable' }) },
  });
  try {
    const r = await runCli(['models', '--host', 'zcode'], { dataDir: env.dataDir });
    // /api/call 拿到确定终态（含 failed）即 answer：envelope ok、退出码 0；
    // 业务失败看 status/errorCode（README「业务结果必须看 JSON」口径）。
    assert.equal(r.code, 0);
    const json = parseSingleJson(r);
    assert.equal(json.ok, true);
    assert.equal(json.status, 'failed');
    // 受控错误码可读（不是吞成 internal、也不是原始异常文本）。
    assert.ok(typeof json.errorCode === 'string' && json.errorCode.length > 0);
    assert.notEqual(json.errorCode, 'internal');
    assert.ok(!JSON.stringify(json).includes('ERRMSG-SENTINEL'));
  } finally {
    await env.stop();
  }
});

test('票03 send --model 从 CLI 透传到桥 input.model；保留 requestId 与 done 语义', async () => {
  let seen = null;
  const env = await startCliEnv({
    handlers: {
      send: (task) => {
        seen = task.input;
        return {
          ok: true,
          result: {
            status: 'accepted', admission: 'accepted',
            operation: { sessionId: 's1', commandId: 'cmd_send_m' },
          },
        };
      },
    },
  });
  try {
    const r = await runCli(
      ['send', 'zcode:s1', '--prompt', 'M', '--model', 'vendor/glm-4.5/air'],
      { dataDir: env.dataDir },
    );
    assert.equal(r.code, 0);
    const json = parseSingleJson(r);
    assert.equal(json.status, 'done');
    assert.deepEqual(json.operation, { sessionId: 's1', commandId: 'cmd_send_m' });
    assert.equal(seen.session, 'zcode:s1');
    assert.equal(bodyOf(seen.prompt), 'M');
    // model 原样透传，含内部斜杠不拆。
    assert.equal(seen.model, 'vendor/glm-4.5/air');
  } finally {
    await env.stop();
  }
});

// 票04：create --mode 互斥裁定、mode 命令、yolo 受控错误端到端。
const MODE_CREATE_HANDLERS = {
  create: (task) => ({
    ok: true,
    result: {
      creation: 'created', session: 'zcode:new_mode',
      operation: { sessionId: 'new_mode', commandId: 'cmd_mode_1' },
      echoMode: task.input.mode ?? null,
      echoProject: task.input.project ?? null,
    },
  }),
};

test('票04 create --mode：省略 project 成功，三档原样透传，未传 mode 无 mode 字段', async () => {
  const seen = [];
  const env = await startCliEnv({
    handlers: {
      create: (task) => {
        seen.push(task.input);
        return MODE_CREATE_HANDLERS.create(task);
      },
    },
  });
  try {
    for (const m of ['build', 'guarded', 'yolo']) {
      const r = await runCli(
        ['create', '--host', 'zcode', '--prompt', 'P', '--mode', m],
        { dataDir: env.dataDir },
      );
      assert.equal(r.code, 0);
      const json = parseSingleJson(r);
      assert.equal(json.status, 'done');
      assert.equal(json.result.echoMode, m);
      assert.equal(json.result.echoProject, null);
    }
    // 不带 mode：input 不含 mode 字段（宿主走默认）。
    const plain = await runCli(['create', '--host', 'zcode', '--prompt', 'P'],
      { dataDir: env.dataDir });
    assert.equal(plain.code, 0);
    assert.equal(Object.hasOwn(seen[seen.length - 1], 'mode'), false);
  } finally {
    await env.stop();
  }
});

test('票04 create 同时带 --mode 与任意显式 --project：CLI 提交前报 mode-requires-plugin-project，未建任务', async () => {
  let createCalls = 0;
  const env = await startCliEnv({
    handlers: {
      create: () => {
        createCalls += 1;
        return MODE_CREATE_HANDLERS.create({ input: {} });
      },
    },
  });
  try {
    // 其他项目 ID 与「插件项目」ID 都按互斥规则拒绝，不伪装成已识别归属。
    for (const project of ['other-project-id', 'plugin-project-id']) {
      const r = await runCli(
        ['create', '--host', 'zcode', '--prompt', 'P', '--mode', 'yolo', '--project', project],
        { dataDir: env.dataDir },
      );
      assert.equal(r.code, 1);
      const json = parseSingleJson(r);
      assert.equal(json.ok, false);
      assert.equal(json.error.code, 'mode-requires-plugin-project');
      assert.ok(json.error.message.includes('--project'));
    }
    assert.equal(createCalls, 0, 'createSession 未被调用（CLI 在提交写任务前拒绝）');

    // 不带 mode 的显式 project 旧用法保留。
    const legacy = await runCli(
      ['create', '--host', 'zcode', '--prompt', 'P', '--project', 'other-project-id'],
      { dataDir: env.dataDir },
    );
    assert.equal(legacy.code, 0);
    assert.equal(createCalls, 1);
  } finally {
    await env.stop();
  }
});

test('create --host dsh 同时带 --project 与 --mode（及 --effort）：允许提交并原样透传', async () => {
  const seen = [];
  const env = await startCliEnv({
    host: 'dsh',
    handlers: {
      create: (task) => {
        seen.push(task.input);
        return {
          creation: 'created',
          status: 'accepted',
          session: 'dsh:session-1',
          echoMode: task.input.mode ?? null,
          echoProject: task.input.project ?? null,
          echoEffort: task.input.effort ?? null,
        };
      },
      send: (task) => {
        seen.push(task.input);
        return {
          status: 'start_now',
          session: task.input.session,
          echoEffort: task.input.effort ?? null,
        };
      },
    },
  });
  try {
    const r = await runCli(
      ['create', '--host', 'dsh', '--prompt', 'P', '--project', 'D:\\1project\\demo', '--mode', 'yolo', '--effort', 'max'],
      { dataDir: env.dataDir },
    );
    assert.equal(r.code, 0);
    const json = parseSingleJson(r);
    assert.equal(json.ok, true);
    assert.equal(json.status, 'done');
    assert.equal(json.result.echoMode, 'yolo');
    assert.equal(json.result.echoProject, 'D:\\1project\\demo');
    assert.equal(json.result.echoEffort, 'max');
    assert.equal(seen[0].mode, 'yolo');
    assert.equal(seen[0].project, 'D:\\1project\\demo');
    assert.equal(seen[0].effort, 'max');

    const s = await runCli(
      ['send', 'dsh:session-1', '--prompt', 'Q', '--effort', 'high'],
      { dataDir: env.dataDir },
    );
    assert.equal(s.code, 0);
    assert.equal(parseSingleJson(s).result.echoEffort, 'high');
    assert.equal(seen[1].effort, 'high');
  } finally {
    await env.stop();
  }
});

test('create/send --effort 发给未声明 effort 的宿主（如 zcode）：hub 当场拒绝 unsupported-by-host', async () => {
  const env = await startCliEnv({ host: 'zcode', handlers: {} });
  try {
    const r = await runCli(
      ['create', '--host', 'zcode', '--prompt', 'P', '--effort', 'high'],
      { dataDir: env.dataDir },
    );
    assert.equal(r.code, 1);
    assert.equal(parseSingleJson(r).error.code, 'unsupported-by-host');
  } finally {
    await env.stop();
  }
});

test('票04 create --mode plan / 非法值：CLI 受控参数错，不建任务', async () => {
  let createCalls = 0;
  const env = await startCliEnv({
    handlers: { create: () => { createCalls += 1; return MODE_CREATE_HANDLERS.create({ input: {} }); } },
  });
  try {
    for (const m of ['plan', 'edit', 'YOLO', 'bogus']) {
      const r = await runCli(['create', '--host', 'zcode', '--prompt', 'P', '--mode', m],
        { dataDir: env.dataDir });
      assert.equal(r.code, 1);
      assert.equal(parseSingleJson(r).error.code, 'invalid-input');
    }
    assert.equal(createCalls, 0);
  } finally {
    await env.stop();
  }
});

test('票04 mode 命令：accepted / unchanged 透传 sessionId/mode/requestId 派生', async () => {
  let seen = null;
  const env = await startCliEnv({
    handlers: {
      mode: (task) => {
        seen = task.input;
        return { ok: true, result: { status: task.input.mode === 'build' ? 'unchanged' : 'accepted' } };
      },
    },
  });
  try {
    const acc = await runCli(['mode', 'zcode:s1', 'guarded'], { dataDir: env.dataDir });
    assert.equal(acc.code, 0);
    const accJson = parseSingleJson(acc);
    assert.equal(accJson.status, 'done');
    assert.equal(accJson.result.status, 'accepted');
    assert.equal(seen.session, 'zcode:s1');
    assert.equal(seen.mode, 'guarded');

    const unch = await runCli(['mode', 'zcode:s1', 'build'], { dataDir: env.dataDir });
    assert.equal(unch.code, 0);
    assert.equal(parseSingleJson(unch).result.status, 'unchanged');
  } finally {
    await env.stop();
  }
});

test('票04 mode 非法 mode / 非法 session / 缺参：CLI 受控参数错，不建任务', async () => {
  let modeCalls = 0;
  const env = await startCliEnv({
    handlers: { mode: () => { modeCalls += 1; return { ok: true, result: { status: 'accepted' } }; } },
  });
  try {
    for (const args of [
      ['mode', 'zcode:s1', 'plan'],
      ['mode', 'zcode:s1', 'BOGUS'],
      ['mode', 'nocolon', 'build'],
      ['mode', 'zcode:s1'],
    ]) {
      const r = await runCli(args, { dataDir: env.dataDir });
      assert.equal(r.code, 1);
      assert.equal(parseSingleJson(r).error.code, 'invalid-input');
    }
    assert.equal(modeCalls, 0);
  } finally {
    await env.stop();
  }
});

test('rename 命令：--title 去首尾空白后透传；非法标题、缺参、非法会话受控报错，不建任务', async () => {
  const seen = [];
  const env = await startCliEnv({
    handlers: { rename: (task) => { seen.push(task.input); return { ok: true, result: { status: 'applied' } }; } },
  });
  try {
    const ok = await runCli(['rename', 'zcode:s9', '--title', '  票 04 验收  '], { dataDir: env.dataDir });
    assert.equal(ok.code, 0);
    const j = parseSingleJson(ok);
    assert.equal(j.status, 'done');
    assert.equal(j.result.status, 'applied');
    assert.deepEqual(seen, [{ session: 'zcode:s9', title: '票 04 验收' }]);

    for (const args of [
      ['rename', 'zcode:s1'],
      ['rename', 'zcode:s1', '--title', '   '],
      ['rename', 'zcode:s1', '--title', 'a\nb'],
      ['rename', 'zcode:s1', '--title', 'x'.repeat(201)],
      ['rename', 'nocolon', '--title', 'x'],
      ['rename', '--title', 'x'],
    ]) {
      const r = await runCli(args, { dataDir: env.dataDir });
      assert.equal(r.code, 1, JSON.stringify(args));
      assert.equal(parseSingleJson(r).error.code, 'invalid-input');
    }
    assert.equal(seen.length, 1);
  } finally {
    await env.stop();
  }
});

// 票04 的 yolo 授权错误码端到端断言见文件末尾「票04 接缝」用例：
// 用正式桥（CLI→正式桥→假 ctx）隔离复现，覆盖 create --mode yolo 与 mode 的
// not-declared/not-granted，避免假桥绕过对端导致漏网。

test('02.2 宿主离线时 create 超时回 pending（exit 0），之后 task 可查', async () => {
  const env = await startCliEnv({ bridge: false }); // 无桥在线
  try {
    const cr = await runCli(['create', '--host', 'zcode', '--prompt', 'x'],
      { dataDir: env.dataDir });
    assert.equal(cr.code, 0);
    const json = parseSingleJson(cr);
    assert.equal(json.ok, true);
    assert.equal(json.status, 'pending');
    assert.ok(json.taskId);
    // pending：宿主回执未到，无 operation 引用。
    assert.equal(json.operation, null);

    const tk = await runCli(['task', json.taskId], { dataDir: env.dataDir });
    assert.equal(tk.code, 0);
    const tkJson = parseSingleJson(tk);
    assert.equal(tkJson.ok, true);
    assert.equal(tkJson.task.taskId, json.taskId); // 同一任务，未新建
    assert.equal(tkJson.task.status, 'queued');
  } finally {
    await env.stop();
  }
});

test('02.2 task 未知 id → task-not-found 非零退出；缺参数 → invalid-input', async () => {
  const env = await startCliEnv();
  try {
    const missing = await runCli(['task', '00000000-0000-0000-0000-000000000000'],
      { dataDir: env.dataDir });
    assert.equal(missing.code, 1);
    assert.equal(parseSingleJson(missing).error.code, 'task-not-found');

    const noArg = await runCli(['task'], { dataDir: env.dataDir });
    assert.equal(noArg.code, 1);
    assert.equal(parseSingleJson(noArg).error.code, 'invalid-input');
  } finally {
    await env.stop();
  }
});

test('02.2 wait taskId 分支：只等 RPC 回执终态；timeout 报 wait-timeout', async () => {
  const env = await startCliEnv({
    handlers: {
      // s1 延迟 400ms 回执，验证 wait 会等到 done；s2 永不回执。
      send: (task) => {
        if (task.input.session === 'zcode:s1') {
          return new Promise((resolve) => {
            setTimeout(() => resolve({ ok: true, result: { status: 'accepted' } }), 400);
          });
        }
        return new Promise(() => {}); // 永不完成
      },
    },
  });
  try {
    const cr = await runCli(['send', 'zcode:s1', '--prompt', 'W1'], { dataDir: env.dataDir });
    const { taskId } = parseSingleJson(cr);

    const waited = await runCli(['wait', taskId, '--timeout', '8000'], { dataDir: env.dataDir });
    assert.equal(waited.code, 0);
    const wJson = parseSingleJson(waited);
    assert.equal(wJson.ok, true);
    assert.equal(wJson.task.status, 'done');
    assert.equal(wJson.task.taskId, taskId);

    // 未完成（桥不回执）→ 到期 wait-timeout，非零退出。
    const cr2 = await runCli(['send', 'zcode:s2', '--prompt', 'W2'], { dataDir: env.dataDir });
    const pending = parseSingleJson(cr2);
    const timedOut = await runCli(['wait', pending.taskId, '--timeout', '300'],
      { dataDir: env.dataDir });
    assert.equal(timedOut.code, 1);
    assert.equal(parseSingleJson(timedOut).error.code, 'wait-timeout');

    // 未知任务 → task-not-found。
    const nf = await runCli(['wait', '00000000-0000-0000-0000-000000000000', '--timeout', '500'],
      { dataDir: env.dataDir });
    assert.equal(nf.code, 1);
    assert.equal(parseSingleJson(nf).error.code, 'task-not-found');
  } finally {
    await env.stop();
  }
});

test('02.2 wait operation 分支：宿主引用原样传桥；--host 指定宿主；--mode any 覆盖默认 all', async () => {
  let seenInput = null;
  const env = await startCliEnv({
    handlers: {
      // B1（复审裁定）：send 成功回执带宿主可等待操作引用。
      send: () => ({
        ok: true,
        result: {
          status: 'accepted', accepted: 'start_now',
          operation: { sessionId: 's1', commandId: 'cmd_op1' },
        },
      }),
      wait: (task) => {
        seenInput = task.input;
        return {
          ok: true,
          result: {
            operations: task.input.operations.map((op) => ({ ...op, status: 'done' })),
          },
        };
      },
    },
  });
  try {
    const cr = await runCli(['send', 'zcode:s1', '--prompt', 'OP1'], { dataDir: env.dataDir });
    const op = parseSingleJson(cr).operation;
    assert.deepEqual(op, { sessionId: 's1', commandId: 'cmd_op1' });

    // 宿主引用是对象形式（无可推导前缀），operation 分支需 --host。
    const w = await runCli(
      ['wait', JSON.stringify(op), '--host', 'zcode', '--timeout', '2000'],
      { dataDir: env.dataDir },
    );
    assert.equal(w.code, 0);
    const wJson = parseSingleJson(w);
    assert.equal(wJson.status, 'done');
    // 原样传桥：operations[0] 与 create/send 输出的 operation 完全一致。
    assert.deepEqual(seenInput.operations, [op]);
    assert.equal(seenInput.mode, 'all'); // 默认 all
    assert.equal(wJson.result.operations[0].commandId, op.commandId);
    assert.equal(wJson.result.operations[0].sessionId, op.sessionId);

    const w2 = await runCli(
      ['wait', JSON.stringify(op), '--host', 'zcode', '--timeout', '2000', '--mode', 'any'],
      { dataDir: env.dataDir },
    );
    assert.equal(w2.code, 0);
    assert.equal(seenInput.mode, 'any');

    // 对象引用推不出宿主且缺 --host → 本地 invalid-input，不产生任务。
    const noHost = await runCli(['wait', JSON.stringify(op), '--timeout', '2000'],
      { dataDir: env.dataDir });
    assert.equal(noHost.code, 1);
    assert.equal(parseSingleJson(noHost).error.code, 'invalid-input');
  } finally {
    await env.stop();
  }
});

test('02.2 wait operation 分支：带 <host>: 前缀字符串会话自动推导宿主', async () => {
  let seenInput = null;
  const env = await startCliEnv({
    handlers: {
      send: () => ({
        ok: true,
        result: {
          status: 'accepted', accepted: 'start_now',
          operation: { sessionId: 'zcode:s1', commandId: 'cmd_op2' }, // 带前缀字符串
        },
      }),
      wait: (task) => {
        seenInput = task.input;
        return { ok: true, result: { operations: [{ ...task.input.operations[0], status: 'done' }] } };
      },
    },
  });
  try {
    const cr = await runCli(['send', 'zcode:s1', '--prompt', 'OP2'], { dataDir: env.dataDir });
    const op = parseSingleJson(cr).operation;

    // 不给 --host：从 sessionId 的 `zcode:` 前缀推导宿主。
    const w = await runCli(['wait', JSON.stringify(op), '--timeout', '2000'],
      { dataDir: env.dataDir });
    assert.equal(w.code, 0);
    assert.equal(parseSingleJson(w).status, 'done');
    assert.deepEqual(seenInput.operations, [op]);
  } finally {
    await env.stop();
  }
});

// ---- 票05：wait --command 无 JSON 写法 --------------------------------------

test('票05 wait <session> --command <id>：无需 JSON 构造 {sessionId,commandId} 交桥 wait', async () => {
  let seenInput = null;
  const env = await startCliEnv({
    handlers: {
      wait: (task) => {
        seenInput = task.input;
        return { ok: true, result: { operations: task.input.operations.map((op) => ({ ...op, status: 'done' })) } };
      },
    },
  });
  try {
    // session 带 host: 前缀 → 从前缀派生 host；构造 {sessionId, commandId}。
    const w = await runCli(
      ['wait', 'zcode:s1', '--command', 'cmd_05_1', '--timeout', '2000'],
      { dataDir: env.dataDir },
    );
    assert.equal(w.code, 0, `stdout=${w.stdout} stderr=${w.stderr}`);
    const json = parseSingleJson(w);
    assert.equal(json.status, 'done');
    assert.deepEqual(seenInput.operations, [{ sessionId: 'zcode:s1', commandId: 'cmd_05_1' }]);
    assert.equal(seenInput.mode, 'all');
  } finally {
    await env.stop();
  }
});

test('票05 wait --command 错误路径：缺 session / 缺 command / 非法 session / 非法 timeout 均为受控 JSON', async () => {
  const env = await startCliEnv();
  try {
    const cases = [
      ['--command', 'c1'],                                  // 缺 session（无位置参数）
      ['zcode:s1', '--command'],                            // 缺 command 值
      ['bad ref', '--command', 'c1'],                       // 非法 session（含空格）
      ['zcode:s1', '--command', 'c1', '--timeout', 'nope'], // 非法 timeout
    ];
    for (const args of cases) {
      const r = await runCli(['wait', ...args], { dataDir: env.dataDir });
      assert.equal(r.code, 1, `args=${JSON.stringify(args)} stdout=${r.stdout}`);
      assert.equal(parseSingleJson(r).error.code, 'invalid-input');
    }
  } finally {
    await env.stop();
  }
});

test('02.2 watch / unwatch / events / ask 输出契约正确', async () => {
  const env = await startCliEnv();
  try {
    const w = await runCli(['watch', 'zcode:s1'], { dataDir: env.dataDir });
    assert.equal(w.code, 0);
    assert.deepEqual(parseSingleJson(w), { ok: true, session: 'zcode:s1', subscriber: 'webhook', watched: true, on: ['done'], once: false, subscribers: ['webhook'] });
    assert.equal(env.ctx.hub.store.isSessionWatched('zcode:s1'), true);

    const w2 = await runCli(['watch', 'zcode:s1', '--on', 'attention,done', '--once'], { dataDir: env.dataDir });
    assert.equal(w2.code, 0);
    assert.deepEqual(parseSingleJson(w2), { ok: true, session: 'zcode:s1', subscriber: 'webhook', watched: true, on: ['attention', 'done'], once: true, subscribers: ['webhook'] });
    const ws = await runCli(['watches'], { dataDir: env.dataDir });
    assert.equal(ws.code, 0);
    assert.deepEqual(parseSingleJson(ws).watches.map((x) => [x.sessionRef, x.on.sort(), x.once]),
      [['zcode:s1', ['attention', 'done'], true]]);
    const badOn = await runCli(['watch', 'zcode:s1', '--on', 'later'], { dataDir: env.dataDir });
    assert.equal(badOn.code, 1);
    const badNotifyOn = await runCli(['list', '--host', 'zcode', '--notify-on', 'done'], { dataDir: env.dataDir });
    assert.equal(badNotifyOn.code, 1);

    // ZCode 里的 agent：未给 --session 时用 ZCODE_SESSION_ID 补会话归属；非法值忽略。
    const zn = await runCli(['notify', 'ZN-MARKER'],
      { dataDir: env.dataDir, extraEnv: { ZCODE_SESSION_ID: 'sess_abc-123' } });
    assert.equal(zn.code, 0);
    let evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, 'zcode:sess_abc-123');
    const zbad = await runCli(['notify', 'ZN-MARKER2'],
      { dataDir: env.dataDir, extraEnv: { ZCODE_SESSION_ID: '../evil' } });
    assert.equal(zbad.code, 0);
    evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, null);

    // DeepSeek Harness（dsh）里跑：会话取 DSH_SESSION_ID。
    const dn = await runCli(['notify', 'DN-MARKER'], { dataDir: env.dataDir, extraEnv: { DSH_SESSION_ID: 'd-42' } });
    assert.equal(dn.code, 0);
    evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, 'dsh:d-42');

    // 通用：任何宿主的插件设 MSGBOX_SESSION=<宿主>:<id>（新宿主不用改 CLI）；优先于宿主自带变量，非法值忽略。
    const gn = await runCli(['notify', 'GN-MARKER'],
      { dataDir: env.dataDir, extraEnv: { MSGBOX_SESSION: 'codex:t-9', ZCODE_SESSION_ID: 'sess_abc-123' } });
    assert.equal(gn.code, 0);
    evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, 'codex:t-9');
    await runCli(['notify', 'GN-MARKER2'], { dataDir: env.dataDir, extraEnv: { MSGBOX_SESSION: 'no colon' } });
    evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, null);

    const agyEnv = { ANTIGRAVITY_CONVERSATION_ID: 'conv-42' };
    const an = await runCli(['notify', 'AN-MARKER'], { dataDir: env.dataDir, extraEnv: agyEnv });
    assert.equal(an.code, 0);
    evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, 'antigravity:conv-42');
    const agyBad = await runCli(['notify', 'AN-BAD'], {
      dataDir: env.dataDir, extraEnv: { ANTIGRAVITY_CONVERSATION_ID: '../evil' },
    });
    assert.equal(agyBad.code, 0);
    evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, null);
    const agyWhoami = parseSingleJson(await runCli(['whoami'], { dataDir: env.dataDir, extraEnv: agyEnv }));
    assert.equal(agyWhoami.you.address, 'antigravity:conv-42');

    // Claude Code 桌面端里跑：会话取 CLAUDE_CODE_HOST_SESSION_ID（local_…）；--to 写 webhook。
    const claudeEnv = { CLAUDECODE: '1', CLAUDE_CODE_HOST_SESSION_ID: 'local_abc-1' };
    const cn = await runCli(['notify', 'CN-MARKER', '--to', 'webhook'], { dataDir: env.dataDir, extraEnv: claudeEnv });
    assert.equal(cn.code, 0);
    evs = env.ctx.hub.listEvents();
    assert.equal(evs[evs.length - 1].sessionRef, 'claude:local_abc-1');
    const badTo = await runCli(['notify', 'x', '--to', '施工方'], { dataDir: env.dataDir });
    assert.equal(badTo.code, 1);
    const talks = await runCli(['talks', '--limit', '5'], { dataDir: env.dataDir });
    assert.equal(talks.code, 0);
    assert.deepEqual(parseSingleJson(talks), { ok: true, talks: [] });
    assert.equal((await runCli(['talks', '--limit', '0'], { dataDir: env.dataDir })).code, 1);
    await runCli(['send', 'zcode:s7', '--prompt', 'FROM-PM'], { dataDir: env.dataDir, extraEnv: claudeEnv });
    const fwd = env.ctx.hub.store.recentForwards({ limit: 1 })[0];
    assert.equal(fwd.fromRole, 'pm');
    assert.equal(fwd.fromSession, 'claude:local_abc-1');
    const agySend = await runCli(['send', 'zcode:s7', '--prompt', 'FROM-AGY'], {
      dataDir: env.dataDir, extraEnv: agyEnv,
    });
    assert.equal(agySend.code, 0);
    assert.equal(env.ctx.hub.store.recentForwards({ limit: 10 }).find((f) => f.fromSession === 'antigravity:conv-42').fromSession, 'antigravity:conv-42');

    const uw = await runCli(['unwatch', 'zcode:s1'], { dataDir: env.dataDir });
    assert.equal(uw.code, 0);
    assert.deepEqual(parseSingleJson(uw), { ok: true, session: 'zcode:s1', subscriber: 'webhook', watched: false, removed: 1, subscribers: [] });
    assert.equal(env.ctx.hub.store.isSessionWatched('zcode:s1'), false);

    // 多方订阅：在产品经理会话里不写 --for 就是订给自己；--for webhook 替 webhook 接入方挂；--all 全取消。
    const mine = parseSingleJson(await runCli(['watch', 'zcode:s1'], { dataDir: env.dataDir, extraEnv: claudeEnv }));
    assert.equal(mine.subscriber, 'claude:local_abc-1');
    const forD = parseSingleJson(await runCli(['watch', 'zcode:s1', '--for', 'webhook', '--on', 'attention'],
      { dataDir: env.dataDir, extraEnv: claudeEnv }));
    assert.deepEqual(forD.subscribers, ['claude:local_abc-1', 'webhook']);
    const forS = parseSingleJson(await runCli(['watch', 'zcode:s1', '--for', 'claude:local_other'], { dataDir: env.dataDir }));
    assert.equal(forS.subscriber, 'claude:local_other');
    const listed = parseSingleJson(await runCli(['watches', '--session', 'zcode:s1'], { dataDir: env.dataDir }));
    assert.equal(listed.watches.length, 3);
    assert.equal((await runCli(['watch', 'zcode:s1', '--for', '路人'], { dataDir: env.dataDir })).code, 1);
    assert.equal((await runCli(['watch', 'zcode:s1', '--all'], { dataDir: env.dataDir })).code, 1);
    const one = parseSingleJson(await runCli(['unwatch', 'zcode:s1', '--for', '我'], { dataDir: env.dataDir, extraEnv: claudeEnv }));
    assert.deepEqual(one.subscribers, ['webhook', 'claude:local_other']);
    const all = parseSingleJson(await runCli(['unwatch', 'zcode:s1', '--all'], { dataDir: env.dataDir }));
    assert.equal(all.removed, 2);
    assert.equal(env.ctx.hub.store.isSessionWatched('zcode:s1'), false);

    const ask = await runCli(['ask', 'ASK-QUESTION-MARKER', '--session', 'zcode:s1'],
      { dataDir: env.dataDir });
    assert.equal(ask.code, 0);
    const askJson = parseSingleJson(ask);
    assert.equal(askJson.ok, true);
    assert.ok(Number.isInteger(askJson.eventId));
    const events = env.ctx.hub.listEvents();
    assert.equal(events[events.length - 1].type, 'agent.ask');
    assert.equal(events[events.length - 1].data.message, 'ASK-QUESTION-MARKER');

    const ev = await runCli(['events', '--since', '0'], { dataDir: env.dataDir });
    assert.equal(ev.code, 0);
    const evJson = parseSingleJson(ev);
    assert.equal(evJson.ok, true);
    assert.equal(evJson.events.length >= 1, true);
    assert.ok(evJson.lastId >= evJson.events[evJson.events.length - 1].id);

    const badWatch = await runCli(['watch', 'no-colon'], { dataDir: env.dataDir });
    assert.equal(badWatch.code, 1);
    assert.equal(parseSingleJson(badWatch).error.code, 'invalid-input');
  } finally {
    await env.stop();
  }
});

test('02.2 serve 就绪输出一条 JSON；运行日志不混入 stdout；SIGINT 优雅退出', async () => {
  const dir = tempDir('serve');
  // --port 0：随机端口隔离，避免与真实 hub 占用的 47831 冲突；就绪 JSON 里的
  // port 字段是 hub 用 server.address().port 得到的实际端口，供下方假桥交互使用。
  const child = spawn(process.execPath, [BIN, 'serve', '--port', '0'], {
    cwd: path.dirname(BIN),
    env: { MSGBOX_DATA_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out = [];
  child.stdout.on('data', (c) => out.push(c));
  try {
    // 等待就绪行。
    let ready = null;
    for (let i = 0; i < 100 && !ready; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const text = Buffer.concat(out).toString('utf8').trim();
      if (text.length > 0) ready = JSON.parse(text.split('\n')[0]);
    }
    assert.ok(ready, 'serve 未在 5s 内输出就绪 JSON');
    assert.equal(ready.ok, true);
    assert.equal(ready.state, 'listening');
    const port = ready.port;

    // 用运行中的 hub 做一次桥交互（运行日志只落文件，不进 stdout）。
    const hubJson = JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8'));
    assert.equal(hubJson.port, port);
    const bridge = startFakeBridge({ hub: { port, token: hubJson.token } });
    await new Promise((r) => setTimeout(r, 300));
    bridge.stop();

    const textBefore = Buffer.concat(out).toString('utf8').trim();
    assert.equal(textBefore.split('\n').length, 1, '运行日志混入了 stdout');

    // 日志确实落在文件里（受控字段）。
    const logsDir = path.join(dir, 'logs');
    assert.ok(fs.existsSync(logsDir));

    child.kill();
    // Windows 上 child.kill 无法触发子进程的 SIGINT 处理器（真实控制台
    // Ctrl+C 可以），且被杀进程 close 事件 code 为 null（带 signal）。
    // 因此这里只断言进程已退出、stdout 仍只有就绪一行；优雅停止由
    // SIGINT/SIGTERM 处理器实现覆盖，平台限制记入回报。
    const closed = new Promise((resolve) => child.on('close', resolve));
    const result = await Promise.race([
      closed.then(() => 'closed'),
      new Promise((r) => setTimeout(() => r('timeout'), 3000)),
    ]);
    assert.equal(result, 'closed', 'serve 子进程应被终止');
    const finalLines = Buffer.concat(out).toString('utf8').trim().split('\n');
    assert.equal(finalLines.length, 1, `serve stdout 仍应只有就绪一行：${JSON.stringify(finalLines)}`);
  } finally {
    child.kill('SIGKILL');
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* 忽略 */ }
  }
});

// ---- 02.3 prompt 三种输入 ------------------------------------------------------

test('02.3 --prompt 提交中文、空格、引号，假桥收到预期正文', async () => {
  const env = await startCliEnv({
    handlers: { send: () => ({ ok: true, result: { status: 'accepted' } }) },
  });
  try {
    const text = '中文正文 带 空格 "引号" 与单引号';
    const r = await runCli(['send', 'zcode:s1', '--prompt', text], { dataDir: env.dataDir });
    assert.equal(r.code, 0);
    const delivered = env.bridge.received[env.bridge.received.length - 1];
    assert.equal(delivered.action, 'send');
    assert.equal(bodyOf(delivered.input.prompt), text);
    assert.match(delivered.input.prompt, /<msgbox_reminder>/);
    assert.equal(delivered.input.session, 'zcode:s1');
  } finally {
    await env.stop();
  }
});

test('02.3 --prompt-file 按 UTF-8 读取（含中文、换行、引号）', async () => {
  const env = await startCliEnv({
    handlers: { create: () => ({ ok: true, result: { creation: 'created', session: 'zcode:n' } }) },
  });
  try {
    const file = path.join(env.dataDir, 'prompt.txt');
    const content = '第一行 中文\n第二行 "引号" 与 \\ 反斜杠\n';
    fs.writeFileSync(file, content, 'utf8');
    const r = await runCli(['create', '--host', 'zcode', '--prompt-file', file],
      { dataDir: env.dataDir });
    assert.equal(r.code, 0);
    const delivered = env.bridge.received[env.bridge.received.length - 1];
    assert.equal(bodyOf(delivered.input.prompt), content);
    assert.match(delivered.input.prompt, /<msgbox_reminder>/);
  } finally {
    await env.stop();
  }
});

test('02.3 --prompt - 从 stdin 读取完整正文', async () => {
  const env = await startCliEnv({
    handlers: { send: () => ({ ok: true, result: { status: 'accepted' } }) },
  });
  try {
    const content = 'STDIN 正文 第一行\n第二行 "quotes" 中文\n';
    const r = await runCli(['send', 'zcode:s1', '--prompt', '-'], { dataDir: env.dataDir, input: content });
    assert.equal(r.code, 0);
    const delivered = env.bridge.received[env.bridge.received.length - 1];
    assert.equal(bodyOf(delivered.input.prompt), content);
    assert.match(delivered.input.prompt, /<msgbox_reminder>/);
  } finally {
    await env.stop();
  }
});

test('02.3 多来源、缺来源、文件读取失败、空正文：JSON 报错且非零退出，不执行宿主动作', async () => {
  const env = await startCliEnv({
    handlers: {
      create: () => ({ ok: true, result: { creation: 'created', session: 'zcode:x' } }),
      send: () => ({ ok: true, result: { status: 'accepted' } }),
    },
  });
  try {
    const file = path.join(env.dataDir, 'p.txt');
    fs.writeFileSync(file, 'content', 'utf8');

    // 多来源。
    const multi = await runCli(
      ['create', '--host', 'zcode', '--prompt', 'a', '--prompt-file', file],
      { dataDir: env.dataDir },
    );
    assert.equal(multi.code, 1);
    assert.equal(parseSingleJson(multi).error.code, 'invalid-input');

    // 缺来源。
    const missing = await runCli(['create', '--host', 'zcode'], { dataDir: env.dataDir });
    assert.equal(missing.code, 1);
    assert.equal(parseSingleJson(missing).error.code, 'invalid-input');

    const missingSend = await runCli(['send', 'zcode:s1'], { dataDir: env.dataDir });
    assert.equal(missingSend.code, 1);
    assert.equal(parseSingleJson(missingSend).error.code, 'invalid-input');

    // 文件读取失败。
    const unreadable = await runCli(
      ['create', '--host', 'zcode', '--prompt-file', path.join(env.dataDir, 'no-such-file.txt')],
      { dataDir: env.dataDir },
    );
    assert.equal(unreadable.code, 1);
    assert.equal(parseSingleJson(unreadable).error.code, 'prompt-file-unreadable');

    // 空正文（--prompt ""）。
    const empty = await runCli(['send', 'zcode:s1', '--prompt', ''], { dataDir: env.dataDir });
    assert.equal(empty.code, 1);
    assert.equal(parseSingleJson(empty).error.code, 'invalid-input');

    // 空 stdin。
    const emptyStdin = await runCli(['send', 'zcode:s1', '--prompt', '-'],
      { dataDir: env.dataDir, input: '' });
    assert.equal(emptyStdin.code, 1);
    assert.equal(parseSingleJson(emptyStdin).error.code, 'invalid-input');

    // 全程假桥未收到任何动作。
    assert.equal(env.bridge.received.length, 0);
  } finally {
    await env.stop();
  }
});

test('02.2 wait 混用 taskId 与 operation、旧派发对象/无宿主可推 → invalid-input', async () => {
  const env = await startCliEnv();
  try {
    const mixed = await runCli(
      ['wait', '00000000-0000-0000-0000-000000000000', '{"taskId":"t1","action":"send","input":{}}'],
      { dataDir: env.dataDir },
    );
    assert.equal(mixed.code, 1);
    assert.equal(parseSingleJson(mixed).error.code, 'invalid-input');

    // 旧 hub 派发对象（B1 前的 operation 形状）不再被 operation 分支接受：
    // 既无可推导宿主，hub 侧校验也只接受宿主引用。
    const legacy = await runCli(
      ['wait', '{"taskId":"t1","action":"send","input":{}}'],
      { dataDir: env.dataDir },
    );
    assert.equal(legacy.code, 1);
    assert.equal(parseSingleJson(legacy).error.code, 'invalid-input');

    const badFlag = await runCli(['status', '--bogus'], { dataDir: env.dataDir });
    assert.equal(badFlag.code, 1);
    assert.equal(parseSingleJson(badFlag).error.code, 'invalid-input');
  } finally {
    await env.stop();
  }
});

// ---- B1 接缝：CLI → 正式桥（zcode-bridge 插件）→ 假 ctx ----------------------
// 既有 CLI 测试用假桥、桥测试直接 submitTask，各绕对端（正是漏网原因）；
// 本用例走完整链路：msgbox send/create 输出的顶层 operation（宿主引用）
// 原样回放给 msgbox wait，正式桥还原为 ctx.sessions.waitSessions 入参。

const SEAM_TIMINGS = {
  pullWaitMs: 100,
  heartbeatMs: 50,
  backoffInitialMs: 20,
  backoffMaxMs: 150,
  helloTimeoutMs: 3000,
  requestTimeoutMarginMs: 3000,
};

test('B1 接缝 CLI→正式桥→假ctx：send→wait 与 create→wait 端到端', async () => {
  const env = await startCliEnv({ bridge: false }); // 不起假桥，改用正式桥
  const fake = createFakeCtx();
  const bridge = createBridge(fake, {
    configPath: path.join(env.dataDir, 'hub.json'),
    timings: SEAM_TIMINGS,
  });
  bridge.start();
  try {
    for (let i = 0; i < 100 && env.ctx.hub.getBridge('zcode-bridge')?.online !== true; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(env.ctx.hub.getBridge('zcode-bridge')?.online, true, 'real bridge online');

    // send：顶层 operation = 宿主可等待操作引用（原样）。
    const sd = await runCli(['send', 'zcode:sess_1', '--prompt', 'SEAM-SEND-PROMPT'],
      { dataDir: env.dataDir });
    assert.equal(sd.code, 0);
    const sdJson = parseSingleJson(sd);
    assert.equal(sdJson.status, 'done');
    const op = sdJson.operation;
    assert.equal(op.sessionId, 'sess_1');
    assert.equal(op.commandId, 'cmd_send_1');

    // wait：原样回放；正式桥还原为 waitSessions {sessionId, commandId}。
    fake.setBehavior('waitSessions', (input) => ({
      status: 'completed',
      operations: input.operations.map((o) => ({ ...o, status: 'completed' })),
    }));
    const w = await runCli(
      ['wait', JSON.stringify(op), '--host', 'zcode', '--timeout', '1500'],
      { dataDir: env.dataDir },
    );
    assert.equal(w.code, 0, w.stdout);
    const wJson = parseSingleJson(w);
    assert.equal(wJson.status, 'done');
    assert.deepEqual(wJson.result, {
      status: 'completed',
      operations: [{ sessionId: 'sess_1', commandId: 'cmd_send_1', status: 'completed' }],
    });
    const waitCall = fake.calls.filter((c) => c.method === 'waitSessions')[0];
    assert.ok(waitCall, 'waitSessions called by real bridge');
    assert.deepEqual(waitCall.input, {
      operations: [{ sessionId: 'sess_1', commandId: 'cmd_send_1' }],
      mode: 'all',
      timeoutMs: 1500,
    });

    // create → wait 同链路（默认 mode=all）。
    const cr = await runCli(['create', '--host', 'zcode', '--prompt', 'SEAM-CREATE-PROMPT'],
      { dataDir: env.dataDir });
    assert.equal(cr.code, 0);
    const cop = parseSingleJson(cr).operation;
    assert.equal(cop.sessionId, 'sess_created_1');
    assert.equal(cop.commandId, 'cmd_create_1');

    const w2 = await runCli(
      ['wait', JSON.stringify(cop), '--host', 'zcode', '--timeout', '1500'],
      { dataDir: env.dataDir },
    );
    assert.equal(w2.code, 0, w2.stdout);
    assert.equal(parseSingleJson(w2).status, 'done');
    const waitCall2 = fake.calls.filter((c) => c.method === 'waitSessions')[1];
    assert.deepEqual(waitCall2.input.operations, [
      { sessionId: 'sess_created_1', commandId: 'cmd_create_1' },
    ]);
    assert.equal(waitCall2.input.mode, 'all');
  } finally {
    await bridge.stop();
    await env.stop();
  }
});

test('票05返工 接缝：真实桥裸 operation → next.wait 补 host → 复制执行到达同一 waitSessions', async () => {
  await withSeamBridge(async ({ env, fake }) => {
    // 真实桥 createSession 默认回执：operation.sessionId = 裸 sess_created_1。
    const cr = await runCli(['create', '--host', 'zcode', '--prompt', 'SEAM-NEXT-WAIT'],
      { dataDir: env.dataDir });
    assert.equal(cr.code, 0, cr.stdout);
    const json = parseSingleJson(cr);
    assert.equal(json.status, 'done');
    assert.equal(json.operation.sessionId, 'sess_created_1'); // 桥原样裸 id
    // hub 补 zcode: 前缀，命令可复制执行。
    assert.equal(json.next.wait,
      'msgbox wait zcode:sess_created_1 --command cmd_create_1 --timeout 60000');

    // 把 next.wait 当真复制执行：解析出 session 与 commandId，用 --command 新写法。
    const m = /^msgbox wait (\S+) --command (\S+) --timeout 60000$/.exec(json.next.wait);
    assert.ok(m, `next.wait 形状正确: ${json.next.wait}`);
    const [, session, commandId] = m;
    fake.setBehavior('waitSessions', (input) => ({
      status: 'completed',
      operations: input.operations.map((o) => ({ ...o, status: 'completed' })),
    }));
    const w = await runCli(['wait', session, '--command', commandId, '--timeout', '1500'],
      { dataDir: env.dataDir });
    assert.equal(w.code, 0, `复制执行应成功: ${w.stdout} ${w.stderr}`);
    assert.equal(parseSingleJson(w).status, 'done');
    // 到达同一 waitSessions 操作：桥还原为裸 sessionId + 同一 commandId。
    const waitCall = fake.calls.filter((c) => c.method === 'waitSessions')[0];
    assert.ok(waitCall, 'waitSessions called by real bridge');
    assert.deepEqual(waitCall.input.operations, [
      { sessionId: 'sess_created_1', commandId: 'cmd_create_1' },
    ]);
  });
});

// ---- 票04 接缝：CLI → 正式桥 → 假ctx：yolo 授权错误码端到端 ------------------
// 用正式桥而非假桥，覆盖 create --mode yolo 与 mode 两条 yolo 入口：
// 上游抛 not-declared/not-granted，经 asSessionError→/bridge/result→hub→/api/call
// → CLI 输出 errorCode 必须保留受控码，异常原文不得进入结果或日志。

async function withSeamBridge(fn) {
  const env = await startCliEnv({ bridge: false });
  const fake = createFakeCtx();
  const bridge = createBridge(fake, {
    configPath: path.join(env.dataDir, 'hub.json'),
    timings: SEAM_TIMINGS,
  });
  bridge.start();
  try {
    for (let i = 0; i < 100 && env.ctx.hub.getBridge('zcode-bridge')?.online !== true; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(env.ctx.hub.getBridge('zcode-bridge')?.online, true, 'real bridge online');
    return await fn({ env, fake, bridge });
  } finally {
    await bridge.stop();
    await env.stop();
  }
}

function throwHostError(code) {
  return () => {
    const e = new Error(`ERRMSG-YOLO-SENTINEL-${code}-hidden-detail`);
    e.code = code;
    throw e;
  };
}

test('票04 接缝 create --mode yolo：not-declared / not-granted 端到端保留为避免 bridge-error', async () => {
  await withSeamBridge(async ({ env, fake }) => {
    for (const code of ['not-declared', 'not-granted']) {
      fake.setBehavior('createSession', throwHostError(code));
      const r = await runCli(
        ['create', '--host', 'zcode', '--prompt', 'yolo', '--mode', 'yolo'],
        { dataDir: env.dataDir },
      );
      assert.equal(r.code, 0, r.stdout); // 拿到确定终态
      const json = parseSingleJson(r);
      assert.equal(json.status, 'failed', `${code}: ${r.stdout}`);
      assert.equal(json.errorCode, code, `create --mode yolo ${code}`);
      // 异常原文不进结果、不进 CLI 输出。
      assert.ok(!JSON.stringify(json).includes('ERRMSG-YOLO-SENTINEL'), 'result 无异常原文');
      assert.ok(!r.stdout.includes('ERRMSG-YOLO-SENTINEL'), 'stdout 无异常原文');
      // 桥日志也只记受控码，不记异常原文。
      const logs = fake.logs.map((l) => l.msg).join('\n');
      assert.ok(logs.includes(`create failed code=${code}`), `log 含受控码 ${code}`);
      assert.ok(!logs.includes('ERRMSG-YOLO-SENTINEL'), 'log 无异常原文');
    }
  });
});

test('票04 接缝 mode yolo：not-declared / not-granted / forbidden 端到端保留，异常原文不外泄', async () => {
  await withSeamBridge(async ({ env, fake }) => {
    for (const code of ['not-declared', 'not-granted', 'forbidden']) {
      fake.setBehavior('setPermissionMode', throwHostError(code));
      const r = await runCli(['mode', 'zcode:s1', 'yolo'], { dataDir: env.dataDir });
      assert.equal(r.code, 0, r.stdout);
      const json = parseSingleJson(r);
      assert.equal(json.status, 'failed', `${code}: ${r.stdout}`);
      assert.equal(json.errorCode, code, `mode yolo ${code}`);
      assert.ok(!JSON.stringify(json).includes('ERRMSG-YOLO-SENTINEL'), 'result 无异常原文');
      assert.ok(!r.stdout.includes('ERRMSG-YOLO-SENTINEL'), 'stdout 无异常原文');
      const logs = fake.logs.map((l) => l.msg).join('\n');
      assert.ok(logs.includes(`mode failed code=${code}`), `log 含受控码 ${code}`);
      assert.ok(!logs.includes('ERRMSG-YOLO-SENTINEL'), 'log 无异常原文');
    }
  });
});

test('票04 接缝 不带 mode 的 create 与 send 失败仍为 bridge-error（语义不变）', async () => {
  await withSeamBridge(async ({ env, fake }) => {
    // create 不带 mode：即便上游抛 not-granted，也不保留码（只有 create+mode 才保留）。
    fake.setBehavior('createSession', throwHostError('not-granted'));
    const cr = await runCli(['create', '--host', 'zcode', '--prompt', 'plain'],
      { dataDir: env.dataDir });
    assert.equal(cr.code, 0, cr.stdout);
    assert.equal(parseSingleJson(cr).errorCode, 'bridge-error');

    // send 失败仍为 bridge-error。
    fake.setBehavior('sendToSession', throwHostError('not-granted'));
    const sd = await runCli(['send', 'zcode:s1', '--prompt', 'plain'], { dataDir: env.dataDir });
    assert.equal(sd.code, 0, sd.stdout);
    assert.equal(parseSingleJson(sd).errorCode, 'bridge-error');
  });
});

// ---- 票05：create/send 回执 next.wait 三分支 ---------------------------------

test('票05 create 成功且有 operation（真实桥裸 sessionId）：next.wait 补 host 前缀后可复制执行', async () => {
  const env = await startCliEnv({
    handlers: {
      create: () => ({
        ok: true,
        result: {
          creation: 'created', session: 'zcode:new1',
          // 真实桥：顶层 session 带前缀，operation.sessionId 是裸 id（桥不规范化 operation）。
          operation: { session: { sessionId: 'new1' }, sessionId: 'new1', commandId: 'cmd_create_nw' },
        },
      }),
    },
  });
  try {
    const r = await runCli(['create', '--host', 'zcode', '--prompt', 'NW1'], { dataDir: env.dataDir });
    const json = parseSingleJson(r);
    assert.equal(json.status, 'done');
    assert.equal(json.operation.commandId, 'cmd_create_nw'); // 原 operation 保留（裸 id 不改）
    assert.equal(json.operation.sessionId, 'new1');
    // hub 侧用任务 host 补前缀，命令可复制执行通过 isSafeSessionRef。
    assert.equal(json.next.wait,
      'msgbox wait zcode:new1 --command cmd_create_nw --timeout 60000');
  } finally {
    await env.stop();
  }
});

test('票05 send 成功且有 operation（裸 sessionId）：next.wait 补 host 前缀', async () => {
  const env = await startCliEnv({
    handlers: {
      send: () => ({
        ok: true,
        result: {
          status: 'accepted', accepted: 'start_now',
          operation: { sessionId: 's1', commandId: 'cmd_send_nw' },
        },
      }),
    },
  });
  try {
    const r = await runCli(['send', 'zcode:s1', '--prompt', 'NW2'], { dataDir: env.dataDir });
    const json = parseSingleJson(r);
    assert.equal(json.next.wait, 'msgbox wait zcode:s1 --command cmd_send_nw --timeout 60000');
  } finally {
    await env.stop();
  }
});

test('票05 pending：next.wait 为 taskId 等待字符串（只等 RPC 回执）', async () => {
  const env = await startCliEnv({ bridge: false }); // 宿主离线 → 提交后超时 pending
  try {
    const r = await runCli(['create', '--host', 'zcode', '--prompt', 'NW-PENDING'],
      { dataDir: env.dataDir });
    const json = parseSingleJson(r);
    assert.equal(json.status, 'pending');
    assert.ok(json.taskId);
    assert.equal(json.next.wait, `msgbox wait ${json.taskId} --timeout 60000`);
  } finally {
    await env.stop();
  }
});

test('票05返工 非 create/send 的 pending 回执不带 next.wait', async () => {
  const env = await startCliEnv({ bridge: false }); // 无桥 → 提交后 pending
  try {
    // 查询类三种 + wait 的 pending 均不应被附加 next.wait（保持原契约）。
    const cases = [
      ['projects', '--host', 'zcode'],
      ['list', '--host', 'zcode'],
      ['models', '--host', 'zcode'],
      ['wait', 'zcode:s1', '--command', 'cmd_x', '--timeout', '300'],
    ];
    for (const args of cases) {
      const r = await runCli(args, { dataDir: env.dataDir });
      const json = parseSingleJson(r);
      assert.equal(json.status, 'pending', `${JSON.stringify(args)}: ${r.stdout}`);
      assert.equal(json.next, undefined, `${JSON.stringify(args)} pending 不应有 next.wait`);
    }
  } finally {
    await env.stop();
  }
});

test('票05 失败/拒绝且无可等待 operation：省略 next.wait，不编造 commandId', async () => {
  const env = await startCliEnv({
    handlers: {
      create: () => ({ ok: false, errorCode: 'rejected' }),
    },
  });
  try {
    const r = await runCli(['create', '--host', 'zcode', '--prompt', 'NW-FAIL'],
      { dataDir: env.dataDir });
    const json = parseSingleJson(r);
    assert.equal(json.status, 'failed');
    assert.equal(json.operation, null);
    assert.equal(json.next, undefined, '失败且无 operation 不生成 next 空壳');
  } finally {
    await env.stop();
  }
});

// ---- 票06：notify 命令 --------------------------------------------------------

test('票06 notify 无 session 仍成功入库 agent.notify；带 --session 正文引用正确', async () => {
  const env = await startCliEnv();
  try {
    const noSession = await runCli(['notify', 'STATUS-REPORT-06'], { dataDir: env.dataDir });
    assert.equal(noSession.code, 0, noSession.stdout);
    const j1 = parseSingleJson(noSession);
    assert.equal(j1.ok, true);
    assert.ok(Number.isInteger(j1.eventId));
    const ev1 = env.ctx.hub.listEvents().find((e) => e.id === j1.eventId);
    assert.equal(ev1.type, 'agent.notify');
    assert.equal(ev1.sessionRef, null);

    const withSession = await runCli(['notify', 'REPORT-06', '--session', 'zcode:s1'],
      { dataDir: env.dataDir });
    assert.equal(withSession.code, 0, withSession.stdout);
    const j2 = parseSingleJson(withSession);
    const ev2 = env.ctx.hub.listEvents().find((e) => e.id === j2.eventId);
    assert.equal(ev2.type, 'agent.notify');
    assert.equal(ev2.sessionRef, 'zcode:s1');
  } finally {
    await env.stop();
  }
});

test('票06 notify 缺内容/空内容/非法 session：受控 JSON 且不建事件', async () => {
  const env = await startCliEnv();
  try {
    const before = env.ctx.hub.listEvents().length;
    const cases = [
      ['notify'],                                             // 缺内容
      ['notify', ''],                                         // 空内容
      ['notify', 'x', '--session', 'bad ref'],               // 非法 session
    ];
    for (const args of cases) {
      const r = await runCli(args, { dataDir: env.dataDir });
      assert.equal(r.code, 1, `args=${JSON.stringify(args)} stdout=${r.stdout}`);
      assert.equal(parseSingleJson(r).error.code, 'invalid-input');
    }
    assert.equal(env.ctx.hub.listEvents().length, before);
  } finally {
    await env.stop();
  }
});

test('brief：合成摘要、hub 状态与会话动态；停下等后台为 paused，停下无后台为 stopped', async () => {
  let background = 2;
  let status = 'idle';
  const env = await startCliEnv({
    handlers: {
      read: (task) => {
        const v = task.input.view;
        if (v === 'summary') return { ok: true, result: { view: 'summary', summary: { title: 'R5 顶栏', status, updatedAt: 'u1' } } };
        if (v === 'activity') {
          return {
            ok: true,
            result: {
              view: 'activity', background, backgroundTasks: background ? [{ name: 'subagent:hy', startedAt: 't' }] : [],
              running: [], lastText: { text: '派给 hy 了', at: 't1' }, lastActivityAt: 't9',
              toolCallsSinceText: 4, recentTools: ['Read'], hasMore: false,
            },
          };
        }
        return { ok: false, result: { error: 'unexpected' } };
      },
    },
  });
  try {
    let r = await runCli(['brief', 'zcode:sess_b'], { dataDir: env.dataDir });
    assert.equal(r.code, 0, r.stdout);
    let j = parseSingleJson(r);
    assert.equal(j.phase, 'paused');
    assert.equal(j.title, 'R5 顶栏');
    assert.equal(j.background, 2);
    assert.deepEqual(j.lastText, { text: '派给 hy 了', at: 't1' });
    assert.equal(j.toolCallsSinceText, 4);
    assert.match(j.hint, /不算做完/);

    background = 0;
    j = parseSingleJson(await runCli(['brief', 'zcode:sess_b'], { dataDir: env.dataDir }));
    assert.equal(j.phase, 'stopped');

    status = 'running';
    j = parseSingleJson(await runCli(['brief', 'zcode:sess_b'], { dataDir: env.dataDir }));
    assert.equal(j.phase, 'running');

    const bad = await runCli(['brief', 'no-colon'], { dataDir: env.dataDir });
    assert.equal(bad.code, 1);
    assert.equal(parseSingleJson(bad).error.code, 'invalid-input');
  } finally {
    await env.stop();
  }
});

test('brief：读不到后台数时只看宿主实时状态，不按 updatedAt 推断后台在跑', async () => {
  let status = 'idle';
  const env = await startCliEnv({
    handlers: {
      read: (task) => (task.input.view === 'summary'
        ? { ok: true, result: { view: 'summary', summary: { title: 'H2', status, updatedAt: new Date().toISOString() } } }
        : { ok: false, result: { error: 'not-granted' } }),
    },
  });
  try {
    await env.ctx.post('/bridge/event', { bridgeId: 'bridge-fake', events: [{ type: 'session.idle', session: 'zcode:sess_h2', at: Date.now() - 600_000 }] });
    let j = parseSingleJson(await runCli(['brief', 'zcode:sess_h2'], { dataDir: env.dataDir }));
    assert.equal(j.ok, true, JSON.stringify(j));
    assert.equal(j.background, null);
    assert.equal(j.phase, 'stopped', 'updatedAt 刚变过也不猜成后台在跑');

    status = 'running';
    j = parseSingleJson(await runCli(['brief', 'zcode:sess_h2'], { dataDir: env.dataDir }));
    assert.equal(j.phase, 'running');
  } finally {
    await env.stop();
  }
});

test('brief：没有 activity 的宿主（Claude）用 hub 记下的后台数与最近事件文本', async () => {
  const env = await startCliEnv({
    host: 'claude',
    handlers: {
      read: (task) => (task.input.view === 'summary'
        ? { ok: true, result: { view: 'summary', summary: { title: 'C', status: 'idle' } } }
        : { ok: true, result: { view: 'messages', text: '最后一段：做完了' } }),
    },
  });
  try {
    await env.ctx.post('/bridge/hello', { host: 'claude', bridgeId: 'claude-events' });
    await env.ctx.post('/bridge/event', { bridgeId: 'claude-events', events: [{ type: 'session.idle', session: 'claude:local_c', data: { kind: 'stop', background: 1 } }] });
    const j = parseSingleJson(await runCli(['brief', 'claude:local_c'], { dataDir: env.dataDir }));
    assert.equal(j.ok, true, JSON.stringify(j));
    assert.equal(j.phase, 'paused');
    assert.equal(j.background, 1);
    assert.equal(j.lastText.text, '最后一段：做完了');
    assert.ok(!env.bridge.received.some((t) => t.input.view === 'activity'), 'no activity call for claude');
  } finally {
    await env.stop();
  }
});
