// installer.js — 管理页「接入」页的一键安装：hub 替用户执行插件 README 里 agent 能做的那几步。
//
// 只执行这里写死的命令和文件操作，页面只能选宿主（不能传命令、路径）。要在宿主界面里点的步骤
// （README 里标了【要你做】的）做不了，作为 next 交回页面逐条列出。装好后桥自己连 hub，页面自动变在线。
// 已经装过时再点就是更新（命令都是幂等的）。
//
// 能一键装的：antigravity（复制插件目录）、codex（install.mjs）、claude（claude plugin 命令 + 权限设置）、
// dsh（dsh plugin add，要先退出桌面端）。zcode 全是界面操作，没有一键安装。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const INSTALLABLE = Object.freeze(['antigravity', 'codex', 'claude', 'dsh']);

const CLAUDE_MARKETPLACE = 'msgbox-claude';
const CLAUDE_PLUGIN = 'msgbox-claude-bridge@msgbox-claude';
const CLAUDE_ALLOW = 'mcp__ccd_session_mgmt__get_session';
// dsh 桌面端的进程名（关窗口只进托盘，要从托盘退出）。
export const DSH_DESKTOP_PROCESSES = Object.freeze(['deepseek harness.exe', 'deepseek-harness.exe', 'dsh-desktop.exe']);

function homeOf(env) {
  return env.USERPROFILE || os.homedir();
}

/** 跑一个命令，收集输出；不抛错。 */
export function runCommand(file, args, { timeoutMs = 120_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let cmd = file;
    let argv = args;
    const opts = { timeout: timeoutMs, windowsHide: true, env, maxBuffer: 4 * 1024 * 1024 };
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
      // npm 装的命令是 .cmd，要经 cmd.exe 跑；参数里只有固定文字和路径。
      const q = (s) => (/[\s&()^|<>]/.test(s) ? `"${s}"` : s);
      cmd = process.env.ComSpec || 'cmd.exe';
      argv = ['/d', '/s', '/c', `"${[file, ...args].map(q).join(' ')}"`];
      opts.windowsVerbatimArguments = true;
    }
    execFile(cmd, argv, opts, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err && typeof err.code !== 'number' ? String(err.code || err.message) : null });
    });
  });
}

/** PATH 上找命令（Windows 用 where.exe，取第一个 .exe/.cmd）；找不到给 null。 */
export async function findCommand(name, { run = runCommand } = {}) {
  if (process.platform === 'win32') {
    const r = await run('where.exe', [name], { timeoutMs: 10_000 });
    if (r.code !== 0) return null;
    const hits = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return hits.find((h) => /\.(exe|cmd|bat)$/i.test(h)) ?? null;
  }
  const r = await run('which', [name], { timeoutMs: 10_000 });
  return r.code === 0 ? r.stdout.trim().split('\n')[0] || null : null;
}

/** 正在跑的进程名（小写）；读不到给 null。 */
async function processNames(run) {
  if (process.platform !== 'win32') return null;
  const r = await run('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeoutMs: 15_000 });
  if (r.code !== 0) return null;
  return new Set(r.stdout.split(/\r?\n/).map((l) => (l.match(/^"([^"]+)"/)?.[1] || '').toLowerCase()).filter(Boolean));
}

function tail(text, n = 400) {
  const t = String(text || '').trim();
  return t.length > n ? '…' + t.slice(-n) : t;
}

/** 在 ~/.claude/settings.json 的 permissions.allow 里加一项（已有就不动；文件坏了不碰）。 */
export function addClaudeAllow(home, entry = CLAUDE_ALLOW) {
  const file = path.join(home, '.claude', 'settings.json');
  let data = {};
  if (fs.existsSync(file)) {
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    } catch {
      return { status: 'failed', detail: `${file} 不是合法 JSON，没有改它。请手动在 permissions.allow 里加 ${entry}。` };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 'failed', detail: `${file} 格式不对，没有改它。` };
  }
  const perms = data.permissions && typeof data.permissions === 'object' ? data.permissions : (data.permissions = {});
  const allow = Array.isArray(perms.allow) ? perms.allow : (perms.allow = []);
  if (allow.includes(entry)) return { status: 'done', detail: '已经有了' };
  allow.push(entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.msgbox-tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return { status: 'done', detail: `加进了 ${file}` };
}

async function installAntigravity({ repoRoot, env }) {
  const steps = [];
  const home = homeOf(env);
  const src = path.join(repoRoot, 'antigravity-bridge');
  const dst = path.join(home, '.gemini', 'config', 'plugins', 'msgbox-bridge');
  if (!fs.existsSync(src)) return { steps: [{ text: '找插件目录', status: 'failed', detail: `没有 ${src}` }], next: [] };
  try {
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
    steps.push({ text: '把插件目录复制到 Antigravity 的插件目录', status: 'done', detail: dst });
  } catch (e) {
    steps.push({ text: '把插件目录复制到 Antigravity 的插件目录', status: 'failed', detail: `${dst}：${e.code || e.message}` });
    return { steps, next: [] };
  }
  return {
    steps,
    next: [
      'App 开着的话会自动发现插件；没开就打开 Antigravity。',
      '在 App 里打开 Plugins → Installed → Msgbox → Automations → Msgbox bridge，确认是 Running（已装过、这次是更新的话点 Restart）。',
    ],
  };
}

async function installCodex({ repoRoot, run, node, onInstalled }) {
  const script = path.join(repoRoot, 'codex-bridge', 'install.mjs');
  const r = await run(node, [script], { timeoutMs: 120_000 });
  const steps = [{
    text: '在 Codex 配置里登记 msgbox 工具、复制技能（codex-bridge/install.mjs）',
    status: r.code === 0 ? 'done' : 'failed',
    detail: r.code === 0 ? null : (tail(r.stderr || r.stdout) || r.error || `退出码 ${r.code}`) + '（要 PATH 上有 codex 0.172.0 或更新）',
  }];
  if (r.code !== 0) return { steps, next: [] };
  const started = onInstalled?.();
  steps.push({ text: 'hub 拉起 Codex 桥', status: 'done', detail: started ? '几秒内拉起，不用重启 hub' : '桥已在跑或开关已关（看上面的状态）' });
  return { steps, next: ['完全退出 Codex 桌面端（托盘图标也退掉）再打开，新工具和技能才会加载。'] };
}

async function installClaude({ repoRoot, run, env }) {
  const steps = [];
  const claude = await findCommand('claude', { run });
  if (!claude) {
    return { steps: [{ text: '找 claude 命令', status: 'failed', detail: '没找到 claude 命令行。先装 Claude Code（https://claude.com/claude-code），再点一次。' }], next: [] };
  }
  const dir = path.join(repoRoot, 'claude-bridge');
  const list = await run(claude, ['plugin', 'marketplace', 'list', '--json'], { timeoutMs: 60_000 });
  let existing = null;
  try { existing = JSON.parse(list.stdout).find((m) => m?.name === CLAUDE_MARKETPLACE) ?? null; } catch { /* 读不出就照常 add */ }
  if (existing && existing.path && path.resolve(existing.path) !== path.resolve(dir)) {
    steps.push({ text: '登记插件市场 msgbox-claude', status: 'done', detail: `已经从 ${existing.path} 登记过，保持不变` });
  } else {
    const add = await run(claude, ['plugin', 'marketplace', 'add', dir], { timeoutMs: 120_000 });
    steps.push({ text: '登记插件市场 msgbox-claude', status: add.code === 0 ? 'done' : 'failed', detail: add.code === 0 ? null : tail(add.stderr || add.stdout) || add.error });
    if (add.code !== 0) return { steps, next: [] };
  }
  const upd = await run(claude, ['plugin', 'marketplace', 'update', CLAUDE_MARKETPLACE], { timeoutMs: 120_000 });
  if (upd.code !== 0) steps.push({ text: '刷新插件市场', status: 'warn', detail: tail(upd.stderr || upd.stdout) || upd.error });
  const inst = await run(claude, ['plugin', 'install', CLAUDE_PLUGIN, '--scope', 'user'], { timeoutMs: 180_000 });
  steps.push({ text: '安装插件 msgbox-claude-bridge', status: inst.code === 0 ? 'done' : 'failed', detail: inst.code === 0 ? null : tail(inst.stderr || inst.stdout) || inst.error });
  if (inst.code !== 0) return { steps, next: [] };
  const allow = addClaudeAllow(homeOf(env));
  steps.push({ text: `放行只读工具 ${CLAUDE_ALLOW}（让会话认得出自己）`, status: allow.status, detail: allow.detail });
  return {
    steps,
    next: [
      '已经开着的 Claude 会话里执行一次 /reload-plugins；新开的会话自动加载。',
      '在 Claude 桌面端单独开一个会话当值班会话，起个名字（例如“msgbox 值班”），输入 /msgbox-duty，让它开着、平时空闲。',
    ],
  };
}

async function installDsh({ repoRoot, run }) {
  const steps = [];
  const names = await processNames(run);
  const running = names ? DSH_DESKTOP_PROCESSES.find((n) => names.has(n)) : null;
  if (running) {
    return { steps: [{ text: '确认 dsh 桌面端已退出', status: 'failed', detail: `${running} 还在运行。关窗口只会进托盘，要从托盘图标退出，再点一次。` }], next: [] };
  }
  steps.push({ text: '确认 dsh 桌面端已退出', status: names ? 'done' : 'warn', detail: names ? null : '查不了进程，请确认已经从托盘退出' });
  const dsh = await findCommand('dsh', { run });
  if (!dsh) return { steps: [...steps, { text: '找 dsh 命令', status: 'failed', detail: '没找到 dsh 命令行，先装 dsh。' }], next: [] };
  const r = await run(dsh, ['plugin', '--profile', 'desktop', 'add', path.join(repoRoot, 'dsh-bridge')], { timeoutMs: 180_000 });
  const out = (r.stdout + r.stderr).toLowerCase();
  const already = r.code !== 0 && /already|exist|已存在|已安装/.test(out);
  steps.push({ text: '链接安装 dsh-msgbox（dsh plugin --profile desktop add）', status: r.code === 0 || already ? 'done' : 'failed', detail: r.code === 0 ? null : already ? '已经装过' : tail(r.stderr || r.stdout) || r.error });
  if (r.code !== 0 && !already) return { steps, next: [] };
  return { steps, next: ['重新打开 dsh 桌面端。'] };
}

const RUNNERS = { antigravity: installAntigravity, codex: installCodex, claude: installClaude, dsh: installDsh };

/**
 * 一键安装。返回 { ok, steps:[{text,status:'done'|'warn'|'failed',detail}], next:[要用户做的] }。
 * deps 可注入（测试）：run、env、node、onInstalled。
 */
export async function installHost(host, { repoRoot, env = process.env, run = runCommand, node = process.execPath, onInstalled } = {}) {
  const fn = RUNNERS[host];
  if (!fn) return { ok: false, steps: [], next: [], error: 'not-installable' };
  let res;
  try {
    res = await fn({ repoRoot, env, run, node, onInstalled });
  } catch (e) {
    res = { steps: [{ text: '安装', status: 'failed', detail: e.code || e.message }], next: [] };
  }
  return { ok: !res.steps.some((s) => s.status === 'failed'), ...res };
}
