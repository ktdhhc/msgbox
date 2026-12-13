// ui-05.test.js — 身份票：身份视图的真实读写接线口径（编辑/删除状态、编辑保护、转义），
// 以及页面依赖的 GET /api/identities、POST /api/identity（含 remove）契约。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub, createClock } from './helpers/hub.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const js = fs.readFileSync(path.join(root, 'src', 'ui', 'app.js'), 'utf8');

/** 从源码里取出某个函数的函数体（含花括号）；模板字符串里的括号是成对的，直接数括号可用。 */
function fnBody(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `缺少 ${signature}`);
  let depth = 0;
  const open = src.indexOf('{', start + signature.length);
  assert.ok(open >= 0, `${signature} 没有函数体`);
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  assert.fail(`${signature} 的函数体不完整`);
}

/** 从源码里取出某个函数的完整源码（签名 + 函数体），供 Node 里直接执行纯函数。 */
function fnSource(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `缺少 ${signature}`);
  // 参数表可能是解构对象，先跳过配平的圆括号，再找函数体开括号。
  let i = src.indexOf('(', start);
  let paren = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '(') paren += 1;
    else if (src[i] === ')') {
      paren -= 1;
      if (paren === 0) { i += 1; break; }
    }
  }
  const open = src.indexOf('{', i);
  assert.ok(open >= 0, `${signature} 没有函数体`);
  let depth = 0;
  for (let j = open; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, j + 1);
    }
  }
  assert.fail(`${signature} 的函数体不完整`);
}

/** app.js 里的函数直接 new Function 出来执行；外部引用用桩替换。 */
function loadFn(signature, scope = {}) {
  const names = Object.keys(scope);
  const factory = new Function(...names, `return (${fnSource(js, signature)});`);
  return factory(...names.map((n) => scope[n]));
}

const escStub = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

test('app.js 身份视图：真实接口、编辑/删除状态、编辑保护与转义', () => {
  const start = js.indexOf('视图 5/6 · 身份');
  const end = js.indexOf('视图 6/6 · 高级与调试');
  assert.ok(start >= 0 && end > start, '找不到身份视图区');
  const ids = js.slice(start, end);

  // 列表读 GET /api/identities；保存和删除都 POST /api/identity，说明字段用 description。
  assert.match(ids, /api\('\/api\/identities'\)/);
  assert.match(ids, /api\('\/api\/identity'/);
  assert.match(ids, /description: form\.description/);
  assert.match(ids, /aliases: form\.aliases/);
  assert.match(ids, /target: form\.target \|\| null/);

  // 新建、编辑、取消、删除的具名动作。
  for (const act of [
    'identities.save', 'identities.edit', 'identities.cancel',
    'identities.remove', 'identities.cancel-remove', 'identities.remove-confirm',
  ]) {
    assert.match(ids, new RegExp(`onAction\\('${act.replace('.', '\\.')}'`), `缺少动作 ${act}`);
  }

  // 点列表项进入编辑；删除先切轻量确认，确认后才提交 { name, remove: true }。
  assert.match(ids, /data-act="identities\.edit" data-name=/);
  const ask = fnBody(ids, 'function identityAskRemove(');
  assert.doesNotMatch(ask, /api\(/, '点“删除”不能直接发请求');
  const remove = fnBody(ids, 'async function identityRemove(');
  assert.match(remove, /identityState\.confirm !== name/, '删除必须经过确认态');
  assert.match(remove, /JSON\.stringify\(\{ name, remove: true \}\)/);

  // 指向：不指向 / 当前选择 / 本机宿主 / 已有会话（getSessions）/ 手动地址，二选一。
  assert.match(ids, /function identityTargetOptions\(/);
  assert.match(ids, /不指向<\/option>/);
  assert.match(ids, /<optgroup label="本机宿主">/);
  assert.match(ids, /<optgroup label="已有会话">/);
  assert.match(ids, /<optgroup label="当前选择">/);
  assert.match(ids, /const sessions = getSessions\(\)/);
  assert.match(ids, /const liveTarget = liveForm && \$\('#idTarget'\) \? \$\('#idTarget'\)\.value : null/);
  assert.match(ids, /identityTargetOptions\(\{ hostRows, sessions, selected: currentTarget \}\)/);
  assert.match(ids, /id="idAddr"/);
  assert.match(ids, /target: \(addr && addr\.value\.trim\(\)\) \|\| \(target && target\.value\.trim\(\)\) \|\| ''/);
  assert.match(ids, /id !== 'idTarget'/);
  assert.match(ids, /id !== 'idAddr'/);

  // 编辑预填该记录，取消后回到新建表单。
  assert.match(ids, /edit \? edit\.aliases\.join\(', '\) : ''/);
  assert.match(ids, /edit \? edit\.description : ''/);
  assert.match(ids, /edit \? '编辑' : '新建'/);
  assert.match(ids, /function identityCancelEdit\(\)/);

  // 复用 01 的编辑区保护，不另写刷新机制。
  assert.match(ids, /data-edit-region="identity-form"/);
  assert.match(ids, /markEditing\('identity-form'\)/);
  assert.match(ids, /unmarkEditing\('identity-form'\)/);
  assert.doesNotMatch(ids, /setInterval/, '身份视图不得另写刷新机制');

  // 失败分支：保存/删除都显示错误、保留表单和记录，不出现成功提示。
  const save = fnBody(ids, 'async function identitySave(');
  const saveCatches = [...save.matchAll(/\} catch \(err\) \{([\s\S]*?)\n  \}/g)].map((m) => m[1]);
  assert.equal(saveCatches.length, 1, '保存要有一个失败分支');
  assert.match(saveCatches[0], /保存失败/);
  assert.doesNotMatch(saveCatches[0], /identityState\.list\s*=/, '保存失败不能动列表');
  assert.doesNotMatch(saveCatches[0], /已保存/);
  const removeCatches = [...remove.matchAll(/\} catch \(err\) \{([\s\S]*?)\n  \}/g)].map((m) => m[1]);
  assert.equal(removeCatches.length, 1, '删除要有一个失败分支');
  assert.match(removeCatches[0], /删除失败/);
  assert.doesNotMatch(removeCatches[0], /identityState\.list\s*=/, '删除失败不能动列表');
  assert.doesNotMatch(removeCatches[0], /已删除/);

  // 名字、别名、指向、说明、错误文本都按文字转义。
  assert.match(ids, /<span class="iname">' \+ esc\(name\)/);
  assert.match(ids, /<span class="alias">\$\{esc\(a\)\}<\/span>/);
  assert.match(ids, /esc\(target \? `\$\{identityTargetName\(target\)\} · \$\{target\}` : '—'\)/);
  assert.match(ids, /esc\(desc\)/);
  assert.match(ids, /esc\(rowErr\)/);
  assert.match(ids, /esc\(identityState\.formError\)/);
  assert.match(ids, /esc\(identityState\.loadError\)/);
});

test('身份指向选项：会话掉出列表后仍保留当前选择，保存不会误写成 null', () => {
  const targetOptions = loadFn('function identityTargetOptions(', {
    esc: escStub,
    hostMeta: (key) => ({ zcode: { name: 'ZCode' }, claude: { name: 'Claude Code' } }[key] || { name: key }),
    identityTargetName: (t) => (t === 'user' ? '你' : t.includes(':') ? t.slice(t.indexOf(':') + 1) : t),
  });
  const currentTarget = loadFn('function identityCurrentTarget(');
  const hostRows = [{ host: 'zcode', name: 'ZCode' }];
  const sessions = [{ ref: 'zcode:sess_a', title: '甲', host: 'zcode' }];

  // 列表里还有 A：在“已有会话”组里被选中，不生成多余的“当前选择”组。
  let html = targetOptions({ hostRows, sessions, selected: 'zcode:sess_a' });
  assert.doesNotMatch(html, /当前选择/);
  assert.match(html, /<option value="zcode:sess_a" selected>甲（ZCode）<\/option>/);
  assert.equal((html.match(/ selected>/g) || []).length, 1, '只能有一个选中项');

  // 复现审查场景：表单里选着 A（只来自桥列表），A 掉出最新 getSessions()。
  // 重画要沿用表单这一刻的值，选项里也留着 A，保存读到的才是 A 而不是空。
  const selected = currentTarget({ hasForm: true, liveTarget: 'zcode:sess_a', editTarget: '', prefill: false });
  assert.equal(selected, 'zcode:sess_a', '重画沿用表单这一刻选着的会话');
  html = targetOptions({ hostRows, sessions: [], selected });
  assert.match(html, /<optgroup label="当前选择">/);
  assert.match(html, /<option value="zcode:sess_a" selected>sess_a · zcode:sess_a<\/option>/);
  assert.equal((html.match(/ selected>/g) || []).length, 1, '只有一个选中项');
  assert.ok(html.indexOf('当前选择') < html.indexOf('本机宿主'), '当前选择排在宿主/会话选项之前');

  // 用户明确选了“不指向”：保持空，不生成当前选择组。
  html = targetOptions({ hostRows, sessions: [], selected: '' });
  assert.doesNotMatch(html, /当前选择/);
  assert.match(html, /<option value="" selected>不指向<\/option>/);

  // 当前选择是宿主：宿主组里选中，不重复生成。
  html = targetOptions({ hostRows, sessions: [], selected: 'zcode' });
  assert.doesNotMatch(html, /当前选择/);
  assert.match(html, /<option value="zcode" selected>ZCode（zcode）<\/option>/);
  assert.equal((html.match(/value="zcode"/g) || []).length, 1, '同一个值不能出现两次');

  // 保留的地址进 HTML 前要转义。
  html = targetOptions({ hostRows: [], sessions: [], selected: 'a"b' });
  assert.match(html, /<option value="a&quot;b" selected>/);
});

test('身份当前指向：重画沿用表单这一刻的选择，只有进编辑那一次用原指向', () => {
  const currentTarget = loadFn('function identityCurrentTarget(');
  assert.equal(currentTarget({ hasForm: true, liveTarget: 'zcode:gone', editTarget: 'zcode:a', prefill: false }), 'zcode:gone',
    '掉出列表的当前选择优先于编辑对象');
  assert.equal(currentTarget({ hasForm: true, liveTarget: '', editTarget: 'zcode:a', prefill: false }), '',
    '用户明确选了“不指向”就保持空');
  assert.equal(currentTarget({ hasForm: true, liveTarget: '', editTarget: 'zcode:a', prefill: true }), 'zcode:a',
    '刚进编辑时预填编辑对象的原指向');
  assert.equal(currentTarget({ hasForm: false, liveTarget: null, editTarget: 'zcode:a', prefill: false }), 'zcode:a',
    '表单还没渲染时用编辑对象');
  assert.equal(currentTarget({ hasForm: false, liveTarget: null, editTarget: '', prefill: false }), '');
});

test('身份接口：新建/编辑/删除按代码契约，重新读取可见结果', async () => {
  const ctx = await startHub({ clock: createClock(5_000_000) });
  const listIds = async () => {
    const r = await ctx.post('/api/identities', undefined, { method: 'GET' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    return r.body.identities;
  };
  try {
    // 空态：无身份时也返回 ok + 空数组。
    assert.deepEqual(await listIds(), []);

    // 新建：选了已有会话 + 别名 + 说明（接口字段是 description）。
    const created = await ctx.post('/api/identity', {
      name: '前端', aliases: ['fe', '前端会话'], target: 'zcode:sess_a', description: '界面的活',
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.identity.target, 'zcode:sess_a');
    assert.deepEqual(created.body.identity.aliases, ['fe', '前端会话']);
    assert.equal(created.body.identity.description, '界面的活');

    // 整个宿主和手动地址都是接口接受的目标；“不指向”传 null。
    assert.equal((await ctx.post('/api/identity', { name: '施工队', target: 'zcode' })).body.identity.target, 'zcode');
    assert.equal((await ctx.post('/api/identity', { name: '接入方', target: 'webhook' })).body.identity.target, 'webhook');
    const noTarget = await ctx.post('/api/identity', { name: '只起名' });
    assert.equal(noTarget.status, 200);
    assert.equal(noTarget.body.identity.target, null);

    // 重新读取：名字、别名、指向、说明都在。
    const list = await listIds();
    const front = list.find((i) => i.name === '前端');
    assert.deepEqual(front.aliases, ['fe', '前端会话']);
    assert.equal(front.target, 'zcode:sess_a');
    assert.equal(front.description, '界面的活');
    assert.equal(list.find((i) => i.name === '施工队').target, 'zcode');

    // 编辑：同名再保存即更新指向、别名和说明，重新读取可见。
    const edited = await ctx.post('/api/identity', {
      name: '前端', aliases: ['fe'], target: 'claude:sess_b', description: '改到 Claude',
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.identity.target, 'claude:sess_b');
    assert.deepEqual(edited.body.identity.aliases, ['fe']);
    assert.equal(edited.body.identity.description, '改到 Claude');
    const after = (await listIds()).find((i) => i.name === '前端');
    assert.equal(after.target, 'claude:sess_b');
    assert.deepEqual(after.aliases, ['fe']);
    assert.equal(after.description, '改到 Claude');

    // 无效地址：400 + 受控错误体，且不写入；页面据 message/code 显示错误。
    const bad = await ctx.post('/api/identity', { name: '坏地址', target: '不存在的谁' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.ok, false);
    assert.equal(bad.body.error.code, 'invalid-input');
    assert.equal(typeof bad.body.error.message, 'string');
    assert.equal((await listIds()).some((i) => i.name === '坏地址'), false);

    // 名字、说明里的 HTML 原样存，页面按文字渲染（静态断言已查 esc）。
    const html = await ctx.post('/api/identity', {
      name: '<b>x</b>', target: 'user', description: '<img src=x>',
    });
    assert.equal(html.status, 200);
    assert.equal(html.body.identity.name, '<b>x</b>');
    assert.equal(html.body.identity.description, '<img src=x>');

    // 编辑改名：带 renameFrom 可原地改名，旧名消失；改到已存在名字拒绝且不覆盖别人。
    const conflict = await ctx.post('/api/identity', {
      name: '施工队', renameFrom: '前端', aliases: ['fe'], target: 'claude:sess_b', description: '冲突',
    });
    assert.equal(conflict.status, 400);
    assert.equal(conflict.body.error.code, 'invalid-input');
    const renamed = await ctx.post('/api/identity', {
      name: '前端主线', renameFrom: '前端', aliases: ['fe'], target: 'claude:sess_b', description: '改名后',
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.identity.name, '前端主线');
    assert.equal((await listIds()).some((i) => i.name === '前端'), false);
    assert.equal((await listIds()).find((i) => i.name === '前端主线')?.description, '改名后');

    // 删除：{ name, remove: true }，重新读取不再有。
    const del = await ctx.post('/api/identity', { name: '前端主线', remove: true });
    assert.equal(del.status, 200);
    assert.equal(del.body.removed, 1);
    assert.equal(del.body.identities.some((i) => i.name === '前端主线'), false);
    assert.equal((await listIds()).some((i) => i.name === '前端主线'), false);
  } finally {
    await ctx.stop();
  }
});
