// doctor.js — 共用体检核心：公共环境、五个宿主、可选 Webhook。
//
// 约束（交接单「安装与体检体系」工作项 1）：
//  - 只读：不安装、不修复、不改配置、不结束进程；外部命令只有版本查询与插件列表。
//  - 全部探测可注入：文件、命令、进程、HTTP 各是一组探测函数；单测用假探测与临时目录，
//    不调用真实宿主命令，不碰真实 %USERPROFILE%\.msgbox 或真实令牌。
//  - 结果结构化：Check { id, level, label, detail, fixable, fixHint }；
//    HostResult { host, detected, installed, online, latestVersion, installedVersion,
//                 canAutoInstall, checks, manualSteps }。
//  - 令牌只由默认 Hub 探针在内部用于认证；公共检查只探测存在/可读，不读取内容，
//    返回值与 detail 里都不出现令牌、密钥或完整 Webhook 地址。
//
// 导出：
//  - runDoctor(options)：主入口，返回上面三类结果。
//  - FIX_TARGETS：每个 fixable check id → { host, action }，供 03/05 的 --fix 使用。
//  - createDefaultProbes(options)：默认探测工厂，集中封装跑命令、读文件、列进程、HTTP 探活。
//  - HOST_ORDER / compareVersions / versionAtLeast / versionInRange：宿主顺序与版本规则。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PLUGINS, REPO_ROOT } from './connect.js';
import { createRegistryReader, describeWebhookConfig } from './webhook.js';

/** 五宿主的固定顺序（结果里 HostResult 按此排列）。 */
export const HOST_ORDER = Object.freeze(['antigravity', 'codex', 'claude', 'dsh', 'zcode']);

const LEVELS = Object.freeze(['ok', 'warn', 'error', 'info']);
const LEVEL_RANK = Object.freeze({ ok: 0, info: 1, warn: 2, error: 3 });

const CODEX_MIN_VERSION = '0.172.0';
const DSH_MIN_VERSION = '0.2.2';
const DSH_MAX_VERSION = '0.3.0';
const CLAUDE_READONLY_PERMISSION = 'mcp__ccd_session_mgmt__get_session';

/**
 * fixable check id → 03/05 白名单动作。只覆盖“能自动做”的项：
 *  - common.cli-txt：补写 CLI 定位文件；
 *  - 四个可自动安装宿主的插件缺失/落后；
 *  - Claude 只读权限缺失。
 * PATH、Node 过低、ZCode 授权、dsh 缺 guarded 等不在表里（fixable:false）。
 */
export const FIX_TARGETS = Object.freeze({
  'common.cli-txt': Object.freeze({ host: 'common', action: 'fix' }),
  'antigravity.plugin-missing': Object.freeze({ host: 'antigravity', action: 'install' }),
  'antigravity.plugin-outdated': Object.freeze({ host: 'antigravity', action: 'update' }),
  'claude.plugin-missing': Object.freeze({ host: 'claude', action: 'install' }),
  'claude.plugin-outdated': Object.freeze({ host: 'claude', action: 'update' }),
  'claude.permission-missing': Object.freeze({ host: 'claude', action: 'fix' }),
  'dsh.plugin-missing': Object.freeze({ host: 'dsh', action: 'install' }),
  'dsh.plugin-outdated': Object.freeze({ host: 'dsh', action: 'update' }),
  'codex.skill-missing': Object.freeze({ host: 'codex', action: 'install' }),
  'codex.mcp-missing': Object.freeze({ host: 'codex', action: 'install' }),
});

// ---- 版本 -------------------------------------------------------------------

/** 解析 semver（可带预发布/构建后缀）；不合法返回 null。 */
export function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

/** 从任意输出里取第一个 semver 片段（如 `codex-cli 0.172.0`、`0.2.3-alpha.2`）。 */
function firstVersion(text) {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(text ?? ''));
  return m ? m[1] : null;
}

/** semver 比较：a<b 返回 -1，相等 0，a>b 返回 1；任一侧不合法返回 null。 */
export function compareVersions(a, b) {
  const pa = typeof a === 'string' ? parseVersion(a) : a;
  const pb = typeof b === 'string' ? parseVersion(b) : b;
  if (!pa || !pb) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  const ra = pa.prerelease;
  const rb = pb.prerelease;
  if (ra.length === 0 && rb.length === 0) return 0;
  if (ra.length === 0) return 1; // 正式版高于同号预发布版
  if (rb.length === 0) return -1;
  const count = Math.max(ra.length, rb.length);
  for (let i = 0; i < count; i += 1) {
    const x = ra[i];
    const y = rb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1; // 数字标识低于字母标识
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** version >= min。 */
export function versionAtLeast(version, min) {
  const c = compareVersions(version, min);
  return c !== null && c >= 0;
}

/** min <= version < maxExclusive。 */
export function versionInRange(version, min, maxExclusive) {
  const low = compareVersions(version, min);
  const high = compareVersions(version, maxExclusive);
  return low !== null && high !== null && low >= 0 && high < 0;
}

function versionBehind(installed, latest) {
  if (!installed || !latest) return false;
  const c = compareVersions(installed, latest);
  return c !== null && c < 0;
}

function isValidVersion(value) {
  return typeof value === 'string' && parseVersion(value) !== null;
}

// ---- 结果构造 ---------------------------------------------------------------

function check(id, level, label, detail, fixable = false, fixHint = null) {
  if (!LEVELS.includes(level)) throw new TypeError(`invalid check level: ${level}`);
  return {
    id,
    level,
    label,
    detail: String(detail ?? ''),
    fixable: fixable === true,
    fixHint: fixHint == null ? null : String(fixHint),
  };
}

function hostResult(fields) {
  return {
    host: fields.host,
    detected: fields.detected === true,
    installed: fields.installed === true,
    online: fields.online === true,
    latestVersion: fields.latestVersion ?? null,
    installedVersion: fields.installedVersion ?? null,
    canAutoInstall: fields.canAutoInstall === true,
    checks: fields.checks,
    manualSteps: fields.manualSteps,
  };
}

function worstLevel(levels) {
  let worst = 'ok';
  for (const level of levels) {
    if ((LEVEL_RANK[level] ?? 0) > LEVEL_RANK[worst]) worst = level;
  }
  return worst;
}

// ---- 通用小工具 -------------------------------------------------------------

function homeDir(env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

function defaultDataDir(env) {
  if (env.MSGBOX_DATA_DIR) return env.MSGBOX_DATA_DIR;
  return path.join(homeDir(env), '.msgbox');
}

function readJson(probes, file) {
  const text = probes.readText(file);
  if (typeof text !== 'string') return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsonArray(text) {
  if (typeof text !== 'string') return null;
  try {
    const parsed = JSON.parse(text.trim());
    if (Array.isArray(parsed)) return parsed;
  } catch { /* 继续尝试截取数组 */ }
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed;
    } catch { /* 忽略 */ }
  }
  return null;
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
  const target = name.toLowerCase();
  return list.some((p) => {
    const candidate = typeof p === 'string' ? p : p?.name;
    return String(candidate ?? '').toLowerCase() === target;
  });
}

function isEventsBridge(bridge) {
  return bridge?.bridgeId === 'claude-events';
}

/** 某宿主的在线派活桥（事件桥不算）。 */
function onlineBridgesFor(bridges, host) {
  const list = Array.isArray(bridges) ? bridges : [];
  return list.filter((b) => b && b.host === host && b.online === true && !isEventsBridge(b));
}

function bridgeOnline(bridges, host) {
  return onlineBridgesFor(bridges, host).length > 0;
}

function firstOnlineBridge(bridges, host) {
  return onlineBridgesFor(bridges, host)[0] ?? null;
}

function bridgeOf(bridges, host, bridgeId) {
  const list = Array.isArray(bridges) ? bridges : [];
  return list.find((b) => b && b.host === host && b.bridgeId === bridgeId && b.online === true) ?? null;
}

function cliTargetOf(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const quoted = /["']([^"']+)["']/.exec(t);
  if (quoted) return quoted[1];
  const parts = t.split(/\s+/);
  if (parts.length >= 2 && /^node(?:\.exe)?$/i.test(parts[0])) return parts.slice(1).join(' ');
  return null;
}

function samePath(platform, a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

// ---- 默认探测 ---------------------------------------------------------------

/**
 * 默认探测工厂。03 可直接复用 runCommand / readText / exists / listProcesses。
 * options 与 runDoctor 一致（repoRoot / dataDir / env / platform / fetchImpl）。
 */
export function createDefaultProbes({
  repoRoot = REPO_ROOT,
  dataDir = defaultDataDir(process.env),
  env = process.env,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
} = {}) {
  const win = platform === 'win32';

  function readText(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  function exists(file) {
    try {
      return fs.existsSync(file);
    } catch {
      return false;
    }
  }

  function isReadable(file) {
    try {
      fs.accessSync(file, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** 在用户 PATH 里找命令；Windows 按 PATHEXT 优先 .exe/.cmd，避免选中无法直接执行的扩展名。 */
  function findCommand(name) {
    if (typeof name !== 'string') return null;
    const trimmed = name.trim();
    if (!trimmed) return null;
    if (/[\\/]/.test(trimmed)) return exists(trimmed) ? path.resolve(trimmed) : null;
    const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
    const dirs = String(pathValue).split(path.delimiter).filter(Boolean);
    const exts = win
      ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : [''];
    const hasExt = path.extname(trimmed) !== '';
    for (const dir of dirs) {
      const base = path.join(dir, trimmed);
      const candidates = win
        ? (hasExt ? [base] : [...exts.map((ext) => base + ext), base])
        : [base];
      for (const candidate of candidates) {
        if (win ? exists(candidate) : isExecutable(candidate)) return candidate;
      }
    }
    return null;
  }

  function isExecutable(file) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** 跑一条只读命令；永不抛出，也不把原始错误（可能含路径/输出）带出去。 */
  function runCommand(command, args = [], { timeoutMs = 15_000 } = {}) {
    const file = String(command ?? '');
    if (!file) return { ok: false, code: null, stdout: '', stderr: '' };
    const opts = {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 8 * 1024 * 1024,
    };
    try {
      let stdout;
      if (win && /\.ps1$/i.test(file)) {
        // MSGBOX_CODEX_BIN 可能指向 npm 的 .ps1 shim；用 PowerShell 执行，不依赖关联程序。
        stdout = execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args,
        ], opts);
      } else if (win && /\.(cmd|bat)$/i.test(file)) {
        // .cmd/.bat 经 shell 执行；整条命令作为 file 传入、不再传 args，
        // 避免 Node 24 对「shell + args」的弃用警告，也避免参数被二次拆分。
        // 每个参数单独加双引号：路径含空格时 shell 不会把它拆成多个 argv。
        const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
        const line = [quote(file), ...args.map(quote)].join(' ');
        stdout = execFileSync(line, { ...opts, shell: true });
      } else {
        stdout = execFileSync(file, args, opts);
      }
      return { ok: true, code: 0, stdout: String(stdout), stderr: '' };
    } catch (err) {
      return {
        ok: false,
        code: Number.isInteger(err?.status) ? err.status : null,
        stdout: '',
        stderr: '',
      };
    }
  }

  /** 本机进程名列表（Windows 用 tasklist 只读查询；其他平台返回空）。 */
  function listProcesses() {
    if (!win) return [];
    const result = runCommand('tasklist.exe', ['/NH', '/FO', 'CSV'], { timeoutMs: 10_000 });
    if (!result.ok) return [];
    const out = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      const m = /^"([^"]+)"/.exec(line.trim());
      if (m) out.push({ name: m[1], pid: null });
    }
    return out;
  }

  /**
   * Hub 探活：读 hub.json 的连接信息（令牌只在内部认证用）。
   * GET /api/hosts 取桥列表与 capabilities（ZCode 授权判断用），
   * GET /api/connect 取 modes（dsh 的 guarded 判断用），按 host+bridgeId 合并。
   * 任一接口不可用时退回另一个；不改 Hub 协议。
   */
  async function fetchHub() {
    const hubFile = path.join(dataDir, 'hub.json');
    let conn = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
      if (parsed && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65_536
        && typeof parsed.token === 'string' && parsed.token.length > 0) {
        conn = parsed;
      }
    } catch {
      conn = null;
    }
    if (!conn) return { reachable: false, reason: 'no-connection' };
    if (typeof fetchImpl !== 'function') return { reachable: false, reason: 'no-fetch' };

    const request = async (route) => {
      const res = await fetchImpl(`http://127.0.0.1:${conn.port}${route}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${conn.token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res) return { ok: false, reason: 'network' };
      if (res.status === 401 || res.status === 403) return { ok: false, reason: 'unauthorized' };
      if (!res.ok) return { ok: false, reason: 'http', status: res.status };
      try {
        return { ok: true, body: await res.json() };
      } catch {
        return { ok: false, reason: 'bad-body' };
      }
    };

    try {
      const [plain, connect] = await Promise.all([
        request('/api/hosts'),
        request('/api/connect'),
      ]);
      if (plain.reason === 'unauthorized' || connect.reason === 'unauthorized') {
        return { reachable: false, reason: 'unauthorized' };
      }

      const modesByBridge = new Map();
      if (connect.ok && connect.body && connect.body.ok === true && Array.isArray(connect.body.hosts)) {
        for (const host of connect.body.hosts) {
          if (!host || typeof host.host !== 'string' || !Array.isArray(host.bridges)) continue;
          for (const bridge of host.bridges) {
            if (!bridge || typeof bridge.bridgeId !== 'string') continue;
            if (Array.isArray(bridge.modes)) {
              modesByBridge.set(`${host.host}|${bridge.bridgeId}`, bridge.modes);
            }
          }
        }
      }

      // 主来源：/api/hosts 的桥列表（带 capabilities）；补上 /api/connect 的 modes。
      if (plain.ok && plain.body && plain.body.ok === true && Array.isArray(plain.body.hosts)) {
        const hosts = plain.body.hosts.map((bridge) => ({
          ...bridge,
          modes: modesByBridge.get(`${bridge?.host}|${bridge?.bridgeId}`)
            ?? (Array.isArray(bridge?.modes) ? bridge.modes : null),
        }));
        return {
          reachable: true,
          hosts,
          port: Number.isInteger(connect.body?.port) ? connect.body.port : conn.port,
        };
      }

      // /api/hosts 不可用但 /api/connect 可用：退回展平（没有 capabilities）。
      if (connect.ok && connect.body && connect.body.ok === true && Array.isArray(connect.body.hosts)) {
        const hosts = [];
        for (const host of connect.body.hosts) {
          if (!host || typeof host.host !== 'string' || !Array.isArray(host.bridges)) continue;
          for (const bridge of host.bridges) {
            if (!bridge || typeof bridge.bridgeId !== 'string') continue;
            hosts.push({
              host: host.host,
              bridgeId: bridge.bridgeId,
              version: typeof bridge.version === 'string' ? bridge.version : null,
              online: bridge.online === true,
              lastSeen: bridge.lastSeen ?? null,
              capabilities: Array.isArray(bridge.capabilities) ? bridge.capabilities : null,
              modes: Array.isArray(bridge.modes) ? bridge.modes : null,
            });
          }
        }
        return {
          reachable: true,
          hosts,
          port: Number.isInteger(connect.body.port) ? connect.body.port : conn.port,
        };
      }

      return { reachable: false, reason: plain.reason ?? connect.reason ?? 'http' };
    } catch {
      return { reachable: false, reason: 'network' };
    }
  }

  function nodeVersion() {
    return process.versions.node;
  }

  function hasNodeSqlite() {
    try {
      const mod = typeof process.getBuiltinModule === 'function'
        ? process.getBuiltinModule('node:sqlite')
        : null;
      return Boolean(mod && typeof mod.DatabaseSync === 'function');
    } catch {
      return false;
    }
  }

  return {
    readText,
    exists,
    isReadable,
    findCommand,
    runCommand,
    listProcesses,
    fetchHub,
    nodeVersion,
    hasNodeSqlite,
  };
}

// ---- 公共环境 ---------------------------------------------------------------

function checkCommon(ctx) {
  const { probes, platform, repoRoot, dataDir, hub } = ctx;
  const checks = [];

  // Node.js 版本（doctor 自身进程的版本，不是 PATH 里的 node）。
  const rawNode = typeof probes.nodeVersion === 'function' ? probes.nodeVersion() : null;
  const nodeVersion = firstVersion(rawNode);
  if (!nodeVersion) {
    checks.push(check('common.node', 'error', 'Node.js 版本', '无法确认 Node.js 版本', false,
      '安装 Node.js 24 或更高版本，重开终端后重试'));
  } else if (versionAtLeast(nodeVersion, '24.0.0')) {
    checks.push(check('common.node', 'ok', 'Node.js 版本', `Node.js ${nodeVersion}（要求 >= 24）`));
  } else {
    checks.push(check('common.node', 'error', 'Node.js 版本', `Node.js ${nodeVersion} 低于 24`, false,
      '升级到 Node.js 24 或更高版本，重开终端后重试'));
  }

  // node:sqlite 单列一项。
  let sqliteOk = false;
  try {
    sqliteOk = probes.hasNodeSqlite() === true;
  } catch {
    sqliteOk = false;
  }
  checks.push(sqliteOk
    ? check('common.sqlite', 'ok', 'SQLite 模块', 'node:sqlite 可用')
    : check('common.sqlite', 'error', 'SQLite 模块', 'node:sqlite 不可用；msgbox 存储无法工作', false,
      '改用 Node.js 24 官方安装包（含 node:sqlite）后重试'));

  // CLI 定位文件：存在、可读、指向当前仓库里实际存在的 bin/msgbox.mjs。
  const cliFile = path.join(dataDir, 'cli.txt');
  const expectedBin = path.join(repoRoot, 'bin', 'msgbox.mjs');
  const cliFixHint = '运行 msgbox doctor --fix 补写 cli.txt';
  if (!probes.exists(cliFile)) {
    checks.push(check('common.cli-txt', 'warn', 'CLI 定位文件', `未找到 ${cliFile}（hub 启动后会写入）`, true, cliFixHint));
  } else {
    const text = probes.readText(cliFile);
    if (typeof text !== 'string') {
      checks.push(check('common.cli-txt', 'warn', 'CLI 定位文件', `${cliFile} 存在但不可读`, true, cliFixHint));
    } else {
      const target = cliTargetOf(text);
      if (!target) {
        checks.push(check('common.cli-txt', 'warn', 'CLI 定位文件',
          'cli.txt 内容无法识别（应为 node "<仓库>/bin/msgbox.mjs"）', true, cliFixHint));
      } else {
        const resolved = path.resolve(repoRoot, target);
        if (!probes.exists(resolved)) {
          checks.push(check('common.cli-txt', 'warn', 'CLI 定位文件',
            `cli.txt 指向的文件不存在：${resolved}`, true, cliFixHint));
        } else if (!samePath(platform, resolved, expectedBin)) {
          checks.push(check('common.cli-txt', 'warn', 'CLI 定位文件',
            `cli.txt 指向另一个仓库：${resolved}（当前仓库 ${expectedBin}）`, true, cliFixHint));
        } else {
          checks.push(check('common.cli-txt', 'ok', 'CLI 定位文件', `cli.txt 指向当前仓库：${expectedBin}`));
        }
      }
    }
  }

  // 用户 PATH 里能不能直接用 msgbox。
  const msgboxCommand = probes.findCommand('msgbox');
  checks.push(msgboxCommand
    ? check('common.path', 'ok', 'PATH 命令', `用户 PATH 中可用：${msgboxCommand}`)
    : check('common.path', 'warn', 'PATH 命令', '用户 PATH 中找不到 msgbox 命令', false,
      `powershell -ExecutionPolicy Bypass -File "${path.join(repoRoot, 'tools', 'add-to-path.ps1')}"，然后新开终端`));

  // Hub 连通性：不可达只记为检查项，不影响其他结果。
  if (hub && hub.reachable === true) {
    const where = Number.isInteger(hub.port) ? `127.0.0.1:${hub.port}` : '本机 Hub';
    checks.push(check('common.hub', 'ok', 'Hub 连接', `Hub 可达（${where}）`));
  } else if (hub && hub.reason === 'unauthorized') {
    checks.push(check('common.hub', 'warn', 'Hub 连接', 'Hub 可达但认证失败（hub.json 里的令牌与当前 Hub 不一致）', false,
      '重启 Hub 让 hub.json 更新，或检查是否连到了另一个 Hub'));
  } else {
    checks.push(check('common.hub', 'warn', 'Hub 连接', 'Hub 不可达（未启动或端口未监听）；其余检查仍有效', false,
      '运行 msgbox serve 启动 Hub 后重试'));
  }

  // 令牌文件只探测存在/可读，不读取内容。
  const tokenFile = path.join(dataDir, 'hub.json');
  if (!probes.exists(tokenFile)) {
    checks.push(check('common.token', 'warn', '令牌文件', `未找到 ${tokenFile}（Hub 未启动时属正常）`, false,
      '启动 Hub 后会自动生成'));
  } else if (!probes.isReadable(tokenFile)) {
    checks.push(check('common.token', 'error', '令牌文件', `令牌文件存在但不可读：${tokenFile}`, false,
      '检查文件权限，或重启 Hub 重新生成'));
  } else {
    checks.push(check('common.token', 'ok', '令牌文件', '令牌文件存在且可读（未读取内容）'));
  }

  return checks;
}

// ---- Antigravity ------------------------------------------------------------

function checkAntigravity(ctx) {
  const { probes, env, home, latest, bridges } = ctx;
  const checks = [];
  const geminiDir = path.join(home, '.gemini');
  const installDir = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'antigravity') : null;
  const agy = probes.findCommand('agy');
  const running = hasProcess(probes, 'Antigravity.exe');
  const detected = probes.exists(geminiDir) || Boolean(agy)
    || (installDir !== null && probes.exists(installDir)) || running;

  checks.push(check('antigravity.host', detected ? 'ok' : 'info', 'Antigravity 宿主',
    detected ? '已检测到 Antigravity（目录、agy 命令或进程）' : '未检测到 Antigravity（目录、agy 命令与进程都没有）'));

  // sidecar 固定调用 PATH 里的 node。
  const nodeCommand = probes.findCommand('node');
  checks.push(check('antigravity.sidecar-node',
    nodeCommand ? 'ok' : (detected ? 'error' : 'info'),
    'sidecar 前置（node）',
    nodeCommand ? `PATH 中可直接执行 node：${nodeCommand}` : 'PATH 中找不到 node；Antigravity sidecar 固定调用 node，桥无法启动',
    false,
    nodeCommand ? null : '把 Node.js 24 加入用户 PATH，重开 Antigravity 后重试'));

  // 插件版本：目录存在不等于版本正确，以 plugin.json 的 version 为准。
  const pluginFile = path.join(geminiDir, 'config', 'plugins', 'msgbox-bridge', 'plugin.json');
  const manifest = readJson(probes, pluginFile);
  const installed = probes.exists(pluginFile);
  const installedVersion = manifest && typeof manifest.version === 'string' ? manifest.version : null;
  const latestVersion = latest.antigravity ?? null;
  if (!installed) {
    checks.push(!detected
      ? check('antigravity.plugin', 'info', '插件安装', '未检测到宿主，跳过插件检查')
      : check('antigravity.plugin-missing', 'warn', '插件安装', '未安装 msgbox-bridge 插件', true,
        '运行 msgbox setup --host antigravity 安装'));
  } else if (!installedVersion) {
    checks.push(check('antigravity.plugin', 'warn', '插件安装', '插件目录存在，但 plugin.json 无法读取版本', false,
      '重新安装插件'));
  } else if (!isValidVersion(installedVersion)) {
    checks.push(check('antigravity.plugin', 'warn', '插件安装',
      `已安装（版本 ${installedVersion} 无法识别），未与仓库版本比较`, false,
      '重新安装插件以确认版本'));
  } else if (versionBehind(installedVersion, latestVersion)) {
    checks.push(check('antigravity.plugin-outdated', 'warn', '插件安装',
      `已安装 ${installedVersion}，仓库最新 ${latestVersion}`, true,
      '运行 msgbox setup --host antigravity 更新'));
  } else {
    checks.push(check('antigravity.plugin', 'ok', '插件安装',
      latestVersion ? `已安装 ${installedVersion}（与仓库 ${latestVersion} 一致）` : `已安装 ${installedVersion}`));
  }

  const online = bridgeOnline(bridges, 'antigravity');
  const bridge = firstOnlineBridge(bridges, 'antigravity');
  if (online) {
    const onlineVersion = typeof bridge?.version === 'string' ? bridge.version : null;
    if (!onlineVersion) {
      checks.push(check('antigravity.bridge-version', 'info', '在线桥版本', '在线桥未上报版本'));
    } else if (!isValidVersion(onlineVersion)) {
      checks.push(check('antigravity.bridge-version', 'info', '在线桥版本',
        `在线桥版本 ${onlineVersion} 无法识别`));
    } else if (versionBehind(onlineVersion, latestVersion)) {
      checks.push(check('antigravity.bridge-version', 'warn', '在线桥版本',
        `在线桥 ${onlineVersion} 落后于仓库 ${latestVersion}`, false, '更新插件后重启 Antigravity'));
    } else {
      checks.push(check('antigravity.bridge-version', 'ok', '在线桥版本', `在线桥 ${onlineVersion}`));
    }
  }
  checks.push(check('antigravity.bridge', online ? 'ok' : (detected ? 'warn' : 'info'), '桥在线',
    online ? '桥在线' : (detected ? '桥未在线（Antigravity 可能没开，或 sidecar 未运行）' : '未检测到宿主，桥未在线'),
    false,
    online ? null : '打开 Antigravity，在插件面板确认 Msgbox sidecar 为 Running'));

  const manualSteps = [];
  if (detected) manualSteps.push('在 Antigravity 里确认 msgbox-bridge 的 sidecar 为 Running；未运行时点 Restart');
  return hostResult({
    host: 'antigravity',
    detected,
    installed,
    online,
    latestVersion,
    installedVersion,
    canAutoInstall: true,
    checks,
    manualSteps,
  });
}

// ---- Codex ------------------------------------------------------------------

function checkCodex(ctx) {
  const { probes, env, home, dataDir, bridges } = ctx;
  const checks = [];
  const codexHome = typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
    ? env.CODEX_HOME.trim()
    : path.join(home, '.codex');
  const envBin = typeof env.MSGBOX_CODEX_BIN === 'string'
    ? env.MSGBOX_CODEX_BIN.trim().replace(/^"(.*)"$/, '$1')
    : '';
  const command = envBin || probes.findCommand('codex') || null;
  const detected = Boolean(command) || probes.exists(codexHome);

  checks.push(check('codex.host', detected ? 'ok' : 'info', 'Codex 宿主',
    detected ? '已检测到 Codex（CLI、MSGBOX_CODEX_BIN 或 CODEX_HOME）' : '未检测到 Codex（CLI 与 CODEX_HOME 都没有）'));

  // CLI 版本：门槛 0.172.0，输出形如 codex-cli <semver>。
  let cliVersion = null;
  if (command) {
    const result = probes.runCommand(command, ['--version'], { timeoutMs: 10_000 });
    if (result && result.ok) {
      const m = /codex-cli\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(result.stdout ?? ''));
      cliVersion = m ? m[1] : firstVersion(result.stdout);
    }
  }
  const source = envBin ? '（来源：MSGBOX_CODEX_BIN）' : '';
  if (!command) {
    checks.push(check('codex.cli', 'error', 'Codex CLI',
      '未找到 codex 命令（PATH 与 MSGBOX_CODEX_BIN 都没有）', false,
      'npm install -g @openai/codex@latest'));
  } else if (!cliVersion) {
    checks.push(check('codex.cli', 'warn', 'Codex CLI', `无法确认 codex 版本${source}`, false,
      '检查 MSGBOX_CODEX_BIN 指向的命令，或重新安装：npm install -g @openai/codex@latest'));
  } else if (!versionAtLeast(cliVersion, CODEX_MIN_VERSION)) {
    checks.push(check('codex.cli', 'error', 'Codex CLI',
      `codex-cli ${cliVersion} 低于 ${CODEX_MIN_VERSION}${source}`, false,
      'npm install -g @openai/codex@latest'));
  } else {
    checks.push(check('codex.cli', 'ok', 'Codex CLI',
      `codex-cli ${cliVersion}（要求 >= ${CODEX_MIN_VERSION}）${source}`));
  }

  // 技能与 MCP 登记分开报告。
  const skillFile = path.join(codexHome, 'skills', 'msgbox', 'SKILL.md');
  const skill = probes.exists(skillFile);
  checks.push(skill
    ? check('codex.skill', 'ok', '技能文件', `已安装：${skillFile}`)
    : check('codex.skill-missing', 'warn', '技能文件', `缺少 ${skillFile}`, true,
      '运行 msgbox setup --host codex（调用仓库 codex-bridge/install.mjs 复制技能）'));

  const configFile = path.join(codexHome, 'config.toml');
  const configText = probes.readText(configFile);
  const mcp = typeof configText === 'string' && /^\s*\[mcp_servers\.msgbox\]\s*(?:#.*)?$/m.test(configText);
  checks.push(mcp
    ? check('codex.mcp', 'ok', 'MCP 登记', `已登记 [mcp_servers.msgbox]：${configFile}`)
    : check('codex.mcp-missing', 'warn', 'MCP 登记', 'config.toml 中没有 [mcp_servers.msgbox]', true,
      '运行 msgbox setup --host codex 登记 MCP'));

  // 伴随桥开关：config.json 的 companions.codex（auto/true/false）。
  const fileConfig = readJson(probes, path.join(dataDir, 'config.json')) ?? {};
  const rawCompanion = fileConfig?.companions?.codex;
  const companion = rawCompanion === false || rawCompanion === 'off'
    ? 'off'
    : rawCompanion === true || rawCompanion === 'on' ? 'on' : 'auto';
  if (companion === 'off') {
    checks.push(check('codex.companion', 'warn', '伴随桥',
      'config.json 的 companions.codex=false，hub 不会自动拉起 Codex 桥', false,
      '把 companions.codex 改为 auto/true，或手动启动 Codex 桥'));
  } else if (companion === 'auto' && !skill) {
    checks.push(check('codex.companion', 'info', '伴随桥',
      'companions.codex=auto，但技能未安装，hub 不会自动拉起伴随桥'));
  } else {
    checks.push(check('codex.companion', 'ok', '伴随桥', `伴随桥已启用（${companion}）`));
  }

  const installed = skill && mcp;
  const online = bridgeOnline(bridges, 'codex');
  checks.push(check('codex.bridge', online ? 'ok' : (installed ? 'warn' : 'info'), '桥在线',
    online ? '桥在线' : (installed ? '桥未在线（伴随桥可能未启动）' : '插件尚未装好，桥未在线'),
    false,
    online ? null : '确认 Hub 的伴随桥已启用（config.json companions.codex），必要时重启 Hub'));

  const manualSteps = [];
  if (!installed) manualSteps.push('彻底退出 Codex 桌面端后重新打开，使 MCP 与技能生效');
  if (!online && installed) manualSteps.push('必要时重启 Hub，让伴随桥重新拉起');
  return hostResult({
    host: 'codex',
    detected,
    installed,
    online,
    // Codex 没有独立安装的插件包；版本字段表示 CLI 前置（latest = 门槛，installed = 已装 CLI）。
    latestVersion: CODEX_MIN_VERSION,
    installedVersion: cliVersion,
    canAutoInstall: true,
    checks,
    manualSteps,
  });
}

// ---- Claude Code ------------------------------------------------------------

function checkClaude(ctx) {
  const { probes, home, bridges, latest } = ctx;
  const checks = [];
  const claudeCommand = probes.findCommand('claude');
  const claudeDir = path.join(home, '.claude');
  const detected = Boolean(claudeCommand) || probes.exists(claudeDir) || hasProcess(probes, 'claude.exe');

  checks.push(check('claude.host', detected ? 'ok' : 'info', 'Claude 宿主',
    detected ? '已检测到 Claude Code（CLI 或 ~/.claude）' : '未检测到 Claude Code（CLI 与 ~/.claude 都没有）'));

  // 插件：claude plugin list --json 优先；命令失败/无法解析时回退 installed_plugins.json。
  // 列表成功但为空是「已知未安装」，不是探测失败。
  let entry = null;
  let source = null;
  let cliListKnown = false;
  if (claudeCommand) {
    const result = probes.runCommand(claudeCommand, ['plugin', 'list', '--json'], { timeoutMs: 20_000 });
    const list = result && result.ok ? parseJsonArray(result.stdout) : null;
    if (list) {
      cliListKnown = true;
      const hit = list.find((item) => item && typeof item.id === 'string'
        && item.id.startsWith('msgbox-claude-bridge@'));
      if (hit) {
        entry = hit;
        source = 'claude plugin list';
      }
    }
  }
  const registryFile = path.join(claudeDir, 'plugins', 'installed_plugins.json');
  let registryKnown = false;
  if (!entry) {
    const registry = readJson(probes, registryFile);
    const plugins = registry && registry.plugins && typeof registry.plugins === 'object'
      ? registry.plugins
      : null;
    if (plugins) {
      registryKnown = true;
      const key = Object.keys(plugins).find((k) => k === 'msgbox-claude-bridge@msgbox-claude'
        || k.startsWith('msgbox-claude-bridge@'));
      const raw = key ? plugins[key] : null;
      const first = Array.isArray(raw) ? raw[0] : raw && typeof raw === 'object' ? raw : null;
      if (first) {
        entry = { id: key, ...first };
        source = 'installed_plugins.json';
      }
    }
  }

  const installed = Boolean(entry);
  const installedVersion = entry && typeof entry.version === 'string' ? entry.version : null;
  const latestVersion = latest.claude ?? null;
  if (!entry) {
    if (!detected) {
      checks.push(check('claude.plugin', 'info', '插件安装', '未检测到宿主，跳过插件检查'));
    } else if (registryKnown || cliListKnown) {
      checks.push(check('claude.plugin-missing', 'warn', '插件安装', '未安装 msgbox-claude-bridge 插件', true,
        '运行 msgbox setup --host claude 安装'));
    } else {
      checks.push(check('claude.plugin', 'warn', '插件安装',
        '无法确认插件安装状态（claude plugin list 失败或无法解析，且 installed_plugins.json 不可用）', false,
        '确认 claude CLI 可用，或检查 ~/.claude/plugins/installed_plugins.json'));
    }
  } else if (entry.enabled === false) {
    checks.push(check('claude.plugin', 'warn', '插件安装',
      `已安装 ${installedVersion ?? '（版本未知）'}，但插件被禁用`, false,
      'claude plugin enable msgbox-claude-bridge@msgbox-claude'));
  } else if (!installedVersion) {
    checks.push(check('claude.plugin', 'warn', '插件安装', '插件已安装，但版本未知', false,
      '重新安装插件以确认版本'));
  } else if (!isValidVersion(installedVersion)) {
    checks.push(check('claude.plugin', 'warn', '插件安装',
      `已安装（版本 ${installedVersion} 无法识别），未与仓库版本比较`, false,
      '重新安装插件以确认版本'));
  } else if (versionBehind(installedVersion, latestVersion)) {
    checks.push(check('claude.plugin-outdated', 'warn', '插件安装',
      `已安装 ${installedVersion}（来源：${source}），仓库最新 ${latestVersion}`, true,
      'claude plugin marketplace update msgbox-claude && claude plugin update msgbox-claude-bridge@msgbox-claude --scope user，然后在会话里 /reload-plugins'));
  } else {
    const repoNote = latestVersion ? `与仓库 ${latestVersion} 一致` : '仓库版本未知';
    checks.push(check('claude.plugin', 'ok', '插件安装',
      `已安装 ${installedVersion}（来源：${source}；${repoNote}）`));
  }

  // 只读权限：settings.json 的 permissions.allow 必须包含 mcp__ccd_session_mgmt__get_session。
  const settingsFile = path.join(claudeDir, 'settings.json');
  const settingsExists = probes.exists(settingsFile);
  const settingsText = probes.readText(settingsFile);
  let permissionOk = false;
  let permissionBroken = false;
  if (typeof settingsText === 'string') {
    try {
      const parsed = JSON.parse(settingsText);
      const allow = parsed?.permissions?.allow;
      permissionOk = Array.isArray(allow) && allow.includes(CLAUDE_READONLY_PERMISSION);
    } catch {
      permissionBroken = true;
    }
  } else if (settingsExists) {
    permissionBroken = true;
  }
  if (permissionOk) {
    checks.push(check('claude.permission', 'ok', '只读权限', `已含 ${CLAUDE_READONLY_PERMISSION}`));
  } else if (permissionBroken) {
    checks.push(check('claude.permission', 'warn', '只读权限',
      `无法读取或解析 ${settingsFile}`, false,
      '先修好 settings.json（无效 JSON 时 doctor 不会自动改）'));
  } else {
    checks.push(check('claude.permission-missing', 'warn', '只读权限',
      settingsExists
        ? `permissions.allow 缺少 ${CLAUDE_READONLY_PERMISSION}`
        : `settings.json 不存在，缺少 ${CLAUDE_READONLY_PERMISSION}`,
      true,
      `在 ${settingsFile} 的 permissions.allow 加入 ${CLAUDE_READONLY_PERMISSION}（doctor --fix 可自动合并）`));
  }

  // 桥：claude-bridge（值班会话）与 claude-events（各会话事件）分开判断。
  const mainBridge = bridgeOf(bridges, 'claude', 'claude-bridge');
  const eventsBridge = bridgeOf(bridges, 'claude', 'claude-events');
  let bridgeLevel;
  let bridgeDetail;
  let bridgeHint = null;
  if (mainBridge && eventsBridge) {
    bridgeLevel = 'ok';
    bridgeDetail = '值班会话（claude-bridge）与事件上报（claude-events）均在线';
  } else if (mainBridge) {
    bridgeLevel = 'ok';
    bridgeDetail = '值班会话在线（事件桥按需连接，未连上不影响派活）';
  } else if (eventsBridge) {
    bridgeLevel = 'warn';
    bridgeDetail = '事件桥在线，但缺少值班会话（claude-bridge）；发给 Claude 的任务会排队';
    bridgeHint = '单独开一个 Claude 会话，输入 /msgbox-duty 作为值班会话';
  } else {
    bridgeLevel = installed ? 'warn' : 'info';
    bridgeDetail = installed ? '桥未在线（Claude 桌面端或值班会话可能没开）' : '插件未安装，桥未在线';
    bridgeHint = '打开 Claude 桌面端，并开一个值班会话';
  }
  checks.push(check('claude.bridge', bridgeLevel, '桥在线', bridgeDetail, false, bridgeHint));

  const manualSteps = [];
  if (!installed || versionBehind(installedVersion, latestVersion)) {
    manualSteps.push('已打开的 Claude 会话执行 /reload-plugins（新会话自动加载）');
  }
  if (!mainBridge) {
    manualSteps.push('单独开一个 Claude 会话，输入 /msgbox-duty 作为值班会话，保持开着');
  }
  return hostResult({
    host: 'claude',
    detected,
    installed,
    online: Boolean(mainBridge),
    latestVersion,
    installedVersion,
    canAutoInstall: true,
    checks,
    manualSteps,
  });
}

// ---- DeepSeek Harness (dsh) -------------------------------------------------

function checkDsh(ctx) {
  const { probes, home, bridges, latest } = ctx;
  const checks = [];
  const dshCommand = probes.findCommand('dsh');
  const dshDir = path.join(home, '.dsh');
  const running = hasProcess(probes, 'DeepSeek Harness.exe');
  const detected = Boolean(dshCommand) || probes.exists(dshDir) || running;

  checks.push(check('dsh.host', detected ? 'ok' : 'info', 'DeepSeek Harness 宿主',
    detected ? '已检测到 DeepSeek Harness（CLI、~/.dsh 或桌面端进程）' : '未检测到 DeepSeek Harness'));

  // CLI 版本：>=0.2.2 且 <0.3.0；预发布版低于同号正式版。
  let cliVersion = null;
  if (dshCommand) {
    const result = probes.runCommand(dshCommand, ['--version'], { timeoutMs: 10_000 });
    if (result && result.ok) cliVersion = firstVersion(result.stdout);
  }
  if (!dshCommand) {
    checks.push(check('dsh.version', 'warn', 'dsh 版本', '未找到 dsh 命令行，无法确认版本', false,
      '安装 DeepSeek Harness 后重试'));
  } else if (!cliVersion) {
    checks.push(check('dsh.version', 'warn', 'dsh 版本', '无法确认 dsh 版本（dsh --version 没有输出版本号）', false,
      '运行 dsh --version 确认安装，或重新安装 DeepSeek Harness'));
  } else if (!versionInRange(cliVersion, DSH_MIN_VERSION, DSH_MAX_VERSION)) {
    checks.push(check('dsh.version', 'error', 'dsh 版本',
      `dsh ${cliVersion} 不满足 >= ${DSH_MIN_VERSION} 且 < ${DSH_MAX_VERSION}（预发布版低于同号正式版）`, false,
      `升级 DeepSeek Harness 到 >= ${DSH_MIN_VERSION} 且 < ${DSH_MAX_VERSION}`));
  } else {
    checks.push(check('dsh.version', 'ok', 'dsh 版本',
      `dsh ${cliVersion}（要求 >= ${DSH_MIN_VERSION} 且 < ${DSH_MAX_VERSION}）`));
  }

  // 桌面端进程：安装/更新前必须从托盘彻底退出；这里只报告，不结束进程。
  if (running) {
    checks.push(check('dsh.desktop', 'warn', '桌面端进程',
      'DeepSeek Harness 桌面端正在运行；安装/更新插件前需从托盘彻底退出', false,
      '从托盘彻底退出 DeepSeek Harness 后重试'));
  } else if (detected) {
    checks.push(check('dsh.desktop', 'ok', '桌面端进程', '桌面端未运行，可以安装/更新插件'));
  } else {
    checks.push(check('dsh.desktop', 'info', '桌面端进程', '未检测到 DeepSeek Harness'));
  }

  // 插件：profile node_modules/dsh-msgbox 的 package.json 版本，并核对 profile bundles。
  const profileDir = path.join(dshDir, 'profiles', 'desktop');
  const pluginPkgFile = path.join(profileDir, 'node_modules', 'dsh-msgbox', 'package.json');
  const pluginPkg = readJson(probes, pluginPkgFile);
  const packageExists = probes.exists(pluginPkgFile);
  const profile = readJson(probes, path.join(profileDir, 'package.json'));
  const bundles = profile?.dsh?.profile?.bundles;
  const bundled = Array.isArray(bundles) ? bundles.includes('dsh-msgbox') : null;
  const installed = packageExists && bundled !== false;
  const installedVersion = pluginPkg && typeof pluginPkg.version === 'string' ? pluginPkg.version : null;
  const latestVersion = latest.dsh ?? null;
  if (!installed) {
    if (!detected) {
      checks.push(check('dsh.plugin', 'info', '插件安装', '未检测到宿主，跳过插件检查'));
    } else if (packageExists && bundled === false) {
      checks.push(check('dsh.plugin-missing', 'warn', '插件安装',
        'node_modules 里有 dsh-msgbox，但 profile bundles 未包含它', true,
        '运行 msgbox setup --host dsh（dsh plugin --profile desktop add ...）'));
    } else {
      checks.push(check('dsh.plugin-missing', 'warn', '插件安装', 'profile 里未安装 dsh-msgbox 插件', true,
        '运行 msgbox setup --host dsh（dsh plugin --profile desktop add ...）'));
    }
  } else if (!installedVersion) {
    checks.push(check('dsh.plugin', 'warn', '插件安装', '插件已安装，但 package.json 无法读取版本', false,
      '重新安装插件'));
  } else if (!isValidVersion(installedVersion)) {
    checks.push(check('dsh.plugin', 'warn', '插件安装',
      `已安装（版本 ${installedVersion} 无法识别），未与仓库版本比较`, false,
      '重新安装插件以确认版本'));
  } else if (versionBehind(installedVersion, latestVersion)) {
    checks.push(check('dsh.plugin-outdated', 'warn', '插件安装',
      `已安装 ${installedVersion}，仓库最新 ${latestVersion}`, true,
      '运行 msgbox setup --host dsh 更新（需先从托盘退出桌面端）'));
  } else {
    checks.push(check('dsh.plugin', 'ok', '插件安装',
      latestVersion ? `已安装 ${installedVersion}（与仓库 ${latestVersion} 一致）` : `已安装 ${installedVersion}`));
  }

  // 在线桥版本与仓库清单比对（dsh 走 link 安装时磁盘已是新版，内存里可能还是旧版）。
  const online = bridgeOnline(bridges, 'dsh');
  const bridge = firstOnlineBridge(bridges, 'dsh');
  let onlineBehind = false;
  if (online) {
    const onlineVersion = typeof bridge?.version === 'string' ? bridge.version : null;
    if (!onlineVersion) {
      checks.push(check('dsh.bridge-version', 'info', '在线桥版本', '在线桥未上报版本'));
    } else if (!isValidVersion(onlineVersion)) {
      checks.push(check('dsh.bridge-version', 'info', '在线桥版本',
        `在线桥版本 ${onlineVersion} 无法识别`));
    } else if (versionBehind(onlineVersion, latestVersion)) {
      onlineBehind = true;
      checks.push(check('dsh.bridge-version', 'warn', '在线桥版本',
        `在线桥 ${onlineVersion} 落后于仓库 ${latestVersion}；重启 DeepSeek Harness 以加载新版`, false,
        '重启 DeepSeek Harness 以加载新版插件'));
    } else {
      checks.push(check('dsh.bridge-version', 'ok', '在线桥版本', `在线桥 ${onlineVersion}`));
    }
  }

  // 在线桥的 guarded 模式：缺了只是非阻断提示（build / yolo 不受影响）。
  const modes = online && Array.isArray(bridge?.modes) ? bridge.modes : null;
  let guardedMissing = false;
  if (online) {
    if (!modes) {
      checks.push(check('dsh.guarded', 'info', 'guarded 模式', '在线桥未上报 modes，无法确认 guarded'));
    } else if (!modes.includes('guarded')) {
      guardedMissing = true;
      checks.push(check('dsh.guarded', 'info', 'guarded 模式',
        '在线桥未声明 guarded 模式（需另装 dsh Auto 评审插件）；build、yolo 不受影响'));
    } else {
      checks.push(check('dsh.guarded', 'ok', 'guarded 模式', '在线桥已声明 guarded 模式'));
    }
  }
  checks.push(check('dsh.bridge', online ? 'ok' : (installed ? 'warn' : 'info'), '桥在线',
    online ? '桥在线' : (installed ? '桥未在线（桌面端可能没开或插件未加载）' : '插件尚未装好，桥未在线'),
    false,
    online ? null : '打开 DeepSeek Harness，确认 dsh-msgbox 已加载'));

  const manualSteps = [];
  if (running) manualSteps.push('从托盘彻底退出 DeepSeek Harness（安装/更新插件需要），完成后再重新打开');
  if (detected && (!installed || versionBehind(installedVersion, latestVersion) || onlineBehind)) {
    manualSteps.push('重开 DeepSeek Harness 让插件生效');
  }
  if (guardedMissing) manualSteps.push('如需 guarded 模式，另装 dsh Auto 评审插件（build、yolo 不受影响）');
  return hostResult({
    host: 'dsh',
    detected,
    installed,
    online,
    latestVersion,
    installedVersion,
    canAutoInstall: true,
    checks,
    manualSteps,
  });
}

// ---- ZCode ------------------------------------------------------------------

function checkZcode(ctx) {
  const { probes, home, bridges, latest, repoRoot } = ctx;
  const checks = [];
  const zcodeDir = path.join(home, '.zcode');
  const zcodeCommand = probes.findCommand('zcode');
  const running = hasProcess(probes, 'ZCode.exe');
  const detected = probes.exists(zcodeDir) || Boolean(zcodeCommand) || running;

  checks.push(check('zcode.host', detected ? 'ok' : 'info', 'ZCode 宿主',
    detected ? '已检测到 ZCode（目录、命令或进程）' : '未检测到 ZCode（目录、命令与进程都没有）'));

  // 插件登记：installed_plugins.json 的版本 + installPath 清单。
  const registryFile = path.join(zcodeDir, 'cli', 'plugins', 'installed_plugins.json');
  const registry = readJson(probes, registryFile);
  const list = registry && Array.isArray(registry.plugins) ? registry.plugins : null;
  const entry = list
    ? list.find((p) => p && (p.id === 'msgbox-bridge@msgbox-local' || p.name === 'msgbox-bridge'
      || (typeof p.id === 'string' && p.id.startsWith('msgbox-bridge@'))))
    : null;
  const installPath = entry && typeof entry.installPath === 'string' && entry.installPath
    ? entry.installPath
    : null;
  const installPathExists = installPath ? probes.exists(installPath) : false;
  const manifest = installPath && installPathExists
    ? readJson(probes, path.join(installPath, '.zcode-plugin', 'plugin.json'))
    : null;
  const installed = Boolean(entry) && Boolean(installPath) && installPathExists;
  const installedVersion = (entry && typeof entry.version === 'string' && entry.version)
    || (manifest && typeof manifest.version === 'string' && manifest.version)
    || null;
  const latestVersion = latest.zcode ?? null;
  const marketplace = path.join(repoRoot, 'zcode-bridge');
  if (!entry) {
    checks.push(!detected
      ? check('zcode.plugin', 'info', '插件安装', '未检测到宿主，跳过插件检查')
      : check('zcode.plugin-missing', 'warn', '插件安装',
        '未安装 msgbox-bridge 插件（ZCode 仅支持人工安装）', false,
        `在 ZCode 插件市场添加本地市场 "${marketplace}"，再安装 msgbox-bridge`));
  } else if (!installPath) {
    checks.push(check('zcode.plugin', 'warn', '插件安装',
      '登记里没有 installPath，无法确认安装目录', false, '在 ZCode 里重新安装 msgbox-bridge'));
  } else if (!installPathExists) {
    checks.push(check('zcode.plugin', 'warn', '插件安装',
      `登记存在，但安装目录不存在：${installPath}`, false, '在 ZCode 里重新安装 msgbox-bridge'));
  } else if (!installedVersion) {
    checks.push(check('zcode.plugin', 'warn', '插件安装', '插件已安装，但版本未知', false,
      '在 ZCode 里重新安装 msgbox-bridge'));
  } else if (!isValidVersion(installedVersion)) {
    checks.push(check('zcode.plugin', 'warn', '插件安装',
      `已安装（版本 ${installedVersion} 无法识别），未与仓库版本比较`, false,
      '在 ZCode 里重新安装 msgbox-bridge'));
  } else if (versionBehind(installedVersion, latestVersion)) {
    checks.push(check('zcode.plugin-outdated', 'warn', '插件安装',
      `已安装 ${installedVersion}，仓库最新 ${latestVersion}（ZCode 仅支持人工更新）`, false,
      `在 ZCode 插件市场更新 msgbox-bridge（本地市场 "${marketplace}"）`));
  } else {
    checks.push(check('zcode.plugin', 'ok', '插件安装',
      installedVersion
        ? `已安装 ${installedVersion}${latestVersion ? `（与仓库 ${latestVersion} 一致）` : ''}`
        : '已安装 msgbox-bridge（版本未知）'));
  }

  // 在线桥版本与仓库清单比对。
  const online = bridgeOnline(bridges, 'zcode');
  const bridge = firstOnlineBridge(bridges, 'zcode');
  if (online) {
    const onlineVersion = typeof bridge?.version === 'string' ? bridge.version : null;
    if (!onlineVersion) {
      checks.push(check('zcode.bridge-version', 'info', '在线桥版本', '在线桥未上报版本'));
    } else if (!isValidVersion(onlineVersion)) {
      checks.push(check('zcode.bridge-version', 'info', '在线桥版本',
        `在线桥版本 ${onlineVersion} 无法识别`));
    } else if (versionBehind(onlineVersion, latestVersion)) {
      checks.push(check('zcode.bridge-version', 'warn', '在线桥版本',
        `在线桥 ${onlineVersion} 落后于仓库 ${latestVersion}；更新插件后重启 ZCode`, false,
        '在 ZCode 插件市场更新 msgbox-bridge，然后重启 ZCode'));
    } else {
      checks.push(check('zcode.bridge-version', 'ok', '在线桥版本', `在线桥 ${onlineVersion}`));
    }
  }

  // 握手声明：在线时以桥上报的 capabilities 为准（本地 manifest 的 grants 只是清单声明）；
  // 声明齐全也要在界面人工核对，不能据此宣称已授权。
  const requiredGrants = ['sessions.fullAccess', 'notifications'];
  const grantsFixHint = '在 ZCode 授权框勾选“完全访问”和“系统通知”后重启 ZCode';
  let grantsNeedAction = false;
  if (!installed) {
    checks.push(check('zcode.grants', 'info', '握手声明', '插件未安装，无法检查握手声明'));
  } else if (online) {
    const capabilities = Array.isArray(bridge?.capabilities) ? bridge.capabilities : null;
    if (!capabilities) {
      grantsNeedAction = true;
      checks.push(check('zcode.grants', 'warn', '握手声明',
        '在线桥未上报 capabilities，无法确认完全访问/系统通知', false, grantsFixHint));
    } else {
      const missing = requiredGrants.filter((grant) => !capabilities.includes(grant));
      if (missing.length > 0) {
        grantsNeedAction = true;
        checks.push(check('zcode.grants', 'warn', '握手声明',
          `在线握手缺少：${missing.join('、')}`, false, grantsFixHint));
      } else {
        checks.push(check('zcode.grants', 'ok', '握手声明',
          '在线握手已含 sessions.fullAccess、notifications；声明已含，实际授权需在 ZCode 界面人工核对'));
      }
    }
  } else {
    const grants = manifest?.extension?.grants;
    if (!Array.isArray(grants)) {
      checks.push(check('zcode.grants', 'warn', '握手声明',
        '无法读取插件握手声明（extension.grants）', false, '重新安装插件后再核对'));
    } else {
      const missing = requiredGrants.filter((grant) => !grants.includes(grant));
      if (missing.length > 0) {
        grantsNeedAction = true;
        checks.push(check('zcode.grants', 'warn', '握手声明',
          `握手声明缺少：${missing.join('、')}`, false, grantsFixHint));
      } else {
        checks.push(check('zcode.grants', 'ok', '握手声明',
          '握手声明已含 sessions.fullAccess、notifications；声明已含，实际授权需在 ZCode 界面人工核对'));
      }
    }
  }

  checks.push(check('zcode.bridge', online ? 'ok' : (installed ? 'warn' : 'info'), '桥在线',
    online ? '桥在线' : (installed ? '桥未在线（ZCode 可能没开或插件未加载）' : '插件尚未装好，桥未在线'),
    false,
    online ? null : '打开 ZCode，确认 msgbox-bridge 已启用'));

  const manualSteps = [];
  if (detected && (!installed || versionBehind(installedVersion, latestVersion))) {
    manualSteps.push(`在 ZCode 界面添加本地插件市场 "${marketplace}"，安装/更新 msgbox-bridge`);
  }
  if (grantsNeedAction) {
    manualSteps.push(grantsFixHint);
  }
  return hostResult({
    host: 'zcode',
    detected,
    installed,
    online,
    latestVersion,
    installedVersion,
    canAutoInstall: false, // ZCode 只能人工安装
    checks,
    manualSteps,
  });
}

// ---- Webhook ----------------------------------------------------------------

function checkWebhook(ctx, readRegistry) {
  const { env, platform } = ctx;
  let described;
  try {
    described = describeWebhookConfig({ env, platform, readRegistry });
  } catch {
    described = { urlSet: false, keySet: false, urlOrigin: null, urlHttps: false };
  }
  const configured = Boolean(described.urlSet || described.keySet);
  if (!configured) {
    return {
      configured: false,
      level: 'info',
      checks: [check('webhook.config', 'info', 'Webhook', '未配置（可选）')],
    };
  }

  const checks = [];
  if (!described.urlSet) {
    checks.push(check('webhook.url', 'warn', 'Webhook 地址', '缺少 MSGBOX_WEBHOOK_URL'));
  } else if (!described.urlOrigin || !/^https?:\/\//i.test(described.urlOrigin)) {
    checks.push(check('webhook.url', 'warn', 'Webhook 地址', '地址不是合法的 HTTP(S) URL（不显示原文）'));
  } else {
    checks.push(check('webhook.url', 'ok', 'Webhook 地址', '已设置（不显示原文）'));
  }
  checks.push(described.keySet
    ? check('webhook.key', 'ok', 'Webhook 密钥', '已设置（不显示原文）')
    : check('webhook.key', 'warn', 'Webhook 密钥', '缺少 MSGBOX_WEBHOOK_KEY'));

  return {
    configured: true,
    level: worstLevel(checks.map((c) => c.level)),
    checks,
  };
}

// ---- 主入口 -----------------------------------------------------------------

function readLatestVersions(probes, repoRoot) {
  const versions = {};
  for (const plugin of PLUGINS) {
    const manifest = readJson(probes, path.join(repoRoot, plugin.manifest));
    versions[plugin.host] = manifest && typeof manifest.version === 'string' ? manifest.version : null;
  }
  return versions;
}

const HOST_CHECKERS = Object.freeze({
  antigravity: checkAntigravity,
  codex: checkCodex,
  claude: checkClaude,
  dsh: checkDsh,
  zcode: checkZcode,
});

/**
 * 跑一次完整体检。
 *
 * options：
 *  - repoRoot：当前仓库根（缺省本文件所在仓库）；
 *  - dataDir：数据目录（缺省 env.MSGBOX_DATA_DIR 或 ~/.msgbox）；
 *  - env / platform / now：注入环境、平台、时钟；
 *  - probes：探测函数集合（可只覆盖需要的项，其余用默认）；
 *  - bridges：在线桥数组（测试注入；注入后不再调默认 Hub 探针取桥）；
 *  - hub：Hub 探活结果（{ reachable, hosts?, port?, reason? }）；
 *  - readRegistry：Webhook 配置在 Windows 上读用户环境变量的注入点。
 */
export async function runDoctor(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const dataDir = options.dataDir ?? defaultDataDir(env);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const readRegistry = options.readRegistry ?? createRegistryReader();

  const defaults = createDefaultProbes({
    repoRoot,
    dataDir,
    env,
    platform,
    fetchImpl: options.fetchImpl,
  });
  const probes = { ...defaults, ...(options.probes ?? {}) };

  let hub = options.hub;
  if (hub === undefined) {
    if (options.bridges !== undefined) {
      // 注入桥数据即视为测试场景，不调默认 Hub 探针，避免碰到真实 Hub。
      hub = { reachable: true, hosts: options.bridges, injected: true };
    } else {
      try {
        hub = await probes.fetchHub();
      } catch {
        hub = { reachable: false, reason: 'probe-failed' };
      }
    }
  }
  if (!hub || typeof hub !== 'object') hub = { reachable: false, reason: 'probe-failed' };

  const bridges = Array.isArray(options.bridges)
    ? options.bridges
    : (hub.reachable === true && Array.isArray(hub.hosts) ? hub.hosts : []);

  const ctx = {
    probes,
    env,
    platform,
    repoRoot,
    dataDir,
    home: homeDir(env),
    bridges,
    hub,
    latest: readLatestVersions(probes, repoRoot),
  };

  const common = checkCommon(ctx);
  const hosts = HOST_ORDER.map((host) => HOST_CHECKERS[host](ctx));
  const webhook = checkWebhook(ctx, readRegistry);

  const levels = [
    ...common.map((c) => c.level),
    ...hosts.flatMap((h) => h.checks.map((c) => c.level)),
    ...webhook.checks.map((c) => c.level),
  ];

  return {
    ok: true,
    level: worstLevel(levels),
    generatedAt: new Date(now()).toISOString(),
    common,
    hosts,
    webhook,
  };
}

export default runDoctor;
