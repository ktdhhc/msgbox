// protocol.test.js — 常量、校验、错误码与发送语义分类（01.7 协议基础）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ERRORS,
  ERROR_STATUS,
  STATUS,
  RETRY,
  DEFAULTS,
  COLD_START_REASONS,
  statusForError,
  isTerminalStatus,
  isValidAction,
  isValidSessionRef,
  isValidHostHeader,
  isColdStartReason,
  isValidEventType,
  isValidRefValue,
  isSafeSessionRef,
  EVENTS,
  SESSION_REF_FIELD,
  classifyReceipt,
  HOST_COLD_START_REASONS,
  validateCallInput,
  sessionRefForAction,
  MODES,
  isValidMode,
  CLIENT_ERRORS,
  clientErrorBody,
  okBody,
  errorBody,
  newRequestId,
} from '../src/protocol.js';

test('错误码全为小写 kebab-case，且都有 HTTP 状态映射', () => {
  const kebab = /^[a-z]+(?:-[a-z]+)*$/;
  for (const code of Object.values(ERRORS)) {
    assert.match(code, kebab, `错误码 ${code} 不是 kebab-case`);
    assert.equal(typeof statusForError(code), 'number');
    assert.ok(ERROR_STATUS[code]);
  }
  assert.equal(statusForError('nonsense'), 500);
  assert.deepEqual(errorBody(ERRORS.UNAUTHORIZED), {
    ok: false,
    error: 'unauthorized',
  });
  assert.deepEqual(okBody({ taskId: 'x' }), { ok: true, taskId: 'x' });
});

test('状态与动作集合', () => {
  assert.equal(isTerminalStatus(STATUS.DONE), true);
  assert.equal(isTerminalStatus(STATUS.FAILED), true);
  assert.equal(isTerminalStatus(STATUS.EXPIRED), true);
  assert.equal(isTerminalStatus(STATUS.QUEUED), false);
  assert.equal(isTerminalStatus(STATUS.CLAIMED), false);
  assert.equal(isValidAction('create'), true);
  assert.equal(isValidAction('models'), true);
  assert.equal(isValidAction('mode'), true);
  assert.equal(isValidAction('bogus'), false);
  assert.equal(isValidAction(undefined), false);
});

test('票03 /api/call 输入校验：models 与 send.model', () => {
  // models 为无参动作：空 input 合法，query 只是可选子串过滤（CLI 侧执行）。
  assert.equal(validateCallInput('models', {}), null);
  assert.equal(validateCallInput('models', { query: 'glm' }), null);
  assert.equal(validateCallInput('models', { query: 123 }), ERRORS.INVALID_INPUT);
  assert.equal(validateCallInput('models', null), ERRORS.INVALID_INPUT);

  // send.model 沿用 create 的可选非空字符串口径。
  assert.equal(
    validateCallInput('send', { session: 'zcode:s1', prompt: 'x', model: 'vendor/glm-4' }),
    null,
  );
  assert.equal(
    validateCallInput('send', { session: 'zcode:s1', prompt: 'x', model: 123 }),
    ERRORS.INVALID_INPUT,
  );

  // models 是 host 级动作，不携带会话引用。
  assert.equal(sessionRefForAction('models', { query: 'x' }), null);
});

test('票04 权限模式枚举与校验：build/guarded/yolo；plan 与非法值受控', () => {
  assert.deepEqual([...MODES], ['build', 'guarded', 'yolo']);
  assert.equal(isValidMode('build'), true);
  assert.equal(isValidMode('guarded'), true);
  assert.equal(isValidMode('yolo'), true);
  // plan 是单独开关，插件接口不开放。
  assert.equal(isValidMode('plan'), false);
  assert.equal(isValidMode('edit'), false);
  assert.equal(isValidMode('YOLO'), false);
  assert.equal(isValidMode(undefined), false);

  // mode 客户端错误码存在且文案受控。
  assert.equal(CLIENT_ERRORS.MODE_REQUIRES_PLUGIN_PROJECT, 'mode-requires-plugin-project');
  assert.equal(typeof clientErrorBody(CLIENT_ERRORS.MODE_REQUIRES_PLUGIN_PROJECT).error.message, 'string');

  // /api/call 对 mode action 的入参校验：session + mode 必填且受控。
  assert.equal(validateCallInput('mode', { session: 'zcode:s1', mode: 'yolo' }), null);
  assert.equal(validateCallInput('mode', { session: 'zcode:s1', mode: 'plan' }), ERRORS.INVALID_INPUT);
  assert.equal(validateCallInput('mode', { session: 'nocolon', mode: 'build' }), ERRORS.INVALID_INPUT);
  assert.equal(validateCallInput('mode', { session: 'zcode:s1' }), ERRORS.INVALID_INPUT);

  // mode 按会话路由（sessionRefForAction 需返回该会话引用）。
  assert.equal(sessionRefForAction('mode', { session: 'zcode:s1', mode: 'build' }), 'zcode:s1');
});

test('会话引用校验 <host>:<sessionId>', () => {
  assert.equal(isValidSessionRef('zcode:sess_1'), true);
  assert.equal(isValidSessionRef('claude:local-ae28'), true);
  assert.equal(isValidSessionRef('no-colon'), false);
  assert.equal(isValidSessionRef(':nosession'), false);
  assert.equal(isValidSessionRef('nohost:'), false);
  assert.equal(isValidSessionRef(123), false);
});

test('Host 头仅接受实际端口的 127.0.0.1:<port> / localhost:<port>', () => {
  assert.equal(isValidHostHeader('127.0.0.1:47831', 47831), true);
  assert.equal(isValidHostHeader('LOCALHOST:47831', 47831), true);
  assert.equal(isValidHostHeader('127.0.0.1:9999', 47831), false);
  assert.equal(isValidHostHeader('localhost:47831 ', 47831), false);
  assert.equal(isValidHostHeader('evil.example:47831', 47831), false);
  assert.equal(isValidHostHeader('127.0.0.1', 47831), false);
});

test('冷启动原因表默认通配，可配置精确表', () => {
  assert.deepEqual(COLD_START_REASONS, ['*']);
  assert.equal(isColdStartReason('whatever'), true);
  assert.equal(isColdStartReason(undefined), true);
  const precise = ['cold_start', 'not_ready'];
  assert.equal(isColdStartReason('cold_start', precise), true);
  assert.equal(isColdStartReason('other', precise), false);
  assert.equal(isColdStartReason(undefined, precise), false);
});

test('send 回执分类：明确 rejected 才换新 ID，unknown 原 ID 对账', () => {
  assert.equal(
    classifyReceipt('send', { status: 'rejected', reason: 'cold' }, { coldStartReasons: ['cold'] }),
    RETRY.NEW_REQUEST_ID,
  );
  assert.equal(
    classifyReceipt('send', { status: 'rejected', reason: 'perm' }, { coldStartReasons: ['cold'] }),
    RETRY.NONE,
  );
  assert.equal(classifyReceipt('send', { status: 'unknown' }), RETRY.SAME_REQUEST_ID);
  assert.equal(classifyReceipt('send', { status: 'accepted', accepted: 'start_now' }), RETRY.NONE);
  assert.equal(classifyReceipt('send', {}), RETRY.NONE);
});

test('冷启动按宿主：默认只 zcode 重试；确定性原因即使通配也不重试', () => {
  const byHost = HOST_COLD_START_REASONS;
  assert.equal(
    classifyReceipt('send', { status: 'rejected', reason: 'whatever' }, { coldStartReasons: byHost, host: 'zcode' }),
    RETRY.NEW_REQUEST_ID,
  );
  assert.equal(
    classifyReceipt('send', { status: 'rejected', reason: 'whatever' }, { coldStartReasons: byHost, host: 'claude' }),
    RETRY.NONE,
  );
  assert.equal(
    classifyReceipt('create', { creation: 'rejected', reason: 'denied' }, { coldStartReasons: byHost, host: 'claude' }),
    RETRY.NONE,
  );
  for (const reason of ['denied', 'forbidden', 'unsupported', 'not-granted']) {
    assert.equal(
      classifyReceipt('send', { status: 'rejected', reason }, { coldStartReasons: ['*'], host: 'zcode' }),
      RETRY.NONE,
      reason,
    );
  }
});

test('create 回执分类：仅明确 creation=rejected 才换新 ID；已创建或部分成功保守不重试', () => {
  assert.equal(
    classifyReceipt(
      'create',
      { creation: 'rejected', reason: 'cold' },
      { coldStartReasons: ['cold'] },
    ),
    RETRY.NEW_REQUEST_ID,
  );
  // 已创建但首条投递/送达被拒：会话已存在，不可重复整建。
  assert.equal(
    classifyReceipt('create', { creation: 'created', firstInput: { status: 'rejected' } }),
    RETRY.NONE,
  );
  assert.equal(
    classifyReceipt('create', { creation: 'created', delivery: { status: 'rejected' } }),
    RETRY.NONE,
  );
  // 字段不足：保守不重试。
  assert.equal(classifyReceipt('create', { status: 'rejected' }), RETRY.NONE);
  assert.equal(classifyReceipt('create', {}), RETRY.NONE);
});

test('其他动作一律不触发换新 ID 重试', () => {
  for (const action of ['list', 'projects', 'read', 'wait']) {
    assert.equal(classifyReceipt(action, { status: 'rejected', reason: 'x' }), RETRY.NONE);
  }
});

test('事件类型白名单与会话引用字段契约', () => {
  assert.equal(SESSION_REF_FIELD, 'session');
  assert.equal(isValidEventType(EVENTS.SESSION_IDLE), true);
  assert.equal(isValidEventType(EVENTS.AGENT_ASK), true);
  assert.equal(isValidEventType('session.idle; DROP TABLE tasks'), false);
  assert.equal(isValidEventType('发送SECRET内容给webhook'), false);
  assert.equal(isValidEventType(undefined), false);
});

test('引用白名单：bridgeId/host/session 仅接受受控字符', () => {
  assert.equal(isValidRefValue('bridge-z1'), true);
  assert.equal(isValidRefValue('zcode'), true);
  assert.equal(isValidRefValue('bad value with spaces'), false);
  assert.equal(isValidRefValue('x'.repeat(65)), false);
  assert.equal(isValidRefValue('inj;ect'), false);
  assert.equal(isSafeSessionRef('zcode:sess_1'), true);
  assert.equal(isSafeSessionRef('claude:local-ae28'), true);
  assert.equal(isSafeSessionRef('zcode:sess;secret'), false);
  assert.equal(isSafeSessionRef('nocolon'), false);
});

test('默认常量与 newRequestId', () => {
  assert.equal(DEFAULTS.CLAIM_TIMEOUT_MS, 60_000);
  assert.equal(DEFAULTS.TASK_LIFETIME_MS, 24 * 60 * 60 * 1000);
  assert.equal(DEFAULTS.COLD_START_RETRY_DELAY_MS, 5_000);
  assert.equal(DEFAULTS.MAX_RETRIES, 3);
  assert.equal(DEFAULTS.MAX_BODY_BYTES, 1024 * 1024);
  const a = newRequestId();
  const b = newRequestId();
  assert.notEqual(a, b);
});

test('rename 校验：会话引用合法、标题去空白后 1–200 字且不含控制字符；派发按会话路由', async () => {
  const { validateCallInput, sessionRefForAction, isValidTitle } = await import('../src/protocol.js');
  assert.equal(validateCallInput('rename', { session: 'zcode:s1', title: '票 04' }), null);
  for (const input of [
    { session: 'zcode:s1' },
    { session: 'zcode:s1', title: '  ' },
    { session: 'zcode:s1', title: 'a\nb' },
    { session: 'zcode:s1', title: 'x'.repeat(201) },
    { session: 'bad', title: 'x' },
    { session: 'zcode:s1', title: 3 },
  ]) assert.equal(validateCallInput('rename', input), 'invalid-input', JSON.stringify(input));
  assert.equal(isValidTitle('😀'.repeat(200)), true, '按字符数不按 UTF-16 码元');
  assert.equal(sessionRefForAction('rename', { session: 'claude:local_x', title: 't' }), 'claude:local_x');
});
