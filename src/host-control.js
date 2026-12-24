// host-control.js — 白名单宿主生命周期控制：重启宿主、退出安装并重启（dsh）、重启伴随桥、升级 Codex CLI、打开市场目录。
//
// 安全约束（与 installer.js 一致）：
//  - 只接受表驱动的白名单 (host, action)，绝不接受任意命令字符串、路径或参数。
//  - 同一实例按 host 互斥，防止重复点击并发拉起或冲突。
//  - 关闭前先定位可执行文件或 MSIX AppUserModelId，确保关掉后一定能拉起；找不到启动方式时绝不盲目杀进程。
//  - 所有进程探测、关闭、启动与命令执行均可注入，单测不碰本机真实进程。
//  - 返回结构与 installer.js 保持一致：{ ok, host, action, status, steps, manualSteps, errorCode, message }，
//    绝不回传命令原始输出、堆栈或令牌。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { REPO_ROOT } from './connect.js';
import { createDefaultProbes } from './doctor.js';

const execFileAsync = promisify(execFile);

/** 宿主 → 允许的生命周期/辅助动作白名单。 */
export const HOST_CONTROL_ACTIONS = Object.freeze({
  antigravity: Object.freeze(['restart']),
  codex: Object.freeze(['restart', 'restart-companion', 'upgrade-cli']),
  claude: Object.freeze(['restart']),
  dsh: Object.freeze(['restart', 'install-and-restart']),
  zcode: Object.freeze(['restart', 'open-dir']),
});

export const HOST_CONTROL_HOSTS = Object.freeze(Object.keys(HOST_CONTROL_ACTIONS));

export const HOST_CONTROL_STATUSES = Object.freeze(
  new Set(['done', 'busy', 'blocked', 'not-found', 'unsupported', 'failed']),
);

export function isSupportedHostAction(host, action) {
  if (typeof host !== 'string' || typeof action !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(HOST_CONTROL_ACTIONS, host)) return false;
  return HOST_CONTROL_ACTIONS[host].includes(action);
}

const HOST_LABEL = Object.freeze({
  antigravity: 'Antigravity',
  codex: 'Codex 桌面端',
  claude: 'Claude 桌面端',
  dsh: 'DeepSeek Harness',
  zcode: 'ZCode',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function step(name, ok, detail) {
  return { step: String(name), ok: ok === true, detail: String(detail ?? '') };
}

function makeResult(fields) {
  const ok = fields.ok === undefined ? fields.status === 'done' : fields.ok === true;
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

function homeDir(env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

function quoteShellArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

// ---- Windows 默认系统原语（全部可注入替换） -----------------------------------

async function defaultRunPs(script, timeoutMs = 15_000) {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    return { ok: true, stdout: String(stdout ?? '') };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function defaultExecCommand(platform, file, args = [], { timeoutMs = 180_000 } = {}) {
  const opts = { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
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
}

function createDefaultSys({ platform, env }) {
  const win = platform === 'win32';

  /** 列出本机正在运行的进程 { name, pid, path }。 */
  async function listDetailedProcesses() {
    if (!win) return [];
    const ps = 'Get-CimInstance Win32_Process | Select-Object Name, ProcessId, ExecutablePath | ConvertTo-Json -Compress';
    const res = await defaultRunPs(ps, 12_000);
    if (!res.ok || !res.stdout.trim()) return [];
    try {
      const parsed = JSON.parse(res.stdout.trim());
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows
        .filter((r) => r && typeof r.Name === 'string')
        .map((r) => ({
          name: r.Name,
          pid: Number.isInteger(r.ProcessId) ? r.ProcessId : null,
          path: typeof r.ExecutablePath === 'string' && r.ExecutablePath ? r.ExecutablePath : null,
        }));
    } catch {
      return [];
    }
  }

  /** 查询 MSIX 包的 AppUserModelId（如 Claude_xxx!Claude、OpenAI.Codex_xxx!App）。 */
  async function findAppxLaunch(packageName, preferredAppId = null) {
    if (!win) return null;
    if (!/^[A-Za-z0-9._-]+$/.test(packageName)) return null;
    const ps = [
      `$p = Get-AppxPackage -Name '${packageName}' -ErrorAction SilentlyContinue | Select-Object -First 1`,
      'if (-not $p) { exit 0 }',
      '$m = Join-Path $p.InstallLocation "AppxManifest.xml"',
      '$appId = $null',
      'if (Test-Path $m) {',
      '  [xml]$xml = Get-Content $m',
      '  $apps = @($xml.Package.Applications.Application)',
      preferredAppId
        ? `  $hit = $apps | Where-Object { $_.Id -eq '${preferredAppId}' } | Select-Object -First 1`
        : '  $hit = $null',
      '  if (-not $hit) { $hit = $apps | Select-Object -First 1 }',
      '  if ($hit) { $appId = $hit.Id }',
      '}',
      'if ($appId) { Write-Output "$($p.PackageFamilyName)!$appId" }',
    ].join('; ');
    const res = await defaultRunPs(ps, 10_000);
    if (!res.ok) return null;
    const aumid = res.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
    return /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/.test(aumid) ? aumid : null;
  }

  /** 按进程 PID 列表关闭进程：先尝试优雅关闭（无 /F），再强制结束进程树。 */
  async function stopPids(pids, { force = false } = {}) {
    if (!win || !Array.isArray(pids) || pids.length === 0) return true;
    const valid = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
    if (valid.length === 0) return true;
    const args = [];
    for (const pid of valid) args.push('/PID', String(pid));
    if (force) args.push('/F', '/T');
    try {
      await execFileAsync('taskkill.exe', args, { encoding: 'utf8', timeout: 10_000, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 启动普通可执行文件：优先通过系统桌面 explorer.exe 的进程外 ShellExecute 拉起，
   * 彻底脱离 hub 的进程树与 Windows Job Object（避免以后重启/退出 hub 时误杀桌面宿主，
   * 且支持带空格路径与正常桌面会话）；无桌面窗口时回退 detached spawn。
   */
  async function launchExe(exePath) {
    if (!win || typeof exePath !== 'string' || !exePath) return false;
    try {
      const ps = [
        '$exe = $env:MSGBOX_LAUNCH_EXE',
        '$dir = $env:MSGBOX_LAUNCH_DIR',
        '$shell = New-Object -ComObject Shell.Application',
        '$desktop = $shell.Windows().FindWindowSW(0, $null, 8, [ref]0, 1)',
        'if ($desktop) { $desktop.Document.Application.ShellExecute($exe, "", $dir, "open", 1); Write-Output "OK" }',
      ].join('; ');
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', ps],
        {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
          env: { ...env, MSGBOX_LAUNCH_EXE: exePath, MSGBOX_LAUNCH_DIR: path.dirname(exePath) },
        },
      );
      if (String(stdout ?? '').trim() === 'OK') return true;
    } catch { /* 回退 detached spawn */ }
    try {
      const child = spawn(exePath, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        cwd: path.dirname(exePath),
        env,
      });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  /** 经 explorer.exe shell:AppsFolder\<AUMID> 启动 MSIX 应用。 */
  function launchAppx(aumid) {
    if (!win || typeof aumid !== 'string' || !/^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/.test(aumid)) return false;
    try {
      const child = spawn('explorer.exe', [`shell:AppsFolder\\${aumid}`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  /** 在资源管理器里打开受控目录（仅用于 ZCode 本地市场目录）。 */
  function openDirectory(dirPath) {
    if (!win || typeof dirPath !== 'string' || !dirPath) return false;
    try {
      const child = spawn('explorer.exe', [dirPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  return {
    listDetailedProcesses,
    findAppxLaunch,
    stopPids,
    launchExe,
    launchAppx,
    openDirectory,
    execCommand: (file, args, opts) => defaultExecCommand(platform, file, args, opts),
  };
}

// ---- 宿主进程匹配与启动目标探测 ---------------------------------------------

function matchHostProcesses(host, procs) {
  const list = Array.isArray(procs) ? procs : [];
  const lower = (s) => String(s ?? '').toLowerCase();
  switch (host) {
    case 'dsh':
      return list.filter((p) => lower(p.name) === 'deepseek harness.exe');
    case 'zcode':
      return list.filter((p) => lower(p.name) === 'zcode.exe');
    case 'antigravity':
      return list.filter((p) => lower(p.name) === 'antigravity.exe');
    case 'claude':
      // 仅匹配 Claude 桌面端主进程，不碰独立安装的 claude CLI（位于 .local\bin）或 chrome-native-host。
      return list.filter((p) => {
        if (lower(p.name) !== 'claude.exe') return false;
        const fp = lower(p.path);
        if (!fp) return true;
        if (fp.includes('\\.local\\bin\\') || fp.includes('\\npm\\')) return false;
        return fp.includes('windowsapps\\claude') || fp.includes('anthropicclaude') || fp.includes('\\claude\\');
      });
    case 'codex':
      // Codex MSIX 桌面端主进程实际是 WindowsApps\OpenAI.Codex_*\app\ChatGPT.exe。
      return list.filter((p) => {
        const name = lower(p.name);
        const fp = lower(p.path);
        return (name === 'chatgpt.exe' || name === 'codex.exe') && fp.includes('openai.codex');
      });
    default:
      return [];
  }
}

function candidateExePaths(host, ctx) {
  const out = [];
  const local = ctx.env.LOCALAPPDATA || path.join(ctx.home, 'AppData', 'Local');
  const prog = ctx.env.ProgramFiles || 'C:\\Program Files';
  if (host === 'dsh') {
    const dshCli = ctx.probes.findCommand?.('dsh');
    if (dshCli) {
      // 例如 ...\app\resources\runtime\cli\bin\dsh.cmd → 向上回溯找 DeepSeek Harness.exe
      let dir = path.dirname(dshCli);
      for (let i = 0; i < 6; i += 1) {
        out.push(path.join(dir, 'DeepSeek Harness.exe'));
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    out.push(path.join(local, 'Programs', 'deepseek-harness', 'DeepSeek Harness.exe'));
  } else if (host === 'antigravity') {
    out.push(path.join(local, 'Programs', 'antigravity', 'Antigravity.exe'));
  } else if (host === 'zcode') {
    out.push(path.join(local, 'Programs', 'zcode', 'ZCode.exe'));
    out.push(path.join(prog, 'ZCode', 'ZCode.exe'));
  } else if (host === 'claude') {
    out.push(path.join(local, 'AnthropicClaude', 'claude.exe'));
  }
  return out;
}

/** 定位如何拉起宿主：{ kind: 'exe', target } | { kind: 'appx', target } | null。 */
async function resolveLaunchTarget(host, runningProcs, ctx) {
  // 1) MSIX 宿主优先查 Appx 启动 ID（保证沙箱包以正确身份拉起，如 Claude / Codex 桌面端）。
  if (host === 'claude') {
    const aumid = await ctx.sys.findAppxLaunch('Claude', 'Claude');
    if (aumid) return { kind: 'appx', target: aumid };
  }
  if (host === 'codex') {
    const aumid = await ctx.sys.findAppxLaunch('OpenAI.Codex', 'App');
    if (aumid) return { kind: 'appx', target: aumid };
  }
  // 2) 运行中进程的真实 ExecutablePath。
  const runningPath = (runningProcs ?? []).find((p) => typeof p.path === 'string' && p.path)?.path ?? null;
  if (runningPath) return { kind: 'exe', target: runningPath };
  // 3) 常见安装路径 / CLI 推算路径。
  for (const candidate of candidateExePaths(host, ctx)) {
    try {
      if (ctx.probes.exists(candidate)) return { kind: 'exe', target: candidate };
    } catch { /* ignore */ }
  }
  return null;
}

async function launchTarget(target, ctx) {
  if (!target) return false;
  return Boolean(
    target.kind === 'appx'
      ? await ctx.sys.launchAppx(target.target)
      : await ctx.sys.launchExe(target.target),
  );
}

/** 安全停止宿主进程，最多等待 gracefulWaitMs + forceWaitMs。 */
async function stopHostProcesses(host, initialProcs, ctx) {
  let active = initialProcs;
  if (!active.length) return { ok: true, wasRunning: false };
  // 第 1 阶段：优雅关闭
  await ctx.sys.stopPids(active.map((p) => p.pid), { force: false });
  const graceUntil = Date.now() + ctx.timings.graceWaitMs;
  while (Date.now() < graceUntil) {
    await ctx.sleep(ctx.timings.pollMs);
    active = matchHostProcesses(host, await ctx.sys.listDetailedProcesses());
    if (active.length === 0) return { ok: true, wasRunning: true, forced: false };
  }
  // 第 2 阶段：Electron/托盘常驻进程仍未退出时强制终止
  await ctx.sys.stopPids(active.map((p) => p.pid), { force: true });
  const forceUntil = Date.now() + ctx.timings.forceWaitMs;
  while (Date.now() < forceUntil) {
    await ctx.sleep(ctx.timings.pollMs);
    active = matchHostProcesses(host, await ctx.sys.listDetailedProcesses());
    if (active.length === 0) return { ok: true, wasRunning: true, forced: true };
  }
  return { ok: false, wasRunning: true, remaining: active.length };
}

// ---- 具体白名单动作实现 -----------------------------------------------------

async function runRestart(host, ctx) {
  const steps = [];
  const label = HOST_LABEL[host] ?? host;
  if (ctx.platform !== 'win32') {
    return makeResult({
      host,
      action: 'restart',
      status: 'unsupported',
      errorCode: 'unsupported',
      message: `当前系统暂不支持自动重启 ${label}，请手动重启`,
    });
  }

  const allProcs = await ctx.sys.listDetailedProcesses();
  const running = matchHostProcesses(host, allProcs);
  const target = await resolveLaunchTarget(host, running, ctx);
  if (!target) {
    steps.push(step('locate-host', false, `未找到 ${label} 的启动路径，未关闭任何进程`));
    return makeResult({
      host,
      action: 'restart',
      status: 'not-found',
      errorCode: 'host-not-found',
      steps,
      manualSteps: [`请手动退出并重新打开 ${label}`],
      message: `找不到 ${label} 的启动入口，请手动重启`,
    });
  }
  steps.push(step('locate-host', true, target.kind === 'appx' ? '已识别微软商店应用启动入口' : '已定位桌面端程序路径'));

  if (running.length > 0) {
    const stopped = await stopHostProcesses(host, running, ctx);
    if (!stopped.ok) {
      steps.push(step('stop-host', false, `${label} 未能在时限内完全退出`));
      return makeResult({
        host,
        action: 'restart',
        status: 'failed',
        errorCode: 'stop-failed',
        steps,
        manualSteps: [`请从系统托盘手动彻底退出 ${label} 后重新打开`],
        message: `${label} 未能完全退出，请手动重启`,
      });
    }
    steps.push(step('stop-host', true, stopped.forced ? `已彻底退出 ${label}（含托盘进程）` : `已退出 ${label}`));
  } else {
    steps.push(step('stop-host', true, `${label} 当前未运行，将直接启动`));
  }

  const started = await launchTarget(target, ctx);
  if (!started) {
    steps.push(step('start-host', false, `启动 ${label} 失败`));
    return makeResult({
      host,
      action: 'restart',
      status: 'failed',
      errorCode: 'start-failed',
      steps,
      manualSteps: [`请手动打开 ${label}`],
      message: `无法重新拉起 ${label}，请手动打开`,
    });
  }
  steps.push(step('start-host', true, `已拉起 ${label}，等待插件重新连线`));

  if (host === 'codex' && typeof ctx.restartCompanion === 'function') {
    const comp = ctx.restartCompanion();
    if (comp?.ok) steps.push(step('restart-companion', true, '已同步重启 Codex 伴随桥'));
  }

  const manualSteps = [];
  if (host === 'claude') {
    manualSteps.push('桌面端打开后，若值班会话未自动上线，点开空闲会话输入 /msgbox-duty 即可');
  } else if (host === 'antigravity') {
    manualSteps.push('桌面端打开后，若桥仍未上线，请在 Plugins → Installed → Msgbox 确认 sidecar 为 Running');
  }
  return makeResult({
    host,
    action: 'restart',
    status: 'done',
    steps,
    manualSteps,
    message: running.length > 0 ? `已重启 ${label}，请等待几秒让桥连上 hub` : `已启动 ${label}，请等待几秒让桥连上 hub`,
  });
}

async function runDshInstallAndRestart(ctx) {
  const host = 'dsh';
  const action = 'install-and-restart';
  const steps = [];
  if (ctx.platform !== 'win32') {
    return makeResult({
      host,
      action,
      status: 'unsupported',
      errorCode: 'unsupported',
      message: '当前系统暂不支持自动退出并重启 DeepSeek Harness',
    });
  }
  if (!ctx.installer || typeof ctx.installer.run !== 'function') {
    return makeResult({
      host,
      action,
      status: 'failed',
      errorCode: 'install-failed',
      message: '安装器未就绪',
    });
  }

  const allProcs = await ctx.sys.listDetailedProcesses();
  const running = matchHostProcesses(host, allProcs);
  const target = await resolveLaunchTarget(host, running, ctx);

  if (running.length > 0) {
    if (!target) {
      steps.push(step('locate-host', false, '未找到 DeepSeek Harness 程序路径，为避免无法重开未关闭进程'));
      return makeResult({
        host,
        action,
        status: 'not-found',
        errorCode: 'host-not-found',
        steps,
        manualSteps: ['请先从托盘彻底退出 DeepSeek Harness，再点一键安装，最后手动重新打开'],
        message: '找不到 DeepSeek Harness 程序路径，未关闭桌面端',
      });
    }
    const stopped = await stopHostProcesses(host, running, ctx);
    if (!stopped.ok) {
      steps.push(step('stop-host', false, 'DeepSeek Harness 未能在时限内完全退出'));
      return makeResult({
        host,
        action,
        status: 'failed',
        errorCode: 'stop-failed',
        steps,
        manualSteps: ['请从系统托盘手动彻底退出 DeepSeek Harness 后重试'],
        message: '无法退出 DeepSeek Harness，未执行安装',
      });
    }
    steps.push(step('stop-host', true, '已退出 DeepSeek Harness 桌面端'));
  } else {
    steps.push(step('stop-host', true, 'DeepSeek Harness 当前未运行'));
  }

  const inst = await ctx.installer.run('dsh', 'install');
  if (Array.isArray(inst?.steps)) steps.push(...inst.steps);

  // 无论安装成功还是失败，只要定位到了桌面端就重新拉起，不把用户的软件关掉后丢着不管。
  let relaunched = false;
  if (target) {
    relaunched = await launchTarget(target, ctx);
    steps.push(step('start-host', relaunched, relaunched ? '已重新拉起 DeepSeek Harness' : '未能自动拉起 DeepSeek Harness'));
  }

  if (!inst || inst.status !== 'done') {
    return makeResult({
      host,
      action,
      status: inst?.status || 'failed',
      errorCode: inst?.errorCode || 'install-failed',
      steps,
      manualSteps: [...(inst?.manualSteps ?? []), ...(relaunched ? [] : ['请手动重新打开 DeepSeek Harness'])],
      message: inst?.message || 'dsh 插件安装未完成',
    });
  }

  return makeResult({
    host,
    action,
    status: 'done',
    steps,
    manualSteps: relaunched ? [] : ['请手动打开 DeepSeek Harness，让插件生效'],
    message: relaunched ? 'dsh 插件已安装并重启桌面端，请等待几秒让桥连线' : 'dsh 插件已安装，请手动打开桌面端',
  });
}

async function runRestartCompanion(ctx) {
  const steps = [];
  if (typeof ctx.restartCompanion !== 'function') {
    steps.push(step('restart-companion', false, '当前 Hub 未启用伴随桥管理'));
    return makeResult({
      host: 'codex',
      action: 'restart-companion',
      status: 'blocked',
      errorCode: 'companion-unavailable',
      steps,
      manualSteps: ['重启 Hub，或在仓库目录运行 node codex-bridge/bridge/main.mjs'],
      message: '当前 Hub 未开启伴随桥管理',
    });
  }
  const r = ctx.restartCompanion();
  if (!r?.ok) {
    const why = {
      off: 'config.json 中 companions.codex 已关闭（false）',
      'not-installed': 'Codex 插件尚未安装，请先安装插件',
      'missing-script': '仓库缺少 codex-bridge/bridge/main.mjs',
    }[r?.reason] || '无法重启伴随桥';
    steps.push(step('restart-companion', false, why));
    return makeResult({
      host: 'codex',
      action: 'restart-companion',
      status: 'blocked',
      errorCode: r?.reason || 'companion-unavailable',
      steps,
      message: why,
    });
  }
  steps.push(step('restart-companion', true, '已重新拉起 Codex 伴随桥'));
  return makeResult({
    host: 'codex',
    action: 'restart-companion',
    status: 'done',
    steps,
    message: '已重启 Codex 伴随桥，稍等几秒即会上线',
  });
}

async function runUpgradeCodexCli(ctx) {
  const steps = [];
  const npm = ctx.probes.findCommand?.('npm');
  if (!npm) {
    steps.push(step('find-npm', false, '未在 PATH 中找到 npm 命令'));
    return makeResult({
      host: 'codex',
      action: 'upgrade-cli',
      status: 'blocked',
      errorCode: 'npm-not-found',
      steps,
      manualSteps: ['安装 Node.js/npm 后运行：npm install -g @openai/codex@latest'],
      message: '未找到 npm 命令，无法自动升级 Codex CLI',
    });
  }
  steps.push(step('find-npm', true, '已找到 npm'));
  const out = await ctx.sys.execCommand(npm, ['install', '-g', '@openai/codex@latest'], { timeoutMs: 180_000 });
  if (!out?.ok) {
    steps.push(step('upgrade-codex-cli', false, 'npm install -g @openai/codex@latest 执行失败'));
    return makeResult({
      host: 'codex',
      action: 'upgrade-cli',
      status: 'failed',
      errorCode: 'upgrade-failed',
      steps,
      manualSteps: ['在终端手动运行：npm install -g @openai/codex@latest'],
      message: 'Codex CLI 升级失败（可能是网络或权限问题），请尝试在终端手动升级',
    });
  }
  steps.push(step('upgrade-codex-cli', true, '已升级 @openai/codex 到最新版'));
  return makeResult({
    host: 'codex',
    action: 'upgrade-cli',
    status: 'done',
    steps,
    message: 'Codex CLI 已升级完成，可以继续安装插件',
  });
}

async function runOpenZcodeMarketDir(ctx) {
  const market = path.join(ctx.repoRoot, 'zcode-bridge');
  if (ctx.platform !== 'win32') {
    return makeResult({
      host: 'zcode',
      action: 'open-dir',
      status: 'unsupported',
      errorCode: 'unsupported',
      manualSteps: [`本地市场目录：${market}`],
      message: '当前系统不支持直接打开目录，请手动复制市场路径',
    });
  }
  if (!ctx.probes.exists(market)) {
    return makeResult({
      host: 'zcode',
      action: 'open-dir',
      status: 'not-found',
      errorCode: 'dir-not-found',
      steps: [step('check-dir', false, '仓库缺少 zcode-bridge 目录')],
      message: '找不到本地插件市场目录',
    });
  }
  const ok = ctx.sys.openDirectory(market);
  return makeResult({
    host: 'zcode',
    action: 'open-dir',
    status: ok ? 'done' : 'failed',
    errorCode: ok ? null : 'open-failed',
    steps: [step('open-dir', ok, ok ? `已打开目录 ${market}` : '无法拉起资源管理器')],
    message: ok ? '已打开 ZCode 本地插件市场目录' : '无法打开目录，请直接复制路径',
  });
}

// ---- 主工厂 -----------------------------------------------------------------

export function createHostController(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const home = options.home ?? homeDir(env);
  const dataDir = options.dataDir ?? (env.MSGBOX_DATA_DIR || path.join(home, '.msgbox'));
  const defaults = createDefaultProbes({ repoRoot, dataDir, env, platform });
  const probes = { ...defaults, ...(options.probes ?? {}) };
  const sys = { ...createDefaultSys({ platform, env }), ...(options.sys ?? {}) };
  const timings = {
    graceWaitMs: 3_500,
    forceWaitMs: 4_000,
    pollMs: 250,
    ...(options.timings ?? {}),
  };
  const ctx = {
    env,
    platform,
    repoRoot,
    home,
    dataDir,
    probes,
    sys,
    timings,
    sleep: options.sleep ?? sleep,
    installer: options.installer ?? null,
    restartCompanion: options.restartCompanion ?? null,
  };
  const locks = new Set();

  async function run(host, action, ...rest) {
    if (rest.length > 0 || !isSupportedHostAction(host, action)) {
      return makeResult({
        host: typeof host === 'string' && HOST_CONTROL_HOSTS.includes(host) ? host : null,
        action: typeof action === 'string' ? action : null,
        status: 'blocked',
        errorCode: 'invalid-input',
        message: '不支持的宿主或操作',
      });
    }
    if (locks.has(host)) {
      return makeResult({
        host,
        action,
        status: 'busy',
        errorCode: 'busy',
        message: '该宿主正在执行另一项操作，请稍后再试',
      });
    }
    locks.add(host);
    try {
      switch (action) {
        case 'restart': return await runRestart(host, ctx);
        case 'install-and-restart': return await runDshInstallAndRestart(ctx);
        case 'restart-companion': return await runRestartCompanion(ctx);
        case 'upgrade-cli': return await runUpgradeCodexCli(ctx);
        case 'open-dir': return await runOpenZcodeMarketDir(ctx);
        default:
          return makeResult({ host, action, status: 'blocked', errorCode: 'invalid-input', message: '不支持的操作' });
      }
    } catch {
      return makeResult({ host, action, status: 'failed', errorCode: 'host-action-failed', message: '操作异常中止' });
    } finally {
      locks.delete(host);
    }
  }

  return { run };
}

export default createHostController;
