// installer.js — 白名单安装/修复执行器：只认 host + action，绝不接受命令字符串。
//
// 约束（交接单「安装与体检体系」工作项 2）：
//  - 动作白名单表驱动；未知宿主、非法动作、带命令字符串的输入一律受控拒绝，零外部执行。
//  - 复用 doctor.js 的 createDefaultProbes（runCommand 已处理 .ps1/.cmd）做版本等只读探测；
//    真正执行安装的命令走本模块的异步 execFile（不阻塞事件循环，同进程并发请求才能及时拿到 busy）。
//  - 文件、进程、命令探测与安装命令执行均可注入，单测用临时 home/dataDir 与假 repo，
//    不调用真实宿主命令。
//  - 同一实例内按 host 互斥：执行中再次调用返回 busy；完成或失败后在 finally 释放。
//  - 返回稳定形状 { ok, host, action, status, steps, manualSteps, errorCode, message }；
//    不把命令原始输出、异常文本、令牌或密钥写进返回体。
//
// 导出：
//  - createInstaller(options)：返回 { run(host, action) }。
//  - INSTALL_ACTIONS / INSTALL_HOSTS / isSupportedAction(host, action)：动作白名单。
//
// status：
//  - done        已完成（仍可能有 manualSteps 需要人工收尾）
//  - manual-only 只能人工完成（ZCode）
//  - dsh-running 桌面端未退出，拒绝安装
//  - busy        同一宿主正在执行另一项操作
//  - blocked     前置条件不满足，未执行（参数、版本、设置文件）
//  - failed      执行失败
// errorCode：null 或 invalid-input / unsupported-host / unsupported-action / busy /
//  codex-version / dsh-version / dsh-running / settings-invalid / install-failed。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO_ROOT } from './connect.js';
import {
  createDefaultProbes,
  parseVersion,
  versionAtLeast,
  versionInRange,
} from './doctor.js';

const execFileAsync = promisify(execFile);

/** 宿主 → 允许的动作。common 只修 cli.txt；其余五个宿主支持 install/update/fix。 */
export const INSTALL_ACTIONS = Object.freeze({
  common: Object.freeze(['fix']),
  antigravity: Object.freeze(['install', 'update', 'fix']),
  codex: Object.freeze(['install', 'update', 'fix']),
  claude: Object.freeze(['install', 'update', 'fix']),
  dsh: Object.freeze(['install', 'update', 'fix']),
  zcode: Object.freeze(['install', 'update', 'fix']),
});

export const INSTALL_HOSTS = Object.freeze(Object.keys(INSTALL_ACTIONS));

const KNOWN_ACTIONS = new Set(['install', 'update', 'fix']);
const CODEX_MIN_VERSION = '0.172.0';
const DSH_MIN_VERSION = '0.2.2';
const DSH_MAX_VERSION = '0.3.0';
const CLAUDE_PERMISSION = 'mcp__ccd_session_mgmt__get_session';
const DSH_DESKTOP_PROCESS = 'DeepSeek Harness.exe';

/** host + action 是否在白名单里（参数必须是字符串，不做任何归一化）。 */
export function isSupportedAction(host, action) {
  if (typeof host !== 'string' || typeof action !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(INSTALL_ACTIONS, host)) return false;
  return INSTALL_ACTIONS[host].includes(action);
}

// ---- 结果构造 ---------------------------------------------------------------

function step(name, ok, detail) {
  return { step: String(name), ok: ok === true, detail: String(detail ?? '') };
}

function result(fields) {
  // 未显式给 ok 时按 status 推导：只有 done / manual-only 算成功。
  const ok = fields.ok === undefined
    ? fields.status === 'done' || fields.status === 'manual-only'
    : fields.ok === true;
  return {
    ok,
    host: fields.host ?? null,
    action: fields.action ?? null,
    status: fields.status,
    steps: (fields.steps ?? []).map((s) => step(s.step, s.ok, s.detail)),
    manualSteps: (fields.manualSteps ?? []).map((s) => String(s)),
    errorCode: fields.errorCode ?? null,
    message: String(fields.message ?? ''),
  };
}

function invalidResult(errorCode, message, host = null, action = null) {
  return result({ host, action, status: 'blocked', errorCode, message });
}

function failedResult(host, action, errorCode, message, steps = [], manualSteps = []) {
  return result({ host, action, status: 'failed', steps, manualSteps, errorCode, message });
}

// ---- 参数校验 ---------------------------------------------------------------

/**
 * 只接受 (host, action) 两个白名单 token。
 * 返回 { host, action } 或 { error }；任何自由文本（例如命令字符串）都不回显到结果里。
 */
function normalizeInput(host, action, rest) {
  if (typeof host !== 'string') {
    return { error: invalidResult('invalid-input', '参数无效：宿主必须是字符串') };
  }
  const hostKey = host.trim();
  if (!hostKey) {
    return { error: invalidResult('invalid-input', '参数无效：缺少宿主') };
  }
  if (!Object.prototype.hasOwnProperty.call(INSTALL_ACTIONS, hostKey)) {
    // 未知宿主不回显原文，避免把调用方塞进来的任意字符串带进返回体。
    return { error: invalidResult('unsupported-host', '未知宿主，未执行任何操作') };
  }
  if (typeof action !== 'string') {
    return { error: invalidResult('invalid-input', '参数无效：动作必须是字符串', hostKey) };
  }
  const actionKey = action.trim();
  if (!actionKey) {
    return { error: invalidResult('invalid-input', '参数无效：缺少动作', hostKey) };
  }
  if (!KNOWN_ACTIONS.has(actionKey)) {
    // 命令字符串不解析、不回显，只给受控动作错误。
    return { error: invalidResult('unsupported-action', '不支持的动作，未执行任何操作', hostKey) };
  }
  if (!INSTALL_ACTIONS[hostKey].includes(actionKey)) {
    return {
      error: invalidResult(
        'unsupported-action',
        `${hostKey} 不支持 ${actionKey}，允许的动作：${INSTALL_ACTIONS[hostKey].join('/')}`,
        hostKey,
        actionKey,
      ),
    };
  }
  if (rest.length > 0) {
    return {
      error: invalidResult('invalid-input', '参数无效：只接受 host 与 action，不接受命令字符串', hostKey, actionKey),
    };
  }
  return { host: hostKey, action: actionKey };
}

// ---- 通用小工具 -------------------------------------------------------------

function homeDir(env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

function hasProcess(probes, name) {
  if (typeof probes.listProcesses !== 'function') return false;
  let list;
  try {
    list = probes.listProcesses();
  } catch {
    return false;
  }
  if (!Array.isArray(list)) return false;
  const target = String(name).toLowerCase();
  return list.some((p) => {
    const candidate = typeof p === 'string' ? p : p?.name;
    return String(candidate ?? '').toLowerCase() === target;
  });
}

function quoteShellArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

/**
 * 安装命令的默认异步执行器：execFile 不阻塞事件循环。
 * Windows 的 .cmd/.bat 经 shell 执行时逐参数加引号，含空格路径不会被拆成多个 argv。
 * 只返回 ok/stdout；失败与异常不向上抛原始输出。
 */
function createExecCommand(platform) {
  return async function execCommand(file, args = [], { timeoutMs = 120_000 } = {}) {
    const opts = {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    };
    try {
      let stdout;
      if (platform === 'win32' && /\.(cmd|bat)$/i.test(String(file))) {
        const line = [file, ...args].map(quoteShellArg).join(' ');
        ({ stdout } = await execFileAsync(line, { ...opts, shell: true }));
      } else {
        ({ stdout } = await execFileAsync(file, args, opts));
      }
      return { ok: true, stdout: String(stdout ?? '') };
    } catch {
      return { ok: false, stdout: '' };
    }
  };
}

/** 跑一条安装命令但只保留成功/失败，丢弃原始输出（失败原因由调用方给受控文案）。 */
async function callCommand(ctx, file, args, timeoutMs) {
  if (typeof ctx.execCommand !== 'function') return false;
  try {
    const out = await ctx.execCommand(file, args, { timeoutMs });
    return Boolean(out && out.ok === true);
  } catch {
    return false;
  }
}

/** 只取 stdout 用于解析版本；失败或异常一律返回 null，不向上抛原始错误。 */
async function readCommandStdout(probes, file, args, timeoutMs) {
  if (typeof probes.runCommand !== 'function') return null;
  try {
    const out = await probes.runCommand(file, args, { timeoutMs });
    if (!out || out.ok !== true || typeof out.stdout !== 'string') return null;
    return out.stdout;
  } catch {
    return null;
  }
}

function firstVersion(text) {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(text ?? ''));
  return m ? m[1] : null;
}

function codexVersion(text) {
  const m = /codex-cli\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(text ?? ''));
  const candidate = m ? m[1] : firstVersion(text);
  return candidate && parseVersion(candidate) ? candidate : null;
}

function findCommand(probes, name) {
  if (typeof probes.findCommand !== 'function') return null;
  try {
    return probes.findCommand(name) || null;
  } catch {
    return null;
  }
}

function codexBin(env, probes) {
  const envBin = typeof env.MSGBOX_CODEX_BIN === 'string'
    ? env.MSGBOX_CODEX_BIN.trim().replace(/^"(.*)"$/, '$1')
    : '';
  return envBin || findCommand(probes, 'codex');
}

// ---- common -----------------------------------------------------------------

async function installCommon(ctx) {
  const steps = [];
  const manualSteps = [];
  const cliFile = path.join(ctx.dataDir, 'cli.txt');
  const bin = path.join(ctx.repoRoot, 'bin', 'msgbox.mjs');
  try {
    fs.mkdirSync(ctx.dataDir, { recursive: true });
    fs.writeFileSync(cliFile, `node "${bin}"\n`, 'utf8');
  } catch {
    steps.push(step('write-cli', false, '写入 cli.txt 失败'));
    return failedResult('common', 'fix', 'install-failed', '无法写入 CLI 定位文件', steps);
  }
  steps.push(step('write-cli', true, `已写入 ${cliFile}`));

  const pathReady = Boolean(findCommand(ctx.probes, 'msgbox'));
  if (pathReady) {
    steps.push(step('path-check', true, '用户 PATH 中已有 msgbox 命令'));
  } else {
    steps.push(step('path-check', true, '用户 PATH 中缺少 msgbox；未修改环境变量，见 manualSteps'));
    const script = path.join(ctx.repoRoot, 'tools', 'add-to-path.ps1');
    manualSteps.push(`powershell -ExecutionPolicy Bypass -File "${script}"`);
    manualSteps.push('执行后新开一个终端，PATH 才会生效；本次未自动改环境，手动脚本会备份并修改用户级 PATH，不改机器级');
  }
  return result({
    host: 'common',
    action: 'fix',
    status: 'done',
    steps,
    manualSteps,
    message: 'CLI 定位文件已更新',
  });
}

// ---- Antigravity ------------------------------------------------------------

async function installAntigravity(ctx, action) {
  const steps = [];
  const source = path.join(ctx.repoRoot, 'antigravity-bridge');
  const target = path.join(ctx.home, '.gemini', 'config', 'plugins', 'msgbox-bridge');
  if (!fs.existsSync(source) || !fs.existsSync(path.join(source, 'plugin.json'))) {
    steps.push(step('copy-plugin', false, '仓库 antigravity-bridge 不完整'));
    return failedResult('antigravity', action, 'install-failed', '仓库里的 Antigravity 插件不完整', steps);
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(source, target, { recursive: true, force: true });
  } catch {
    steps.push(step('copy-plugin', false, `复制到 ${target} 失败`));
    return failedResult('antigravity', action, 'install-failed', 'Antigravity 插件复制失败', steps);
  }
  steps.push(step('copy-plugin', true, `已复制到 ${target}`));
  return result({
    host: 'antigravity',
    action,
    status: 'done',
    steps,
    manualSteps: ['在 Antigravity 里确认 msgbox-bridge 的 sidecar 为 Running；未运行时点 Restart'],
    message: '插件已复制，请在 App 内确认 sidecar 状态',
  });
}

// ---- Codex ------------------------------------------------------------------

function codexVersionFailure(action, steps, detail) {
  steps.push(step('codex-version', false, detail));
  return result({
    host: 'codex',
    action,
    status: 'blocked',
    steps,
    manualSteps: [
      '安装或升级 Codex CLI：npm install -g @openai/codex@latest',
      '升级后重新运行本操作',
    ],
    errorCode: 'codex-version',
    message: 'Codex CLI 缺失、版本过低或无法确认，未执行安装',
  });
}

async function installCodex(ctx, action) {
  const steps = [];
  const bin = codexBin(ctx.env, ctx.probes);
  if (!bin) return codexVersionFailure(action, steps, '未找到 codex 命令（PATH 与 MSGBOX_CODEX_BIN 都没有）');

  const stdout = await readCommandStdout(ctx.probes, bin, ['--version'], 10_000);
  const version = codexVersion(stdout);
  if (!version) return codexVersionFailure(action, steps, '无法确认 codex 版本');
  if (!versionAtLeast(version, CODEX_MIN_VERSION)) {
    return codexVersionFailure(action, steps, `codex-cli ${version} 低于 ${CODEX_MIN_VERSION}`);
  }
  steps.push(step('codex-version', true, `codex-cli ${version}（要求 >= ${CODEX_MIN_VERSION}）`));

  const script = path.join(ctx.repoRoot, 'codex-bridge', 'install.mjs');
  if (!fs.existsSync(script)) {
    steps.push(step('install-mcp', false, '仓库缺少 codex-bridge/install.mjs'));
    return failedResult('codex', action, 'install-failed', '仓库里的 Codex 安装脚本缺失', steps);
  }
  const installed = await callCommand(ctx, process.execPath, [script], 120_000);
  if (!installed) {
    steps.push(step('install-mcp', false, 'codex-bridge/install.mjs 执行失败'));
    return failedResult('codex', action, 'install-failed', 'Codex 安装脚本执行失败', steps);
  }
  steps.push(step('install-mcp', true, '已登记 MCP 服务并复制技能'));
  return result({
    host: 'codex',
    action,
    status: 'done',
    steps,
    manualSteps: [
      '彻底退出 Codex 桌面端后重新打开，使 MCP 与技能生效',
      '必要时重启 Hub，让伴随桥重新拉起',
    ],
    message: 'Codex 的 MCP 登记与技能已更新',
  });
}

// ---- Claude -----------------------------------------------------------------

function backupStamp(now) {
  let iso;
  try {
    iso = new Date(now()).toISOString();
  } catch {
    iso = new Date().toISOString();
  }
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 23).replace(/[:.]/g, '')}`;
}

function minimalClaudeSettings() {
  return [
    '{',
    '  "permissions": {',
    '    "allow": [',
    `      ${JSON.stringify(CLAUDE_PERMISSION)}`,
    '    ]',
    '  }',
    '}',
    '',
  ].join('\n');
}

function detectNewline(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function detectIndentUnit(text) {
  const member = /\n([ \t]+)"/.exec(text);
  if (member && member[1]) return member[1];
  const closing = /\n([ \t]+)[}\]]/.exec(text);
  if (closing && closing[1]) return closing[1];
  return '  ';
}

function skipWhitespace(text, index) {
  let i = index;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) {
    i += 1;
  }
  return i;
}

function skipStringLiteral(text, index) {
  let i = index + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '"') return i + 1;
    i += 1;
  }
  return -1;
}

/** 在对象（openPos 指向 '{'）里找某个成员的值起始位置；找不到返回 null。 */
function findObjectMember(text, openPos, key) {
  if (text[openPos] !== '{') return null;
  let i = openPos + 1;
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = skipStringLiteral(text, i);
      if (end < 0) return null;
      if (depth === 0) {
        let name = null;
        try {
          name = JSON.parse(text.slice(i, end));
        } catch {
          return null;
        }
        const colon = skipWhitespace(text, end);
        if (name === key && text[colon] === ':') return skipWhitespace(text, colon + 1);
      }
      i = end;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      if (depth === 0) return null;
      depth -= 1;
    }
    i += 1;
  }
  return null;
}

/** openPos 指向 '[' 或 '{'，返回匹配的闭合位置；不合法返回 -1。 */
function findMatchingBracket(text, openPos) {
  const open = text[openPos];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  for (let i = openPos; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      const end = skipStringLiteral(text, i);
      if (end < 0) return -1;
      i = end - 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function leadingIndent(text, pos) {
  const lineStart = text.lastIndexOf('\n', pos) + 1;
  const match = /^[ \t]*/.exec(text.slice(lineStart, pos));
  return match ? match[0] : '';
}

function lastNonWhitespaceEnd(text, start, end) {
  let i = end - 1;
  while (i >= start && /\s/.test(text[i])) i -= 1;
  return i + 1;
}

/** 在数组末尾插入一个字符串元素；保留内联/多行风格、缩进与换行符。 */
function insertIntoArray(text, openPos, closePos, literal, newline, unit) {
  const innerStart = openPos + 1;
  const contentEnd = lastNonWhitespaceEnd(text, innerStart, closePos);
  const isEmpty = contentEnd === innerStart;
  const multiline = text.slice(innerStart, closePos).includes('\n');

  if (!multiline) {
    if (isEmpty) return text.slice(0, innerStart) + literal + text.slice(innerStart);
    return text.slice(0, contentEnd) + ', ' + literal + text.slice(contentEnd);
  }
  if (isEmpty) {
    const indent = leadingIndent(text, closePos) + unit;
    return text.slice(0, innerStart) + newline + indent + literal + text.slice(innerStart);
  }
  const lineStart = text.lastIndexOf('\n', contentEnd - 1) + 1;
  let indent = /^[ \t]*/.exec(text.slice(lineStart, contentEnd))?.[0] ?? '';
  if (lineStart <= openPos) indent = leadingIndent(text, openPos) + unit;
  return text.slice(0, contentEnd) + ',' + newline + indent + literal + text.slice(contentEnd);
}

/** 在对象里追加 "allow": [ ... ]；保留原缩进/换行/内联风格。 */
function insertAllowMember(text, openPos, closePos, literal, newline, unit) {
  const innerStart = openPos + 1;
  const contentEnd = lastNonWhitespaceEnd(text, innerStart, closePos);
  const isEmpty = contentEnd === innerStart;
  const multiline = text.slice(innerStart, closePos).includes('\n');

  if (!multiline) {
    const member = `"allow": [${literal}]`;
    if (isEmpty) return text.slice(0, innerStart) + member + text.slice(innerStart);
    return text.slice(0, contentEnd) + ', ' + member + text.slice(contentEnd);
  }
  let memberIndent;
  if (isEmpty) {
    memberIndent = leadingIndent(text, closePos) + unit;
  } else {
    const lineStart = text.lastIndexOf('\n', contentEnd - 1) + 1;
    memberIndent = /^[ \t]*/.exec(text.slice(lineStart, contentEnd))?.[0] ?? '';
    if (lineStart <= openPos) memberIndent = leadingIndent(text, closePos) + unit;
  }
  const innerIndent = memberIndent + unit;
  const member = `"allow": [${newline}${innerIndent}${literal}${newline}${memberIndent}]`;
  if (isEmpty) {
    return text.slice(0, innerStart) + newline + memberIndent + member + text.slice(innerStart);
  }
  return text.slice(0, contentEnd) + ',' + newline + memberIndent + member + text.slice(contentEnd);
}

/** 在顶层对象里追加 "permissions": { "allow": [ ... ] }。 */
function insertPermissionsMember(text, openPos, closePos, literal, newline, unit) {
  const innerStart = openPos + 1;
  const contentEnd = lastNonWhitespaceEnd(text, innerStart, closePos);
  const isEmpty = contentEnd === innerStart;
  const multiline = text.slice(innerStart, closePos).includes('\n');

  if (!multiline) {
    const member = `"permissions": {"allow": [${literal}]}`;
    if (isEmpty) return text.slice(0, innerStart) + member + text.slice(innerStart);
    return text.slice(0, contentEnd) + ', ' + member + text.slice(contentEnd);
  }
  let memberIndent;
  if (isEmpty) {
    memberIndent = leadingIndent(text, closePos) + unit;
  } else {
    const lineStart = text.lastIndexOf('\n', contentEnd - 1) + 1;
    memberIndent = /^[ \t]*/.exec(text.slice(lineStart, contentEnd))?.[0] ?? '';
    if (lineStart <= openPos) memberIndent = leadingIndent(text, closePos) + unit;
  }
  const allowIndent = memberIndent + unit;
  const permIndent = allowIndent + unit;
  const member = `"permissions": {${newline}${allowIndent}"allow": [${newline}${permIndent}${literal}${newline}${allowIndent}]${newline}${memberIndent}}`;
  if (isEmpty) {
    return text.slice(0, innerStart) + newline + memberIndent + member + text.slice(innerStart);
  }
  return text.slice(0, contentEnd) + ',' + newline + memberIndent + member + text.slice(contentEnd);
}

/** 文本级合并：只插入目标权限，其他字段、缩进、换行符原样保留。 */
function mergeSettingsText(body, literal) {
  const newline = detectNewline(body);
  const unit = detectIndentUnit(body);
  const rootOpen = skipWhitespace(body, 0);
  if (body[rootOpen] !== '{') return null;
  const rootClose = findMatchingBracket(body, rootOpen);
  if (rootClose < 0) return null;

  const permissionsPos = findObjectMember(body, rootOpen, 'permissions');
  if (permissionsPos === null) {
    return insertPermissionsMember(body, rootOpen, rootClose, literal, newline, unit);
  }
  if (body[permissionsPos] !== '{') {
    // doctor 把 permissions: null 也算“缺只读权限”，这里就地把 null 换成最小对象。
    if (body.slice(permissionsPos, permissionsPos + 4) === 'null') {
      return body.slice(0, permissionsPos) + `{"allow": [${literal}]}` + body.slice(permissionsPos + 4);
    }
    return null;
  }
  const permissionsClose = findMatchingBracket(body, permissionsPos);
  if (permissionsClose < 0) return null;

  const allowPos = findObjectMember(body, permissionsPos, 'allow');
  if (allowPos === null) {
    return insertAllowMember(body, permissionsPos, permissionsClose, literal, newline, unit);
  }
  if (body[allowPos] !== '[') {
    if (body.slice(allowPos, allowPos + 4) === 'null') {
      return body.slice(0, allowPos) + `[${literal}]` + body.slice(allowPos + 4);
    }
    return null;
  }
  const allowClose = findMatchingBracket(body, allowPos);
  if (allowClose < 0) return null;
  return insertIntoArray(body, allowPos, allowClose, literal, newline, unit);
}

function invalidSettings(detail) {
  return {
    ok: false,
    steps: [step('claude-settings', false, detail)],
    errorCode: 'settings-invalid',
    message: 'Claude 设置文件无效或无法安全合并，未修改原文件',
  };
}

/** 备份并合并 Claude 设置；只做这一件事，不跑插件命令。 */
function mergeClaudeSettings(ctx) {
  const claudeDir = path.join(ctx.home, '.claude');
  const file = path.join(claudeDir, 'settings.json');
  let exists = false;
  try {
    exists = ctx.probes.exists(file) === true;
  } catch {
    exists = false;
  }

  if (!exists) {
    try {
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(file, minimalClaudeSettings(), 'utf8');
    } catch {
      return {
        ok: false,
        steps: [step('claude-settings', false, '写入设置文件失败')],
        errorCode: 'install-failed',
        message: '无法写入 Claude 设置文件',
      };
    }
    return { ok: true, steps: [step('claude-settings', true, '已新建 settings.json 并加入只读权限')] };
  }

  let text = null;
  try {
    text = ctx.probes.readText(file);
  } catch {
    text = null;
  }
  if (typeof text !== 'string') return invalidSettings('设置文件存在但不可读，未修改');

  const hasBom = text.charCodeAt(0) === 0xfeff;
  const body = hasBom ? text.slice(1) : text;
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    return invalidSettings('settings.json 不是有效 JSON，未修改');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return invalidSettings('settings.json 顶层不是对象，未修改');
  }
  const permissions = parsed.permissions;
  if (permissions !== undefined && permissions !== null
    && (typeof permissions !== 'object' || Array.isArray(permissions))) {
    return invalidSettings('permissions 不是对象，未修改');
  }
  const allow = permissions && permissions.allow;
  if (allow !== undefined && allow !== null && !Array.isArray(allow)) {
    return invalidSettings('permissions.allow 不是数组，未修改');
  }
  if (Array.isArray(allow) && allow.includes(CLAUDE_PERMISSION)) {
    return { ok: true, steps: [step('claude-settings', true, 'permissions.allow 已包含只读权限，未改动设置文件')] };
  }

  const literal = JSON.stringify(CLAUDE_PERMISSION);
  const edited = mergeSettingsText(body, literal);
  if (edited === null) return invalidSettings('settings.json 结构无法安全合并，未修改');
  try {
    JSON.parse(edited);
  } catch {
    return invalidSettings('合并后的设置不是有效 JSON，未修改');
  }

  const backup = path.join(claudeDir, `settings.json.bak-${backupStamp(ctx.now)}`);
  try {
    fs.writeFileSync(backup, text, 'utf8');
  } catch {
    return {
      ok: false,
      steps: [step('claude-settings', false, '备份原设置失败，未修改')],
      errorCode: 'install-failed',
      message: '无法备份 Claude 设置文件，未修改',
    };
  }
  try {
    fs.writeFileSync(file, (hasBom ? '\uFEFF' : '') + edited, 'utf8');
  } catch {
    return {
      ok: false,
      steps: [step('claude-settings', false, '写入设置文件失败')],
      errorCode: 'install-failed',
      message: '写入 Claude 设置文件失败',
    };
  }
  return {
    ok: true,
    steps: [step('claude-settings', true, `已备份原设置（${path.basename(backup)}）并加入只读权限`)],
  };
}

async function installClaude(ctx, action) {
  const steps = [];
  // fix 只合并只读权限，不描述也不触发插件步骤；install/update 才给插件收尾步骤。
  const manualSteps = action === 'fix'
    ? []
    : [
      '已打开的 Claude 会话执行 /reload-plugins（新会话自动加载）',
      '单独开一个 Claude 会话，输入 /msgbox-duty 作为值班会话，保持开着',
    ];
  const marketplace = path.join(ctx.repoRoot, 'claude-bridge');

  if (action === 'install' || action === 'update') {
    const claude = findCommand(ctx.probes, 'claude');
    if (!claude) {
      steps.push(step(action === 'install' ? 'claude-marketplace-add' : 'claude-marketplace-update',
        false, '未找到 claude 命令'));
      return failedResult('claude', action, 'install-failed', '找不到 claude 命令，未执行插件安装', steps,
        ['确认 claude 命令在 PATH 中可用后重试']);
    }
    if (action === 'install') {
      const added = await callCommand(ctx, claude,
        ['plugin', 'marketplace', 'add', marketplace], 60_000);
      if (!added) {
        steps.push(step('claude-marketplace-add', false, 'claude plugin marketplace add 执行失败'));
        return failedResult('claude', action, 'install-failed', 'Claude 插件市场添加失败', steps);
      }
      steps.push(step('claude-marketplace-add', true, `已添加本地市场 ${marketplace}`));

      const installed = await callCommand(ctx, claude,
        ['plugin', 'install', 'msgbox-claude-bridge@msgbox-claude', '--scope', 'user'], 60_000);
      if (!installed) {
        steps.push(step('claude-plugin-install', false, 'claude plugin install 执行失败'));
        return failedResult('claude', action, 'install-failed', 'Claude 插件安装失败', steps);
      }
      steps.push(step('claude-plugin-install', true, '已按 user 范围安装 msgbox-claude-bridge@msgbox-claude'));
    } else {
      const updated = await callCommand(ctx, claude,
        ['plugin', 'marketplace', 'update', 'msgbox-claude'], 60_000);
      if (!updated) {
        steps.push(step('claude-marketplace-update', false, 'claude plugin marketplace update 执行失败'));
        return failedResult('claude', action, 'install-failed', 'Claude 插件市场更新失败', steps);
      }
      steps.push(step('claude-marketplace-update', true, '已更新本地市场 msgbox-claude'));

      const upgraded = await callCommand(ctx, claude,
        ['plugin', 'update', 'msgbox-claude-bridge@msgbox-claude', '--scope', 'user'], 60_000);
      if (!upgraded) {
        steps.push(step('claude-plugin-update', false, 'claude plugin update 执行失败'));
        return failedResult('claude', action, 'install-failed', 'Claude 插件更新失败', steps);
      }
      steps.push(step('claude-plugin-update', true, '已更新插件 msgbox-claude-bridge@msgbox-claude'));
    }
  }

  const merged = mergeClaudeSettings(ctx);
  steps.push(...merged.steps);
  if (!merged.ok) {
    return failedResult('claude', action, merged.errorCode, merged.message, steps, manualSteps);
  }
  return result({
    host: 'claude',
    action,
    status: 'done',
    steps,
    manualSteps,
    message: action === 'fix' ? 'Claude 只读权限已就绪' : 'Claude 插件与只读权限已就绪',
  });
}

// ---- DeepSeek Harness (dsh) -------------------------------------------------

function dshVersionFailure(action, steps, detail) {
  steps.push(step('dsh-version', false, detail));
  return result({
    host: 'dsh',
    action,
    status: 'blocked',
    steps,
    manualSteps: [`安装或升级 DeepSeek Harness 到 >= ${DSH_MIN_VERSION} 且 < ${DSH_MAX_VERSION} 后重试`],
    errorCode: 'dsh-version',
    message: 'dsh CLI 缺失或版本不满足 >=0.2.2 <0.3.0，未执行插件注册',
  });
}

async function installDsh(ctx, action) {
  const steps = [];
  const dsh = findCommand(ctx.probes, 'dsh');
  if (!dsh) return dshVersionFailure(action, steps, '未找到 dsh 命令');

  const stdout = await readCommandStdout(ctx.probes, dsh, ['--version'], 10_000);
  const version = firstVersion(stdout);
  if (!version || !parseVersion(version)) {
    return dshVersionFailure(action, steps, '无法确认 dsh 版本');
  }
  if (!versionInRange(version, DSH_MIN_VERSION, DSH_MAX_VERSION)) {
    return dshVersionFailure(action, steps, `dsh ${version} 不满足 >= ${DSH_MIN_VERSION} 且 < ${DSH_MAX_VERSION}`);
  }
  steps.push(step('dsh-version', true, `dsh ${version}（要求 >= ${DSH_MIN_VERSION} 且 < ${DSH_MAX_VERSION}）`));

  if (hasProcess(ctx.probes, DSH_DESKTOP_PROCESS)) {
    steps.push(step('dsh-desktop', false, '桌面端仍在运行，未执行插件注册'));
    return result({
      host: 'dsh',
      action,
      status: 'dsh-running',
      steps,
      manualSteps: ['从托盘彻底退出 DeepSeek Harness 后重新运行本操作'],
      errorCode: 'dsh-running',
      message: 'DeepSeek Harness 桌面端仍在运行，请先从托盘彻底退出',
    });
  }
  steps.push(step('dsh-desktop', true, '桌面端未运行'));

  const bridge = path.join(ctx.repoRoot, 'dsh-bridge');
  if (!fs.existsSync(path.join(bridge, 'package.json'))) {
    steps.push(step('dsh-plugin-add', false, '仓库 dsh-bridge 不完整'));
    return failedResult('dsh', action, 'install-failed', '仓库里的 dsh 插件不完整', steps);
  }
  // 如果桌面端 profile 里已有旧链接指向其他仓库路径，先 remove 再 add，避免旧目录版本卡死。
  try {
    const profilePkg = path.join(ctx.home, '.dsh', 'profiles', 'desktop', 'package.json');
    const raw = ctx.probes.readText(profilePkg);
    if (typeof raw === 'string') {
      const parsed = JSON.parse(raw);
      const dep = parsed?.dependencies?.['dsh-msgbox'];
      if (typeof dep === 'string' && dep.startsWith('link:')) {
        const linked = path.resolve(dep.slice('link:'.length));
        const wanted = path.resolve(bridge);
        const same = ctx.platform === 'win32'
          ? linked.toLowerCase() === wanted.toLowerCase()
          : linked === wanted;
        if (!same) {
          await callCommand(ctx, dsh, ['plugin', '--profile', 'desktop', 'remove', 'dsh-msgbox'], 60_000);
          steps.push(step('dsh-plugin-clean', true, '已清理指向旧目录的 dsh-msgbox 链接'));
        }
      }
    }
  } catch { /* 读取失败不阻断正常注册 */ }
  const added = await callCommand(ctx, dsh,
    ['plugin', '--profile', 'desktop', 'add', bridge], 120_000);
  if (!added) {
    steps.push(step('dsh-plugin-add', false, 'dsh plugin add 执行失败'));
    return failedResult('dsh', action, 'install-failed', 'dsh 插件注册失败', steps);
  }
  steps.push(step('dsh-plugin-add', true, '已注册 dsh-msgbox 插件'));
  return result({
    host: 'dsh',
    action,
    status: 'done',
    steps,
    manualSteps: ['重新打开 DeepSeek Harness，让插件生效'],
    message: 'dsh 插件已注册，请重开桌面端',
  });
}

// ---- ZCode ------------------------------------------------------------------

async function installZcode(ctx, action) {
  const marketplace = path.join(ctx.repoRoot, 'zcode-bridge');
  return result({
    host: 'zcode',
    action,
    status: 'manual-only',
    steps: [step('local-marketplace', true, `本地插件市场：${marketplace}`)],
    manualSteps: [
      `在 ZCode 界面打开插件市场，添加本地市场 "${marketplace}"，再安装或更新 msgbox-bridge`,
      '安装后在授权框勾选“完全访问”和“系统通知”，然后重启 ZCode',
    ],
    message: 'ZCode 仅支持在界面内人工安装',
  });
}

// ---- 主入口 -----------------------------------------------------------------

async function execute(ctx, host, action) {
  switch (host) {
    case 'common':
      return installCommon(ctx);
    case 'antigravity':
      return installAntigravity(ctx, action);
    case 'codex':
      return installCodex(ctx, action);
    case 'claude':
      return installClaude(ctx, action);
    case 'dsh':
      return installDsh(ctx, action);
    case 'zcode':
      return installZcode(ctx, action);
    default:
      // normalizeInput 已拦截，这里只是防御。
      return invalidResult('unsupported-host', '未知宿主，未执行任何操作');
  }
}

/**
 * 白名单执行器。
 *
 * options：
 *  - repoRoot：仓库根（缺省本文件所在仓库）；
 *  - dataDir：数据目录（缺省 env.MSGBOX_DATA_DIR 或 ~/.msgbox）；
 *  - home：用户目录（缺省 env.USERPROFILE / env.HOME）；
 *  - env / platform / now：注入环境、平台、时钟（now 用于备份时间戳）；
 *  - probes：探测函数集合，缺省 createDefaultProbes；测试注入假 runCommand/findCommand/listProcesses；
 *  - execCommand：安装命令执行器（可选注入）；缺省用异步 execFile，.cmd/.bat 逐参数加引号。
 */
export function createInstaller(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const home = options.home ?? homeDir(env);
  const dataDir = options.dataDir ?? (env.MSGBOX_DATA_DIR || path.join(home, '.msgbox'));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const execCommand = typeof options.execCommand === 'function'
    ? options.execCommand
    : createExecCommand(platform);

  const defaults = createDefaultProbes({ repoRoot, dataDir, env, platform });
  const probes = { ...defaults, ...(options.probes ?? {}) };
  const ctx = { repoRoot, dataDir, home, env, platform, probes, now, execCommand };
  const locks = new Set();

  async function run(host, action, ...rest) {
    const input = normalizeInput(host, action, rest);
    if (input.error) return input.error;

    const key = input.host;
    if (locks.has(key)) {
      return result({
        host: key,
        action: input.action,
        status: 'busy',
        errorCode: 'busy',
        message: '该宿主正在执行另一项操作，请稍后再试',
      });
    }
    locks.add(key);
    try {
      return await execute(ctx, key, input.action);
    } catch {
      // 任何未预期异常都收敛成受控失败，绝不回传原始错误文本。
      return failedResult(key, input.action, 'install-failed', '安装步骤异常中止');
    } finally {
      locks.delete(key);
    }
  }

  return { run };
}

export default createInstaller;
